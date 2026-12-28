import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { type Note, noteText } from "../src/notes.ts";
import { Review } from "../src/review.ts";
import { temp } from "./helpers.ts";

/** The budget that docs/protocol.md promises. */
const BUDGET = 16_000;
const note = (more: Partial<Note> = {}): Note => ({ path: "/w/a.txt", line: 1, diff: ["-old", "+new"], created: false, kept: false, ...more });
const many = (n: number, make: (i: number) => Partial<Note> = () => ({})) => Array.from({ length: n }, (_, i) => note({ line: i + 1, diff: [`-before${i}`, `+after${i}`], ...make(i) }));
const number = (text?: string) => Number((text ?? "0").replaceAll(",", ""));

/** Within the budget, with whole Markdown, the instructions, and counts that add up. */
function check(notes: Note[], what = ""): string {
	const text = noteText(notes, "/w");
	assert.ok(text.length <= BUDGET, `${what}: ${text.length} characters`);
	assert.ok((text as any).isWellFormed(), `${what}: half a character`);
	assert.match(text, /^The user reviewed your edits and rejected the following changes\./);
	assert.match(text, /read them again before you edit them\. Do not make these changes again/);
	let fence: string | undefined;
	let shown = 0;
	let instructed = false;
	for (const line of text.split(/\r\n|\r|\n/)) {
		// Raw HTML would swallow what follows just as a fence does.
		if (!fence) assert.doesNotMatch(line, /^ {0,3}</, what);
		const run = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
		if (!fence && run) fence = run[1];
		else if (fence && run && run[1][0] === fence[0] && run[1].length >= fence.length && !run[2].trim()) fence = undefined;
		else if (!fence && /, line \d+ \(.*\):$/.test(line)) shown++;
		else if (!fence && line.startsWith("The files on disk differ")) instructed = true;
	}
	assert.equal(fence, undefined, `${what}: a fence is left open`);
	assert.ok(instructed, `${what}: the instructions are inside a block`);
	const omitted = number(/^Not shown above: ([\d,]+) more/m.exec(text)?.[1]);
	assert.equal(shown + omitted, notes.length, `${what}: shown and omitted changes`);
	if (text.includes("shortened")) {
		const [, changes, files] = /([\d,]+) rejected changes? in ([\d,]+) files?/.exec(text)!;
		assert.deepEqual([number(changes), number(files)], [notes.length, new Set(notes.map((it) => it.path)).size], what);
	}
	return text;
}

test("small feedback is exactly as before: undone, deleted, kept, comments, order", () => {
	const text = check([
		note({ path: "/w/b.txt", line: 3, comment: "Keep `it`." }),
		note({ created: true, diff: ["+one"] }),
		note({ path: "/else/c.md", kept: true, diff: ["+```js"] }),
		note({ line: 9, diff: Array.from({ length: 45 }, (_, i) => `+${i}`) }),
	]);
	assert.equal(
		text,
		`The user reviewed your edits and rejected the following changes.

b.txt, line 3 (now undone):
\`\`\`diff
-old
+new
\`\`\`
The user's comment: Keep \`it\`.

a.txt, line 1 (new file, now deleted):
\`\`\`diff
+one
\`\`\`

/else/c.md, line 1 (the user had edited this change; the file now has the user's version):
\`\`\`\`diff
+\`\`\`js
\`\`\`\`

a.txt, line 9 (now undone):
\`\`\`diff
${Array.from({ length: 40 }, (_, i) => `+${i}`).join("\n")}
… 5 more lines
\`\`\`

The files on disk differ from what you last saw: read them again before you edit them. Do not make these changes again, except as the user's comments ask.`,
	);
});

test("many changes in one file: a summary with the exact counts", () => {
	const text = check(many(5000));
	assert.match(text, /5,000 rejected changes in 1 file\b/);
	assert.match(text, /-before0\n\+after0\n/);
	const omitted = /^Not shown above: ([\d,]+) more/m.exec(text)![1];
	assert.ok(text.includes(`- a.txt: ${omitted} changes (now undone)`));
	assert.ok(text.length > BUDGET / 2, "the room is used");
});

test("many files: named as far as there is room, and undone, deleted and kept stay apart", () => {
	const text = check(many(3000, (i) => ({ path: i < 2990 ? "/w/big.txt" : `/w/late${i}.txt`, created: i === 2998, kept: i === 2999 })));
	assert.match(text, /in 11 files/);
	for (let i = 2990; i < 3000; i++) assert.ok(text.includes(`late${i}.txt`), `late${i}.txt`);
	assert.match(text, /late2998\.txt.*now deleted/);
	assert.match(text, /late2999\.txt.*user's version/);

	const crowd = check(many(4000, (i) => ({ path: `/w/${"deep/".repeat(20)}${i}.txt` })));
	const [, more] = /… and ([\d,]+) more files, not named here: read any file again before you edit it/.exec(crowd)!;
	const named = new Set(crowd.match(/\d+\.txt/g)).size;
	assert.equal(named + number(more), 4000);
});

test("comments come first, also when they are late or long", () => {
	const late = check(many(5000, (i) => (i === 4999 ? { comment: "Only the last one matters." } : {})));
	assert.match(late, /a\.txt, line 5000 [^]*The user's comment: Only the last one matters\./);
	assert.match(late, /except as the user's comments ask/);

	// A long comment leaves room for the others, and says that it was cut.
	const long = check(many(50, (i) => ({ comment: i === 0 ? "long ".repeat(20_000) : `Comment ${i}.` })));
	for (let i = 1; i < 50; i++) assert.ok(long.includes(`The user's comment: Comment ${i}.`), `comment ${i}`);
	assert.match(long, /long … \[[\d,]+ more characters\]/);

	// More than can fit: the latest are kept, and the rest are counted.
	const crowd = check(many(5000, (i) => ({ path: `/w/${i % 2}.txt`, comment: `Comment ${i}. ${"x".repeat(200)}` })));
	for (let i = 4980; i < 5000; i++) assert.ok(crowd.includes(`Comment ${i}.`), `comment ${i}`);
	const shown = crowd.match(/The user's comment: /g)!.length;
	assert.equal(number(/([\d,]+) of them with a comment that is not shown/.exec(crowd)![1]) + shown, 5000);
});

test("the same change many times, even as one object", () => {
	for (const comment of [undefined, "Why?", "long ".repeat(1000)]) {
		const text = check(Array(5000).fill(note({ comment })));
		assert.match(text, /5,000 rejected changes in 1 file\b/);
	}
});

test("comments and paths can't open a block that swallows what follows", () => {
	for (const n of [1, 2000]) {
		for (const open of ["```", "~~~", "   ```", "<!--", "<pre>", " <script>"]) {
			check(many(n, () => ({ comment: `explain\n${open}js\nunclosed` })), `${n} comments, ${open}`);
			check(many(n, () => ({ comment: `explain\r\n\r\n${open}js\runclosed\r${open}` })), `${n} comments, CR, ${open}`);
			check(many(n, () => ({ path: `/w/${open}x.txt` })), `${n} paths, ${open}`);
			check(many(n, () => ({ path: `/w/a\n${open}x.txt` })), `${n} paths, line break, ${open}`);
		}
	}
	const text = check([note({ path: "/w/```x.txt", comment: "explain\n```js\nunclosed" })]);
	assert.match(text, /^\.\/```x\.txt, line 1 /m, "still the path of the file");
	assert.match(text, /^The user's comment: explain\n {4}```js\n {4}unclosed$/m, "still the user's lines");
	check(many(2000, () => ({ comment: "\n".repeat(5000) })), "only line breaks");
});

test("one huge line, backticks and long paths", () => {
	const huge = check([note({ diff: [`-${"x".repeat(1e6)}`, `+${"y".repeat(1e6)}`] })]);
	assert.match(huge, /\n-xxx.*more characters\]\n\+yyy.*more characters\]\n/, "both sides are shown");
	for (const [what, line] of [
		["one run", "`".repeat(2e6)],
		["separate", "` ".repeat(1e6)],
		["just too long with its fences", "`".repeat(6000)],
		["emoji", "😀".repeat(1e5)],
		["emoji, shifted", `x${"😀".repeat(1e5)}`],
	]) {
		check([note({ diff: [`+${line}`], comment: "Why?" })], what);
		check(many(300, () => ({ diff: [`+${line}`] })), `${what}, many`);
		check([note({ comment: line })], `${what}, comment`);
	}
	check([note({ path: `/w/${"p".repeat(1e5)}` })], "path");
	check(many(500, (i) => ({ path: `/w/${"p".repeat(4000)}${i}`, comment: "c" })), "paths");
	// Only the lines that are shown are copied.
	const rewrite = [...Array(500_000).fill(`-${"a".repeat(600)}`), ...Array(500_000).fill("+wanted")];
	rewrite.slice = (from = 0, to = rewrite.length) => (assert.ok(to - from <= 100, "copies a long diff"), Array.prototype.slice.call(rewrite, from, to));
	assert.match(check([note({ diff: rewrite })], "many lines"), /more removed lines\n(\+wanted\n)+… 499,\d+ more added lines/);
	// A rewrite shows what was rejected too, not only what it replaced.
	assert.match(check(many(200, () => ({ diff: [...Array(100).fill(`-${"a".repeat(60)}`), ...Array(100).fill("+wanted")] }))), /\+wanted/);
});

test("random feedback stays within the budget, whole, and adds up", () => {
	let seed = 7;
	const random = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
	const pick = <T>(...them: T[]) => them[random(them.length)];
	const words = () => pick("a", "`", "```", "~~~", "😀", "é", "\r", "word ").repeat(random(pick(4, 60, 900, 20_000)));
	for (let round = 0; round < 400; round++) {
		const files = 1 + random(pick(2, 40, 900));
		const notes = many(1 + random(pick(3, 40, 900)), (i) => ({
			path: `/w/${pick("", "", "```", "~~~", "<!--")}${"d/".repeat(random(pick(3, 700)))}${random(files)}.txt`,
			diff: [...Array(random(pick(3, 60))).fill(`-${words()}`), ...Array(random(pick(3, 60))).fill(`+${words()}`), "+"],
			created: random(9) === 0,
			kept: random(9) === 0,
			...(random(pick(2, 50)) === 0 && { comment: `c${words()}\n${words()}` }),
		}));
		check(notes, `round ${round}`);
	}
});

test("feedback that did not arrive is sent again, together with what is new, within the budget", async () => {
	const root = temp();
	const file = join(root, "a.txt");
	const text = (n: number, word: string) => Array.from({ length: n }, (_, i) => `same${i}\n${word}${i}\n`).join("");
	const open = () => new Review(join(root, "state"));
	const review = open();
	review.on = true;
	writeFileSync(file, text(600, "before"));
	await review.write(file, text(600, "after"));
	await review.settleAll("reject");
	const first = review.take(root, () => false)!;
	assert.ok(first.content.length <= BUDGET);
	assert.match(first.content, /600 rejected changes in 1 file\b/);

	const again = open();
	assert.equal(again.take(root, () => false)!.content, first.content);
	await again.write(join(root, "b.txt"), "` ".repeat(1e6));
	const { token } = await again.view(join(root, "b.txt"), undefined);
	assert.ok((await again.act({ path: join(root, "b.txt"), token, action: "reject", scope: "file", comment: "No new file." })).ok);
	const both = open().take(root, () => false)!;
	assert.ok(both.content.length <= BUDGET);
	assert.match(both.content, /601 rejected changes in 2 files/);
	assert.match(both.content, /b\.txt, line 1 \(new file, now deleted\):[^]*The user's comment: No new file\./);
	assert.equal(open().take(root, (id) => id === both.details.id), undefined, "told once");
});
