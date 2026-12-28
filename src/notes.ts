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

const LINES = 40;

export function label(path: string, cwd: string): string {
	const short = relative(cwd, path);
	return short.startsWith("..") || isAbsolute(short) ? path : short;
}

export function noteText(notes: Note[], cwd: string): string {
	const parts = notes.map((note) => {
		const what = note.kept
			? "the user had edited this change; the file now has the user's version"
			: note.created
				? "new file, now deleted"
				: "now undone";
		const more = note.diff.length - LINES;
		const diff = more > 1 ? [...note.diff.slice(0, LINES), `… ${more} more lines`] : note.diff;
		const fence = "`".repeat(Math.max(3, ...diff.flatMap((line) => [...line.matchAll(/`+/g)].map((run) => run[0].length + 1))));
		return [
			`${label(note.path, cwd)}, line ${note.line} (${what}):`,
			`${fence}diff\n${diff.join("\n")}\n${fence}`,
			...(note.comment ? [`The user's comment: ${note.comment}`] : []),
		].join("\n");
	});
	return [
		"The user reviewed your edits and rejected the following changes.",
		...parts,
		"The files on disk differ from what you last saw: read them again before you edit them. Do not make these changes again" +
			`${notes.some((it) => it.comment) ? ", except as the user's comments ask" : ""}.`,
	].join("\n\n");
}
