import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { type Change, fold, type Rec, record, restored, same, settle, settleEvery } from "./changes.ts";
import { split } from "./lines.ts";
import { type Note, noteText } from "./notes.ts";
import type { PaneRef } from "./rex.ts";

export type Action = "accept" | "reject";

export interface ViewChange {
	start: number;
	count: number;
	/** What rejecting puts in the place of these lines: the baseline, or text of the user. */
	old: string;
	/** Text of the user overlapped the change, and `old` is that text. */
	mine: boolean;
	/** Rejecting leaves the lines as they are, because the user had the last word. */
	keeps?: true;
}
/** Whether the pane has unsaved text of a file, as far as it can be known. */
export type Unsaved = "none" | "some" | "unknown";
export interface View {
	token: string;
	changes: ViewChange[];
	created: boolean;
	/** How many changes there are on disk, without the unsaved text. */
	onDisk?: number;
	/** The disk content, if it is not what the buffer is based on. */
	disk?: string;
	missing?: boolean;
	error?: string;
}
export interface ActRequest {
	path: string;
	token: string;
	action: Action;
	scope: "change" | "file";
	change?: number;
	text?: string;
	comment?: string;
}
export interface ActReply {
	ok?: boolean;
	stale?: boolean;
	disk?: string;
	missing?: boolean;
	kept?: boolean;
}

export const sha = (text: string) => createHash("sha256").update(text).digest("hex");

/** One name per file, as in pi's mutation queue. */
export function canonical(path: string): string {
	const full = resolve(path);
	try {
		return realpathSync.native(full);
	} catch {
		const parent = dirname(full);
		return parent === full ? full : join(canonical(parent), basename(full));
	}
}

/** The text of a file, or null if there is none. Throws for files that can't be reviewed. */
function read(path: string): string | null {
	let data: Buffer;
	try {
		data = readFileSync(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		// A link to nowhere: writing creates its target, and deleting `path` would remove the link instead.
		if (lstatSync(path, { throwIfNoEntry: false })) throw new Error("broken link");
		return null;
	}
	const text = data.toString("utf8");
	if (text.includes("\0") || !Buffer.from(text).equals(data)) throw new Error("not a UTF-8 text file");
	return text;
}

/**
 * Read a file that an editor may be saving at this moment. Neovim moves the old file away before it writes the new one,
 * and other editors empty it first. So a file that is missing, or that changed just now, has to stay the same for a bit.
 */
async function readSettled(path: string, last?: string[]): Promise<string | null> {
	let text = read(path);
	for (let i = 0; i < 20; i++) {
		if (text !== null && (text === last?.join("") || Date.now() - statSync(path, { throwIfNoEntry: false })?.mtimeMs! > 100)) break;
		await new Promise((done) => setTimeout(done, 30));
		const again = read(path);
		if (again === text) break;
		text = again;
	}
	return text;
}

/** Remove a folder if nothing is in it. */
function removeEmpty(dir: string): void {
	try {
		rmdirSync(dir);
	} catch (error) {
		if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code!)) throw error;
	}
}

/**
 * Whether a file of the review is there. Throws if something else has its name: a link, a folder, a file of another
 * user. That is not ours to read, replace, delete or change the permissions of.
 */
function owned(path: string): boolean {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (stat && !(stat.isFile() && stat.uid === (process.getuid?.() ?? stat.uid))) throw new Error(`${path} is not a file of the review`);
	return !!stat;
}

/** Give the saved review in one folder to another, if that has none. What was put aside stays where the user was told. */
export function moveState(from: string, to: string): void {
	const [source, target] = [join(from, "state.json"), join(to, "state.json")];
	try {
		if (!owned(source) || owned(target)) return;
	} catch {
		// The Review of that folder warns about it.
		return;
	}
	mkdirSync(to, { recursive: true, mode: 0o700 });
	renameSync(source, target);
	removeEmpty(from);
}

/** The files under review in a session, and the only code that settles changes on disk. See docs/protocol.md. */
export class Review {
	on = false;
	pane?: PaneRef;
	readonly files: Map<string, Rec> = new Map();
	/** Files that are missing for now. Their baseline is kept, in case the agent writes them again. */
	private gone = new Set<string>();
	/** Rejections the agent has not been told about. */
	notes: Note[] = [];
	/** The last message to the agent, until it is seen in the session. */
	private sent?: { id: string; notes: Note[] };
	/** Writes, views and actions that are under way. */
	private readonly busy = new Set<Promise<unknown>>();
	/** What could not be read when it was last looked at. */
	private readonly unreadable = new WeakSet<Rec>();
	private readonly file: string;
	/** Why the saved state can't be read, while it is still in the way. */
	private broken?: string;
	private readonly changed: () => void;
	private readonly warn: (message: string) => void;

	constructor(dir: string, changed: () => void = () => {}, warn: (message: string) => void = () => {}) {
		this.file = join(dir, "state.json");
		this.changed = changed;
		this.warn = warn;
		try {
			if (!owned(this.file)) return;
			const saved = JSON.parse(readFileSync(this.file, "utf8"));
			const files = saved.files.map(({ path, created, base, last, changes }: any) => [
				path,
				{ created, base: split(base), last: split(last), changes: changes.map((it: any) => ("mine" in it ? { ...it, mine: split(it.mine) } : it)) },
			]);
			this.files = new Map(files);
			this.on = !!saved.on;
			this.pane = saved.pane;
			this.notes = saved.notes ?? [];
			this.sent = saved.sent;
		} catch (error) {
			this.broken = (error as Error).message;
			try {
				this.putAside();
			} catch (error) {
				warn(`The saved review can't be read, so it starts empty: ${this.broken}. It could not be moved out of the way, so nothing is saved: ${(error as Error).message}`);
			}
		}
	}

	/** Move a state file that can't be read to a name that is not taken, and say where it is. */
	private putAside(): void {
		if (this.broken === undefined) return;
		if (!owned(this.file)) return void (this.broken = undefined);
		for (let i = 0; ; i++) {
			const place = `${this.file}.bad${i ? `.${i}` : ""}`;
			try {
				// Takes the name, or fails if it exists. Renaming alone would replace what is there.
				closeSync(openSync(place, "wx", 0o600));
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
				throw error;
			}
			try {
				// Permissions belong to the file, not to its name: with a second name, it is also someone else's.
				if (lstatSync(this.file).nlink === 1) chmodSync(this.file, 0o600);
				renameSync(this.file, place);
			} catch (error) {
				rmSync(place, { force: true });
				throw error;
			}
			this.warn(`The saved review can't be read, so it starts empty: ${this.broken}. The old one is in ${place}`);
			this.broken = undefined;
			return;
		}
	}

	save(): void {
		const dir = dirname(this.file);
		try {
			this.putAside();
			const next = `${this.file}.new`;
			// Before anything is written or removed. One left by a crash may have other permissions, so it is not reused.
			const saved = owned(this.file);
			if (owned(next)) unlinkSync(next);
			if (!this.on && !this.files.size && !this.notes.length && !this.sent && !this.pane) {
				if (saved) unlinkSync(this.file);
				return removeEmpty(dir);
			}
			const files = [...this.files].map(([path, { created, base, last, changes }]) => ({
				path,
				created,
				base: base.join(""),
				last: last.join(""),
				changes: changes.map((it) => (it.mine ? { ...it, mine: it.mine.join("") } : it)),
			}));
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const { on, pane, notes, sent } = this;
			writeFileSync(next, JSON.stringify({ on, pane, notes, sent, files }), { flag: "wx", mode: 0o600 });
			renameSync(next, this.file);
		} catch (error) {
			this.warn(`Review not saved, it would be lost on /reload: ${(error as Error).message}`);
		}
	}

	/** Pending changes per file, and the lines they add and remove: those of the user where rejecting restores them. */
	pending(): { path: string; changes: number; added: number; removed: number; created: boolean }[] {
		return [...this.files]
			.filter(([path]) => !this.gone.has(path))
			.map(([path, { changes, created }]) => ({
				path,
				changes: changes.length,
				added: changes.reduce((sum, it) => sum + it.d - it.c, 0),
				removed: changes.reduce((sum, it) => sum + (it.mine ? it.mine.length : it.b - it.a), 0),
				created,
			}));
	}

	private keep(path: string, rec: Rec | undefined): void {
		if (rec?.changes.length) this.files.set(path, rec);
		else this.files.delete(path);
	}

	private track<T>(run: Promise<T>): Promise<T> {
		this.busy.add(run);
		const done = () => void this.busy.delete(run);
		run.then(done, done);
		return run;
	}

	/** Wait for what is under way. Until then it can still change the review, and save it. */
	async idle(): Promise<void> {
		while (this.busy.size) await Promise.allSettled(this.busy);
	}

	/** Write a file for the agent and record the change. pi's tools call this while they hold the file's mutation queue. */
	write(path: string, content: string): Promise<void> {
		return this.on ? this.track(this.reviewed(path, content)) : writeFile(path, content, "utf-8");
	}

	private async reviewed(path: string, text: string): Promise<void> {
		// Half a surrogate pair is written as U+FFFD, and that would read as an edit of the user.
		const content = text.toWellFormed();
		const key = canonical(path);
		const known = this.files.get(key);
		let before: string | null | undefined;
		try {
			before = await readSettled(key, known?.last);
		} catch {
			// Not reviewable: pi's tool writes it, or reports what is wrong.
		}
		if (before === undefined) {
			// Its baseline is no use any more: going back to it would skip what is there now.
			if (known) this.warn(`${path} can't be read as text any more, so its changes are no longer reviewed.`);
			this.files.delete(key);
			this.save();
		} else {
			this.keep(key, record(known, before == null ? null : split(before), split(content)));
			this.gone.delete(key);
			// Before the write: if pi dies in between, the difference reads as an edit of the user, and none of it is lost.
			this.save();
		}
		try {
			writeFileSync(path, content, "utf-8");
		} catch (error) {
			// A write that failed halfway, on a full disk for example, can still be rejected.
			let now = before;
			try {
				now = read(key);
			} catch {}
			this.keep(key, before === undefined || now == null || now === before ? known : record(known, before === null ? null : split(before), split(now)));
			this.save();
			throw error;
		} finally {
			this.changed();
		}
	}

	/** Read a file and take edits by others into its review. */
	private async look(path: string): Promise<{ disk: string | null; rec?: Rec }> {
		const rec = this.files.get(path);
		const disk = await readSettled(path, rec?.last);
		if (!rec) return { disk };
		let now: Rec | undefined = rec;
		if (disk !== null) now = fold(rec, split(disk));
		else if (rec.created) now = undefined;
		const moved = now !== rec || this.gone.has(path) !== (disk === null);
		this.keep(path, now);
		if (disk === null) this.gone.add(path);
		else this.gone.delete(path);
		if (moved) {
			this.save();
			this.changed();
		}
		return { disk, rec: this.files.get(path) };
	}

	/** What the pane shows for a file, with the buffer's unsaved text if there is any. */
	private async see(path: string, text?: string): Promise<{ disk: string | null; rec?: Rec; onDisk: number; token: string }> {
		const { disk, rec } = await this.look(path);
		const seen = rec && disk !== null && text !== undefined ? fold(rec, split(text)) : rec;
		return { disk, rec: seen, onDisk: rec?.changes.length ?? 0, token: sha(JSON.stringify([seen?.created, seen?.base, seen?.changes, disk, text])) };
	}

	view(path: string, basedOn: string | undefined, text?: string): Promise<View> {
		return this.track(withFileMutationQueue(path, async () => {
			try {
				const { disk, rec, onDisk, token } = await this.see(path, text);
				if (disk === null) return { token, changes: [], created: false, missing: true };
				const changes = (rec?.changes ?? []).map((it): ViewChange => {
					const old = restored(rec!, it);
					const keeps = it.mine && same(old, rec!.last.slice(it.c, it.d));
					return { start: it.c, count: it.d - it.c, old: old.join(""), mine: !!it.mine, ...(keeps && { keeps }) };
				});
				return { token, changes, created: !!rec?.created, onDisk, ...(sha(disk) !== basedOn && { disk }) };
			} catch (error) {
				return { token: "", changes: [], created: false, error: (error as Error).message };
			}
		}));
	}

	/** Accept or reject what a view showed. Does nothing if the file, or the review of it, is not as shown any more. */
	act({ path, token, action, scope, change = 0, text, comment }: ActRequest): Promise<ActReply> {
		return this.track(withFileMutationQueue(path, async () => {
			const seen = await this.see(path, text);
			if (!seen.rec || seen.disk === null || seen.token !== token || !seen.rec.changes[change]) return { stale: true };
			return this.settle(path, seen.rec, seen.disk, scope === "file" ? "every" : change, action, comment);
		}));
	}

	/** Runs right after the file was read, without giving up control in between. */
	private settle(path: string, rec: Rec, disk: string, which: number | "every", action: Action, comment?: string): ActReply {
		const changes = which === "every" ? rec.changes : [rec.changes[which]];
		const notes = action === "reject" ? changes.map((it) => describe(path, rec, it, comment)) : [];
		const now = which === "every" ? settleEvery(rec, action) : settle(rec, which, action);
		const content = now ? now.last.join("") : null;
		if (content === null) unlinkSync(path);
		else if (content !== disk) this.replace(path, disk, content);
		this.keep(path, now);
		for (const note of notes) this.notes.push(note);
		this.save();
		this.changed();
		return { ok: true, ...(content === null ? { missing: true } : { disk: content }), kept: notes.some((it) => it.kept) };
	}

	/** Write a file. If that fails halfway, on a full disk for example, put the old text back, or at least keep it recoverable. */
	private replace(path: string, disk: string, content: string): void {
		try {
			writeFileSync(path, content, "utf-8");
		} catch (error) {
			const now = () => {
				try {
					return read(path);
				} catch {}
			};
			try {
				if (now() !== disk) writeFileSync(path, disk, "utf-8");
			} catch {}
			const [known, left] = [this.files.get(path), now()];
			if (known && left != null && left !== disk) {
				// The user did not take out what is missing now, so rejecting still brings it back.
				this.keep(path, record(known, split(disk), split(left)));
				this.save();
				this.changed();
			}
			throw error;
		}
	}

	/** Take what others did to the files into the review, so that a question about it counts what is there. */
	async refresh(paths: Iterable<string> = this.files.keys()): Promise<void> {
		for (const path of [...paths]) {
			await withFileMutationQueue(path, async () => {
				try {
					const { rec } = await this.look(path);
					if (rec) this.unreadable.delete(rec);
				} catch {
					// There is something, so it is not missing.
					this.gone.delete(path);
					const rec = this.files.get(path);
					if (rec) this.unreadable.add(rec);
				}
			});
		}
	}

	/**
	 * Turn the review off, unless something is pending. Returns whether it is off. Edits are recorded until then: a write
	 * that began earlier is waited for, and nothing can come between the last check and the switch.
	 */
	async turnOff(): Promise<boolean> {
		await this.refresh(this.gone);
		while (this.busy.size && !this.pending().length) await Promise.allSettled(this.busy);
		if (this.pending().length) {
			this.changed();
			return false;
		}
		// Only files that are missing are left. Without review their baselines would go out of date.
		this.files.clear();
		this.gone.clear();
		this.on = false;
		this.save();
		return true;
	}

	/** The review as it is now, for settleAll(). */
	snapshot(): Map<string, Rec> {
		return new Map([...this.files].filter(([path]) => !this.gone.has(path)));
	}

	/**
	 * Settle everything that is pending, or only what was in `shown`: files that changed since then are left alone.
	 * `check` is asked right before a file is read for the last time, while nothing else can write it. Files with unsaved
	 * text, or where that is unknown, are left alone too.
	 * Returns the files where text of the user was kept, those that changed, those that were left alone, and those that failed.
	 */
	async settleAll(
		action: Action,
		shown?: Map<string, Rec>,
		check?: (path: string) => Promise<Unsaved>,
	): Promise<{ kept: string[]; changed: string[]; unsaved: string[]; unknown: string[]; failed: string[] }> {
		const kept: string[] = [];
		const changed: string[] = [];
		const unsaved: string[] = [];
		const unknown: string[] = [];
		const failed: string[] = [];
		for (const path of [...(shown ?? this.files).keys()]) {
			await withFileMutationQueue(path, async () => {
				try {
					const text = check && this.files.has(path) ? await check(path) : "none";
					if (text !== "none") return void (text === "some" ? unsaved : unknown).push(path);
					const { disk, rec } = await this.look(path);
					if (!rec) return;
					// Every edit makes a new record.
					if (shown && rec !== shown.get(path)) return void changed.push(path);
					if (disk === null) this.keep(path, undefined);
					else if (this.settle(path, rec, disk, "every", action).kept) kept.push(path);
				} catch (error) {
					// Keeping a file as it is does not need to read it, if it could not be read when the user was asked either.
					const rec = this.files.get(path);
					if (action === "accept" && (!shown || (rec && rec === shown.get(path) && this.unreadable.has(rec)))) this.keep(path, undefined);
					else failed.push(`${path}: ${(error as Error).message}`);
				}
			});
		}
		this.save();
		this.changed();
		return { kept, changed, unsaved, unknown, failed };
	}

	/** The message that tells the agent about rejections, if there are any. `delivered` looks for an earlier one. */
	take(cwd: string, delivered: (id: string) => boolean) {
		if (!this.sent && !this.notes.length) return undefined;
		if (this.sent && !delivered(this.sent.id)) this.notes = [...this.sent.notes, ...this.notes];
		this.sent = this.notes.length ? { id: randomUUID(), notes: this.notes } : undefined;
		this.notes = [];
		this.save();
		return this.sent && { customType: "review", content: noteText(this.sent.notes, cwd), display: true, details: { id: this.sent.id } };
	}
}

function describe(path: string, rec: Rec, change: Change, comment?: string): Note {
	const { a, b, c, d, mine } = change;
	const lines = (sign: string, text: string[]) => text.map((line) => sign + line.replace(/\r?\n$/, ""));
	const now = rec.last.slice(c, d);
	// What was undone. Where the user had the last word nothing was, so that shows the edit from the baseline on.
	const undone = restored(rec, change);
	const old = same(undone, now) ? rec.base.slice(a, b) : undone;
	const diff = [...lines("-", old), ...lines("+", now)];
	return { path, line: c + 1, diff, created: rec.created, kept: !!mine, ...(comment && { comment }) };
}
