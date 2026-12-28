import { diff, type Hunk } from "./lines.ts";

/** A pending change: baseline lines [a, b) became lines [c, d) of the file. */
export interface Change extends Hunk {
	/** What rejecting leaves, if that is not the baseline: text of the user that overlapped the change. */
	mine?: string[];
}

/** A file under review. See docs/protocol.md. */
export interface Rec {
	/** The agent created the file: it is one change, and rejecting it deletes the file. */
	created: boolean;
	/** The file with every pending change rejected. */
	base: string[];
	/** The content last seen on disk. */
	last: string[];
	/** In order, and never touching. */
	changes: Change[];
}

export const same = (x: string[], y: string[]) => x.length === y.length && x.every((line, i) => line === y[i]);

/** The agent wrote the file. `before` is what was there just before, or null for no file. */
export function record(rec: Rec | undefined, before: string[] | null, after: string[]): Rec {
	if (!rec) {
		if (before) rec = { created: false, base: before, last: before, changes: [] };
		else return { created: true, base: [], last: after, changes: [{ a: 0, b: 0, c: 0, d: after.length }] };
	}
	return compose(before ? fold(rec, before) : rec, after, true);
}

/** Someone other than the agent edited the file: that goes into the baseline, or into `mine` where it overlaps a change. */
export const fold = (rec: Rec, next: string[]): Rec => compose(rec, next, false);

/**
 * Apply an edit, last → next, to the review. The changes are carried along instead of comparing the baseline with the
 * file again: a new comparison could pair the lines differently and take a line of the user for one of the agent.
 */
function compose(rec: Rec, next: string[], agent: boolean): Rec {
	if (same(rec.last, next)) return rec;
	if (rec.created) {
		const old = rec.changes[0].mine;
		const mine = agent ? old : old ? carry(old, rec.last, next) : next;
		return { ...rec, last: next, changes: [{ a: 0, b: 0, c: 0, d: next.length, ...(mine && { mine }) }] };
	}
	const { base, last } = rec;
	type Item = { from: number; to: number; change?: Change; edit?: Hunk };
	const items: Item[] = [
		...rec.changes.map((change) => ({ from: change.c, to: change.d, change })),
		...diff(last, next).map((edit) => ({ from: edit.a, to: edit.b, edit })),
	];
	items.sort((p, q) => p.from - q.from || p.to - q.to);
	const groups: { from: number; to: number; changes: Change[]; edits: Hunk[] }[] = [];
	for (const item of items) {
		let group = groups.at(-1);
		// An edit of the user that only touches a change is separate, except when both are at the same point between
		// two lines: their order would be a guess.
		const point = group && item.from === item.to && group.from === group.to && item.from === group.from;
		if (!group || !(item.from < group.to || point || (agent && item.from === group.to))) {
			groups.push((group = { from: item.from, to: item.to, changes: [], edits: [] }));
		}
		group.to = Math.max(group.to, item.to);
		if (item.change) group.changes.push(item.change);
		if (item.edit) group.edits.push(item.edit);
	}
	// Pieces of the new baseline. Joined at the end: a file can have more lines than a call can have arguments.
	const pieces: string[][] = [];
	let start = 0;
	const add = (piece: string[]) => {
		pieces.push(piece);
		start += piece.length;
	};
	const changes: Change[] = [];
	let copied = 0;
	let shift = 0; // from the baseline to last
	let editShift = 0; // from last to next
	for (const group of groups) {
		const [a, c] = [group.from - shift, group.from + editShift];
		for (const it of group.changes) shift += growth(it);
		for (const it of group.edits) editShift += growth(it);
		const [b, d] = [group.to - shift, group.to + editShift];
		add(base.slice(copied, a));
		const text = next.slice(c, d);
		if (!agent && group.changes.length === 0) add(text);
		else {
			let mine = group.changes.some((it) => it.mine) ? rejected(base, a, b, group.changes) : undefined;
			if (!agent && group.edits.length) mine = mine ? carry(mine, last.slice(group.from, group.to), text) : text;
			changes.push({ a: start, b: start + b - a, c, d, ...(mine && { mine }) });
			add(base.slice(a, b));
		}
		copied = b;
	}
	add(base.slice(copied));
	return tidy({ created: false, base: whole(pieces), last: next, changes });
}

/**
 * The user edited last → next inside a change that already protects `mine`. Only where that edit overlaps what the agent
 * did to `mine` does it replace the protected text; elsewhere it is added to it.
 */
function carry(mine: string[], last: string[], next: string[]): string[] {
	const rec = compose({ created: false, base: mine, last, changes: diff(mine, last) }, next, false);
	return rejected(rec.base, 0, rec.base.length, rec.changes);
}

/** Join changes that touch, split those with unchanged lines inside, and drop those with nothing to decide. */
function tidy(rec: Rec): Rec {
	const joined: Change[] = [];
	for (const it of rec.changes) {
		const previous = joined.at(-1);
		if (!previous || it.a > previous.b) {
			joined.push(it);
			continue;
		}
		const mine = previous.mine || it.mine ? rejected(rec.base, previous.a, it.b, [previous, it]) : undefined;
		joined[joined.length - 1] = { a: previous.a, b: it.b, c: previous.c, d: it.d, ...(mine && { mine }) };
	}
	const changes = joined.flatMap((it) => {
		const [old, text] = [rec.base.slice(it.a, it.b), rec.last.slice(it.c, it.d)];
		// The agent can put the baseline back over text of the user. Only rejecting brings that text back, so it stays a change.
		if (it.mine) return same(old, text) && same(it.mine, text) ? [] : [it];
		return diff(old, text).map(({ a, b, c, d }) => ({ a: a + it.a, b: b + it.a, c: c + it.c, d: d + it.c }));
	});
	return { ...rec, changes };
}

const growth = ({ a, b, c, d }: Hunk) => d - c - (b - a);

/** What rejecting `changes` leaves of baseline lines [a, b). */
function rejected(base: string[], a: number, b: number, changes: Change[]): string[] {
	const pieces: string[][] = [];
	let at = a;
	for (const it of changes) {
		pieces.push(base.slice(at, it.a), it.mine ?? base.slice(it.a, it.b));
		at = it.b;
	}
	return whole([...pieces, base.slice(at, b)]);
}

/** Join pieces of a file. A last line without a newline gets one if something now follows it. */
function whole(pieces: string[][]): string[] {
	const lines = pieces.flat();
	const end = lines[0]?.endsWith("\r\n") ? "\r\n" : "\n";
	return lines.map((line, i) => (i < lines.length - 1 && !line.endsWith("\n") ? line + end : line));
}

/** The lines that rejecting a change leaves in its place. */
export function restored({ base, last }: Rec, { a, b, c, d, mine }: Change): string[] {
	const text = mine ?? base.slice(a, b);
	if (d === last.length || !text.length || text.at(-1)!.endsWith("\n")) return text;
	return whole([last.slice(0, c), text, last.slice(d)]).slice(c, c + text.length);
}

/**
 * Settle every change, as settle() would from the last one to the first, but without copying the file for each of them.
 * Without a result the file has to be deleted.
 */
export function settleEvery(rec: Rec, action: "accept" | "reject"): Rec | undefined {
	const { base, last } = rec;
	if (action === "accept") return { created: false, base: last, last, changes: [] };
	const [first, ...others] = rec.changes;
	const pieces: string[][] = [];
	let at = 0;
	for (const { a, b, c, d, mine } of others) {
		pieces.push(last.slice(at, c), mine ?? base.slice(a, b));
		at = d;
	}
	// The first change can bring another first line, and with it another line ending for a newline that is added. So it
	// comes after the others.
	const now = settle({ ...rec, last: whole([...pieces, last.slice(at)]), changes: [first] }, 0, action);
	return now && { ...now, base: now.last };
}

/** Settle change `index`. Without a result the file has to be deleted. */
export function settle(rec: Rec, index: number, action: "accept" | "reject"): Rec | undefined {
	const { a, b, c, d, mine } = rec.changes[index];
	if (action === "reject" && rec.created && !mine) return undefined;
	const text = action === "accept" ? rec.last.slice(c, d) : restored(rec, rec.changes[index]);
	const [inBase, inLast] = [text.length - (b - a), text.length - (d - c)];
	return {
		created: false,
		base: whole([rec.base.slice(0, a), text, rec.base.slice(b)]),
		last: whole([rec.last.slice(0, c), text, rec.last.slice(d)]),
		changes: rec.changes.flatMap((it, i) => {
			if (i === index) return [];
			return [i < index ? it : { ...it, a: it.a + inBase, b: it.b + inBase, c: it.c + inLast, d: it.d + inLast }];
		}),
	};
}
