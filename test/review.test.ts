import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { type Action, moveState, Review, sha, type View } from "../src/review.ts";
import { trackedTools } from "../src/tools.ts";
import { deferred, temp, turn } from "./helpers.ts";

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

/** What rejecting leaves according to a view: `old` in the place of each change. */
function preview(text: string, view: View): string {
	const all = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
	for (const it of [...view.changes].reverse()) all.splice(it.start, it.count, it.old);
	return all.join("");
}

test("the view shows what rejecting restores", async () => {
	type T = ReturnType<typeof setup>;
	const agent = (text: string) => (t: T) => t.review.write(t.file, text);
	const user = (text: string) => (t: T) => t.put(text);
	const cases: { name: string; start?: string; steps: ((t: T) => unknown)[]; unsaved?: string; old: string; mine: boolean; keeps?: true; result: string | null }[] = [
		{ name: "agent only", start: "base\n", steps: [agent("agent\n")], old: "base\n", mine: false, result: "base\n" },
		{ name: "user edit overwritten", start: "base\n", steps: [agent("agent1\n"), user("mine\n"), agent("agent2\n")], old: "mine\n", mine: true, result: "mine\n" },
		{ name: "user edit still there", start: "base\n", steps: [agent("agent\n"), user("mine\n")], old: "mine\n", mine: true, keeps: true, result: "mine\n" },
		{ name: "baseline put back", start: "base\n", steps: [agent("agent\n"), user("mine\n"), agent("base\n")], old: "mine\n", mine: true, result: "mine\n" },
		{ name: "user removed it, agent wrote again", start: "a\nbase\n", steps: [agent("a\nagent\n"), user("a\n"), agent("a\nagent2\n")], old: "", mine: true, result: "a\n" },
		{ name: "agent removed an edited line", start: "a\nb\n", steps: [agent("a\nagent\nb\n"), user("a\nmine\nb\n"), agent("a\nb\n")], old: "mine\n", mine: true, result: "a\nmine\nb\n" },
		{ name: "unsaved edit", start: "base\n", steps: [agent("agent\n")], unsaved: "mine\n", old: "mine\n", mine: true, keeps: true, result: "mine\n" },
		{ name: "a newline that the next line needs", start: "a\nb", steps: [agent("a\nagent\n"), user("a\nmine"), agent("a\nagent2\n"), user("a\nagent2\nend\n")], old: "mine\n", mine: true, result: "a\nmine\nend\n" },
		{ name: "new file", steps: [agent("agent\n")], old: "", mine: false, result: null },
		{ name: "edited new file", steps: [agent("agent\n"), user("mine\n")], old: "mine\n", mine: true, keeps: true, result: "mine\n" },
		{ name: "edited new file, written again", steps: [agent("agent\n"), user("mine\n"), agent("agent2\n")], old: "mine\n", mine: true, result: "mine\n" },
		{ name: "emptied new file, written again", steps: [agent("agent\n"), user(""), agent("agent2\n")], old: "", mine: true, result: "" },
	];
	for (const { name, start, steps, unsaved, old, mine, keeps, result } of cases)
		for (const reloaded of [false, true]) {
			const t = setup();
			if (start !== undefined) t.put(start);
			for (const step of steps) await step(t);
			const review = reloaded ? t.open() : t.review;
			const view = await review.view(t.file, undefined, unsaved);
			assert.equal(view.changes.length, 1, name);
			assert.equal(view.changes[0].old, old, name);
			assert.equal(view.changes[0].mine, mine, name);
			assert.equal(view.changes[0].keeps, keeps, name);
			assert.equal(preview(unsaved ?? t.get(), view), result ?? "", name);
			assert.equal((await review.act({ path: t.file, token: view.token, action: "reject", scope: "change", change: 0, text: unsaved })).ok, true, name);
			assert.equal(existsSync(t.file) ? t.get() : null, result, name);
		}
});

test("random histories: what the view shows is what rejecting does", async () => {
	let seed = 5;
	const next = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % 65536 % n;
	for (let i = 0; i < 12; i++) {
		const t = setup();
		const edit = (who: string) => {
			const all = existsSync(t.file) ? t.get().split("\n") : [];
			all.splice(next(all.length + 1), next(3), ...Array.from({ length: next(3) }, () => `${who}${next(3)}`));
			return all.join("\n");
		};
		if (i % 4) t.put("a\nb\nc\nd\ne\n");
		for (let step = 0; step < 6; step++) {
			if (step % 2 && existsSync(t.file)) t.put(edit("user"));
			else await t.review.write(t.file, edit("agent"));
		}
		const unsaved = next(3) ? undefined : edit("unsaved");
		for (;;) {
			const view = await t.review.view(t.file, undefined, unsaved);
			if (!view.changes.length) break;
			const before = unsaved ?? t.get();
			const change = next(view.changes.length);
			const expected = preview(before, { ...view, changes: [view.changes[change]] });
			assert.equal(view.changes[change].keeps ?? false, view.changes[change].mine && expected === before);
			const scope = next(2) ? "file" : "change";
			const whole = preview(before, view);
			const reply = await t.review.act({ path: t.file, token: view.token, action: "reject", scope, change, text: unsaved });
			if (reply.missing) assert.equal(scope === "file" ? whole : expected, "");
			// A last line without a newline gets one when something follows it now.
			else assert.equal(t.get().replace(/\n$/, ""), (scope === "file" ? whole : expected).replace(/\n$/, ""));
			if (unsaved !== undefined) break;
		}
	}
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

/** Pairs of a line that stays and one that changes. */
const pairs = (n: number, word: string) => Array.from({ length: n }, (_, i) => `same${i}\n${word}${i}\n`).join("");

test("settling a whole file is the same as settling its changes one by one", async () => {
	for (const action of ["reject", "accept"] as const) {
		for (const unsaved of [false, true]) {
			const results = [];
			for (const how of ["file", "all", "changes"] as const) {
				if (how === "all" && unsaved) continue;
				const t = setup();
				t.put("\uFEFFone\r\ntwo\r\nthree\nfour\nfive\nsix\nseven\neight");
				await t.write("\uFEFFONE\ntwo\r\nTHREE\nfour\nfive\nadded\nsix\neight\nlast");
				t.put(t.get().replace("THREE", "mine").replace("six\n", "six\nmy own\n"));
				const text = unsaved ? t.get().replace("added", "unsaved") : undefined;
				const { changes } = await t.review.view(t.file, undefined, text);
				assert.equal(changes.length, 4);
				let kept = false;
				if (how === "all") kept = (await t.review.settleAll(action, t.review.snapshot())).kept.length > 0;
				// The last one first, as then the lines in the notes are those of the file as it was shown.
				for (let i = how === "file" ? 0 : changes.length - 1; how !== "all" && i >= 0; i--) {
					const reply = await t.act(action, i, { scope: how === "file" ? "file" : "change", ...(i === (how === "file" ? 0 : 3) && { text }) });
					assert.equal(reply.disk, t.get());
					kept ||= !!reply.kept;
				}
				assert.equal(t.count(t.open()), "");
				const notes = t.open().notes.map((it) => ({ ...it, path: "" }));
				results.push({ disk: t.get(), kept, notes: how === "changes" ? notes.reverse() : notes });
			}
			for (const it of results) assert.deepEqual(it, results.at(-1));
			const [{ disk, kept, notes }] = results;
			assert.equal(kept, action === "reject");
			assert.deepEqual(notes.map((it) => it.line), action === "reject" ? [1, 3, 6, 9] : []);
			assert.ok(disk.startsWith(action === "reject" ? "\uFEFFone\r\ntwo\r\nmine\n" : "\uFEFFONE\ntwo\r\nmine\n"));
		}
	}
});

test("settling a whole file that can't be written or deleted leaves everything as it was", async () => {
	const t = setup();
	t.put(pairs(20, "before"));
	await t.write(pairs(20, "after"));
	await t.write("new\n", "sub/new.txt");
	const [state, rec] = [t.get(join(t.root, "state", "state.json")), t.review.files.get(t.file)];
	const { token } = await t.review.view(t.file, undefined);
	chmodSync(t.file, 0o400);
	chmodSync(join(t.root, "sub"), 0o500);
	await assert.rejects(t.review.act({ path: t.file, token, action: "reject", scope: "file" }), /EACCES/);
	const { failed, kept, changed } = await t.review.settleAll("reject", t.review.snapshot());
	assert.deepEqual([failed.length, kept, changed], [2, [], []]);
	assert.equal(t.get(), pairs(20, "after"));
	assert.equal(t.count(), "20,1");
	assert.equal(t.review.files.get(t.file), rec);
	assert.deepEqual(t.review.notes, []);
	assert.equal(t.get(join(t.root, "state", "state.json")), state);
	chmodSync(t.file, 0o600);
	chmodSync(join(t.root, "sub"), 0o700);
	assert.deepEqual((await t.review.settleAll("reject")).failed, []);
	assert.equal(t.get(), pairs(20, "before"));
	assert.ok(!existsSync(join(t.root, "sub/new.txt")));
	assert.equal(t.review.notes.length, 21);
});

test("settling a whole file does not copy it for every change", async () => {
	const { slice } = Array.prototype;
	for (const scope of ["all", "file"]) {
		for (const action of ["accept", "reject"] as const) {
			const n = 1000;
			const t = setup();
			t.put(pairs(n, "before"));
			await t.write(pairs(n, "after"));
			const { token, changes } = await t.review.view(t.file, undefined);
			assert.equal(changes.length, n);
			let copied = 0;
			Array.prototype.slice = function (...args) {
				const out = slice.apply(this, args);
				copied += out.length;
				return out;
			};
			try {
				if (scope === "all") await t.review.settleAll(action);
				else assert.ok((await t.review.act({ path: t.file, token, action, scope: "file" })).ok);
			} finally {
				Array.prototype.slice = slice;
			}
			assert.equal(t.get(), pairs(n, action === "accept" ? "after" : "before"));
			assert.equal(t.review.notes.length, action === "accept" ? 0 : n);
			assert.ok(copied <= 20 * 2 * n, `${scope}, ${action}: ${copied} lines copied for a file of ${2 * n}`);
		}
	}
});

test("more rejections than a call can have arguments are told, and told again", async () => {
	const n = 200_000;
	const t = setup();
	t.put(pairs(n, "before"));
	await t.write(pairs(n, "after"));
	await t.write("new\n", "b.txt");
	assert.deepEqual((await t.review.settleAll("reject")).failed, []);
	assert.equal(t.get(), pairs(n, "before"));
	assert.equal(t.review.notes.length, n + 1);
	const { content } = t.review.take(t.root, () => false)!;
	assert.match(content, /200,001 rejected changes in 2 files/);
	assert.equal(t.review.take(t.root, () => false)!.content, content);
});

test("a write that fails halfway while settling does not take the user's text along", async ({ mock }) => {
	const text = lines(1, 50);
	for (const again of [true, false]) {
		const t = setup();
		t.put(text);
		await t.write("agent\n");
		// The disk is full: some of it is written. `again`: also when the old text is put back.
		const { writeFileSync: original } = fs;
		let left = again ? 2 : 1;
		const spy = mock.method(fs, "writeFileSync", (path: string, data: string, ...more: any[]) => {
			if (path !== t.file || !left) return original(path, data, ...more);
			left--;
			original(path, data.slice(0, 3));
			throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
		});
		syncBuiltinESMExports();
		try {
			assert.equal((await t.review.settleAll("reject", t.review.snapshot())).failed.length, 1);
		} finally {
			spy.mock.restore();
			syncBuiltinESMExports();
		}
		assert.equal(t.get(), again ? "age" : "agent\n");
		assert.equal(t.count(t.open()), "1");
		assert.equal(t.review.notes.length, 0);
		const { kept, failed } = await t.review.settleAll("reject", t.review.snapshot());
		assert.deepEqual([kept, failed], [[], []]);
		assert.equal(t.get(), text);
	}
});

test("half a character in the agent's text is not taken for an edit of the user", async () => {
	const t = setup();
	t.put("keep\nold\n");
	await t.edit("old", "new \ud83d");
	assert.equal(t.get(), "keep\nnew \ufffd\n");
	assert.equal((await t.review.view(t.file, undefined)).changes[0].mine, false);
	assert.equal((await t.act("reject")).kept, false);
	assert.equal(t.get(), "keep\nold\n");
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
	assert.deepEqual(await t.review.settleAll("reject"), { kept: [], changed: [], unsaved: [], unknown: [], failed: [] });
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

test("turning off waits for a write under way, and refuses while something is pending", async ({ mock }) => {
	const t = setup();
	// The write waits to see whether an editor is saving the missing file, until the test lets time pass.
	mock.timers.enable({ apis: ["setTimeout"] });
	const write = t.review.write(t.file, "new\n");
	let answered = false;
	const off = t.review.turnOff().finally(() => (answered = true));
	await turn();
	assert.equal(answered, false);
	mock.timers.runAll();
	assert.equal(await off, false);
	await write;
	mock.timers.reset();
	assert.equal(t.count(), "1");
	assert.equal(t.open().on, true);
	await t.act("accept");
	assert.equal(await t.review.turnOff(), true);
	assert.ok(!existsSync(join(t.root, "state")));
});

test("turning off: a look at a missing file that is under way does not bring its review back", async () => {
	const t = setup();
	t.put(lines(1, 9));
	await t.edit("line 3\n", "three\n");
	unlinkSync(t.file);
	await t.review.view(t.file, undefined);
	const view = t.review.view(t.file, undefined);
	assert.equal(await t.review.turnOff(), true);
	assert.equal((await view).missing, true);
	assert.equal(t.review.files.size, 0);
	assert.ok(!existsSync(join(t.root, "state")));
});

test("idle: a view or an action under way is finished and saved", async () => {
	for (const kind of ["view", "act"]) {
		const t = setup();
		t.put(lines(1, 9));
		await t.edit("line 3\n", "three\n");
		const { token } = await t.review.view(t.file, undefined);
		const [holding, held] = [deferred(), deferred()];
		const holder = withFileMutationQueue(t.file, () => (holding.done(), held.promise));
		await holding.promise;
		// The user undoes the change by hand: a view notices, and saves that.
		if (kind === "view") t.put(lines(1, 9));
		const run = kind === "view" ? t.review.view(t.file, undefined) : t.review.act({ path: t.file, token, action: "reject", scope: "file" });
		let idle = false;
		const waiting = t.review.idle().then(() => (idle = true));
		await turn();
		assert.equal(idle, false, kind);
		held.done();
		await waiting;
		assert.equal(t.get(), lines(1, 9));
		assert.equal(t.open().pending().length, 0, kind);
		await Promise.all([run, holder]);
	}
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

test("what was put aside stays where the warning says, also when it happens again", async () => {
	const t = setup();
	const dir = join(t.root, "state");
	const state = join(dir, "state.json");
	mkdirSync(dir);
	const broken = ["{", "[1", "\xff{"];
	const places: string[] = [];
	for (const [i, text] of broken.entries()) {
		writeFileSync(state, text, { mode: 0o644 });
		const review = t.open();
		assert.equal(t.warnings.length, i + 1);
		places.push(t.warnings.at(-1)!.match(/The old one is in (.+)$/)![1]);
		assert.ok(!existsSync(state));
		// Shutdown, empty and off; then once more after it was used.
		review.save();
		review.on = true;
		review.save();
		assert.equal(statSync(state).mode & 0o777, 0o600);
		review.on = false;
		review.save();
		assert.ok(!existsSync(state), "the empty state itself is cleaned up");
		t.open().save();
		assert.equal(t.warnings.length, i + 1, "and it is not reported again");
	}
	assert.equal(places[0], `${state}.bad`);
	assert.equal(new Set(places).size, broken.length);
	for (const [i, place] of places.entries()) {
		assert.equal(t.get(place), broken[i]);
		assert.equal(statSync(place).mode & 0o777, 0o600);
	}
});

test("cleaning up leaves files that are not the review's", async () => {
	const t = setup();
	const dir = join(t.root, "state");
	t.review.save();
	t.put("someone's\n", join(dir, "other.txt"));
	t.review.on = false;
	t.review.save();
	assert.deepEqual(readdirSync(dir), ["other.txt"]);
	unlinkSync(join(dir, "other.txt"));
	t.review.save();
	assert.ok(!existsSync(dir));
	t.review.save();
	assert.deepEqual(t.warnings, []);
});

test("a broken state file that can't be put aside is not overwritten", async () => {
	const t = setup();
	const dir = join(t.root, "state");
	const state = join(dir, "state.json");
	mkdirSync(dir);
	t.put("{", state);
	chmodSync(dir, 0o500);
	const review = t.open();
	assert.match(t.warnings.at(-1)!, /could not be moved/);
	assert.doesNotMatch(t.warnings.at(-1)!, /The old one is in/);
	review.on = true;
	review.save();
	assert.match(t.warnings.at(-1)!, /not saved/);
	assert.equal(t.get(state), "{");
	chmodSync(dir, 0o700);
	review.save();
	assert.equal(t.get(`${state}.bad`), "{");
	assert.equal(t.open().on, true);
});

/** Things that may be in the way of the review's files: links, and folders. `intact` checks that nothing touched them. */
function obstacles(root: string) {
	const innocent = join(root, "innocent.txt");
	const text = '{"on":true,"files":[]}';
	writeFileSync(innocent, text);
	chmodSync(innocent, 0o644);
	const untouched = () => {
		assert.equal(readFileSync(innocent, "utf8"), text);
		assert.equal(statSync(innocent).mode & 0o777, 0o644);
	};
	const linkTo = (target: string) => ({
		put: (place: string) => symlinkSync(target, place),
		intact: (place: string) => (assert.equal(readlinkSync(place), target), untouched()),
	});
	return {
		link: linkTo(innocent),
		"broken link": linkTo(join(root, "nowhere.txt")),
		folder: {
			put: (place: string) => (mkdirSync(place), chmodSync(place, 0o755), writeFileSync(join(place, "inside.txt"), "x")),
			intact: (place: string) => {
				assert.equal(statSync(place).mode & 0o777, 0o755);
				assert.deepEqual(readdirSync(place), ["inside.txt"]);
			},
		},
	};
}

for (const name of ["state.json", "state.json.new"]) {
	test(`${name} that is a link or a folder is left alone, and nothing is saved`, () => {
		for (const kind of ["link", "broken link", "folder"] as const) {
			const t = setup();
			const dir = join(t.root, "state");
			const place = join(dir, name);
			mkdirSync(dir);
			const obstacle = obstacles(t.root)[kind];
			obstacle.put(place);
			const review = t.open();
			assert.equal(review.on, false, `${kind}: not read`);
			for (const on of [true, false]) {
				review.on = on;
				review.save();
				assert.match(t.warnings.at(-1)!, /not saved.*not a file of the review/, kind);
				obstacle.intact(place);
				assert.deepEqual(readdirSync(dir), [name], kind);
			}
			assert.ok(!existsSync(join(t.root, "nowhere.txt")));

			// Also when it got there later.
			rmSync(place, { recursive: true });
			review.on = true;
			review.save();
			assert.equal(t.open().on, true, kind);
			rmSync(place, { recursive: true, force: true });
			obstacle.put(place);
			review.save();
			assert.match(t.warnings.at(-1)!, /not saved/);
			obstacle.intact(place);
		}
	});
}

test("a fork leaves a link or a folder in the place of the state alone", () => {
	for (const kind of ["link", "broken link", "folder"] as const) {
		for (const side of ["from", "to"]) {
			const root = temp();
			const [from, to] = [join(root, "from"), join(root, "to")];
			mkdirSync(from);
			mkdirSync(to);
			writeFileSync(join(from, side === "from" ? "other.txt" : "state.json"), "{}");
			const obstacle = obstacles(root)[kind];
			const place = join(root, side, "state.json");
			obstacle.put(place);
			moveState(from, to);
			obstacle.intact(place);
			if (side === "from") assert.deepEqual(readdirSync(to), [], kind);
			else assert.equal(readFileSync(join(from, "state.json"), "utf8"), "{}", kind);
		}
	}
});

test("the state is private, whatever an earlier file allowed, and another name of a file keeps its permissions", () => {
	const t = setup();
	const state = join(t.root, "state", "state.json");
	mkdirSync(join(t.root, "state"));
	writeFileSync(`${state}.new`, "left by a crash");
	chmodSync(`${state}.new`, 0o644);
	t.review.save();
	assert.equal(statSync(state).mode & 0o777, 0o600);
	assert.equal(t.open().on, true);

	const innocent = join(t.root, "innocent.txt");
	writeFileSync(innocent, "{");
	chmodSync(innocent, 0o644);
	rmSync(state);
	linkSync(innocent, state);
	t.open();
	assert.equal(t.get(`${state}.bad`), "{");
	assert.equal(statSync(innocent).mode & 0o777, 0o644);
	assert.equal(t.get(innocent), "{");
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
