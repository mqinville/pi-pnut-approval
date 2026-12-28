import { isAbsolute, relative } from "node:path";

/** A rejected change. */
export interface Note {
	path: string;
	line: number;
	diff: string[];
	/** The agent had created the file, so it was deleted. */
	created: boolean;
	/** The user had edited the same lines, and that text was kept. */
	kept: boolean;
	comment?: string;
}

/** The most characters a message to the agent has, everything included. See "Telling the agent" in docs/protocol.md. */
const BUDGET = 16_000;
/** Lines of a diff that are shown. */
const LINES = 40;

// Only in a message that has to be shortened: the most characters for all comments with their headings, for the list of
// what is not shown, for one line of a diff, and for one path.
const COMMENTS = 8000;
const REST = 2500;
const LINE = 500;
const PATH = 500;

const INTRO = "The user reviewed your edits and rejected the following changes.";
const GAP = "\n\n";

export function label(path: string, cwd: string): string {
	const short = relative(cwd, path);
	return short.startsWith("..") || isAbsolute(short) ? path : short;
}

/**
 * The message about rejected changes, never longer than BUDGET. What fits is told in full. Otherwise comments come first,
 * then as many diffs as there is room for, and the rest is counted per file.
 */
export function noteText(notes: Note[], cwd: string): string {
	const outro =
		"The files on disk differ from what you last saw: read them again before you edit them. Do not make these changes again" +
		`${notes.some((it) => it.comment) ? ", except as the user's comments ask" : ""}.`;
	const room = BUDGET - INTRO.length - outro.length - GAP.length;
	return [INTRO, ...(inFull(notes, cwd, room) ?? shortened(notes, cwd, room)), outro].join(GAP);
}

/** Every change with its comment, or undefined if that takes more than `room`. */
function inFull(notes: Note[], cwd: string, room: number): string[] | undefined {
	const parts: string[] = [];
	for (const note of notes) {
		const more = note.diff.length - LINES;
		const diff = more > 1 ? [...note.diff.slice(0, LINES), `… ${more} more lines`] : note.diff;
		// Before looking at the text: it can be of any length.
		if (diff.reduce((sum, line) => sum + line.length, note.comment?.length ?? 0) > room) return undefined;
		const part = describe(note, cwd, fenced(diff));
		room -= part.length + GAP.length;
		if (room < 0) return undefined;
		parts.push(part);
	}
	return parts;
}

function shortened(notes: Note[], cwd: string, room: number): string[] {
	const files = new Map(notes.map((it, i) => [it.path, i])); // with the last change of each
	const summary = `This message is shortened. In all: ${plural(notes.length, "rejected change")} in ${plural(files.size, "file")}.`;
	room -= summary.length + REST + 2 * GAP.length;
	/** What is shown, at the index of its note. */
	const parts: (string | undefined)[] = notes.map(() => undefined);

	// Comments, all cut to the same length if they don't fit. If that is not enough, the latest ones.
	const commented = notes.flatMap((it, i) => (it.comment ? [i] : [])).reverse();
	let most = COMMENTS / 2;
	const part = (i: number) => describe(notes[i], cwd, "(diff not shown)", most);
	while (most > 125 && commented.reduce((sum, i) => sum + part(i).length + GAP.length, 0) > COMMENTS) most /= 2;
	let left = COMMENTS;
	for (const i of commented) {
		const text = part(i);
		left -= text.length + GAP.length;
		if (left < 0) break;
		room -= text.length + GAP.length;
		parts[i] = text;
	}

	// Diffs: of those changes, then of one in every file, then of the others in order.
	const each = Math.max(600, room / notes.length);
	for (const i of new Set([...commented, ...files.values(), ...notes.keys()])) {
		if (room < 60) break; // less than any diff takes
		if (notes[i].comment && !parts[i]) continue; // not without its comment
		const text = describe(notes[i], cwd, excerpt(notes[i].diff, each), most);
		const cost = text.length - (parts[i]?.length ?? -GAP.length);
		if (cost > room) continue;
		room -= cost;
		parts[i] = text;
	}
	return [summary, ...parts.filter((it) => it !== undefined), ...rest(notes.filter((_, i) => !parts[i]), cwd)];
}

/** The changes that are not shown, counted per file, in at most REST characters. */
function rest(notes: Note[], cwd: string): string[] {
	if (!notes.length) return [];
	const files = new Map<string, Map<string, number>>();
	for (const note of notes) {
		const kinds = files.get(note.path) ?? new Map<string, number>();
		files.set(note.path, kinds.set(outcome(note), (kinds.get(outcome(note)) ?? 0) + 1));
	}
	const silent = notes.filter((it) => it.comment).length;
	const comments = silent ? `, ${count(silent)} of them with a comment that is not shown: ask the user about those` : "";
	const lines = [`Not shown above: ${count(notes.length)} more in ${plural(files.size, "file")}${comments}.`];
	const unnamed = () => `… and ${plural(files.size - lines.length + 1, "more file")}, not named here: read any file again before you edit it.`;
	let room = REST - lines[0].length - 1 - unnamed().length;
	for (const [path, kinds] of files) {
		const line = `- ${name(path, cwd)}: ${[...kinds].map(([kind, n]) => `${plural(n, "change")} (${kind})`).join(", ")}`;
		room -= line.length + 1;
		if (room < 0) {
			lines.push(unnamed());
			break;
		}
		lines.push(line);
	}
	return [lines.join("\n")];
}

const outcome = (note: Note) =>
	note.kept ? "the user had edited this change; the file now has the user's version" : note.created ? "new file, now deleted" : "now undone";

/** One change. Further lines of a comment are indented, so that they can't open a code block that swallows what follows. */
function describe(note: Note, cwd: string, diff: string, most = Number.POSITIVE_INFINITY): string {
	const comment = note.comment && `\nThe user's comment: ${clip(note.comment, most).replace(/\r\n?|\n/g, "\n    ")}`;
	return `${name(note.path, cwd)}, line ${note.line} (${outcome(note)}):\n${diff}${comment || ""}`;
}

/** A path at the start of a line: it can't break the line or open a block, and only the end of a very long one is told. */
function name(path: string, cwd: string): string {
	const text = label(path, cwd);
	const short = text.length > PATH ? `…${text.slice(1 - PATH).replace(/^[\uDC00-\uDFFF]/, "")}` : text;
	return short.replace(/[\r\n]/g, " ").replace(/^(?=\s*[`~<])/, "./");
}

/** The start of both sides of a diff, in about `most` characters. */
function excerpt(diff: string[], most: number): string {
	const added = diff.findIndex((line) => line.startsWith("+"));
	const middle = added < 0 ? diff.length : added;
	const lines: string[] = [];
	for (const [from, to, side] of [[0, middle, "removed"], [middle, diff.length, "added"]] as const) {
		let room = most / 2;
		let i = from;
		for (; i < to && i < from + LINES / 2 && room > 0; i++) {
			lines.push(clip(diff[i], LINE));
			room -= lines.at(-1)!.length + 1;
		}
		if (i < to) lines.push(`… ${plural(to - i, `more ${side} line`)}`);
	}
	return fenced(lines);
}

/** A code block. The fence is longer than any run of backticks in it. */
function fenced(lines: string[]): string {
	let longest = 2;
	for (const line of lines) for (const run of line.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
	const fence = "`".repeat(longest + 1);
	return `${fence}diff\n${lines.join("\n")}\n${fence}`;
}

/** At most `most` characters, and what is missing. Does not cut a character in half. */
function clip(text: string, most: number): string {
	if (text.length <= most) return text;
	const start = text.slice(0, most - 40).replace(/[\uD800-\uDBFF]$/, "");
	return `${start}… [${count(text.length - start.length)} more characters]`;
}

const count = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, word: string) => `${count(n)} ${word}${n === 1 ? "" : "s"}`;
