import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { find } from "../src/rex.ts";
import { Review } from "../src/review.ts";
import { PaneServer } from "../src/server.ts";
import { trackedTools } from "../src/tools.ts";
import { temp, until } from "./helpers.ts";

const run = promisify(execFile);
const nvim = find("nvim")!;
const LUA = fileURLToPath(new URL("../nvim/review.lua", import.meta.url));
const cleanup: (() => void)[] = [];
after(() => cleanup.forEach((it) => it()));

const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\n`).join("");

/** The real pane, without a screen, connected to a real review. */
async function setup(files: Record<string, string>) {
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
	const child = spawn(nvim, ["--clean", "--headless", "--listen", address, "--cmd", "let mapleader=' '", "-c", "lua dofile(vim.env.PNUT_REVIEW_LUA)"], {
		env: { ...process.env, PNUT_REVIEW_LUA: LUA, PNUT_REVIEW_SOCKET: join(root, "s"), XDG_STATE_HOME: root },
		stdio: "ignore",
	});
	let exited = false;
	child.on("exit", () => (exited = true));
	cleanup.push(() => (child.kill("SIGKILL"), server.stop()));
	const lua = async (code: string) => {
		const { stdout, stderr } = await run(nvim, ["--server", address, "--remote-expr", `luaeval('vim.json.encode({(function() ${code.replaceAll("'", "''")} end)()})')`], { timeout: 5000 });
		return JSON.parse((stdout || stderr).trim())[0];
	};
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
		exited: () => exited,
		/** Neovim moves the file away for a moment while it saves. */
		get: (name?: string) => {
			for (let i = 0; i < 100 && !existsSync(path(name)); i++) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
			return readFileSync(path(name), "utf8");
		},
		put: (text: string, name?: string) => writeFileSync(path(name), text),
		edit: (oldText: string, newText: string, name = "a.txt") => edit.execute("1", { path: name, edits: [{ oldText, newText }] }, undefined, undefined, ctx),
		write: (content: string, name = "a.txt") => write.execute("1", { path: name, content }, undefined, undefined, ctx),
		keys: (keys: string) => run(nvim, ["--server", address, "--remote-send", keys]),
		buffer: () => lua("return table.concat(vim.api.nvim_buf_get_lines(0, 0, -1, false), '\\n')"),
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
	assert.equal(await t.labels(), "1/2|2/2 with your edits, reject keeps this text");
	await t.keys("7G rr");
	await until("kept", async () => /your text was kept/.test(await t.said()));
	assert.equal(t.get(), lines(1, 9).replace("line 3\n", "three\n").replace("line 7\n", "mine\n"));
});

test("the text that a reject restores is drawn before it is done", async () => {
	const t = await setup({ "a.txt": "base\nb\n" });
	await t.write("agent1\nb\n");
	t.put("mine\nand more\nb\n");
	await t.write("agent2\nb\n");
	await t.open();
	assert.equal(await t.drawn(), "+1, -1 and more, -1 mine");
	assert.equal(await t.labels(), "1/1 with your edits, reject restores your text");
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
	assert.equal(await t.labels(), "1/1 with your edits, reject keeps this text");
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
	assert.equal(await t.labels(), "1/1 new file with your edits, reject keeps this text");
	await t.write("agent2\n");
	await until("your version is drawn", async () => (await t.drawn()) === "+1, -1 mine");
	assert.equal(await t.labels(), "1/1 new file with your edits, reject restores your text");
	await t.keys(" rr");
	await until("restored", () => t.get() === "mine\n");

	await t.write("agent\n", "b.txt");
	t.put("", "b.txt");
	await t.write("agent2\n", "b.txt");
	await t.open("b.txt");
	assert.equal(await t.drawn(), "+1");
	assert.equal(await t.labels(), "1/1 new file with your edits, reject restores your version, which has nothing here");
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

test("merge: both sides, and mine where they overlap", async () => {
	const t = await setup({});
	const merge = (...texts: string[]) =>
		t.lua(`local M = dofile(vim.env.PNUT_REVIEW_LUA); local text, conflict = M.merge(${texts.map((it) => JSON.stringify(it)).join(", ")}); return { text, conflict }`);
	assert.deepEqual(await merge("a\nb\nc\n", "a\nb\nc\nd\n", "x\na\nb\nc\n"), ["x\na\nb\nc\nd\n", false]);
	assert.deepEqual(await merge("a\nb\nc\n", "a\nB\nc\n", "a\nbb\nc\nd\n"), ["a\nB\nc\nd\n", true]);
	assert.deepEqual(await merge("a\nb\n", "a\n", "a\nb\nc\n"), ["a\nc\n", false]);
	assert.deepEqual(await merge("a\n", "a\nx", "a\nx"), ["a\nx", false]);
	assert.deepEqual(await merge("x\n\n", "x\n", "x\n\nA\n"), ["x\nA\n", false]);
	assert.deepEqual(await merge("a\nb\n", "a\nb\nc\n", "a\nb"), ["a\nb\nc\n", false]);
	assert.deepEqual(await merge("", "mine\n", "theirs\n"), ["mine\n", true]);
});
