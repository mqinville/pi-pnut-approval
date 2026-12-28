import assert from "node:assert/strict";
import { test } from "node:test";
import { fold, type Rec, record, restored, settle, settleEvery } from "../src/changes.ts";
import { diff, split } from "../src/lines.ts";

const text = (...lines: (string | number)[]) => lines.map((line) => `${line}\n`);
const numbers = text(1, 2, 3, 4, 5, 6, 7, 8, 9);
const changes = (rec: Rec) => rec.changes;
const accept = (rec: Rec, i = 0) => settle(rec, i, "accept")!;
const reject = (rec: Rec, i = 0) => settle(rec, i, "reject")!;
const agent = (before: string[] | null, after: string[]) => record(undefined, before, after);

/** Small, repetitive files: the hard case for a diff. */
function random(seed: number) {
	const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
	const lines = (n: number) => Array.from({ length: Math.floor(next() * n) }, () => `${" ".repeat(Math.floor(next() * 2))}${"abc"[Math.floor(next() * 3)]}\n`);
	/** Replace a random range. */
	const edit = (x: string[]) => {
		const at = Math.floor(next() * (x.length + 1));
		return [...x.slice(0, at), ...lines(4), ...x.slice(at + Math.floor(next() * 3))];
	};
	return { next, lines, edit };
}

test("splitting keeps the exact text", () => {
	for (const it of ["", "a", "a\n", "a\r\nb", "\n\n", "a\n\nb\n"]) assert.equal(split(it).join(""), it);
});

test("diff: rebuilds the new text, with unchanged lines between hunks", () => {
	const { lines, edit } = random(1);
	for (let i = 0; i < 3000; i++) {
		const x = lines(12);
		const y = i % 2 ? lines(12) : edit(edit(x));
		const out: string[] = [];
		let [at, to] = [0, 0];
		for (const { a, b, c, d } of diff(x, y)) {
			assert.ok(at === 0 || a > at, "separated");
			assert.deepEqual(x.slice(at, a), y.slice(to, c));
			out.push(...x.slice(at, a), ...y.slice(c, d));
			[at, to] = [b, d];
		}
		assert.deepEqual([...out, ...x.slice(at)], y);
	}
});

test("diff: large rewrites stay fast and keep what is common", () => {
	const x = Array.from({ length: 20000 }, (_, i) => `x${i}\n`);
	const y = x.map((line, i) => (i % 2 ? line : `y${i}\n`));
	const start = Date.now();
	assert.equal(diff(x, y).length, 10000);
	assert.equal(diff(x, x.map((_, i) => `z${i}\n`)).length, 1);
	assert.ok(Date.now() - start < 3000, `${Date.now() - start} ms`);
});

test("diff: an added function is shown whole", () => {
	const x = split("f() {\n  1\n}\n\ng() {\n  2\n}\n");
	const y = split("f() {\n  1\n}\n\nh() {\n  3\n}\n\ng() {\n  2\n}\n");
	const [hunk] = diff(x, y);
	assert.equal(y.slice(hunk.c, hunk.d).join(""), "h() {\n  3\n}\n\n");
});

test("several changes in one file are settled one by one", () => {
	let rec = agent(numbers, text(1, "two", 3, 4, "five", 6, 7, 9));
	assert.equal(changes(rec).length, 3);
	rec = accept(rec);
	rec = reject(rec);
	assert.deepEqual(rec.last, text(1, "two", 3, 4, 5, 6, 7, 9));
	assert.equal(changes(rec).length, 1);
	rec = reject(rec);
	assert.deepEqual(rec.last, text(1, "two", 3, 4, 5, 6, 7, 8, 9));
	assert.equal(changes(rec).length, 0);
});

test("the user's own edits are not reviewed and survive a reject", () => {
	let rec = agent(numbers, text(1, "two", 3, 4, 5, 6, 7, 8, 9));
	rec = fold(rec, text(0, 1, "two", 3, 4, 5, 6, "seven", 9));
	assert.equal(changes(rec).length, 1);
	assert.equal(changes(rec)[0].mine, undefined);
	assert.deepEqual(reject(rec).last, text(0, 1, 2, 3, 4, 5, 6, "seven", 9));
});

test("the user's lines right next to a change are separate", () => {
	let rec = agent(numbers, text(1, 2, 3, "new", 4, 5, 6, 7, 8, 9));
	rec = fold(rec, text(1, 2, 3, "mine", "new", "too", 4, 5, 6, 7, 8, 9));
	assert.deepEqual(reject(rec).last, text(1, 2, 3, "mine", "too", 4, 5, 6, 7, 8, 9));
});

test("overlapping edits keep the user's text", () => {
	let rec = agent(numbers, text(1, "two", "three", "four", 5, 6, 7, 8, 9));
	const mine = text(1, "two", "THREE", "four", 5, 6, 7, 8, 9);
	rec = fold(rec, mine);
	const [change] = changes(rec);
	assert.ok(change.mine);
	assert.deepEqual(reject(rec).last, mine);
	// The agent then replaces that text: rejecting brings the user's version back, not the baseline.
	rec = record(rec, mine, text(1, "zwei", 5, 6, 7, 8, 9));
	assert.deepEqual(reject(rec).last, mine);
	assert.deepEqual(accept(rec).base, text(1, "zwei", 5, 6, 7, 8, 9));
});

test("undoing a change by hand resolves it", () => {
	const rec = fold(agent(numbers, text(1, "two", 3, 4, 5, 6, 7, 8, 9)), numbers);
	assert.equal(changes(rec).length, 0);
});

test("the agent restoring the baseline does not drop the user's version", () => {
	let rec = agent(text("original", 2, 3, 4), text("agent", 2, 3, 4));
	rec = record(rec, text("user", 2, 3, 4), text("original", 2, 3, 4));
	assert.equal(changes(rec).length, 1);
	assert.deepEqual(reject(rec).last, text("user", 2, 3, 4));
	assert.deepEqual(accept(rec).last, text("original", 2, 3, 4));
	assert.deepEqual(accept(rec).changes, []);
	// Edits elsewhere, right next to it and through it carry the version along.
	const elsewhere = fold(rec, text("original", 2, 3, "mine"));
	assert.deepEqual(reject(elsewhere).last, text("user", 2, 3, "mine"));
	const beside = record(rec, rec.last, text("original", "two", 3, 4));
	assert.equal(changes(beside).length, 1);
	assert.deepEqual(reject(beside).last, text("user", 2, 3, 4));
	const back = record(beside, beside.last, text("original", 2, 3, 4));
	assert.deepEqual(reject(back).last, text("user", 2, 3, 4));
	const again = record(record(back, back.last, text("agent", 2, 3, 4)), text("agent", 2, 3, 4), text("original", 2, 3, 4));
	assert.deepEqual(reject(again).last, text("user", 2, 3, 4));
	// The user restoring the baseline is a decision, also when an older version of theirs was protected.
	const other = record(rec, rec.last, text("other", 2, 3, 4));
	assert.deepEqual(changes(fold(other, text("original", 2, 3, 4))), []);
});

test("the agent removing what the user made of an added line keeps it recoverable", () => {
	let rec = agent(text(1, 2), text(1, "agent", 2));
	rec = record(rec, text(1, "user", 2), text(1, 2));
	assert.equal(changes(rec).length, 1, "an empty range on both sides");
	assert.deepEqual(reject(rec).last, text(1, "user", 2));
	assert.deepEqual(accept(rec).last, text(1, 2));
	rec = fold(rec, text("one", "two"));
	assert.deepEqual(accept(rec).last, text("one", "two"));
	// The other way round: the user removed a line that the agent then puts back.
	rec = record(agent(text(1, "original", 2), text(1, "agent", 2)), text(1, 2), text(1, "original", 2));
	assert.deepEqual(reject(rec).last, text(1, 2));
	assert.deepEqual(accept(rec).last, text(1, "original", 2));
});

test("a later edit of the user elsewhere in the change does not drop their protected text", () => {
	// One change of five lines, in which the user has edited the first one, and the agent took that back.
	for (const first of ["b1", "o1"]) {
		let rec = agent(text("o1", "o2", "o3", "o4", "o5"), text("a1", "a2", "a3", "a4", "a5"));
		rec = record(rec, text("user", "a2", "a3", "a4", "a5"), text(first, "a2", "a3", "a4", "a5"));
		rec = fold(rec, text(first, "a2", "a3", "mine", "a5"));
		assert.deepEqual(reject(rec).last, text("user", "a2", "a3", "mine", "a5"));
		assert.deepEqual(accept(rec).last, text(first, "a2", "a3", "mine", "a5"));
		// On the protected line itself, the last word counts.
		assert.deepEqual(reject(fold(rec, text("newer", "a2", "a3", "mine", "a5"))).last, text("newer", "a2", "a3", "mine", "a5"));
		assert.deepEqual(changes(fold(rec, text("o1", "o2", "o3", "o4", "o5"))).length, first === "o1" ? 1 : 0);
	}
	let rec = agent(null, text("a1", "a2", "a3"));
	rec = record(rec, text("user", "a2", "a3"), text("b1", "a2", "a3"));
	rec = fold(rec, text("b1", "a2", "mine"));
	assert.deepEqual(reject(rec).last, text("user", "a2", "mine"), "a created file too");
});

test("random histories: rejecting everything gives what it gave before an agent edit, and the user's last edit", () => {
	const { next, lines, edit } = random(11);
	const undoAll = (rec: Rec) => {
		for (let i = rec.changes.length - 1; i >= 0; i--) rec = reject(rec, i);
		return rec.last;
	};
	for (let i = 0; i < 10000; i++) {
		const start = lines(8);
		let rec = agent(start, edit(start));
		for (let step = 0; step < 8; step++) {
			const before = undoAll(rec);
			if (next() < 0.4) {
				const at = Math.floor(next() * (rec.last.length + 1));
				const to = at + Math.floor(next() * 3);
				const line = `user${i}-${step}\n`;
				/** Text of the user that only rejecting brings back, in changes that this edit is clear of. */
				const safe = rec.changes.filter((it) => it.d < at || it.c > to).flatMap((it) => it.mine ?? []);
				rec = fold(rec, [...rec.last.slice(0, at), line, ...rec.last.slice(to)]);
				const after = undoAll(rec);
				assert.ok(after.includes(line), "the last word of the user stays");
				for (const it of safe) if (it.startsWith("user")) assert.ok(after.includes(it), `${it} lost`);
			} else {
				// Going back to an earlier text is what makes a change look like nothing.
				rec = record(rec, rec.last, next() < 0.3 ? rec.base : next() < 0.3 ? start : edit(rec.last));
				assert.deepEqual(undoAll(rec), before);
			}
			for (const it of rec.changes) {
				const [old, now] = [rec.base.slice(it.a, it.b), rec.last.slice(it.c, it.d)].map((x) => x.join(""));
				assert.ok(old !== now || (it.mine && it.mine.join("") !== now), "no change without a difference");
			}
		}
	}
});

test("a created file is one change; rejecting deletes it unless the user edited it", () => {
	let rec = agent(null, text("a", "b"));
	assert.equal(changes(rec).length, 1);
	assert.equal(reject(rec), undefined);
	assert.equal(changes(agent(null, [])).length, 1, "an empty file");
	rec = fold(rec, text("a", "b", "mine"));
	assert.deepEqual(reject(rec).last, text("a", "b", "mine"));
	rec = record(rec, text("a", "b", "mine"), text("z"));
	assert.deepEqual(reject(rec).last, text("a", "b", "mine"));
	assert.deepEqual(accept(rec).base, text("z"));
});

test("an agent edit that moves lines around does not claim the user's", () => {
	let rec = agent(text("c"), text("a"));
	rec = fold(rec, text("mine", "a"));
	rec = record(rec, rec.last, text("c", "mine", "a"));
	assert.deepEqual(reject(rec, 0).last, text("mine", "a"));
	assert.deepEqual(reject(rec, 1).last, text("c", "mine", "c"));
});

test("a missing newline at the end does not glue lines together", () => {
	let rec = agent(["a\n", "b"], ["a\n", "b\n", "c\n"]);
	rec = fold(rec, ["a\n", "b\n", "c\n", "mine\n"]);
	assert.equal(reject(rec).last.join(""), "a\nb\nmine\n");
	assert.equal(reject(rec).base.join(""), "a\nb\nmine\n");
});

test("files with more lines than a call can have arguments", () => {
	const big = Array.from({ length: 300000 }, (_, i) => `${i}\n`);
	let rec = agent(big, ["new\n", ...big]);
	rec = fold(rec, [...rec.last, "mine\n"]);
	assert.equal(reject(rec).last.length, big.length + 1);
	assert.equal(agent([], big).changes.length, 1);
});

test("random histories: no line of the user is lost, and settling is exact", () => {
	const { next, lines, edit } = random(7);
	/** The baseline may have the newline that the last line of the file lacks. */
	const bare = (x: string[]) => x.map((line) => line.replace(/\n$/, ""));
	for (let i = 0; i < 20000; i++) {
		/** The text, now and then without a newline at the end. */
		const open = (x: string[]) => {
			const text = x.map((line) => (line.endsWith("\n") ? line : `${line}\n`)).join("");
			return next() < 0.3 ? text.slice(0, -1) : text;
		};
		const start = split(open(lines(14)));
		let rec = agent(start, split(open(edit(start))));
		let user = 0;
		for (let step = 0; step < 6; step++) {
			if (next() < 0.5) rec = record(rec, rec.last, split(open(edit(rec.last))));
			else {
				const at = Math.floor(next() * (rec.last.length + 1));
				rec = fold(rec, split(open([...rec.last.slice(0, at), `user${user++}\n`, ...rec.last.slice(at + Math.floor(next() * 2))])));
			}
			// The changes describe exactly the difference between the baseline and the file.
			let [a, c] = [0, 0];
			for (const it of rec.changes) {
				assert.deepEqual(bare(rec.base.slice(a, it.a)), bare(rec.last.slice(c, it.c)));
				assert.ok(a === 0 || it.a > a, "separated");
				[a, c] = [it.b, it.d];
			}
			assert.deepEqual(bare(rec.base.slice(a)), bare(rec.last.slice(c)));
		}
		const kept = rec.last.map((line) => line.trimEnd()).filter((line) => line.startsWith("user"));
		while (rec.changes.length) {
			const count = rec.changes.length;
			// Never lost to a reject, unless it brings back an older version the agent had overwritten.
			const index = Math.floor(next() * count);
			const older = rec.changes[index].mine;
			rec = settle(rec, index, next() < 0.7 ? "reject" : "accept")!;
			assert.equal(rec.changes.length, count - 1);
			if (older) break;
			for (const line of kept) assert.ok(split(rec.last.join("")).some((it) => it.trimEnd() === line), `${line} lost`);
		}
		if (!rec.changes.length) assert.deepEqual(bare(rec.base), bare(rec.last));
		assert.ok(rec.last.slice(0, -1).every((line) => line.endsWith("\n")), "no glued lines");
	}
});

/** What settling every change means: one by one, from the last to the first. */
function oneByOne(rec: Rec, action: "accept" | "reject"): Rec | undefined {
	let now: Rec | undefined = rec;
	for (let i = rec.changes.length - 1; i >= 0; i--) now = settle(now!, i, action);
	return now;
}

test("settling every change at once: line endings follow the first line as it was at each change", () => {
	// The text of the user has no newline at the end, and the agent then added lines after it.
	for (const [first, agentFirst] of [["a\r\n", "A\n"], ["a\n", "A\r\n"], ["a\n", "a\n"], ["a\r\n", "a\r\n"]]) {
		let rec = record(undefined, [first, "b\n", "c\n"], [agentFirst, "b\n", "C\n"]);
		rec = fold(rec, [agentFirst, "b\n", "mine"]);
		rec = record(rec, rec.last, [agentFirst, "b\n", "C\n", "d\n"]);
		rec = fold(rec, [...rec.last, "e\n"]);
		assert.equal(rec.changes.length, first === agentFirst ? 1 : 2);
		const expected = [first, "b\n", `mine${agentFirst.endsWith("\r\n") ? "\r\n" : "\n"}`, "e\n"];
		assert.deepEqual(oneByOne(rec, "reject")!.last, expected);
		assert.deepEqual(settleEvery(rec, "reject")!.last, expected);
	}
});

test("random histories: settling every change at once is the same as one by one", () => {
	const { next } = random(23);
	const pick = <T>(...them: T[]) => them[Math.floor(next() * them.length)];
	const some = (n: number, word: string) => Array.from({ length: Math.floor(next() * n) }, () => `${pick("a", "b", "c", word)}${pick("\n", "\n", "\r\n")}`);
	/** Replace a random range, often at one of the ends, and now and then leave out the last newline. */
	const edit = (x: string[], word: string) => {
		const at = pick(0, x.length, Math.floor(next() * (x.length + 1)));
		const text = split([...x.slice(0, at), ...some(4, word), ...x.slice(at + Math.floor(next() * 3))].map((it) => (it.endsWith("\n") ? it : `${it}\n`)).join(""));
		if (text.length && next() < 0.4) text.push(text.pop()!.replace(/\r?\n$/, "") || "z");
		return text;
	};
	const seen = { many: 0, mine: 0, open: 0, deleted: 0, created: 0, emptied: 0, endings: 0 };
	for (let i = 0; i < 20000; i++) {
		const start = next() < 0.15 ? null : edit(some(14, "start"), "start");
		let rec = record(undefined, start, edit(start ?? [], "agent"));
		for (let step = pick(0, 4, 8, 16); step > 0; step--) rec = next() < 0.5 ? record(rec, rec.last, edit(rec.last, `agent${step}`)) : fold(rec, edit(rec.last, `user${step}`));
		if (!rec.changes.length) continue;
		const before = structuredClone(rec);
		for (const action of ["accept", "reject"] as const) {
			const [expected, now] = [oneByOne(rec, action), settleEvery(rec, action)];
			assert.deepEqual(now?.last, expected?.last, JSON.stringify([action, rec]));
			assert.deepEqual(now?.changes, expected?.changes);
			if (action === "accept") continue;
			seen.many += Number(rec.changes.length > 2);
			seen.mine += Number(rec.changes.some((it) => it.mine));
			seen.open += Number(rec.changes.some((it) => it.d < rec.last.length && it.mine?.length && !it.mine.at(-1)!.endsWith("\n")));
			seen.created += Number(rec.created && !!now);
			seen.deleted += Number(!now);
			seen.emptied += Number(now?.last.length === 0);
			const ending = (x?: string[]) => x?.[0]?.endsWith("\r\n");
			seen.endings += Number(rec.changes.length > 1 && !!now && ending(now.last) !== ending(rec.last) && rec.changes.slice(1).some((it) => restored(rec, it).join("") !== (it.mine ?? rec.base.slice(it.a, it.b)).join("")));
		}
		assert.deepEqual(rec, before, "the record is left as it was: settling can still fail");
	}
	for (const [what, n] of Object.entries(seen)) assert.ok(n > 10, `${what}: ${n}`);
});
