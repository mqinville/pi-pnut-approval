/** Lines [a, b) of the old text were replaced by lines [c, d) of the new one. */
export interface Hunk {
	a: number;
	b: number;
	c: number;
	d: number;
}

/** Lines with their endings, so joining them gives back the exact text. */
export const split = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

/** Edit distance at which Myers' algorithm gives up; its memory grows with the square of it. */
const LIMIT = 800;

/** Line diff. Hunks are in order and always have an unchanged line between them. */
export function diff(x: string[], y: string[]): Hunk[] {
	const out: Hunk[] = [];
	walk(x, y, 0, x.length, 0, y.length, out);
	// In place: each hunk keeps clear of the one before it, which has already moved.
	out.forEach((hunk, i) => (out[i] = slide(x, y, hunk, out[i - 1], out[i + 1])));
	return out;
}

function walk(x: string[], y: string[], a: number, b: number, c: number, d: number, out: Hunk[]): void {
	while (a < b && c < d && x[a] === y[c]) a++, c++;
	while (a < b && c < d && x[b - 1] === y[d - 1]) b--, d--;
	if (a === b && c === d) return;
	if (a === b || c === d) return void out.push({ a, b, c, d });
	const matches = myers(x, y, a, b, c, d) ?? unique(x, y, a, b, c, d);
	if (matches.length === 0) return void out.push({ a, b, c, d });
	if (matches.exact) {
		for (const [i, j] of [...matches, [b, d]]) {
			if (a < i || c < j) out.push({ a, b: i, c, d: j });
			(a = i + 1), (c = j + 1);
		}
		return;
	}
	for (const [i, j] of matches) {
		walk(x, y, a, i, c, j, out);
		(a = i + 1), (c = j + 1);
	}
	walk(x, y, a, b, c, d, out);
}

type Matches = [number, number][] & { exact?: boolean };

/** Myers' O(ND) diff: the pairs of equal lines of a shortest edit, or undefined past LIMIT. */
function myers(x: string[], y: string[], a: number, b: number, c: number, d: number): Matches | undefined {
	const n = b - a;
	const m = d - c;
	const max = Math.min(n + m, LIMIT);
	const v = new Int32Array(2 * max + 3);
	const at = max + 1;
	const trace: Int32Array[] = [];
	for (let e = 0; e <= max; e++) {
		trace.push(v.slice(at - e - 1, at + e + 2));
		for (let k = -e; k <= e; k += 2) {
			let i = k === -e || (k !== e && v[at + k - 1] < v[at + k + 1]) ? v[at + k + 1] : v[at + k - 1] + 1;
			while (i < n && i - k < m && i - k >= 0 && x[a + i] === y[c + i - k]) i++;
			v[at + k] = i;
			if (i < n || i - k < m) continue;
			return backtrack(trace, n, m, a, c);
		}
	}
	return undefined;
}

function backtrack(trace: Int32Array[], n: number, m: number, a: number, c: number): Matches {
	const matches: Matches = [];
	let [i, j] = [n, m];
	for (let e = trace.length - 1; e >= 0; e--) {
		// trace[e] holds diagonals -e-1 .. e+1 as they were before step e.
		const v = (k: number) => trace[e][k + e + 1];
		const k = i - j;
		const down = k === -e || (k !== e && v(k - 1) < v(k + 1));
		const pi = e === 0 ? 0 : down ? v(k + 1) : v(k - 1);
		const pj = e === 0 ? 0 : pi - (down ? k + 1 : k - 1);
		const start = e === 0 ? 0 : down ? pi : pi + 1;
		while (i > start) matches.push([a + --i, c + --j]);
		[i, j] = [pi, pj];
	}
	matches.reverse();
	matches.exact = true;
	return matches;
}

/** Lines that occur once on both sides, in an order both sides share (patience diff). */
function unique(x: string[], y: string[], a: number, b: number, c: number, d: number): Matches {
	const seen = new Map<string, { x: number; y: number }>();
	const note = (line: string, side: "x" | "y", at: number) => {
		const it = seen.get(line) ?? { x: -1, y: -1 };
		it[side] = it[side] === -1 ? at : -2;
		seen.set(line, it);
	};
	for (let i = a; i < b; i++) note(x[i], "x", i);
	for (let j = c; j < d; j++) note(y[j], "y", j);
	const pairs = [...seen.values()].filter((it) => it.x >= 0 && it.y >= 0).sort((p, q) => p.x - q.x);
	// Longest increasing subsequence of y.
	const tails: number[] = [];
	const previous: number[] = [];
	pairs.forEach((pair, i) => {
		let [low, high] = [0, tails.length];
		while (low < high) {
			const mid = (low + high) >> 1;
			if (pairs[tails[mid]].y < pair.y) low = mid + 1;
			else high = mid;
		}
		previous[i] = low > 0 ? tails[low - 1] : -1;
		tails[low] = i;
	});
	const out: Matches = [];
	for (let i = tails.at(-1) ?? -1; i >= 0; i = previous[i]) out.push([pairs[i].x, pairs[i].y]);
	return out.reverse();
}

/** An added or removed block can often be drawn at several places. Prefer one that starts at the outermost indentation. */
function slide(x: string[], y: string[], hunk: Hunk, before?: Hunk, after?: Hunk): Hunk {
	const { a, b, c, d } = hunk;
	if (a < b && c < d) return hunk;
	const [side, start, end] = a === b ? [y, c, d] : [x, a, b];
	const limitUp = Math.min(a - (before?.b ?? -1), c - (before?.d ?? -1)) - 1;
	const limitDown = Math.min((after?.a ?? x.length + 1) - b, (after?.c ?? y.length + 1) - d) - 1;
	let up = 0;
	while (up < limitUp && side[start - up - 1] === side[end - up - 1]) up++;
	let down = 0;
	while (down < limitDown && side[start + down] === side[end + down]) down++;
	const indent = (line: string) => (line.trim() === "" ? 0 : line.length - line.trimStart().length);
	let best = down;
	for (let by = down; by >= -up; by--) if (indent(side[start + by]) < indent(side[start + best])) best = by;
	return { a: a + best, b: b + best, c: c + best, d: d + best };
}
