import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sha } from "../src/review.ts";
import { temp, until } from "./helpers.ts";

process.env.PI_CODING_AGENT_DIR = temp();
const { fauxAssistantMessage, fauxProvider, fauxToolCall } = await import("@earendil-works/pi-ai");
const { visibleWidth } = await import("@earendil-works/pi-tui");
const pi = await import("@earendil-works/pi-coding-agent");
const { default: extension, panes } = await import("../src/index.ts");

const opened: string[][] = [];
Object.assign(panes, {
	unavailable: () => undefined,
	open: async (command: string[]) => (opened.push(command), { block: "b", layer: "l" }),
	show: async () => {},
	hide: async () => {},
	exists: async () => true,
});

const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\n`).join("");
const edit = (oldText: string, newText: string, path = "a.txt") => fauxToolCall("edit", { path, edits: [{ oldText, newText }] });
const calls = (...it: any[]) => fauxAssistantMessage(it, { stopReason: "toolUse" });

/** A real pi session with a scripted model, and a stand-in for Neovim. */
async function setup() {
	const cwd = temp();
	const faux = fauxProvider({ provider: "faux" });
	const statuses: Record<string, string | undefined> = {};
	const said: string[] = [];
	const answers: any[] = [];
	const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
	let box: any;
	const loader = new pi.DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		noExtensions: true,
		extensionFactories: [extension, (api) => void api.registerProvider(faux.provider as any)],
	});
	await loader.reload();
	const { session } = await pi.createAgentSession({
		cwd,
		agentDir: cwd,
		model: faux.getModel() as any,
		modelRuntime: await pi.ModelRuntime.create({ authPath: join(cwd, "auth.json"), modelsPath: join(cwd, "models.json") }),
		resourceLoader: loader,
		sessionManager: pi.SessionManager.create(cwd, join(cwd, "sessions")),
		settingsManager: pi.SettingsManager.inMemory({ compaction: { enabled: false } }),
	});
	const ui: any = {
		notify: (text: string) => said.push(text),
		setStatus: (key: string, text?: string) => (statuses[key] = text),
		setWidget: (_key: string, make?: (tui: any, theme: any) => any) => (box = make?.({ requestRender() {} }, theme)),
		select: async () => answers.shift(),
		confirm: async (...text: string[]) => {
			said.push(text.join(" "));
			const answer = answers.shift();
			return typeof answer === "function" ? answer() : answer;
		},
	};
	await session.bindExtensions({ uiContext: new Proxy(ui, { get: (it, key) => it[key] ?? (() => {}) }), mode: "tui" } as any);
	const file = join(cwd, "a.txt");
	const socketPath = join(tmpdir(), `pnut-${process.pid}-${createHash("sha256").update(session.sessionId).digest("hex").slice(0, 8)}.sock`);
	let id = 0;
	const ask = (message: object) =>
		new Promise<any>((done, fail) => {
			const socket = connect(socketPath, () => socket.write(`${JSON.stringify({ ...message, id: ++id })}\n`));
			let rest = "";
			socket.on("error", fail).on("data", (data) => {
				rest += data;
				for (const line of rest.split("\n").slice(0, -1)) {
					const reply = JSON.parse(line);
					if (reply.id === id) socket.end(), done(reply);
				}
			});
		});
	return {
		cwd,
		session,
		faux,
		file,
		said,
		answers,
		ask,
		socketPath,
		status: () => statuses.review,
		box: (width = 60): string[] => box?.render(width) ?? [],
		click: (y: number, x = 5) => box.handleMouse({ type: "click", button: "left", y, x }),
		/** Click a button in the bottom edge. */
		press: (label: string) => {
			const drawn = box.render(60);
			box.handleMouse({ type: "click", button: "left", y: drawn.length - 1, x: drawn.at(-1).indexOf(label) + 2 });
		},
		get: () => readFileSync(file, "utf8"),
		put: (text: string) => writeFileSync(file, text),
		act: async (action: string, more: object = {}) => {
			const { token } = await ask({ t: "view", path: file, disk: sha(readFileSync(file, "utf8")) });
			return ask({ t: "act", path: file, token, action, scope: "change", change: 0, ...more });
		},
		/** What a request to the model contained. */
		text: (context: any) => context.messages.map((it: any) => (typeof it.content === "string" ? it.content : it.content.map((part: any) => part.text ?? "").join(""))),
	};
}

test("off by default; /review turns it on and off", async () => {
	const t = await setup();
	t.put(lines(1, 9));
	t.faux.setResponses([calls(edit("line 1\n", "one\n")), fauxAssistantMessage("ok"), calls(edit("line 2\n", "two\n"), edit("line 8\n", "eight\n")), fauxAssistantMessage("ok")]);
	const prompt = t.session.systemPrompt;
	await t.session.prompt("go");
	assert.equal(t.status(), undefined);
	await t.session.prompt("/review");
	assert.equal(t.status(), "review: on");
	assert.equal(opened.length, 0);
	await t.session.prompt("go");
	assert.equal(t.status(), "review: 2 changes in 1 file");
	assert.equal(t.session.systemPrompt, prompt, "the model sees the same tools");
	await until("the pane starts by itself", () => opened.length === 1);

	t.answers.push("Cancel");
	await t.session.prompt("/review");
	assert.equal(t.status(), "review: 2 changes in 1 file");
	t.answers.push("Reject all");
	await t.session.prompt("/review");
	assert.equal(t.get(), lines(1, 9).replace("line 1\n", "one\n"));
	assert.equal(t.status(), undefined);
	t.session.dispose();
});

test("while the agent works, it hears about a rejection with its next request", async () => {
	const t = await setup();
	t.put(lines(1, 9));
	await t.session.prompt("/review");
	const seen: string[][] = [];
	t.faux.setResponses([
		calls(edit("line 3\n", "three\n")),
		async (context) => {
			seen.push(t.text(context));
			// Rejected while the model is answering.
			assert.ok((await t.act("reject", { comment: "Not this one." })).ok);
			return calls(edit("line 7\n", "seven\n"));
		},
		(context) => (seen.push(t.text(context)), fauxAssistantMessage("ok")),
	]);
	await t.session.prompt("go");
	assert.equal(t.faux.state.callCount, 3);
	assert.doesNotMatch(seen[0].join(), /rejected/);
	assert.match(seen[1].at(-1)!, /rejected the following changes[^]*a\.txt, line 3[^]*Not this one\./);
	assert.equal(t.get(), lines(1, 9).replace("line 7\n", "seven\n"));
	t.session.dispose();
});

test("a rejection during the last answer, or while idle, waits for the next message and starts nothing", async () => {
	const t = await setup();
	t.put(lines(1, 9));
	await t.session.prompt("/review");
	const seen: string[][] = [];
	t.faux.setResponses([
		calls(edit("line 3\n", "three\n"), edit("line 7\n", "seven\n")),
		async () => (await t.act("reject"), fauxAssistantMessage("done")),
		(context) => (seen.push(t.text(context)), fauxAssistantMessage("ok")),
		(context) => (seen.push(t.text(context)), fauxAssistantMessage("ok")),
	]);
	await t.session.prompt("go");
	await t.act("reject");
	await new Promise((done) => setTimeout(done, 200));
	assert.equal(t.faux.state.callCount, 2);
	assert.ok(t.session.isIdle);
	await t.session.prompt("next");
	assert.match(seen[0].at(-1)!, /line 3[^]*line 7/);
	assert.ok(seen[0].includes("next"));
	await t.session.prompt("more");
	assert.equal(seen[1].filter((it) => it.includes("rejected the following")).length, 1, "told once");
	t.session.dispose();
});

test("feedback on very many changes is short, waits for the next message and starts nothing", async () => {
	const t = await setup();
	const text = (word: string) => Array.from({ length: 1000 }, (_, i) => `same${i}\n${word}${i}\n`).join("");
	t.put(text("before"));
	await t.session.prompt("/review");
	const seen: string[][] = [];
	t.faux.setResponses([
		calls(fauxToolCall("write", { path: "a.txt", content: text("after") })),
		fauxAssistantMessage("done"),
		(context) => (seen.push(t.text(context)), fauxAssistantMessage("ok")),
	]);
	await t.session.prompt("go");
	t.answers.push(true);
	await t.session.prompt("/review undo");
	await new Promise((done) => setTimeout(done, 200));
	assert.equal(t.get(), text("before"));
	assert.equal(t.faux.state.callCount, 2);
	assert.ok(t.session.isIdle);
	await t.session.prompt("next");
	assert.equal(t.faux.state.callCount, 3);
	const told = seen[0].filter((it) => it.includes("rejected the following"));
	assert.equal(told.length, 1);
	assert.match(told[0], /1,000 rejected changes in 1 file\b/);
	assert.ok(told[0].length <= 16_000);
	t.session.dispose();
});

test("review, notes and mode survive /reload", async () => {
	const t = await setup();
	t.put(lines(1, 9));
	await t.session.prompt("/review");
	t.faux.setResponses([
		calls(edit("line 3\n", "three\n"), edit("line 7\n", "seven\n")),
		fauxAssistantMessage("done"),
		calls(edit("line 5\n", "five\n")),
		(context) => {
			assert.match(t.text(context).join(), /rejected the following/);
			return fauxAssistantMessage("ok");
		},
	]);
	await t.session.prompt("go");
	await t.act("reject");
	await t.session.reload();
	assert.equal(t.status(), "review: 1 change in 1 file");
	await t.session.prompt("next");
	assert.equal(t.status(), "review: 2 changes in 1 file");
	await t.act("reject", { scope: "file" });
	assert.equal(t.get(), lines(1, 9));
	assert.equal(t.status(), "review: on");
	t.session.dispose();
});

test("parallel calls that create, rewrite and edit one file are one reviewed file", async () => {
	const t = await setup();
	await t.session.prompt("/review");
	t.faux.setResponses([
		calls(fauxToolCall("write", { path: "a.txt", content: "one\ntwo\n" }), edit("two\n", "three\n"), fauxToolCall("write", { path: "sub/b.txt", content: "b\n" })),
		fauxAssistantMessage("done"),
	]);
	await t.session.prompt("go");
	assert.equal(t.status(), "review: 2 changes in 2 files");
	assert.equal(t.get(), "one\nthree\n");
	assert.equal((await t.act("reject")).missing, true);
	assert.ok(!existsSync(t.file));
	t.session.dispose();
});

test("the box above the input lists files with the lines added and removed", async () => {
	const t = await setup();
	t.put(lines(1, 9));
	await t.session.prompt("/review");
	assert.deepEqual(t.box(), []);
	t.faux.setResponses([
		calls(edit("line 3\n", "three\nand more\n"), edit("line 7\n", ""), fauxToolCall("write", { path: "src/b.txt", content: "b\n" })),
		fauxAssistantMessage("done"),
	]);
	await t.session.prompt("go");
	const box = t.box();
	assert.match(box[0], /^╭─ Review 2 files ─+ \+3 −2 ─╮$/);
	assert.match(box[1], /^│ a\.txt +2 changes  \+2 −2 │$/);
	assert.match(box[2], /^│ src\/b\.txt +new, 1 change  \+1 −0 │$/);
	assert.match(box[3], /^╰─ Keep all ─ Undo all ─+ ctrl\+alt\+r to review ─╯$/);
	for (const width of [24, 33, 60, 200]) for (const line of t.box(width)) assert.equal(visibleWidth(line), width);

	// A click opens the review at that file, once Neovim is there.
	const got: any[] = [];
	t.click(2);
	const socket = connect(t.socketPath, () => {}).on("data", (data) => got.push(...String(data).trim().split("\n").map((line) => JSON.parse(line))));
	await until("open", () => got.some((it) => it.t === "open" && it.path === join(t.cwd, "src/b.txt")));
	socket.end();

	await t.act("reject", { scope: "file" });
	assert.equal(t.box().length, 3);
	t.answers.push("Keep all");
	await t.session.prompt("/review");
	assert.deepEqual(t.box(), []);
	t.session.dispose();
});

test("Keep all and Undo all", async () => {
	const t = await setup();
	t.put(lines(1, 9));
	await t.session.prompt("/review");
	const round = () => {
		t.faux.appendResponses([
			calls(edit("line 3\n", "three\n"), edit("line 7\n", "seven\n"), fauxToolCall("write", { path: "b.txt", content: "b\n" })),
			fauxAssistantMessage("done"),
		]);
		return t.session.prompt("go");
	};
	await round();
	t.answers.push(false);
	t.press("Undo all");
	await until("asked", () => t.said.some((it) => /Undo 3 changes in 2 files\? New files are deleted: b\.txt/.test(it)));
	await new Promise((done) => setTimeout(done, 50));
	assert.equal(t.status(), "review: 3 changes in 2 files", "cancelled");

	// While the question is open, a file changes: only the other one is undone.
	t.answers.push(() => (t.put(t.get().replace("line 9\n", "mine\n")), true));
	t.press("Undo all");
	await until("undone", () => t.said.some((it) => /still pending: a\.txt/.test(it)));
	assert.ok(!existsSync(join(t.cwd, "b.txt")));
	assert.equal(t.status(), "review: 2 changes in 1 file");
	t.answers.push(true);
	await t.session.prompt("/review undo");
	assert.equal(t.get(), lines(1, 8) + "mine\n");
	assert.equal(t.status(), "review: on");

	await round();
	assert.match(t.session.messages.map((it: any) => JSON.stringify(it.content)).join(), /rejected the following changes/);
	const before = t.get();
	t.press("Keep all");
	await until("kept", () => t.status() === "review: on");
	assert.equal(t.get(), before);
	assert.ok(existsSync(join(t.cwd, "b.txt")));
	await t.session.prompt("/review keep");
	assert.match(t.said.at(-1)!, /Nothing to review/);
	await t.session.prompt("/review nonsense");
	assert.match(t.said.at(-1)!, /Usage/);
	assert.equal(t.status(), "review: on");
	t.session.dispose();
});
