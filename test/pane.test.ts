import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Review } from "../src/review.ts";
import { PaneServer } from "../src/server.ts";
import { trackedTools } from "../src/tools.ts";
import { nvim, remote, temp, until } from "./helpers.ts";

const LUA = fileURLToPath(new URL("../nvim/review.lua", import.meta.url));
const cleanup: (() => void)[] = [];
after(() => cleanup.forEach((it) => it()));

const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\n`).join("");

/** The real pane, connected to a real review. It has no screen, unless asked: then it runs in the terminal of another Neovim. */
async function setup(files: Record<string, string>, screen = false, config = "let mapleader=' '") {
	const root = temp();
	let server: PaneServer;
	const messages: any[] = [];
	const review = new Review(join(root, "state"), () => server?.send(state()));
	const state = () => ({ t: "state", files: review.pending().map((it) => ({ ...it, label: it.path })) });
	const listen = () => {
		server = new PaneServer(
			join(root, "s"),
			async (it) => {
				messages.push(it);
				return it.t === "view" ? review.view(it.path, it.disk, it.text) : it.t === "act" ? review.act(it as any) : undefined;
			},
			() => server.send(state()),
		);
		return server.start();
	};
	await listen();
	review.on = true;
	const path = (name = "a.txt") => join(root, name);
	for (const [name, text] of Object.entries(files)) writeFileSync(path(name), text);
	const [edit, write] = trackedTools(root, review);
	const ctx = { cwd: root } as any;
	const address = join(root, "n");
	const args = ["--clean", ...(screen ? [] : ["--headless"]), "--listen", address, "--cmd", config, "-c", "lua dofile(vim.env.PNUT_REVIEW_LUA)"];
	const terminal = `call jobstart(json_decode($PNUT_TEST_PANE), {'pty': v:true, 'width': 100, 'height': 40, 'env': {'TERM': 'xterm-256color'}})`;
	const child = spawn(nvim, screen ? ["--clean", "--headless", "-c", terminal] : args, {
		env: { ...process.env, PNUT_REVIEW_LUA: LUA, PNUT_REVIEW_SOCKET: join(root, "s"), PNUT_TEST_PANE: JSON.stringify([nvim, ...args]), XDG_STATE_HOME: root },
		stdio: "ignore",
	});
	let exited = false;
	child.on("exit", () => (exited = true));
	cleanup.push(() => (child.kill("SIGKILL"), server.stop()));
	const { lua, keys } = remote(address);
	await until("nvim connects", () => server.isConnected);
	await lua("_G.said = {}; vim.notify = function(m) table.insert(_G.said, m) end; vim.o.columns = 100; vim.o.lines = 40");
	const t = {
		root,
		review,
		messages,
		lua,
		path,
		listen,
		stop: () => server.stop(),
		send: (it: object) => server.send(it),
		/** Whether the pane says that it has unsaved text, of one file or of any. */
		check: (name?: string) => server.check(name && path(name)),
		/** The last that the pane told about its unsaved text. */
		drafts: () => messages.findLast((it) => it.t === "drafts")?.files,
		exited: () => exited,
		/** Neovim moves the file away for a moment while it saves. */
		get: (name?: string) => {
			for (let i = 0; ; i++) {
				try {
					return readFileSync(path(name), "utf8");
				} catch (error) {
					if (i === 100) throw error;
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
				}
			}
		},
		put: (text: string, name?: string) => writeFileSync(path(name), text),
		edit: (oldText: string, newText: string, name = "a.txt") => edit.execute("1", { path: name, edits: [{ oldText, newText }] }, undefined, undefined, ctx),
		write: (content: string, name = "a.txt") => write.execute("1", { path: name, content }, undefined, undefined, ctx),
		keys,
		buffer: () => lua("return table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), '\\n')"),
		/** Neovim waits for an answer to a question. */
		asks: async () => (await lua("return vim.api.nvim_get_mode().mode")) === "r?",
		name: () => lua("return vim.fn.expand('%:t')"),
		line: () => lua("return vim.api.nvim_get_current_line()"),
		modified: () => lua("return vim.bo.modified"),
		said: () => lua("return table.concat(_G.said, '|')"),
		/** Highlighted lines, and removed lines with the line they are drawn at. */
		drawn: () =>
			lua(`local out = {}
				for _, m in ipairs(vim.api.nvim_buf_get_extmarks(0, vim.api.nvim_get_namespaces().pnut_review, 0, -1, { details = true })) do
					if m[4].line_hl_group then out[#out + 1] = '+' .. (m[2] + 1) end
					for _, l in ipairs(m[4].virt_lines or {}) do out[#out + 1] = '-' .. (m[2] + 1) .. ' ' .. vim.trim(l[1][1]) end
				end
				table.sort(out)
				return table.concat(out, ', ')`),
		/** What is said beside each change. */
		labels: () =>
			lua(`local out = {}
				for _, m in ipairs(vim.api.nvim_buf_get_extmarks(0, vim.api.nvim_get_namespaces().pnut_review, 0, -1, { details = true })) do
					if m[4].virt_text then out[#out + 1] = vim.trim(m[4].virt_text[1][1]) end
				end
				return table.concat(out, '|')`),
		/** The line above the text in the current window, as it is shown. */
		bar: () => lua("return vim.api.nvim_eval_statusline(vim.wo.winbar, { use_winbar = true, maxwidth = 1000 }).str"),
		/** The rows of the screen, without what is blank at the end. */
		rows: () =>
			lua(`vim.cmd("redraw!")
				local rows = {}
				for r = 1, vim.o.lines do
					rows[r] = ""
					for c = 1, vim.o.columns do rows[r] = rows[r] .. vim.fn.screenstring(r, c) end
					rows[r] = rows[r]:gsub("%s+$", "")
				end
				return rows`) as Promise<string[]>,
		/** The text of the buffer, with the spaces inside a key as normal ones. */
		help: async () => (await t.buffer()).replaceAll("\u00a0", " "),
		size: (columns: number, rows: number) => lua(`vim.o.columns = ${columns}; vim.o.lines = ${rows}`),
		float: () => lua("return vim.api.nvim_win_get_config(0).relative ~= ''"),
		open: async (name = "a.txt") => {
			server.send({ t: "open" });
			await until("the file is shown", async () => (await t.name()) === name && (await t.drawn()));
		},
	};
	return t;
}

test("draws added and removed lines, and moves through changes and files", async () => {
	const t = await setup({ "a.txt": lines(1, 30), "b.txt": lines(1, 5) });
	await t.edit("line 3\n", "three\nand more\n");
	await t.edit("line 20\n", "");
	await t.edit("line 5\n", "", "b.txt");
	await t.write("new\n", "c.txt");
	await t.open();
	assert.equal(await t.drawn(), "+3, +4, -21 line 20, -3 line 3");
	assert.equal(await t.line(), "three");
	await t.keys("]r");
	assert.equal(await t.line(), "line 21");
	await t.keys("]r");
	await until("next file", async () => (await t.name()) === "b.txt" && (await t.line()) === "line 4");
	assert.equal(await t.drawn(), "-4 line 5");
	await t.keys("]r");
	await until("new file", async () => (await t.name()) === "c.txt" && (await t.drawn()) === "+1");
	assert.match(await t.labels(), /new file, Undo deletes it$/);
	await t.keys("]r");
	await until("around", async () => (await t.name()) === "a.txt" && (await t.line()) === "three");
	await t.keys("[r");
	await until("back", async () => (await t.name()) === "c.txt");
	t.send({ t: "open", path: t.path("b.txt") });
	await until("opened at a file", async () => (await t.name()) === "b.txt" && (await t.line()) === "line 4");
});

test("accept and reject settle the change under the cursor and move on, across files", async () => {
	const t = await setup({ "a.txt": lines(1, 30), "b.txt": lines(1, 5) });
	await t.edit("line 3\n", "three\n");
	await t.edit("line 20\n", "twenty\n");
	await t.write("new\n", "c.txt");
	await t.edit("line 2\n", "two\n", "b.txt");
	await t.open();
	await t.keys(" ra");
	await until("next change", async () => (await t.line()) === "twenty");
	assert.equal(await t.drawn(), "+20, -20 line 20");
	await t.keys(" rr");
	await until("next file", async () => (await t.name()) === "c.txt");
	assert.equal(t.get(), lines(1, 30).replace("line 3\n", "three\n"));
	await until("drawn", t.drawn);
	await t.keys(" rR");
	await until("deleted, next file", async () => (await t.name()) === "b.txt" && (await t.line()) === "two");
	assert.ok(!existsSync(t.path("c.txt")));
	await t.keys("gg rr");
	await until("refused", async () => /No change under the cursor/.test(await t.said()));
	await t.keys("]r rA");
	await until("done", async () => /Nothing left/.test(await t.said()));
	assert.equal(await t.drawn(), "");
	assert.equal(t.review.pending().length, 0);
	assert.equal(t.get("b.txt"), lines(1, 5).replace("line 2\n", "two\n"));
});

test("a comment goes along with the rejection", async () => {
	const t = await setup({ "a.txt": lines(1, 5) });
	await t.edit("line 3\n", "three\n");
	await t.open();
	await t.keys(" rcToo short<CR>");
	await until("rejected", () => t.review.notes.length);
	assert.equal(t.review.notes[0].comment, "Too short");
	assert.equal(t.get(), lines(1, 5));
	await until("reverted in the buffer", async () => (await t.buffer()) === lines(1, 5).trimEnd());
	assert.equal(await t.modified(), false);
});

test("the keys are described with the words that pi uses", async () => {
	const t = await setup({ "a.txt": lines(1, 5) });
	const described = await t.lua(`local out = {}
		for _, it in ipairs(vim.api.nvim_get_keymap("n")) do if it.lhs:match("^ r") then out[it.lhs] = it.desc end end
		return out`);
	assert.deepEqual([described[" ra"], described[" rr"], described[" rc"], described[" rA"], described[" rR"]], ["Keep change", "Undo change", "Undo with a comment", "Keep file", "Undo file"]);
	await t.edit("line 3\n", "three\n");
	await t.open();
	await t.lua("vim.ui.input = function(opts) _G.asked = opts.prompt end");
	await t.keys(" rc");
	await until("asked", async () => (await t.lua("return _G.asked or ''")) === "Why undo this change? ");
	assert.equal(t.review.pending().length, 1, "leaving the question undoes nothing");
});

test("unsaved changes survive an agent edit and an action, and :w still works without a question", async () => {
	const t = await setup({ "a.txt": lines(1, 30) });
	await t.edit("line 3\n", "three\n");
	await t.open();
	await t.keys("Gounsaved<Esc>");
	await until("the unsaved line is not shown as the agent's", async () => (await t.drawn()) === "+3, -3 line 3");
	await t.edit("line 10\n", "ten\nten and a half\n");
	await until("both in the buffer", async () => /ten and a half[^]*unsaved/.test(await t.buffer()));
	assert.equal(await t.modified(), true);
	assert.ok(!t.get().includes("unsaved"), "only the user saves");
	await until("redrawn", async () => (await t.drawn()) === "+10, +11, +3, -10 line 10, -3 line 3");
	assert.equal(await t.line(), "unsaved", "the cursor stays on its text");
	await t.keys(":w<CR>");
	await until("saved", () => t.get().includes("unsaved"));
	await t.keys("Goagain<Esc>gg]r");
	await until("on the change", async () => (await t.line()) === "three" && (await t.drawn()));
	await new Promise((done) => setTimeout(done, 200));
	await t.keys(" rr");
	await until("rejected and saved", () => t.get().endsWith("unsaved\nagain\n") && t.get().includes("line 3\n"));
	await until("clean", async () => (await t.modified()) === false);
	assert.equal(`${await t.buffer()}\n`, t.get());
});

test("undo takes back what the user did, not what the agent did", async () => {
	const t = await setup({ "a.txt": lines(1, 9) });
	await t.edit("line 3\n", "three\n");
	await t.open();
	await t.keys("Gomine<Esc>");
	await t.edit("line 8\n", "eight\n");
	await until("merged", async () => /eight\nline 9\nmine/.test(await t.buffer()));
	await t.keys("u");
	await until("undone", async () => (await t.buffer()) === t.get().trimEnd());
	await t.keys("uuu");
	assert.match(await t.buffer(), /eight/);
	await t.keys("<C-r>");
	await until("redone", async () => /eight\nline 9\nmine/.test(await t.buffer()));
	await t.keys("u:doautocmd FocusGained | checktime<CR>");
	await t.edit("line 5\n", "five\n");
	await until("reloaded", async () => /five/.test(await t.buffer()));
	await t.keys("uu");
	assert.match(await t.buffer(), /five/, "a buffer without unsaved changes too");
	await until("drawn", async () => (await t.drawn()) === "+3, +5, +8, -3 line 3, -5 line 5, -8 line 8");
	await t.keys("3G rr");
	await until("rejected", async () => /line 3/.test(await t.buffer()) && (await t.drawn()) === "+5, +8, -5 line 5, -8 line 8");
	await t.keys("u");
	await until("back, as the user's", async () => /three/.test(await t.buffer()) && (await t.modified()));
});

test("unsaved text where the agent edits: the buffer keeps it, with a warning", async () => {
	const t = await setup({ "a.txt": lines(1, 9) });
	await t.edit("line 3\n", "three\n");
	await t.open();
	await t.keys("7Gccmine<Esc>");
	await t.edit("line 7\n", "seven\n");
	await until("warned", async () => /keeps your text/.test(await t.said()));
	assert.match(await t.buffer(), /line 6\nmine\nline 8/);
	assert.match(t.get(), /line 6\nseven\nline 8/);
	await until("shown as a change with my edits", async () => (await t.drawn()) === "+3, +7, -3 line 3");
	assert.equal(await t.labels(), "1/2|2/2 with your edits, Undo leaves this text");
	await t.keys("7G rr");
	await until("kept", async () => /your text was kept/.test(await t.said()));
	assert.equal(t.get(), lines(1, 9).replace("line 3\n", "three\n").replace("line 7\n", "mine\n"));
});

const body = lines(1, 9);

/** The reload makes the buffer nonmodifiable again: the draft is still put back, merged with the new edit. */
async function keepsDraftAfterReload(files: Record<string, string>, config?: string) {
	const t = await setup(files, false, config);
	await t.edit("line 3\n", "three\n");
	await t.open();
	await t.lua("vim.bo.modifiable = true");
	await t.keys("7Gccmine<Esc>");
	await t.edit("line 8\n", "eight\n");
	await until("merged", async () => /eight/.test(await t.buffer()));
	assert.match(await t.buffer(), /three\nline 4[^]*line 6\nmine\neight\nline 9/);
	assert.equal(await t.modified(), true);
	assert.ok(!t.get().includes("mine"), "only the user saves");
	assert.equal(await t.lua("return vim.bo.modifiable"), true);
}

test("a draft is kept when a modeline makes the reloaded buffer nonmodifiable", async () => {
	await keepsDraftAfterReload({ "a.txt": `${body}# vim: noma\n` });
});

test("a draft is kept when an autocmd makes the reloaded buffer nonmodifiable", async () => {
	await keepsDraftAfterReload({ "a.txt": body }, "au BufReadPost * setlocal nomodifiable");
});

test("a clean nonmodifiable buffer reloads and stays nonmodifiable", async () => {
	const t = await setup({ "a.txt": `${body}# vim: noma\n` });
	await t.edit("line 3\n", "three\n");
	await t.open();
	await t.edit("line 8\n", "eight\n");
	await until("reloaded", async () => /eight/.test(await t.buffer()));
	assert.equal(await t.lua("return vim.bo.modifiable"), false);
	assert.equal(await t.modified(), false);
});

test("a draft in a buffer that is nonmodifiable before the reload is left alone, with a warning", async () => {
	const t = await setup({ "a.txt": body });
	await t.edit("line 3\n", "three\n");
	await t.open();
	await t.keys("7Gccmine<Esc>");
	await t.lua("vim.bo.modifiable = false");
	await t.edit("line 8\n", "eight\n");
	await until("warned", async () => /nonmodifiable/.test(await t.said()));
	assert.match(await t.buffer(), /line 6\nmine\nline 8\n?/);
	assert.ok(!/eight/.test(await t.buffer()));
	assert.equal(await t.modified(), true);
	assert.match(t.get(), /eight/);
});

test("the text that a reject restores is drawn before it is done", async () => {
	const t = await setup({ "a.txt": "base\nb\n" });
	await t.write("agent1\nb\n");
	t.put("mine\nand more\nb\n");
	await t.write("agent2\nb\n");
	await t.open();
	assert.equal(await t.drawn(), "+1, -1 and more, -1 mine");
	assert.equal(await t.labels(), "1/1 with your edits, Undo restores your text");
	assert.equal(await t.lua("return vim.fn.winsaveview().topfill"), 2, "in view above the first line");
	await t.keys(" rr");
	await until("restored", () => t.get() === "mine\nand more\nb\n");
	await until("in the buffer", async () => `${await t.buffer()}\n` === t.get());

	// The agent puts the baseline back, and then takes the line out: nothing to highlight, but still something to restore.
	await t.write("agent\nb\n");
	t.put("user\nb\n");
	await t.write("b\n");
	t.send({ t: "open" });
	await until("drawn", async () => (await t.drawn()) === "-1 user");
	await t.keys(" ra");
	await until("accepted", () => t.review.pending().length === 0);
	assert.equal(t.get(), "b\n");
});

test("a reject that leaves the text alone draws nothing as removed", async () => {
	const t = await setup({ "a.txt": "base\nb\n" });
	await t.write("agent\nb\n");
	t.put("mine\nb\n");
	await t.open();
	assert.equal(await t.drawn(), "+1");
	assert.equal(await t.labels(), "1/1 with your edits, Undo leaves this text");
	assert.equal(await t.lua("return vim.fn.winsaveview().topfill"), 0);
	await t.keys(" rr");
	await until("settled", () => t.review.pending().length === 0);
	assert.equal(t.get(), "mine\nb\n");
});

test("a new file with edits of the user shows what a reject leaves of it", async () => {
	const t = await setup({});
	await t.write("agent\n");
	t.put("mine\n");
	await t.open();
	assert.equal(await t.drawn(), "+1");
	assert.equal(await t.labels(), "1/1 new file with your edits, Undo leaves this text");
	await t.write("agent2\n");
	await until("your version is drawn", async () => (await t.drawn()) === "+1, -1 mine");
	assert.equal(await t.labels(), "1/1 new file with your edits, Undo restores your text");
	await t.keys(" rr");
	await until("restored", () => t.get() === "mine\n");

	await t.write("agent\n", "b.txt");
	t.put("", "b.txt");
	await t.write("agent2\n", "b.txt");
	await t.open("b.txt");
	assert.equal(await t.drawn(), "+1");
	assert.equal(await t.labels(), "1/1 new file with your edits, Undo restores your version, which has nothing here");
	await t.keys(" rr");
	await until("emptied, not deleted", () => t.get("b.txt") === "");
});

test("a file that changed since it was shown is refreshed, not acted on", async () => {
	const t = await setup({ "a.txt": lines(1, 9) });
	await t.edit("line 3\n", "three\n");
	await t.open();
	t.put(t.get().replace("line 9\n", "elsewhere\n"));
	await t.keys(" rr");
	await until("refused", async () => /nothing was done/.test(await t.said()));
	assert.match(t.get(), /three/);
	await until("refreshed", async () => /elsewhere/.test(await t.buffer()) && (await t.drawn()));
	// Typed and rejected in one go, before the change could be shown.
	await t.keys("Gox<Esc>gg]r rr");
	await until("refused again", async () => (await t.said()).match(/nothing was done/g)?.length === 2);
	assert.match(t.get(), /three/);
	await until("drawn", async () => (await t.drawn()) === "+3, -3 line 3");
	await t.keys(" rr");
	await until("now it works", () => t.get() === `${lines(1, 8)}elsewhere\nx\n`);
});

test("reconnects after pi reloads, and refuses while it is away", async () => {
	const t = await setup({ "a.txt": lines(1, 9) });
	await t.edit("line 3\n", "three\n");
	await t.open();
	t.stop();
	await until("noticed", async () => {
		await t.keys(" rr");
		return /not connected/.test(await t.said());
	});
	await t.listen();
	await until("works again", async () => {
		await t.keys(" rr");
		return t.get() === lines(1, 9);
	});
});

test("reads files as pi does: empty, no newline at the end, CRLF, BOM, wide characters", async () => {
	const files = { "a.txt": "a\n", "b.txt": "a\nb", "c.txt": "a\r\nb\r\n", "d.txt": "\uFEFFa\nb\n", "e.txt": "a\r\nb\n", "f.txt": "é漢\t\n\n", "g.txt": "a\n" };
	const t = await setup(files);
	await t.write("", "a.txt");
	for (const name of Object.keys(files).slice(1, -1)) await t.edit("a", "x", name).catch(() => t.edit("é", "x", name));
	await t.write("\n", "g.txt");
	await t.open();
	for (const [name, text] of Object.entries(files)) {
		await until(`${name} is shown`, async () => (await t.name()) === name && (await t.drawn()));
		assert.equal(await t.modified(), false);
		await t.keys(" rr");
		await until(`${name} is back`, () => t.get(name) === text);
	}
	await until("done", async () => /Nothing left/.test(await t.said()));
	assert.doesNotMatch(await t.said(), /can't be reviewed/);
});

test("a new file with unsaved changes is not deleted", async () => {
	const t = await setup({});
	await t.write("one\ntwo\n");
	await t.open();
	await t.keys("Gomine<Esc>");
	await until("shown", async () => (await t.drawn()) === "+1, +2, +3");
	await t.keys(" rR");
	await until("kept", async () => /your text was kept/.test(await t.said()));
	assert.equal(t.get(), "one\ntwo\nmine\n");
});

const START = "start\nkeep\nfinish\n";

/** A pane that reviews a.txt, with c.txt opened in it and changed by the user before its first review. */
async function drafted(keys: string, { open = "edit", text = START as string | null, screen = false } = {}) {
	const t = await setup({ "a.txt": lines(1, 5), ...(text !== null && { "c.txt": text }) }, screen);
	// Neovim compares times. This one differs from that of any later edit.
	if (text !== null) utimesSync(t.path("c.txt"), 1e9, 1e9);
	await t.edit("line 3\n", "three\n");
	await t.open();
	await t.keys(`:${open} ${t.path("c.txt")}<CR>`);
	await until("c.txt is open", async () => (await t.name()) === "c.txt");
	await t.keys(keys);
	await until("changed", t.modified);
	return {
		...t,
		hide: async () => {
			await t.keys(":buffer a.txt<CR>");
			await until("hidden", async () => (await t.name()) === "a.txt");
		},
		show: () => t.send({ t: "open", path: t.path("c.txt") }),
	};
}

test("a draft from before the first review of its file: the agent's edit elsewhere is merged in", async () => {
	for (const hidden of [true, false]) {
		const t = await drafted("ggA unsaved draft<Esc>");
		if (hidden) await t.hide();
		await t.edit("finish", "FINISH", "c.txt");
		t.show();
		await until("drawn", async () => (await t.name()) === "c.txt" && (await t.drawn()));
		assert.equal(await t.buffer(), "start unsaved draft\nkeep\nFINISH");
		assert.equal(await t.modified(), true);
		assert.equal(t.get("c.txt"), "start\nkeep\nFINISH\n", "only the user saves");
		assert.equal(await t.drawn(), "+3, -3 finish");
		assert.doesNotMatch(await t.said(), /keeps your text/);
		await t.keys("u");
		await until("only the draft is undone", async () => (await t.buffer()) === "start\nkeep\nFINISH");
		await t.keys("<C-r>:w<CR>");
		await until("saved", () => t.get("c.txt") === "start unsaved draft\nkeep\nFINISH\n");
	}
});

test("a draft from before the first review of its file: it stays where the agent edited too, with a warning", async () => {
	for (const hidden of [true, false]) {
		const t = await drafted("GA mine<Esc>");
		if (hidden) await t.hide();
		await t.edit("finish", "FINISH", "c.txt");
		t.show();
		await until("warned", async () => /keeps your text/.test(await t.said()));
		await until("drawn", async () => (await t.name()) === "c.txt" && (await t.drawn()));
		assert.equal(await t.buffer(), "start\nkeep\nfinish mine");
		assert.equal(await t.modified(), true);
		assert.equal(t.get("c.txt"), "start\nkeep\nFINISH\n");
	}
});

test("Neovim does not ask about a changed file when the review opens it; keeping the buffer when it asked before is safe", async () => {
	for (const before of [false, true]) {
		const t = await drafted("ggA unsaved draft<Esc>", { screen: true });
		await t.hide();
		await t.edit("finish", "FINISH", "c.txt");
		if (before) {
			await t.keys(":buffer c.txt<CR>");
			await until("asked", t.asks);
			await t.keys("O");
			await until("answered", async () => !(await t.asks()));
			t.show();
		} else {
			// A question would be in the way of all that follows.
			await t.keys("]r");
		}
		await until("drawn", async () => (await t.name()) === "c.txt" && (await t.drawn()) === "+3, -3 finish");
		assert.equal(await t.buffer(), "start unsaved draft\nkeep\nFINISH");
		assert.equal(await t.modified(), true);
		assert.equal(t.get("c.txt"), "start\nkeep\nFINISH\n");
	}
});

test("changing line endings on first attachment cannot erase a draft", async () => {
	for (const [from, to] of [["\n", "\r\n"], ["\r\n", "\n"]]) {
		const t = await drafted("ggA draft<Esc>", { text: START.replaceAll("\n", from) });
		const disk = "start\nkeep\nFINISH\n".replaceAll("\n", to);
		await t.write(disk, "c.txt");
		t.show();
		await until("reviewed", async () => (await t.drawn()) || (await t.lua("return vim.v.errmsg")));
		assert.equal(await t.lua("return vim.v.errmsg"), "");
		assert.equal(await t.buffer(), "start draft\nkeep\nFINISH");
		assert.equal(await t.modified(), true);
		assert.equal(t.get("c.txt"), disk);
	}
});

test("a draft in a file opened through a link is kept too", async () => {
	for (const hidden of [true, false]) {
		const t = await setup({ "a.txt": lines(1, 5), "c.txt": START });
		symlinkSync(t.path("c.txt"), t.path("link.txt"));
		await t.edit("line 3\n", "three\n");
		await t.open();
		await t.keys(`:edit ${t.path("link.txt")}<CR>ggA draft<Esc>`);
		await until("changed", t.modified);
		if (hidden) await t.keys(":buffer a.txt<CR>");
		await t.edit("finish", "FINISH", "c.txt");
		t.send({ t: "open", path: t.path("c.txt") });
		await until("drawn", async () => (await t.drawn()) === "+3, -3 finish" && /draft/.test(await t.buffer()));
		assert.equal(await t.buffer(), "start draft\nkeep\nFINISH");
		assert.equal(await t.modified(), true);
		assert.equal(t.get("c.txt"), "start\nkeep\nFINISH\n");
	}
});

test("a draft from before the first review of its file survives a reconnect", async () => {
	const t = await drafted("ggA unsaved draft<Esc>");
	await t.hide();
	t.stop();
	await t.edit("finish", "FINISH", "c.txt");
	await t.listen();
	await until("connected again", async () => {
		t.show();
		return (await t.name()) === "c.txt" && (await t.drawn()) === "+3, -3 finish";
	});
	assert.equal(await t.buffer(), "start unsaved draft\nkeep\nFINISH");
	assert.equal(await t.modified(), true);
	assert.equal(t.get("c.txt"), "start\nkeep\nFINISH\n");
});

test("a draft for a file that did not exist is kept when the agent creates it", async () => {
	const t = await drafted("imine<Esc>", { text: null });
	await t.hide();
	await t.write("theirs\n", "c.txt");
	t.show();
	await until("warned", async () => /keeps your text/.test(await t.said()));
	assert.equal(await t.buffer(), "mine");
	assert.equal(await t.modified(), true);
	assert.equal(t.get("c.txt"), "theirs\n");
});

test("only what is really in the file counts as the baseline of a draft", async () => {
	// Each leaves " draft" unsaved on the first line, and the file as `disk`.
	const cases: [string, string, string][] = [
		["another file is written", "ggA draft<Esc>:silent write! %:p:h/copy.txt<CR>", START],
		["the read event is repeated", "ggA draft<Esc>:doautocmd BufReadPost<CR>", START],
		["the write event is repeated", "ggA draft<Esc>:doautocmd BufWritePost<CR>", START],
		["marked as unmodified for a while", "ggA draft<Esc>:set nomodified<CR>:sleep 50m<CR>jA!<Esc>", START],
		["saved before", "jA!<Esc>:silent write<CR>ggA draft<Esc>", "start\nkeep!\nfinish\n"],
		["saved before, without events", "jA!<Esc>:silent noautocmd write<CR>:sleep 50m<CR>ggA draft<Esc>", "start\nkeep!\nfinish\n"],
	];
	for (const [what, keys, disk] of cases) {
		const t = await drafted(keys);
		await until(`${what}: typed`, async () => (await t.buffer()).startsWith("start draft\n") && (await t.modified()));
		await until(`${what}: on disk`, () => t.get("c.txt") === disk);
		const mine = await t.buffer();
		await t.hide();
		await t.edit("finish", "FINISH", "c.txt");
		t.show();
		await until(`${what}: drawn`, async () => (await t.name()) === "c.txt" && /\+3/.test(await t.drawn()));
		assert.equal(await t.buffer(), mine.replace("finish", "FINISH"), what);
		assert.equal(await t.modified(), true, what);
		assert.equal(t.get("c.txt"), disk.replace("finish", "FINISH"), what);
	}
});

test("writing a copy of a file under review does not make its draft the baseline", async () => {
	const t = await setup({ "a.txt": START });
	await t.edit("finish", "FINISH");
	await t.open();
	await t.keys("ggA draft<Esc>:silent write! %:p:h/copy.txt<CR>");
	await until("copied", () => existsSync(t.path("copy.txt")));
	await t.edit("keep", "KEEP");
	await until("merged", async () => /KEEP/.test(await t.buffer()));
	assert.equal(await t.buffer(), "start draft\nKEEP\nFINISH");
	assert.equal(await t.modified(), true);
	assert.equal(t.get(), "start\nKEEP\nFINISH\n");
});

test("a draft whose baseline is unknown is left alone, with a way out", async () => {
	const t = await drafted("ggA draft<Esc>", { open: "noautocmd edit" });
	await t.hide();
	await t.edit("finish", "FINISH", "c.txt");
	const untouched = async () => {
		assert.equal(await t.buffer(), "start draft\nkeep\nfinish");
		assert.equal(await t.modified(), true);
		assert.equal(await t.drawn(), "");
		assert.equal(t.get("c.txt"), "start\nkeep\nFINISH\n");
	};
	const explained = async (times: number) => (await t.said()).match(/Nothing was changed[^|]*:w [^|]*:e!/g)?.length === times;
	t.show();
	await until("explained", () => explained(1));
	assert.equal(await t.name(), "c.txt");
	await untouched();
	await t.keys(" rR");
	await until("explained again", () => explained(2));
	await untouched();
	// The other file is still within reach.
	await t.keys("]r");
	await until("next file", async () => (await t.name()) === "a.txt" && (await t.drawn()));
	await t.keys("]r");
	await until("explained once more", () => explained(3));
	await untouched();
	await t.keys(":silent write %:p:h/copy.txt<CR>:e!<CR>");
	await until("loaded", async () => !(await t.modified()));
	assert.equal(t.get("copy.txt"), "start draft\nkeep\nfinish\n");
	t.show();
	await until("reviewed", async () => (await t.drawn()) === "+3, -3 finish");
	assert.equal(await t.modified(), false);
});

test("a clean buffer from before the first review of its file just shows the agent's edit", async () => {
	const t = await drafted("ggA x<Esc>u:set modified<CR>");
	await t.keys(":set nomodified<CR>");
	await t.hide();
	await t.edit("finish", "FINISH", "c.txt");
	t.show();
	await until("drawn", async () => (await t.name()) === "c.txt" && (await t.drawn()) === "+3, -3 finish");
	assert.equal(await t.buffer(), "start\nkeep\nFINISH");
	assert.equal(await t.modified(), false);
	assert.doesNotMatch(await t.said(), /unsaved/);
});

test("quits when asked, but not with unsaved changes", async () => {
	const t = await setup({ "a.txt": lines(1, 9) });
	await t.edit("line 3\n", "three\n");
	await t.open();
	await t.keys("Gox<Esc>");
	t.send({ t: "close" });
	await until("refused", () => t.messages.some((it) => it.t === "dirty"));
	assert.ok(!t.exited());
	await t.keys("u");
	t.send({ t: "close" });
	await until("quit", t.exited);
});

const three = async (config?: string) => {
	const t = await setup({ "a.txt": lines(1, 30), "b.txt": lines(1, 5) }, false, config);
	await t.edit("line 3\n", "three\n");
	await t.edit("line 20\n", "twenty\n");
	await t.edit("line 5\n", "five\n", "b.txt");
	return t;
};
const ACTIONS = "Space ra keep · Space rr undo · Space r? help";

test("a line above the text shows the progress over all files, and the main keys", async () => {
	const t = await three();
	const shows = (what: string, bar: string) => until(`${what}: ${bar}`, async () => (await t.bar()) === ` ${bar}`);
	await t.open();
	await shows("opened", `Change 1/3 · file 1/2 · ${ACTIONS}`);
	await t.keys("]r");
	await shows("next", `Change 2/3 · file 1/2 · ${ACTIONS}`);
	await t.keys("gg");
	await shows("beside a change", "3 pending · file 1/2 · ]r next · Space r? help");
	await t.keys("]r]r]r");
	await shows("next file", `Change 3/3 · file 2/2 · ${ACTIONS}`);
	await t.edit("line 1\n", "one\n", "b.txt");
	await shows("the agent goes on", `Change 4/4 · file 2/2 · ${ACTIONS}`);
	await t.keys(" rA");
	await shows("a file is settled", `Change 1/2 · file 1/1 · ${ACTIONS}`);
	await t.keys(" rr");
	await shows("a change is settled", `Change 1/1 · file 1/1 · ${ACTIONS}`);
	await t.keys(" ra");
	await shows("done", "Nothing pending · Space rq chat · Space r? help");
	await until("said", async () => (await t.said()) === "Nothing left to review. Space rq goes back to the chat.");
	await t.edit("line 9\n", "nine\n");
	await until("pending again", async () => /^ 1 pending|^ Change 1\/1/.test(await t.bar()));

	// A window with no room for it.
	await t.keys(":split<CR>:resize 1<CR>");
	await until("one line", async () => (await t.lua("return vim.fn.winheight(0)")) === 1);
	await t.keys("G:close<CR>");
	assert.equal(await t.lua("return vim.v.errmsg"), "");

	// Only where a file is reviewed.
	await t.keys(":split | enew<CR>");
	await until("another buffer", async () => (await t.name()) === "" && (await t.bar()) === "");
	await t.keys(":quit<CR>");
	await until("still there", async () => /1/.test(await t.bar()));
	assert.equal(await t.lua("return vim.go.winbar"), "");
	assert.equal(await t.lua("return vim.o.statusline == vim.api.nvim_get_option_info2('statusline', {}).default"), true);
});

test("the line above the text gets shorter in a narrow window, and covers nothing", async () => {
	const t = await three();
	await t.open();
	for (const [columns, bar] of [
		[80, `Change 1/3 · file 1/2 · ${ACTIONS}`],
		[60, "Change 1/3 · file 1/2 · Space r? help"],
		[34, "Change 1/3 · Space r? help"],
		[24, "1/3 · Space r? help"],
		[16, "1/3 · Space r?"],
		[12, "Space r?"],
	] as const) {
		await t.size(columns, 12);
		await until(`${columns}: ${bar}`, async () => (await t.bar()) === ` ${bar}`);
		t.send({ t: "open" });
		await until("opened again", async () => {
			const rows = await t.rows();
			return rows[0] === ` ${bar}` && rows.some((it) => it.startsWith("line 3")) && rows.some((it) => it.startsWith("three"));
		});
	}
});

test("a removed first line stays in view below the line above the text", async () => {
	const t = await setup({ "a.txt": lines(1, 30) });
	await t.edit("line 1\nline 2\n", "one\n");
	await t.size(60, 12);
	await t.open();
	await until("in view", async () => (await t.rows()).slice(1, 4).map((it) => it.slice(0, 6)).join() === "line 1,line 2,one  1");
});

test("the keys are shown as they are mapped", async () => {
	for (const [config, key] of [
		["let g:unused = 1", "\\ra"],
		["let mapleader = ''", "\\ra"],
		["let mapleader = ','", ",ra"],
		["let mapleader = '%'", "%ra"],
		["let mapleader = '<'", "<ra"],
		["let mapleader = '|'", "|ra"],
		['let mapleader = "\\<C-g>"', "<C-G>ra"],
		['let mapleader = "\\<F5>"', "<F5>ra"],
	]) {
		const t = await setup({ "a.txt": lines(1, 5) }, false, config);
		await t.edit("line 3\n", "three\n");
		await t.open();
		await until(`${config}: ${key}`, async () => (await t.bar()).includes(` · ${key} keep · `));
		const help = key.replace(/ra$/, "r?").replace(/^<(?=r)/, "<lt>");
		await t.keys(help);
		await until(`${config}: help`, t.float);
		assert.ok((await t.help()).includes(` ${key} `));
	}
});

test("a winbar of the user's own stays, and the hint is in the text instead", async () => {
	for (const late of [false, true]) {
		const t = await three(`let mapleader=' ' | ${late ? "" : "set winbar=MINE%m"}`);
		if (late) await t.open();
		if (late) await t.lua("vim.o.winbar = 'MINE%m'");
		if (late) await t.keys("]r[r");
		t.send({ t: "open" });
		const hint = `-3 Change 1/3 · file 1/2 · ${ACTIONS}`;
		await until("hint", async () => (await t.drawn()).includes(hint));
		assert.equal(await t.lua("return vim.wo.winbar"), "MINE%m");
		assert.match(await t.drawn(), /Change 2\/3 · file 1\/2/);
		await t.size(24, 12);
		await until("narrow", async () => (await t.drawn()).includes("-3 1/3 · Space r? help"));
		await until("in view", async () => {
			const rows = await t.rows();
			const at = rows.findIndex((it) => it.startsWith("three"));
			if (at < 2) t.send({ t: "open" });
			return at > 1 && rows[at - 1].trim() === "1/3 · Space r? help";
		});
		await t.size(100, 12);
		await t.keys(" ra");
		await until("counts on", async () => (await t.drawn()).includes(`-20 Change 1/2 · file 1/2 · ${ACTIONS}`));
		await t.keys(" ra");
		await until("next file", async () => (await t.name()) === "b.txt" && (await t.drawn()).includes("Change 1/1 · file 1/1"));
		await t.keys(" ra");
		await until("done", async () => /Nothing left to review\. Space rq/.test(await t.said()));
		assert.equal(await t.lua("return vim.wo.winbar"), "MINE%m");
		await t.lua("vim.o.winbar = ''");
	}
});

test("help lists every key of the review, and tells Undo from u", async () => {
	const t = await three();
	await t.open();
	await t.keys(" r?");
	await until("help", t.float);
	const text = await t.help();
	const mapped = await t.lua(`local out = {}
		for _, it in ipairs(vim.api.nvim_get_keymap("n")) do
			if it.lhs:match("^ r") or it.lhs == "]r" or it.lhs == "[r" then out[#out + 1] = { it.lhs, it.desc } end
		end
		return out`);
	assert.equal(mapped.length, 10);
	for (const [lhs, desc] of mapped) assert.match(text, new RegExp(`^ ${lhs.replace(/^ /, "Space ").replace(/[[\]?]/g, "\\$&")} +${desc}$`, "m"));
	assert.match(text, /^ u +.*your own typing/m);
	assert.match(text, /^ Undo +puts back .*your text/m);

	// The keys that decide only close it: it was in front of the code.
	for (const key of ["q", "<Esc>", " r?", " ra", " rr", " rA", " rR", " rc"]) {
		if (!(await t.float())) await t.keys(" r?");
		await until("open", t.float);
		await t.keys(key);
		await until(`${key} closes it`, async () => !(await t.float()));
	}
	await new Promise((done) => setTimeout(done, 100));
	assert.equal(t.review.pending().reduce((sum, it) => sum + it.changes, 0), 3);
	assert.equal(await t.said(), "");
	// The others work from there.
	await t.keys(" r?");
	await until("open", t.float);
	await t.keys("]r");
	await until("moved", async () => !(await t.float()) && (await t.line()) === "twenty");
	await t.keys(" r?");
	await until("open", t.float);
	await t.keys(" rq");
	await until("back to the chat", () => t.messages.some((it) => it.t === "hide"));
	assert.equal(await t.float(), false);

	// pi opens a file while help is in front: not inside it.
	await t.keys(" r?");
	await until("open", t.float);
	t.send({ t: "open", path: t.path("b.txt") });
	await until("the file", async () => (await t.name()) === "b.txt" && (await t.line()) === "five");
	assert.equal(await t.lua("return #vim.api.nvim_list_wins()"), 1);
});

test("help fits in a small window, also when that gets smaller", async () => {
	const t = await three();
	await t.open();
	await t.keys(" r?");
	await until("help", t.float);
	for (const [columns, rows] of [[80, 24], [40, 20], [24, 14], [12, 6]]) {
		await t.size(columns, rows);
		await until(`${columns}x${rows}`, async () => {
			if (!(await t.float())) return false;
			const [width, height, row, col] = await t.lua("local c = vim.api.nvim_win_get_config(0); return { c.width, c.height, c.row, c.col }");
			return width > 0 && height > 0 && row >= 0 && col >= 0 && col + width + 2 <= columns && row + height + 2 <= rows - 1;
		});
		assert.match((await t.rows()).join("\n"), /Space\u00a0ra/);
	}
	// All of it can be reached.
	await t.keys("G");
	assert.equal(await t.lua("return vim.fn.line('.') == vim.fn.line('$')"), true);
});

test("says which files have unsaved text: hidden, through a link, new, or only marked as unmodified", async () => {
	const t = await drafted("ggA draft<Esc>");
	assert.equal(await t.check("c.txt"), true);
	assert.equal(await t.check("a.txt"), false);
	await t.hide();
	assert.equal(await t.check("c.txt"), true);
	assert.equal(await t.check(), true);
	await t.keys(":buffer c.txt<CR>:silent write<CR>");
	await until("saved", () => t.get("c.txt").includes("draft"));
	await until("clean", async () => !(await t.check()));
	assert.equal(await t.check("c.txt"), false);

	symlinkSync(t.path("c.txt"), t.path("link.txt"));
	await t.keys(`:bwipeout<CR>:edit ${t.path("link.txt")}<CR>ggA!<Esc>`);
	await until("through a link", async () => (await t.name()) === "link.txt" && (await t.modified()));
	assert.equal(await t.check("c.txt"), true);
	await t.keys("u");
	await until("undone", async () => !(await t.check()));

	await t.write("new\n", "d.txt");
	t.send({ t: "open", path: t.path("d.txt") });
	await until("the new file", async () => (await t.name()) === "d.txt" && (await t.drawn()) === "+1");
	assert.equal(await t.check("d.txt"), false);
	await t.keys("Gomine<Esc>:set nomodified<CR>");
	await until("typed", async () => (await t.buffer()) === "new\nmine" && !(await t.modified()));
	assert.equal(await t.check("d.txt"), true, "it is not in the file, whatever the flag says");
});

test("what Undo does can be read on the screen, also beside long lines and in a narrow window", async () => {
	const long = "x".repeat(150);
	const seen = async (t: any, text: string) => {
		for (const [columns, wrap] of [[100, false], [59, true], [34, false], [24, true]] as const) {
			await t.size(columns, 14);
			await t.lua(`vim.wo.wrap = ${wrap}`);
			await until(`${text} at ${columns}`, async () => (await t.rows()).join("\n").includes(text));
		}
	};
	const t = await setup({ "b.txt": "base\n", "c.txt": "base\n" });
	await t.write(`${long}\n`);
	await t.open();
	await seen(t, "deletes file");
	await t.keys(" ra");
	await until("kept", () => t.review.pending().length === 0);

	await t.write("agent\n", "b.txt");
	t.put(`${long}\n`, "b.txt");
	await t.open("b.txt");
	await seen(t, "leaves text");
	await t.write(`${long}2\n`, "b.txt");
	await seen(t, "restores yours");
	await t.keys(" ra");
	await until("kept", () => t.review.pending().length === 0);

	// Going back to what was there before the agent is what anyone expects, so nothing is said.
	await t.write(`${long}\n`, "c.txt");
	await t.open("c.txt");
	await t.size(100, 14);
	await until("plain", async () => (await t.bar()).includes("Space rr undo · Space r? help"));
});

test("in a reviewed file the keys are those of the review, also if the config maps them later", async () => {
	const t = await setup({ "a.txt": lines(1, 5), "b.txt": lines(1, 5) });
	await t.lua(`vim.keymap.set("n", " ra", function() _G.other = "global" end)
		vim.api.nvim_create_autocmd("LspAttach", { callback = function(ev) vim.keymap.set("n", " rr", function() _G.other = "lsp" end, { buffer = ev.buf }) end })`);
	await t.edit("line 3\n", "three\n");
	await t.edit("line 1\n", "one\n");
	await t.open();
	await t.lua(`vim.api.nvim_exec_autocmds("LspAttach", { buffer = 0, data = { client_id = 1 } })`);
	await t.keys(" ra");
	await until("kept", () => t.review.pending()[0]?.changes === 1);
	await t.keys(" rr");
	await until("undone", () => t.review.pending().length === 0);
	assert.equal(await t.lua("return _G.other or ''"), "");
	// Other files keep the user's.
	await t.keys(`:edit ${t.path("b.txt")}<CR>`);
	await until("another file", async () => (await t.name()) === "b.txt");
	await t.keys(" ra");
	await until("the user's", async () => (await t.lua("return _G.other or ''")) === "global");
});

test("the keys stay those of the review when the agent's edit makes the file load again", async () => {
	for (const event of ["FileType", "BufReadPost", "BufEnter"]) {
		const t = await setup({ "a.lua": lines(1, 5), "b.txt": lines(1, 5) }, false, `let mapleader=' ' | filetype on | autocmd ${event} *.lua,lua nnoremap <buffer> <leader>ra :let g:other=1<lt>CR>`);
		await t.edit("line 3\n", "three\n", "a.lua");
		await t.open("a.lua");
		await t.edit("line 1\n", "one\n", "a.lua");
		await until("loaded again", async () => (await t.drawn()) === "+1, +3, -1 line 1, -3 line 3");
		await t.keys(`:edit ${t.path("b.txt")}<CR>`);
		await until("away", async () => (await t.name()) === "b.txt");
		await t.open("a.lua");
		await t.keys(" ra");
		await until(`${event}: kept`, () => t.review.pending()[0]?.changes === 1);
		assert.equal(await t.lua("return vim.g.other or 0"), 0);
	}
});

test("the total stays the same from file to file when one change is undone by hand", async () => {
	const t = await setup({ "a.txt": START, "b.txt": lines(1, 5) });
	await t.edit("start", "START");
	await t.edit("finish", "FINISH");
	await t.edit("line 2\n", "two\n", "b.txt");
	await t.open();
	await t.keys("3Gccfinish<Esc>gg");
	await until("one less", async () => (await t.bar()).includes("Change 1/2 "));
	await t.keys("]r");
	await until("the other file", async () => (await t.name()) === "b.txt" && (await t.bar()).includes("Change 2/2 "));
	// Settled from pi while it is hidden, and then changed again.
	await t.review.settleAll("accept", new Map([[t.path("a.txt"), t.review.files.get(t.path("a.txt"))!]]));
	await until("only the other", async () => (await t.bar()).includes("Change 1/1 "));
	await t.edit("keep", "KEEP");
	await until("both", async () => /Change \d\/2 /.test(await t.bar()));
});

test("after :saveas the buffer is another file: its draft is not written to the old one", async () => {
	const t = await setup({ "a.txt": START });
	await t.edit("finish", "FINISH");
	await t.open();
	await t.keys(`:saveas ${t.path("b.txt")}<CR>`);
	await until("saved", () => existsSync(t.path("b.txt")));
	await t.keys("ggA for-b<Esc>");
	await until("typed", t.modified);
	await t.keys(" rR");
	await until("refused", async () => /No pending change in this file/.test(await t.said()));
	assert.equal(await t.buffer(), "start for-b\nkeep\nFINISH");
	assert.equal(await t.modified(), true);
	assert.equal(t.get(), "start\nkeep\nFINISH\n");
	assert.equal(t.review.pending().length, 1);
	// The old file can still be reviewed.
	await t.keys(":w<CR>]r");
	await until("a.txt", async () => (await t.name()) === "a.txt" && (await t.drawn()) === "+3, -3 finish");
});

test("text that is only marked as unmodified keeps the pane open too", async () => {
	const t = await setup({ "a.txt": START });
	await t.edit("finish", "FINISH");
	await t.open();
	await t.keys("ggA draft<Esc>:set nomodified<CR>");
	await until("typed", async () => (await t.buffer()).startsWith("start draft") && !(await t.modified()));
	assert.equal(await t.check(), true);
	t.send({ t: "close" });
	await until("it stays", () => t.messages.some((it) => it.t === "dirty"));
	assert.equal(t.exited(), false);
});

test("goes to unsaved text when nothing is pending", async () => {
	const t = await drafted("ggA draft<Esc>");
	await t.hide();
	await until("drawn", t.drawn);
	await t.keys(" rA");
	await until("nothing pending", () => t.review.pending().length === 0);
	await until("settled in the pane", async () => (await t.bar()).includes("Nothing pending"));
	await t.keys(" r?");
	await until("help", t.float);
	t.send({ t: "open", draft: true });
	await until("shown", async () => (await t.name()) === "c.txt");
	assert.equal(await t.buffer(), "start draft\nkeep\nfinish");
	assert.equal(await t.modified(), true);
	assert.equal(t.get("c.txt"), START);
});

test("a change that is undone by hand but not saved: says so, and saving or undoing settles it", async () => {
	const t = await setup({ "a.txt": START, "b.txt": lines(1, 5) });
	await t.edit("finish", "FINISH");
	await t.edit("line 2\n", "two\n", "b.txt");
	await t.open();
	const told = async (times: number) => (await t.said()).match(/Reverted in buffer; save to resolve on disk/g)?.length === times;
	const reverted = () => t.drafts()?.[0]?.reverted === true;
	const files = () => t.review.pending().map((it) => it.path);
	await t.keys("3Gccfinish<Esc>");
	await until("told", () => told(1));
	await until("pi knows", reverted);
	await until("explained in the bar", async () => (await t.bar()).includes("save to resolve on disk"));
	assert.deepEqual(t.drafts(), [{ path: t.path("a.txt"), reverted: true }]);
	assert.equal(await t.drawn(), "");
	for (const [i, keys] of [" ra", " rR"].entries()) {
		await t.keys(keys);
		await until("told instead of acting", () => told(2 + i));
	}
	assert.doesNotMatch(await t.said(), /No pending change/);
	assert.equal(t.get(), "start\nkeep\nFINISH\n", "nothing is saved");
	assert.deepEqual(files(), [t.path("a.txt"), t.path("b.txt")], "or approved");

	await t.keys("u");
	await until("the change is back", async () => (await t.drawn()) === "+3, -3 finish");
	await until("pi knows that too", () => !reverted());

	// Hidden, and back by way of the other file.
	await t.keys("<C-r>");
	await until("reverted again", reverted);
	await t.keys("]r");
	await until("the other file", async () => (await t.name()) === "b.txt" && (await t.drawn()) === "+2, -2 line 2");
	assert.equal(reverted(), true, "also while it is hidden");
	const before = (await t.said()).length;
	await t.keys("]r");
	await until("said on arrival", async () => (await t.name()) === "a.txt" && /Reverted in buffer/.test((await t.said()).slice(before)));
	await t.keys(":write<CR>");
	await until("resolved", () => files().join() === t.path("b.txt"));
	await until("nothing unsaved", () => !t.drafts()?.length);
	assert.equal(t.get(), START);
	assert.equal(await t.modified(), false);
});

test("what pi is told about a reverted change stays right: another edit while hidden, a reconnect, and dropping the text", async () => {
	const t = await setup({ "a.txt": START, "b.txt": lines(1, 5) });
	await t.edit("finish", "FINISH");
	await t.edit("line 2\n", "two\n", "b.txt");
	await t.open();
	const reverted = () => t.drafts()?.[0]?.reverted === true;
	await t.keys("3Gccfinish<Esc>");
	await until("reverted", reverted);
	await t.keys("]r");
	await until("hidden", async () => (await t.name()) === "b.txt");

	t.messages.length = 0;
	t.stop();
	await t.listen();
	await until("told again", reverted);

	await t.edit("start", "START");
	await until("not all of it is reverted any more", () => t.drafts()?.length === 1 && !reverted());
	await t.keys(`:bwipeout! ${t.path("a.txt")}<CR>`);
	await until("dropped", () => !t.drafts()?.length);
	assert.equal(t.get(), "START\nkeep\nFINISH\n");
});

test("merge: both sides, and mine where they overlap", async () => {
	const t = await setup({});
	const merge = (...texts: string[]) =>
		t.lua(`local M = dofile(vim.env.PNUT_REVIEW_LUA); local text, conflict = M.merge(${texts.map((it) => JSON.stringify(it)).join(", ")}); return { text, conflict }`);
	assert.deepEqual(await merge("", "y\n\n", ""), ["y\n\n", false]);
	assert.deepEqual(await merge("", "", "\n"), ["\n", false]);
	assert.deepEqual(await merge("a\nb\nc\n", "a\nb\nc\nd\n", "x\na\nb\nc\n"), ["x\na\nb\nc\nd\n", false]);
	assert.deepEqual(await merge("a\nb\nc\n", "a\nB\nc\n", "a\nbb\nc\nd\n"), ["a\nB\nc\nd\n", true]);
	assert.deepEqual(await merge("a\nb\n", "a\n", "a\nb\nc\n"), ["a\nc\n", false]);
	assert.deepEqual(await merge("a\n", "a\nx", "a\nx"), ["a\nx", false]);
	assert.deepEqual(await merge("x\n\n", "x\n", "x\n\nA\n"), ["x\nA\n", false]);
	assert.deepEqual(await merge("a\nb\n", "a\nb\nc\n", "a\nb"), ["a\nb\nc\n", false]);
	assert.deepEqual(await merge("", "mine\n", "theirs\n"), ["mine\n", true]);
});
