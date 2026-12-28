import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Action, Review, sha } from "../src/review.ts";
import { trackedTools } from "../src/tools.ts";
import { temp } from "./helpers.ts";

function setup() {
	const root = temp();
	const dir = join(root, "state");
	const warnings: string[] = [];
	const open = () => new Review(dir, () => {}, (it) => warnings.push(it));
	const review = open();
	review.on = true;
	const file = join(root, "a.txt");
	const [edit, write] = trackedTools(root, review);
	const ctx = { cwd: root } as any;
	return {
		root,
		review,
		file,
		warnings,
		open,
		get: (path = file) => readFileSync(path, "utf8"),
		put: (text: string, path = file) => writeFileSync(path, text),
		edit: (oldText: string, newText: string, path = "a.txt") => edit.execute("1", { path, edits: [{ oldText, newText }] }, undefined, undefined, ctx),
		write: (content: string, path = "a.txt") => write.execute("1", { path, content }, undefined, undefined, ctx),
		/** Look at a file as the pane does, and settle a change of it. */
		act: async (action: Action, change = 0, more: object = {}, r = review) => {
			const view = await r.view(file, undefined, (more as any).text);
			return r.act({ path: file, token: view.token, action, scope: "change", change, ...more });
		},
		count: (r = review) => r.pending().map((it) => it.changes).join(","),
	};
}

const lines = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\n`).join("");

test("several changes in one file: accept keeps, reject reverts on disk", async () => {
	const t = setup();
	t.put(lines(1, 20));
	await t.edit("line 3\n", "three\n");
	await t.edit("line 10\n", "ten\nten and a half\n");
	await t.edit("line 18\n", "");
	assert.equal(t.count(), "3");
	assert.ok((await t.act("reject", 1)).ok);
	assert.ok((await t.act("accept", 0)).ok);
	assert.ok((await t.act("reject", 0)).ok);
	assert.equal(t.get(), lines(1, 20).replace("line 3\n", "three\n"));
	assert.equal(t.count(), "");
	assert.equal(t.review.notes.length, 2);
	// The next change is compared with the accepted text.
	await t.edit("line 5\n", "five\n");
	assert.equal(t.count(), "1");
});

test("parallel edits of one file are all recorded, with the user's save in between kept apart", async () => {
	const t = setup();
	t.put(lines(1, 40));
	const edits = Array.from({ length: 10 }, (_, i) => t.edit(`line ${i * 4 + 1}\n`, `agent ${i}\n`));
	await edits[2];
	t.put(t.get().replace("line 40\n", "line 40\nmy own line\n"));
	await Promise.all(edits);
	assert.equal(t.count(), "10");
	const view = await t.review.view(t.file, undefined);
	assert.ok((await t.review.act({ path: t.file, token: view.token, action: "reject", scope: "file" })).ok);
	assert.equal(t.get(), `${lines(1, 40)}my own line\n`);
});

test("the baseline is the file as it was, not a save that came while the tool call waited", async () => {
	const t = setup();
	t.put("a\nb\nc\nd\ne\n");
	await t.edit("a\n", "A\n");
	t.put(t.get().replace("e\n", "mine\n"));
	await t.write("rewritten\n");
	const view = await t.review.view(t.file, undefined);
	await t.review.act({ path: t.file, token: view.token, action: "reject", scope: "file" });
	assert.equal(t.get(), "a\nb\nc\nd\nmine\n");
});

test("new files: rejecting deletes them, unless the user edited them", async () => {
	const t = setup();
	await t.write("one\n");
	assert.equal(t.count(), "1");
	assert.deepEqual(await t.act("reject"), { ok: true, missing: true, kept: false });
	assert.ok(!existsSync(t.file));
	assert.equal(t.count(), "");

	await t.write("one\n");
	t.put("one\nmine\n");
	assert.equal((await t.act("reject")).kept, true);
	assert.equal(t.get(), "one\nmine\n");

	await t.write("two\n");
	await t.act("accept");
	await t.write("three\n");
	await t.act("reject");
	assert.equal(t.get(), "two\n", "an accepted file is not deleted any more");
});

test("a file that exists but can't be read is never taken for a new one", async () => {
	const t = setup();
	t.put("secret\n");
	chmodSync(t.file, 0o200);
	await t.write("x\n");
	assert.equal(t.count(), "");
	chmodSync(t.file, 0o600);
	writeFileSync(t.file, Buffer.from([0xff, 0xfe, 0, 1]));
	await t.write("y\n");
	assert.equal(t.count(), "", "binary files are left alone");
	symlinkSync(join(t.root, "target.txt"), join(t.root, "link"));
	await t.write("z\n", "link");
	assert.equal(t.count(), "", "broken links too");
	assert.equal(t.get(join(t.root, "target.txt")), "z\n");
});

test("a link and its target are one file", async () => {
	const t = setup();
	t.put("a\n");
	symlinkSync(t.file, join(t.root, "link"));
	await t.edit("a\n", "b\n", "link");
	await t.edit("b\n", "c\n");
	assert.deepEqual(t.review.pending(), [{ path: t.file, changes: 1, added: 1, removed: 1, created: false }]);
	await t.act("reject");
	assert.equal(t.get(), "a\n");
	assert.equal(t.get(join(t.root, "link")), "a\n");
});

test("overlapping edits: the user's text stays, with a warning and an honest note", async () => {
	const t = setup();
	t.put(lines(1, 9));
	await t.edit("line 4\nline 5\n", "four\nfive\nsix\n");
	const mine = t.get().replace("five\n", "FIVE, mine\n");
	t.put(mine);
	assert.equal((await t.review.view(t.file, undefined)).changes[0].mine, true);
	assert.equal((await t.act("reject")).kept, true);
	assert.equal(t.get(), mine);
	assert.equal(t.count(), "");
	assert.match(t.review.take(t.root, () => false)!.content, /a\.txt, line 4 \(the user had edited this change/);
});

test("the agent restoring the original keeps the user's version recoverable", async () => {
	for (const looked of [false, true])
		for (const reloaded of [false, true])
			for (const second of [false, true])
				for (const action of ["reject", "accept"] as const) {
					const t = setup();
					const name = JSON.stringify({ looked, reloaded, second, action });
					const file = (first: string, last: string) => `${first}\nb\nc\n${last}\n`;
					t.put(file("original", "d"));
					await t.review.write(t.file, file("agent", second ? "D" : "d"));
					const last = second ? "D" : "d";
					t.put(file("user", last));
					if (looked) assert.equal((await t.review.view(t.file, undefined)).changes[0].mine, true, name);
					await (reloaded ? t.open() : t.review).write(t.file, file("original", last));
					const review = reloaded ? t.open() : t.review;
					assert.equal(t.get(), file("original", last), name);
					assert.equal(t.count(review), second ? "2" : "1", name);
					if (second) {
						assert.ok((await t.act(action, 0, {}, review)).ok, name);
						assert.equal(t.get(), file(action === "reject" ? "user" : "original", "D"), name);
						assert.equal(t.count(review), "1", name);
					}
					const { kept } = await review.settleAll(action);
					assert.deepEqual(kept, action === "reject" && !second ? [t.file] : [], name);
					assert.equal(t.get(), file(action === "reject" ? "user" : "original", action === "reject" ? "d" : last), name);
					assert.equal(t.count(review), "", name);
					assert.deepEqual(t.warnings, []);
				}
});

test("the user restoring the original resolves the change, and writing the same text is none", async () => {
	for (const looked of [false, true]) {
		const t = setup();
		t.put("original\n");
		await t.write("original\n");
		assert.equal(t.count(), "");
		await t.write("agent\n");
		t.put("user\n");
		if (looked) await t.review.view(t.file, undefined);
		await t.write("agent 2\n");
		t.put("original\n");
		assert.deepEqual((await t.review.view(t.file, undefined)).changes, []);
		assert.equal(t.count(), "");
		await t.write("original\n");
		assert.equal(t.count(t.open()), "");
	}
});

test("the note about a restored original shows what was undone", async () => {
	const t = setup();
	t.put("original\n");
	await t.write("agent\n");
	t.put("user\n");
	await t.write("original\n");
	assert.equal((await t.act("reject")).kept, true);
	assert.deepEqual(t.review.notes[0].diff, ["-user", "+original"]);
});

test("stale actions do nothing", async () => {
	const t = setup();
	t.put(lines(1, 20));
	await t.edit("line 3\n", "three\n");
	const act = (token: string, more = {}) => t.review.act({ path: t.file, token, action: "reject", scope: "change", change: 0, ...more });
	let { token } = await t.review.view(t.file, undefined);
	t.put(t.get().replace("line 20\n", "changed elsewhere\n"));
	const now = t.get();
	assert.deepEqual(await act(token), { stale: true });
	({ token } = await t.review.view(t.file, undefined));
	await t.edit("line 9\n", "nine\n");
	assert.deepEqual(await act(token), { stale: true });
	({ token } = await t.review.view(t.file, undefined));
	assert.deepEqual(await act(token, { text: "unsaved" }), { stale: true });
	assert.equal(t.get(), now.replace("line 9\n", "nine\n"));
	assert.ok((await act(token)).ok);
	assert.deepEqual(await act(token), { stale: true }, "pressing the key twice settles one change");
	({ token } = await t.review.view(t.file, undefined));
	unlinkSync(t.file);
	assert.deepEqual(await act(token), { stale: true });
	assert.equal(t.review.notes.length, 1);
});

test("a reject waits for an edit in progress, then refuses because the file changed", async () => {
	const t = setup();
	t.put(lines(1, 9));
	await t.edit("line 3\n", "three\n");
	const { token } = await t.review.view(t.file, undefined);
	const edit = t.edit("line 7\n", "seven\n");
	const reject = t.review.act({ path: t.file, token, action: "reject", scope: "file" });
	await edit;
	assert.deepEqual(await reject, { stale: true });
	assert.equal(t.get(), lines(1, 9).replace("line 3\n", "three\n").replace("line 7\n", "seven\n"));
});

test("unsaved text in the pane is an edit of the user, and is saved with the action", async () => {
	const t = setup();
	t.put(lines(1, 9));
	await t.edit("line 3\n", "three\n");
	const text = t.get().replace("line 9\n", "unsaved\n");
	const view = await t.review.view(t.file, sha(t.get()), text);
	assert.equal(view.changes.length, 1, "it is not shown as a change of the agent");
	assert.equal(view.disk, undefined);
	assert.ok((await t.act("reject", 0, { text })).ok);
	assert.equal(t.get(), lines(1, 8) + "unsaved\n");
});

test("exact text: CRLF, no newline at the end, BOM, permissions", async () => {
	const t = setup();
	const text = "\uFEFFa\r\nb\r\nc\nd";
	t.put(text);
	chmodSync(t.file, 0o755);
	await t.edit("b\n", "B\n");
	await t.edit("d", "D");
	assert.equal(t.count(), "2");
	const view = await t.review.view(t.file, undefined);
	await t.review.act({ path: t.file, token: view.token, action: "reject", scope: "file" });
	assert.equal(t.get(), text);
	assert.equal(statSync(t.file).mode & 0o777, 0o755);
});

test("a failed write leaves the review as it was", async () => {
	const t = setup();
	t.put("a\nb\nc\n");
	await t.edit("a\n", "A\n");
	chmodSync(t.file, 0o400);
	await assert.rejects(t.write("x\n"));
	await assert.rejects(t.act("reject"));
	chmodSync(t.file, 0o600);
	assert.equal(t.count(), "1");
	assert.equal(t.review.notes.length, 0);
	await t.act("reject");
	assert.equal(t.get(), "a\nb\nc\n");
	mkdirSync(join(t.root, "folder"));
	await assert.rejects(t.write("x", "folder"));
	assert.equal(t.count(), "");
});

test("everything survives a reload", async () => {
	const t = setup();
	t.put(`${lines(1, 9)}end`);
	await t.edit("line 3\n", "three\n");
	await t.edit("line 7\n", "seven\neight\n");
	await t.write("new\n", "new.txt");
	t.put(t.get().replace("seven", "SEVEN"));
	await t.act("reject", 0, { comment: "why" });
	const again = t.open();
	assert.equal(again.on, true);
	assert.deepEqual([...again.files], [...t.review.files]);
	assert.deepEqual(again.notes, t.review.notes);
	assert.equal(t.count(again), "1,1");
	// An edit made while pi was not running is the user's.
	t.put(t.get().replace("line 1\n", "mine\n"));
	assert.equal((await t.act("reject", 0, {}, again)).kept, true);
	assert.equal(t.get(), `mine\n${lines(2, 6)}SEVEN\neight\nline 8\nline 9\nend`);
	assert.deepEqual(t.warnings, []);
});

test("a file that disappears keeps its baseline until it is back", async () => {
	const t = setup();
	t.put("a\nb\n");
	await t.edit("a\n", "A\n");
	unlinkSync(t.file);
	assert.equal((await t.review.view(t.file, undefined)).missing, true);
	assert.equal(t.count(), "");
	await t.write("other\n");
	await t.act("reject");
	assert.equal(t.get(), "a\nb\n");
});

test("turning it off: keep all or reject all", async () => {
	const t = setup();
	t.put(lines(1, 9));
	await t.edit("line 3\n", "three\n");
	await t.write("new\n", "new.txt");
	assert.deepEqual(await t.review.settleAll("reject"), { kept: [], changed: [], failed: [] });
	assert.equal(t.get(), lines(1, 9));
	assert.ok(!existsSync(join(t.root, "new.txt")));
	await t.edit("line 3\n", "three\n");
	await t.review.settleAll("accept");
	assert.match(t.get(), /three/);
	t.review.on = false;
	await t.edit("line 4\n", "four\n");
	assert.equal(t.count(), "");
	t.review.take(t.root, () => true);
	t.review.take(t.root, () => true);
	assert.ok(!existsSync(join(t.root, "state")), "nothing is left behind");
});

test("notes name the change and the comment, and are sent again if they did not arrive", async () => {
	const t = setup();
	t.put(lines(1, 9));
	await t.edit("line 3\n", "three\n");
	await t.act("reject", 0, { comment: "Keep the wording." });
	const first = t.review.take(t.root, () => false)!;
	assert.match(first.content, /a\.txt, line 3 \(now undone\):\n```diff\n-line 3\n\+three\n```\nThe user's comment: Keep the wording\./);
	assert.match(first.content, /read them again.*Do not make these changes again/s);
	const second = t.open().take(t.root, () => false)!;
	assert.equal(second.content, first.content);
	assert.equal(t.open().take(t.root, (id) => id === second.details.id), undefined);
	assert.equal(t.open().take(t.root, () => false), undefined);
});

test("a file under review that turns into something unreadable", async () => {
	const t = setup();
	t.put(lines(1, 9));
	await t.edit("line 3\n", "three\n");
	writeFileSync(t.file, Buffer.from("caf\xe9\n", "latin1"));
	assert.match((await t.review.view(t.file, undefined)).error!, /UTF-8/);
	assert.equal((await t.review.settleAll("reject")).failed.length, 1);
	assert.deepEqual(readFileSync(t.file), Buffer.from("caf\xe9\n", "latin1"));
	assert.equal((await t.open().settleAll("accept")).failed.length, 0, "keeping it always works");
	await t.write("x\n");
	assert.equal(t.count(), "", "the old baseline is dropped");
	assert.match(t.warnings.join(), /no longer reviewed/);
});

test("a broken state file is put aside", async () => {
	for (const text of ["", "null", "{}", "[]", '{"files":[{"path":"/x"}]}']) {
		const t = setup();
		mkdirSync(join(t.root, "state"));
		t.put(text, join(t.root, "state", "state.json"));
		const review = t.open();
		assert.equal(review.on, false);
		assert.equal(review.pending().length, 0);
		assert.equal(t.get(join(t.root, "state", "state.json.bad")), text);
		assert.match(t.warnings.join(), /starts empty/);
	}
	const t = setup();
	mkdirSync(join(t.root, "state"));
	t.put('{"on":true,"files":[]}', join(t.root, "state", "state.json"));
	assert.equal(t.open().take(t.root, () => false), undefined);
});

test("a file that an editor is saving right now is not taken for missing or cut short", async () => {
	const t = setup();
	const text = lines(1, 9);
	/** Neovim moves the file away and writes a new one; other editors empty it first. */
	const save = async (how: "move" | "empty", content: string) => {
		if (how === "move") renameSync(t.file, `${t.file}~`);
		else t.put("");
		await new Promise((done) => setTimeout(done, 10));
		t.put(content);
	};
	for (const how of ["move", "empty"] as const) {
		t.put(text);
		const saved = save(how, text.replace("line 9\n", "mine\n"));
		await t.write("agent\n");
		await saved;
		assert.equal(t.review.files.get(t.file)?.created, false, how);
		t.put("agent\n");
		await t.act("reject");
		assert.equal(t.get(), text.replace("line 9\n", "mine\n"), how);
	}
	// A look during a save does not drop the review of a new file either.
	unlinkSync(t.file);
	await t.write("new\n");
	const saved = save("move", "new\n");
	await t.review.view(t.file, undefined);
	await saved;
	assert.equal(t.count(), "1");
	await t.act("reject");
	assert.ok(!existsSync(t.file));
});
