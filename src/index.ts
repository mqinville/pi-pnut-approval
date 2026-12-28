import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { ReviewBox } from "./box.ts";
import type { Rec } from "./changes.ts";
import { label } from "./notes.ts";
import { find, hidePane, openPane, type PaneRef, paneExists, showPane, unavailable } from "./rex.ts";
import { type ActRequest, moveState, Review, type Unsaved } from "./review.ts";
import { PaneServer } from "./server.ts";
import { trackedTools } from "./tools.ts";

const SHORTCUT = "ctrl+alt+r";
/** The answers that turn review off, and what each does with what is pending. */
const TURN_OFF: Record<string, "accept" | "reject"> = { "Keep all": "accept", "Undo all": "reject" };
/** How long to wait for a pane that is starting, or that reconnects after a reload. */
const CONNECT_MS = 2000;
const LUA = join(dirname(fileURLToPath(import.meta.url)), "..", "nvim", "review.lua");

/** The review of a session that is being forked goes to the fork: it is about files on disk, and there is one disk. */
const KEY = Symbol.for("pi-pnut-approval");
const store = globalThis as unknown as Record<symbol, { forked?: string; left?: string } | undefined>;
const shared = (store[KEY] ??= {});

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The pane, for tests to replace. */
export const panes = { unavailable, open: openPane, show: showPane, hide: hidePane, exists: paneExists };

function reviewDir(ctx: ExtensionContext): string {
	const { sessionManager } = ctx;
	const id = sessionManager.getSessionId();
	return sessionManager.getSessionFile() ? join(sessionManager.getSessionDir(), "artifacts", id, "review") : join(tmpdir(), `pnut-review-${id}`);
}

/** One session of pi, until it ends or /reload. */
class Session {
	readonly review: Review;
	readonly dir: string;
	private readonly server: PaneServer;
	private readonly pi: ExtensionAPI;
	private readonly ctx: ExtensionContext;
	private settling = false;
	private tracked = false;
	private launched = false;
	/** The message for a pane that is still starting. */
	private openWhenConnected?: object;
	private redrawBox?: () => void;
	private ended = false;
	private stopped = false;
	private closing?: (stays: boolean) => void;
	/** Unsaved text, as the pane last told. Only for display: what is deleted depends on asking it. */
	private drafts: { path: string; reverted?: boolean }[] = [];
	private queue: Promise<unknown> = Promise.resolve();
	/** Settling, or turning on or off: end() waits for it. Not for a question to the user, which may never be answered. */
	private work: Promise<unknown> = Promise.resolve();

	constructor(pi: ExtensionAPI, ctx: ExtensionContext) {
		this.pi = pi;
		this.ctx = ctx;
		this.dir = reviewDir(ctx);
		this.review = new Review(this.dir, () => this.changed(), (message) => ctx.ui.notify(message, "warning"));
		const name = createHash("sha256").update(ctx.sessionManager.getSessionId()).digest("hex").slice(0, 8);
		this.server = new PaneServer(
			join(tmpdir(), `pnut-${process.pid}-${name}.sock`),
			(message) => this.handle(message),
			() => {
				this.server.send(this.state());
				if (this.openWhenConnected) this.server.send(this.openWhenConnected);
				this.openWhenConnected = undefined;
			},
		);
		this.server.onEmpty = () => {
			this.closing?.(false);
			this.told([]);
		};
	}

	// ---- Turning it on and off ----

	async start(): Promise<void> {
		if (!this.tracked) {
			const tools = this.pi.getAllTools();
			for (const tool of trackedTools(this.ctx.cwd, this.review)) {
				const current = tools.find((it) => it.name === tool.name);
				if (current?.sourceInfo.source === "builtin") this.pi.registerTool(tool as Parameters<ExtensionAPI["registerTool"]>[0]);
				else if (current) this.ctx.ui.notify(`Review: another extension replaces the ${tool.name} tool, so its changes are not reviewed.`, "warning");
			}
			this.tracked = true;
		}
		await this.server.start(this.review.pane?.socket);
		this.changed();
	}

	/** Review is off, but a pane was left with unsaved text: let it connect, so that it can be reached. */
	async attach(): Promise<void> {
		await this.server.start(this.review.pane?.socket);
		const run = this.queue.then(async () => {
			if (!(await this.paneExists()) && !this.review.on) this.server.stop();
		});
		// If Rex can't say, it may be there.
		this.queue = run.catch(() => {});
	}

	async toggle(): Promise<void> {
		const { review, ctx } = this;
		if (this.settling) return ctx.ui.notify("The pending changes are being settled already.", "info");
		this.settling = true;
		try {
			if (!review.on) return await this.busy(this.turnOn());
			await this.busy(review.refresh());
			if (this.ended) return;
			// What the question is about. From here on it may change, or grow.
			const shown = review.snapshot();
			if (!shown.size) return await this.busy(this.turnOff());
			const choice = await ctx.ui.select(`${this.count()} pending. Turn review off and`, [...Object.keys(TURN_OFF), "Cancel"]);
			const action = choice === undefined ? undefined : TURN_OFF[choice];
			// After a reload, another Session has the review.
			if (this.ended || !action) return;
			await this.busy(this.turnOff(action, shown));
		} finally {
			this.settling = false;
		}
	}

	private busy<T>(run: Promise<T>): Promise<T> {
		this.work = run.catch(() => {});
		return run;
	}

	private async turnOn(): Promise<void> {
		const { review, ctx } = this;
		const problem = panes.unavailable();
		if (problem) return ctx.ui.notify(`Review can't start: ${problem}.`, "error");
		review.on = true;
		review.save();
		await this.start();
		ctx.ui.notify(`Review is on. Agent edits apply immediately. ${SHORTCUT} opens review.`, "info");
	}

	/** Settle what was in `shown`, and turn review off if nothing else is pending. */
	private async turnOff(action?: "accept" | "reject", shown?: Map<string, Rec>): Promise<void> {
		const { review, ctx } = this;
		const problems = action && shown ? await this.settle(action, shown) : [];
		if (!(await review.turnOff())) {
			problems.push(`Review stays on, with ${this.count()} still pending. /review asks again.`);
			return ctx.ui.notify(problems.join("\n"), "warning");
		}
		await this.leavePane();
		if (problems.length) ctx.ui.notify(problems.join("\n"), "warning");
		ctx.ui.notify("Review is off.", "info");
	}

	/**
	 * Settle what the user was asked about, for every bulk action. Returns what to tell the user. What it leaves alone
	 * stays pending, and then review stays on.
	 */
	private async settle(action: "accept" | "reject", shown: Map<string, Rec>): Promise<string[]> {
		// Accepting leaves the files as they are.
		const check = action === "reject" ? await this.checker() : undefined;
		const { kept, changed, unsaved, unknown, failed } = await this.review.settleAll(action, shown, check);
		const names = (paths: string[]) => paths.map((it) => label(it, this.ctx.cwd)).join(", ");
		return [
			kept.length && `You had edited some of these changes, so your text was kept in: ${names(kept)}`,
			changed.length && `Changed in the meantime, so still pending: ${names(changed)}`,
			unsaved.length && `Unsaved edits in the review pane, so still pending: ${names(unsaved)}. Save or undo them there first (${SHORTCUT}).`,
			unknown.length && `The review pane could not be checked for unsaved edits, so still pending: ${names(unknown)}. Try again, or save your text there (${SHORTCUT}) and quit it with :qa.`,
			failed.length && `Not settled: ${failed.join("; ")}`,
		].filter((it) => typeof it === "string");
	}

	/** Asks the pane about each file. Once that fails it is not tried again, so that a pane that hangs costs little time. */
	private async checker(): Promise<(path: string) => Promise<Unsaved>> {
		const { server } = this;
		const exists = () => this.paneExists().catch(() => true);
		await this.queue;
		if (!server.isConnected && (await exists())) await server.connection(CONNECT_MS);
		let failed = false;
		return async (path) => {
			if (failed) return "unknown";
			try {
				if (!server.isConnected && !(await exists()) && !server.isConnected) return "none";
				return (await server.check(path)) ? "some" : "none";
			} catch {
				failed = true;
				return "unknown";
			}
		};
	}

	/** "Keep all" and "Undo all". Applies to what is pending now, not to what the agent adds in the meantime. */
	async settleAll(action: "accept" | "reject"): Promise<void> {
		const { review, ctx } = this;
		const shown = review.snapshot();
		if (!shown.size) return ctx.ui.notify("Nothing to review.", "info");
		if (this.settling || this.ended) return;
		this.settling = true;
		try {
			const count = this.count();
			if (action === "reject") {
				const created = this.files().filter((it) => it.created);
				const text = created.length ? `New files are deleted: ${created.map((it) => it.label).join(", ")}` : "The files go back to how they were before the agent's edits. Your own edits stay.";
				if (!(await ctx.ui.confirm(`Undo ${count}?`, text)) || this.ended) return;
			}
			const problems = await this.busy(this.settle(action, shown));
			if (problems.length) ctx.ui.notify(problems.join("\n"), "warning");
			else ctx.ui.notify(`${action === "accept" ? "Kept" : "Undid"} ${count}.`, "info");
		} finally {
			this.settling = false;
		}
	}

	async end(reason: string): Promise<void> {
		this.ended = true;
		await this.work;
		await this.queue;
		if (reason !== "reload") await this.closePane();
		this.server.stop();
		this.stopped = true;
		// Otherwise it would write over what the next Session saves.
		await this.review.idle();
		this.review.save();
	}

	// ---- The pane ----

	count(): string {
		const files = this.review.pending();
		return `${plural(files.reduce((sum, it) => sum + it.changes, 0), "change")} in ${plural(files.length, "file")}`;
	}

	private files() {
		const reverted = (path: string) => this.drafts.some((it) => it.path === path && it.reverted === true);
		return this.review.pending().map((it) => ({ ...it, label: label(it.path, this.ctx.cwd), reverted: reverted(it.path) }));
	}

	private told(drafts: unknown): void {
		const before = JSON.stringify(this.drafts);
		this.drafts = Array.isArray(drafts) ? drafts.filter((it) => typeof it?.path === "string") : [];
		if (JSON.stringify(this.drafts) !== before) this.display();
	}

	private state() {
		return { t: "state", files: this.files() };
	}

	/** The box above the chat input, while something is pending. */
	private showBox(some: boolean): void {
		if (this.ctx.mode !== "tui") return;
		if (some && this.redrawBox) return this.redrawBox();
		if (!some && !this.redrawBox) return;
		this.redrawBox = undefined;
		if (!some) return this.ctx.ui.setWidget("review", undefined);
		this.redrawBox = () => {};
		this.ctx.ui.setWidget("review", (tui, theme) => {
			this.redrawBox = () => tui.requestRender();
			const report = (error: unknown) => this.ctx.ui.notify(`Review: ${messageOf(error)}`, "error");
			return new ReviewBox(
				() => this.files(),
				theme,
				`${SHORTCUT} to review`,
				(path) => void this.open(path).catch(report),
				(action) => void this.settleAll(action).catch(report),
			);
		});
	}

	private display(): void {
		if (this.ended) return;
		const some = this.review.pending().length > 0;
		const mode = `review: ${this.review.on ? "on" : "off"}`;
		const idle = this.drafts.length ? `${mode}, unsaved text in the pane` : this.review.on ? mode : undefined;
		this.ctx.ui.setStatus("review", some ? `review: ${this.count()}` : idle);
		this.showBox(some);
	}

	private changed(): void {
		if (this.ended) return;
		this.display();
		const some = this.review.pending().length > 0;
		this.server.send(this.state());
		if (some && this.review.on && !this.launched && this.ctx.mode === "tui" && !panes.unavailable()) {
			this.launched = true;
			// Ahead of time, so that it is ready when it is opened.
			this.ensurePane().catch((error) => this.ctx.ui.notify(`The review pane did not start: ${messageOf(error)}`, "warning"));
		}
	}

	/** Whether the pane is still there. If it is not, it is forgotten. Throws if Rex can't say. */
	private async paneExists(): Promise<boolean> {
		const { pane } = this.review;
		if (!pane) return false;
		if (await panes.exists(pane.block)) return true;
		// After a reload the next Session has the saved review.
		if (this.review.pane === pane && !this.stopped) {
			this.review.pane = undefined;
			this.review.save();
		}
		return false;
	}

	private ensurePane(): Promise<PaneRef> {
		const run = this.queue.then(async () => {
			if (await this.paneExists()) {
				const known = this.review.pane!;
				if (known.socket === this.server.path) return known;
				throw new Error("the review pane of this session is connected to another pi. Close it there first");
			}
			const nvim = find("nvim");
			if (!nvim) throw new Error("nvim was not found");
			// After the user's config has loaded. lazy.nvim resets the runtimepath, so this does not depend on it.
			const command = [nvim, "-c", "lua dofile(vim.env.PNUT_REVIEW_LUA)"];
			const pane = await panes.open(command, this.ctx.cwd, { PNUT_REVIEW_LUA: LUA, PNUT_REVIEW_SOCKET: this.server.path });
			this.review.pane = { ...pane, socket: this.server.path };
			this.review.save();
			return this.review.pane;
		});
		this.queue = run.catch(() => {});
		return run;
	}

	/** Open the pane at the first change, or at the first one of a file. If nothing is pending, at unsaved text. */
	async open(path?: string): Promise<void> {
		if (!this.review.pending().length) {
			if (await this.openDraft()) return;
			if (!this.review.on) await this.leavePane(false);
			return this.ctx.ui.notify(this.review.on ? "Nothing to review." : "Review is off. /review turns it on.", "info");
		}
		const problem = panes.unavailable();
		if (problem) return this.ctx.ui.notify(`The review can't open: ${problem}.`, "error");
		await this.server.start(this.review.pane?.socket);
		this.launched = true;
		const pane = await this.ensurePane();
		const message = { t: "open", path };
		if (this.server.isConnected) this.server.send(message);
		else this.openWhenConnected = message;
		await panes.show(pane.layer);
	}

	/** Show the pane there is, if it has unsaved text or does not say. Never starts one. */
	private async openDraft(): Promise<boolean> {
		await this.queue;
		if (!(await this.paneExists().catch(() => true))) return false;
		const { pane } = this.review;
		const known = (await this.server.connection(CONNECT_MS)) ? await this.server.check().catch(() => undefined) : undefined;
		if (!pane || known === false) return false;
		if (known === undefined) this.ctx.ui.notify("The review pane did not say whether it has unsaved text. Nothing is pending in it.", "warning");
		this.server.send({ t: "open", draft: true });
		await panes.show(pane.layer);
		return true;
	}

	/** Ask Neovim to quit. If it has unsaved changes, or does not answer, it stays and can still be reached. */
	private async closePane(show = true): Promise<void> {
		// It may be starting right now.
		await this.queue;
		const { pane } = this.review;
		if (!pane) return;
		const exists = () => this.paneExists().catch(() => true);
		let answered = false;
		if (this.server.isConnected || ((await exists()) && (await this.server.connection(CONNECT_MS)))) {
			const stays = await new Promise<boolean | undefined>((done) => {
				const timer = setTimeout(() => done(undefined), 2000);
				this.closing = (it) => (clearTimeout(timer), done(it));
				this.server.send({ t: "close" });
			});
			this.closing = undefined;
			if (stays === false) this.review.pane = undefined;
			answered = stays === true;
		}
		if (!this.review.pane || !(await exists()) || !show) return;
		await panes.show(pane.layer, false).catch(() => {});
		this.ctx.ui.notify(answered ? "The review pane has unsaved changes, so it stays open." : "The review pane does not answer, so it stays open. It may have unsaved changes.", "warning");
	}

	/** Review went off. Without a pane there is nothing left to listen for. */
	private async leavePane(show = true): Promise<void> {
		await this.closePane(show);
		if (this.review.on || this.ended) return;
		if (!this.review.pane) this.server.stop();
		this.review.save();
		this.changed();
	}

	private async handle(message: Record<string, any>): Promise<object | void> {
		if (this.stopped) return;
		if (message.t === "view") return this.review.view(message.path, message.disk, message.text);
		if (message.t === "act") return this.review.act(message as ActRequest);
		if (message.t === "drafts") return this.told(message.files);
		if (message.t === "hide" && this.review.pane) {
			await panes.hide(this.review.pane.layer);
			// It was only there for its unsaved text.
			if (!this.review.on && !this.ended) await this.leavePane(false);
			return;
		}
		if (message.t === "dirty") this.closing?.(true);
	}

	// ---- Telling the agent ----

	takeNote() {
		return this.review.take(this.ctx.cwd, (id) => {
			const entries = this.ctx.sessionManager.getBranch();
			return entries.some((entry) => entry.type === "custom_message" && (entry.details as { id?: string } | undefined)?.id === id);
		});
	}
}

export default function pnutApproval(pi: ExtensionAPI): void {
	let session: Session | undefined;

	/** Run something for the user; errors become a notification. */
	const run = (body: (session: Session) => Promise<void>) => async (ctx: ExtensionContext) => {
		if (!session) return;
		await body(session).catch((error) => ctx.ui.notify(`Review: ${messageOf(error)}`, "error"));
	};
	const actions: Record<string, ReturnType<typeof run>> = {
		"": run((it) => it.toggle()),
		keep: run((it) => it.settleAll("accept")),
		undo: run((it) => it.settleAll("reject")),
	};

	pi.registerCommand("review", {
		description: "Turn review of the agent's edits on or off for this session (or: keep, undo)",
		getArgumentCompletions: (prefix) => {
			const options = [
				{ value: "keep", label: "keep", description: "Keep all pending changes" },
				{ value: "undo", label: "undo", description: "Undo all pending changes" },
			].filter((it) => it.value.startsWith(prefix));
			return options.length ? options : null;
		},
		handler: async (args, ctx) => {
			const action = Object.hasOwn(actions, args.trim()) ? actions[args.trim()] : undefined;
			if (action) await action(ctx);
			else ctx.ui.notify("Usage: /review, /review keep or /review undo", "warning");
		},
	});
	pi.registerShortcut(SHORTCUT, { description: "Open the pending changes", handler: run((it) => it.open()) });

	pi.on("session_start", async (event, ctx) => {
		const { forked: from, left } = shared;
		shared.forked = shared.left = undefined;
		const dir = reviewDir(ctx);
		if (event.reason === "fork" && from) moveState(from, dir);
		session = new Session(pi, ctx);
		if (left) ctx.ui.notify(`Still pending in the session you left: ${left}. /resume it to review them.`, "info");
		if (session.review.on) await run((it) => it.start())(ctx);
		else if (session.review.pane) await run((it) => it.attach())(ctx);
	});

	pi.on("session_shutdown", async (event) => {
		await session?.end(event.reason);
		if (event.reason === "fork") shared.forked = session?.dir;
		else if (event.reason !== "reload" && session?.review.pending().length) shared.left = session.count();
		session = undefined;
	});

	// A rejection is added to a request that happens anyway. It never causes one.
	pi.on("turn_end", (event, ctx) => {
		const goesOn = event.outcome === "completed" && (event.toolResults.length > 0 || ctx.hasPendingMessages());
		const note = goesOn ? session?.takeNote() : undefined;
		if (note) return { entries: [...event.entries, { type: "custom_message", ...note }] };
	});
	pi.on("before_agent_start", () => {
		const message = session?.takeNote();
		if (message) return { message };
	});
}
