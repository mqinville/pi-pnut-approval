import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type MockTracker, test } from "node:test";
import { Review, sha } from "../src/review.ts";
import { deferred, temp, turn, until } from "./helpers.ts";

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
async function setup(more: object = {}) {
	const cwd = temp();
	const faux = fauxProvider({ provider: "faux" });
	const statuses: Record<string, string | undefined> = {};
	const said: string[] = [];
	const offered: string[][] = [];
	const answers: any[] = [];
	const theme = { fg: (_: string, text: string) => text, bold: (text: string) => text };
	let box: any;
	const shutdown = { begun: deferred(), finished: false };
	const loader = new pi.DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		noExtensions: true,
		// Handlers run one after the other, so these two are called before and after the extension's.
		extensionFactories: [
			(api) => api.on("session_shutdown", () => shutdown.begun.done()),
			extension,
			(api) => {
				api.registerProvider(faux.provider as any);
				api.on("session_shutdown", () => void (shutdown.finished = true));
			},
		],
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
		...more,
	});
	const ui: any = {
		notify: (text: string) => said.push(text),
		setStatus: (key: string, text?: string) => (statuses[key] = text),
		setWidget: (_key: string, make?: (tui: any, theme: any) => any) => (box = make?.({ requestRender() {} }, theme)),
		select: async (title: string, options: string[]) => {
			said.push(title);
			offered.push(options);
			const answer = answers.shift();
			return typeof answer === "function" ? answer() : answer;
		},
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
		offered,
		answers,
		ask,
		socketPath,
		shutdown,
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
	assert.deepEqual(t.said, ["Review is on. Agent edits apply immediately. ctrl+alt+r opens review."]);
	assert.equal(opened.length, 0);
	await t.session.prompt("go");
	assert.equal(t.status(), "review: 2 changes in 1 file");
	assert.equal(t.session.systemPrompt, prompt, "the model sees the same tools");
	await until("the pane starts by itself", () => opened.length === 1);

	t.answers.push("Cancel");
	await t.session.prompt("/review");
	assert.equal(t.status(), "review: 2 changes in 1 file");
	t.answers.push("Undo all");
	await t.session.prompt("/review");
	assert.equal(t.get(), lines(1, 9).replace("line 1\n", "one\n"));
	assert.equal(t.status(), undefined);
	assert.equal(t.said.at(-1), "Review is off.");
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
		// The assertions and the click below depend on the order the files enter the review.
		calls(edit("line 3\n", "three\nand more\n"), edit("line 7\n", "")),
		calls(fauxToolCall("write", { path: "src/b.txt", content: "b\n" })),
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

const write = (path: string, content: string) => fauxToolCall("write", { path, content });
const read = (t: { cwd: string }, path: string) => (existsSync(join(t.cwd, path)) ? readFileSync(join(t.cwd, path), "utf8") : undefined);

type Setup = Awaited<ReturnType<typeof setup>>;

/** Have the agent make these calls in one turn. */
function agent(t: Setup, ...it: any[]) {
	t.faux.appendResponses([calls(...it), fauxAssistantMessage("done")]);
	return t.session.prompt("go");
}

/** Resolves when a method of the review has been called, once. */
function called(mock: MockTracker, name: "act" | "settleAll" | "turnOff" | "write"): Promise<void> {
	const { promise, done } = deferred();
	const original = Review.prototype[name] as (...args: any[]) => any;
	const spy = mock.method(Review.prototype, name, function (this: Review, ...args: any[]) {
		spy.mock.restore();
		done();
		return original.apply(this, args);
	} as any);
	return promise;
}

/** Hold up the agent's next write where it waits, to see whether an editor is saving the missing file. */
function holdWrite(mock: MockTracker) {
	const [begun, held] = [deferred(), deferred()];
	const original = Review.prototype.write;
	const spy = mock.method(Review.prototype, "write", function (this: Review, path: string, content: string) {
		spy.mock.restore();
		// The write gets there before it returns its promise, so no other timer is caught.
		const timer = mock.method(globalThis, "setTimeout", ((done: () => void) => void held.promise.then(done)) as any);
		try {
			return original.call(this, path, content);
		} finally {
			assert.equal(timer.mock.callCount(), 1, "it waits");
			timer.mock.restore();
			begun.done();
		}
	});
	return { begun: begun.promise, release: held.done };
}

/** Hold the mutation queue of a file. */
async function holdFile(path: string) {
	const [holding, held] = [deferred(), deferred()];
	const holder = pi.withFileMutationQueue(path, () => (holding.done(), held.promise));
	await holding.promise;
	return { release: () => (held.done(), holder) };
}

/** Type /review, and leave its question open. */
async function ask(t: Setup) {
	const answer = deferred<string>();
	const asked = deferred();
	t.answers.push(() => (asked.done(), answer.promise));
	const toggled = t.session.prompt("/review");
	await Promise.race([asked.promise, toggled.then(() => assert.fail("it did not ask"))]);
	return { answer: async (choice: string) => (answer.done(choice), await toggled) };
}

for (const choice of ["Keep all", "Undo all"]) {
	test(`turning off, ${choice}: what the agent does while the question is open stays pending, and review stays on`, async () => {
		const t = await setup();
		t.put(lines(1, 9));
		await t.session.prompt("/review");
		await agent(t, edit("line 3\n", "three\n"), write("b.txt", "b\n"));
		const question = await ask(t);
		assert.deepEqual(t.offered.at(-1), ["Keep all", "Undo all", "Cancel"]);
		await agent(t, edit("line 7\n", "seven\n"), write("c.txt", "c\n"));
		await question.answer(choice);
		// b.txt is as it was in the question. a.txt has changed and c.txt is new.
		assert.equal(read(t, "b.txt"), choice === "Keep all" ? "b\n" : undefined);
		assert.equal(t.get(), lines(1, 9).replace("line 3", "three").replace("line 7", "seven"));
		assert.equal(read(t, "c.txt"), "c\n");
		assert.equal(t.status(), "review: 3 changes in 2 files");
		assert.match(t.said.at(-1)!, /Review stays on/);
		assert.match(t.said.at(-1)!, /a\.txt/);

		// The mode is what it says, also after a reload.
		await t.session.reload();
		assert.equal(t.status(), "review: 3 changes in 2 files");
		await agent(t, edit("line 5\n", "five\n"));
		assert.equal(t.status(), "review: 4 changes in 2 files");

		// Asked again, with everything in the question, it goes off and stays off.
		t.answers.push(choice);
		await t.session.prompt("/review");
		assert.equal(t.status(), undefined);
		assert.equal(read(t, "c.txt"), choice === "Keep all" ? "c\n" : undefined);
		if (choice === "Undo all") assert.equal(t.get(), lines(1, 9));
		await t.session.reload();
		assert.equal(t.status(), undefined);
		await agent(t, edit("line 1\n", "one\n"));
		assert.equal(t.status(), undefined);
		t.session.dispose();
	});

	test(`turning off, ${choice}: a write under way when the answer comes is reviewed`, async ({ mock }) => {
		const t = await setup();
		await t.session.prompt("/review");
		await agent(t, write("a.txt", "a\n"));
		const question = await ask(t);
		const held = holdWrite(mock);
		const working = agent(t, write("b.txt", "b\n"));
		await held.begun;
		const turningOff = called(mock, "turnOff");
		const answered = question.answer(choice);
		await turningOff;
		await turn();
		held.release();
		await Promise.all([answered, working]);
		assert.equal(read(t, "a.txt"), choice === "Keep all" ? "a\n" : undefined);
		assert.equal(read(t, "b.txt"), "b\n");
		assert.equal(t.status(), "review: 1 change in 1 file");
		await agent(t, write("c.txt", "c\n"));
		assert.equal(t.status(), "review: 2 changes in 2 files", "still on");
		t.session.dispose();
	});
}

test("turning off with nothing pending, while a write is under way: it is reviewed", async ({ mock }) => {
	const t = await setup();
	await t.session.prompt("/review");
	const held = holdWrite(mock);
	const working = agent(t, write("b.txt", "b\n"));
	await held.begun;
	const turningOff = called(mock, "turnOff");
	const toggled = t.session.prompt("/review");
	await turningOff;
	await turn();
	held.release();
	await Promise.all([toggled, working]);
	assert.equal(t.status(), "review: 1 change in 1 file");
	assert.match(t.said.at(-1)!, /Review stays on/);
	t.session.dispose();
});

test("turning off, Cancel: nothing is settled, whatever happened in the meantime", async () => {
	const t = await setup();
	await t.session.prompt("/review");
	await agent(t, write("a.txt", "a\n"));
	for (const answer of ["Cancel", undefined]) {
		const question = await ask(t);
		await agent(t, write("b.txt", `${answer}\n`));
		await question.answer(answer as string);
		assert.equal(read(t, "b.txt"), `${answer}\n`);
		assert.equal(t.status(), "review: 2 changes in 2 files");
	}
	await t.session.reload();
	assert.equal(t.status(), "review: 2 changes in 2 files");
	t.session.dispose();
});

test("turning off: the user's save before the question is part of it, one during it is not", async () => {
	const t = await setup();
	t.put(lines(1, 9));
	await t.session.prompt("/review");
	await agent(t, edit("line 3\n", "three\n"));
	t.put(t.get().replace("line 9", "mine"));
	const question = await ask(t);
	t.put(t.get().replace("line 8", "mine too"));
	const now = t.get();
	await question.answer("Undo all");
	assert.equal(t.get(), now);
	assert.equal(t.status(), "review: 1 change in 1 file");
	t.put(t.get().replace("line 7", "and this"));
	t.answers.push("Undo all");
	await t.session.prompt("/review");
	assert.equal(t.get(), lines(1, 6) + "and this\nmine too\nmine\n");
	assert.equal(t.status(), undefined);
	t.session.dispose();
});

test("turning off: what can't be settled stays pending, with review on", async () => {
	const t = await setup();
	t.put(lines(1, 9));
	await t.session.prompt("/review");
	await agent(t, edit("line 3\n", "three\n"), write("b.txt", "b\n"));
	chmodSync(t.file, 0o400);
	t.answers.push("Undo all");
	await t.session.prompt("/review");
	assert.match(t.said.at(-1)!, /Review stays on/);
	assert.match(t.said.at(-1)!, /EACCES/);
	assert.equal(read(t, "b.txt"), undefined);
	assert.equal(t.status(), "review: 1 change in 1 file");
	await t.session.reload();
	assert.equal(t.status(), "review: 1 change in 1 file");
	// Unreadable before the question: keeping it does not need to read it, so there is always a way out.
	chmodSync(t.file, 0o600);
	const bytes = Buffer.from("caf\xe9\n", "latin1");
	const question = await ask(t);
	writeFileSync(t.file, bytes);
	await question.answer("Keep all");
	assert.equal(t.status(), "review: 1 change in 1 file", "it became unreadable after the question");
	t.answers.push("Keep all");
	await t.session.prompt("/review");
	assert.equal(t.status(), undefined);
	assert.deepEqual(readFileSync(t.file), bytes);
	t.session.dispose();
});

test("a question that outlives a reload settles nothing", async () => {
	for (const command of ["/review", "/review undo"]) {
		const t = await setup();
		await t.session.prompt("/review");
		await agent(t, write("a.txt", "a\n"));
		const asked = deferred();
		const answer = deferred<any>();
		t.answers.push(() => (asked.done(), answer.promise));
		const old = t.session.prompt(command);
		await asked.promise;
		await t.session.reload();
		answer.done(command === "/review" ? "Undo all" : true);
		await old;
		assert.equal(read(t, "a.txt"), "a\n", command);
		assert.equal(t.status(), "review: 1 change in 1 file");
		await agent(t, write("b.txt", "b\n"));
		await t.session.reload();
		assert.equal(t.status(), "review: 2 changes in 2 files", command);
		t.session.dispose();
	}
});

test("a reload waits for a settlement that has begun", async ({ mock }) => {
	const t = await setup();
	t.put(lines(1, 9));
	await t.session.prompt("/review");
	await agent(t, edit("line 3\n", "three\n"), write("b.txt", "b\n"));
	const question = await ask(t);
	const held = await holdFile(t.file);
	const settling = called(mock, "settleAll");
	const answered = question.answer("Undo all");
	await settling;
	const reload = t.session.reload();
	await t.shutdown.begun.promise;
	await turn();
	const waited = !t.shutdown.finished;
	await Promise.all([held.release(), answered, reload]);
	assert.ok(waited);
	assert.equal(t.get(), lines(1, 9));
	assert.equal(read(t, "b.txt"), undefined);
	const dir = join(t.cwd, "sessions", "artifacts", t.session.sessionId, "review");
	const saved = JSON.parse(readFileSync(join(dir, "state.json"), "utf8"));
	assert.deepEqual([saved.on, saved.files, saved.notes.length], [false, [], 2], "off, as was asked; the agent still has to be told");
	await agent(t, edit("line 1\n", "one\n"));
	assert.ok(!existsSync(dir), "told, and nothing was recorded");
	t.session.dispose();
});

test("a reload waits for an action of the pane that is under way, so it can't write over the new session's review", async ({ mock }) => {
	const t = await setup();
	t.put(lines(1, 9));
	await t.session.prompt("/review");
	await agent(t, edit("line 3\n", "three\n"));
	const { token } = await t.ask({ t: "view", path: t.file });
	const held = await holdFile(t.file);
	const acting = called(mock, "act");
	// The reply may not arrive: the connection closes.
	void t.ask({ t: "act", path: t.file, token, action: "reject", scope: "file" }).catch(() => {});
	await acting;
	const reload = t.session.reload();
	await t.shutdown.begun.promise;
	await turn();
	const waited = !t.shutdown.finished;
	await Promise.all([held.release(), reload]);
	assert.ok(waited);
	await agent(t, write("b.txt", "b\n"));
	const saved = JSON.parse(readFileSync(join(t.cwd, "sessions", "artifacts", t.session.sessionId, "review", "state.json"), "utf8"));
	assert.deepEqual(saved.files.map((it: any) => it.path), [join(t.cwd, "b.txt")]);
	assert.equal(t.get(), lines(1, 9));
	t.session.dispose();
});

test("a saved review that can't be read stays available after reloads and a fork", async () => {
	const t = await setup();
	const dir = join(t.cwd, "sessions", "artifacts", t.session.sessionId, "review");
	await t.session.reload({
		beforeSessionStart: async () => {
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, "state.json"), "{");
		},
	});
	const place = t.said.at(-1)!.match(/The old one is in (.+)$/)![1];
	await t.session.reload();
	assert.equal(readFileSync(place, "utf8"), "{");

	// A fork takes the review along, but not this.
	await t.session.prompt("/review");
	await agent(t, write("a.txt", "a\n"));
	await t.session.extensionRunner.emit({ type: "session_shutdown", reason: "fork" });
	const fork = await setup({ sessionStartEvent: { type: "session_start", reason: "fork" } });
	assert.equal(fork.status(), "review: 1 change in 1 file");
	assert.equal(readFileSync(place, "utf8"), "{");
	assert.deepEqual(readdirSync(dir), ["state.json.bad"]);
	assert.deepEqual(readdirSync(join(fork.cwd, "sessions", "artifacts", fork.session.sessionId, "review")), ["state.json"]);
	fork.session.dispose();
	t.session.dispose();
});

test("turning off: a file that was missing and is back is still pending", async () => {
	const t = await setup();
	t.put(lines(1, 9));
	await t.session.prompt("/review");
	await agent(t, edit("line 3\n", "three\n"));
	const text = t.get();
	unlinkSync(t.file);
	await t.ask({ t: "view", path: t.file });
	assert.equal(t.status(), "review: on");
	t.put(text);
	const question = await ask(t);
	assert.match(t.said.at(-1)!, /1 change in 1 file pending/);
	await question.answer("Undo all");
	assert.equal(t.get(), lines(1, 9));
	assert.equal(t.status(), undefined);

	// Missing for good: there is nothing to settle, and nothing comes back with the next /review.
	await t.session.prompt("/review");
	await agent(t, edit("line 3\n", "three\n"));
	unlinkSync(t.file);
	await t.ask({ t: "view", path: t.file });
	await t.session.prompt("/review");
	assert.equal(t.status(), undefined);
	await t.session.prompt("/review");
	t.put("other\n");
	await agent(t, edit("other\n", "OTHER\n"));
	await t.act("reject");
	assert.equal(t.get(), "other\n");
	t.session.dispose();
});
