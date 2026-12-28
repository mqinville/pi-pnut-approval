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
		const diff = note.diff.length > LINES + 1 ? [...note.diff.slice(0, LINES), `… ${note.diff.length - LINES} more lines`] : note.diff;
		// Before looking at the text: it can be of any length.
		if (diff.reduce((sum, line) => sum + line.length, note.comment?.length ?? 0) > room) return undefined;
		const part = [heading(note, cwd), fenced(diff), ...(note.comment ? [`The user's comment: ${note.comment}`] : [])].join("\n");
		room -= part.length + GAP.length;
		if (room < 0) return undefined;
		parts.push(part);
	}
	return parts;
}

/** Changes of one file that were rejected with the same comment: the whole file at once, for example. */
interface Remark {
	notes: Note[];
	comment: string;
}

function shortened(notes: Note[], cwd: string, room: number): string[] {
	const files = new Map<string, Note[]>();
	const remarks = new Map<string, Map<string, Remark>>();
	const all: Remark[] = []; // in order
	const remarkOf = (note: Note) => (note.comment ? remarks.get(note.path)?.get(note.comment) : undefined);
	for (const note of notes) {
		if (!files.has(note.path)) files.set(note.path, []);
		files.get(note.path)!.push(note);
		if (!note.comment) continue;
		if (!remarks.has(note.path)) remarks.set(note.path, new Map());
		const remark = remarkOf(note);
		if (remark) remark.notes.push(note);
		else {
			all.push({ notes: [note], comment: note.comment });
			remarks.get(note.path)!.set(note.comment, all.at(-1)!);
		}
	}
	const summary = `This message is shortened. In all: ${plural(notes.length, "rejected change")} in ${plural(files.size, "file")}.`;
	room -= summary.length + GAP.length + REST + GAP.length;

	const shown = new Map<Note, { heading: string; diff?: string; comment?: string }>();
	const NO_DIFF = "(diff not shown)";
	const size = (it: { heading: string; diff?: string; comment?: string }) =>
		it.heading.length + 1 + (it.diff ?? NO_DIFF).length + (it.comment ? it.comment.length + 1 : 0) + GAP.length;

	// Comments, each cut to the same length if they don't all fit. The latest ones, if that is not enough.
	const told = new Set<Remark>();
	const remarkPart = ({ notes, comment }: Remark, most: number) => ({
		heading: heading(notes[0], cwd),
		comment: `The user's comment${notes.length > 1 ? ` on ${plural(notes.length, "change")} in this file` : ""}: ${comment.length > most ? clip(comment, most).replace(/\s+/g, " ") : comment}`,
	});
	for (let most = COMMENTS / 2; ; most /= 2) {
		const parts = all.map((it) => remarkPart(it, most));
		const last = most <= 125;
		if (!last && parts.reduce((sum, it) => sum + size(it), 0) > COMMENTS) continue;
		let left = COMMENTS;
		for (let i = all.length - 1; i >= 0; i--) {
			left -= size(parts[i]);
			if (left < 0) break;
			room -= size(parts[i]);
			told.add(all[i]);
			shown.set(all[i].notes[0], parts[i]);
		}
		break;
	}

	// Diffs: of the changes with a comment, then one of every file, then the others in order. A change whose comment is
	// left out is not shown at all, as if there were none.
	const wanted = new Set([...shown.keys(), ...[...files.values()].map((it) => it[0]), ...notes]);
	const most = Math.max(600, Math.floor(room / notes.length));
	for (const note of wanted) {
		if (room < 60) break;
		const remark = remarkOf(note);
		if (remark && !told.has(remark)) continue;
		const known = shown.get(note);
		const part = {
			heading: heading(note, cwd),
			...(remark && { comment: `The user's comment: the same as for line ${remark.notes[0].line} of this file.` }),
			...known,
			diff: excerpt(note.diff, most),
		};
		const cost = size(part) - (known ? size(known) : 0);
		if (cost > room) continue;
		room -= cost;
		shown.set(note, part);
	}

	const parts = notes.flatMap((note) => {
		const it = shown.get(note);
		return it ? [[it.heading, it.diff ?? NO_DIFF, ...(it.comment ? [it.comment] : [])].join("\n")] : [];
	});
	const silent = all.reduce((sum, it) => sum + (told.has(it) ? 0 : it.notes.length), 0);
	return [summary, ...parts, ...rest(files, (note) => shown.has(note), silent, cwd)];
}

/** What is not shown, counted per file, in at most REST characters. */
function rest(files: Map<string, Note[]>, isShown: (note: Note) => boolean, silent: number, cwd: string): string[] {
	const left = [...files].map(([path, notes]) => ({ path, notes: notes.filter((it) => !isShown(it)), named: notes.some(isShown) })).filter((it) => it.notes.length);
	if (!left.length) return [];
	// Files that were not named yet come first.
	left.sort((p, q) => Number(p.named) - Number(q.named));
	const total = left.reduce((sum, it) => sum + it.notes.length, 0);
	const comments = silent ? `, ${count(silent)} of them with a comment that is not shown: ask the user about those` : "";
	const lines = [`Not shown above: ${count(total)} more in ${plural(left.length, "file")}${comments}.`];
	const more = (n: number) => `… and ${count(n)} more ${n === 1 ? "file" : "files"}, not named here: read any file again before you edit it.`;
	let room = REST - lines[0].length - 1 - more(left.length).length;
	for (const [i, { path, notes }] of left.entries()) {
		const kinds = new Map<string, number>();
		for (const note of notes) kinds.set(outcome(note), (kinds.get(outcome(note)) ?? 0) + 1);
		const what = kinds.size === 1 ? [...kinds.keys()][0] : [...kinds].map(([kind, n]) => `${count(n)}: ${kind}`).join("; ");
		const line = `- ${name(path, cwd)}: ${plural(notes.length, "change")} (${what})`;
		room -= line.length + 1;
		if (room < 0) {
			lines.push(more(left.length - i));
			break;
		}
		lines.push(line);
	}
	return [lines.join("\n")];
}

const outcome = (note: Note) =>
	note.kept ? "the user had edited this change; the file now has the user's version" : note.created ? "new file, now deleted" : "now undone";

const heading = (note: Note, cwd: string) => `${name(note.path, cwd)}, line ${note.line} (${outcome(note)}):`;

/** A path for the message: on one line, and only the end of one that is too long to be of use. */
function name(path: string, cwd: string): string {
	const text = label(path, cwd);
	const short = text.length > PATH ? `…${text.slice(1 - PATH).replace(/^[\uDC00-\uDFFF]/, "")}` : text;
	return short.replace(/[\r\n]/g, " ");
}

/** The start of both sides of a diff, in about `most` characters. */
function excerpt(diff: string[], most: number): string {
	const added = diff.findIndex((line) => line.startsWith("+"));
	const middle = added < 0 ? diff.length : added;
	const sides = [diff.slice(0, middle), diff.slice(middle)].filter((it) => it.length);
	return fenced(
		sides.flatMap((side) => {
			const out: string[] = [];
			let room = most / sides.length;
			while (out.length < side.length && out.length < LINES / sides.length && room > 0) {
				const line = clip(side[out.length], LINE);
				room -= line.length + 1;
				out.push(line);
			}
			const more = side.length - out.length;
			return more ? [...out, `… ${plural(more, `more ${side[0][0] === "+" ? "added" : "removed"} line`)}`] : out;
		}),
	);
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
