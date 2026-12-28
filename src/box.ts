import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, type TuiMouseEvent, type TuiMouseEventResult, visibleWidth } from "@earendil-works/pi-tui";

export interface BoxFile {
	path: string;
	label: string;
	changes: number;
	added: number;
	removed: number;
	created: boolean;
	/** The unsaved text in the pane has none of the changes any more, but the file has. */
	reverted?: boolean;
}

const ROWS = 6;
const BUTTONS = [
	{ label: "Keep all", action: "accept", color: "toolDiffAdded" },
	{ label: "Undo all", action: "reject", color: "toolDiffRemoved" },
] as const;

/** The box above the chat input: each file with pending changes, and how many lines they add and remove. */
export class ReviewBox implements Component {
	private readonly files: () => BoxFile[];
	private readonly theme: Theme;
	private readonly hint: string;
	private readonly open: (path?: string) => void;
	private readonly settle: (action: "accept" | "reject") => void;
	/** Where the bottom edge was drawn, and the buttons in it. */
	private bottom = 0;
	private buttons: { from: number; to: number; action: "accept" | "reject" }[] = [];

	constructor(files: () => BoxFile[], theme: Theme, hint: string, open: (path?: string) => void, settle: (action: "accept" | "reject") => void) {
		this.settle = settle;
		this.files = files;
		this.theme = theme;
		this.hint = hint;
		this.open = open;
	}

	render(width: number): string[] {
		const files = this.files();
		if (!files.length || width < 24) return [];
		const { theme } = this;
		const edge = (text: string) => theme.fg("border", text);
		const inner = width - 2;
		/** `left` gives way when there is no room for both. */
		const line = (left: string, wanted: string, fill: string) => {
			const right = truncateToWidth(wanted, inner, "");
			const text = truncateToWidth(left, inner - visibleWidth(right), "…");
			return text + edge(fill.repeat(Math.max(0, inner - visibleWidth(text) - visibleWidth(right)))) + right;
		};
		const size = (it: { added: number; removed: number }) => `${theme.fg("toolDiffAdded", `+${it.added}`)} ${theme.fg("toolDiffRemoved", `−${it.removed}`)}`;
		const sum = (key: "changes" | "added" | "removed") => files.reduce((total, it) => total + it[key], 0);

		const title = `${edge("─ ")}${theme.bold("Review")} ${theme.fg("muted", `${files.length} file${files.length === 1 ? "" : "s"}`)} `;
		const out = [edge("╭") + line(title, ` ${size({ added: sum("added"), removed: sum("removed") })} ${edge("─")}`, "─") + edge("╮")];
		for (const it of this.shown(files)) {
			const note = `${it.created ? "new, " : ""}${it.changes} change${it.changes === 1 ? "" : "s"}`;
			const row = (note: string) => `${theme.fg("dim", note)}  ${size(it)} `;
			const rows = [...(it.reverted ? [row(`${note}, reverted in buffer, not saved`), row(`${note}, unsaved`)] : []), row(note)];
			const right = rows.find((text) => visibleWidth(text) + Math.min(visibleWidth(it.label) + 2, 20) <= inner) ?? row(note);
			out.push(edge("│") + line(` ${it.label} `, right, " ") + edge("│"));
		}
		const more = files.length - this.shown(files).length;
		if (more) out.push(edge("│") + line(theme.fg("dim", ` … ${more} more files`), "", " ") + edge("│"));
		let left = "";
		this.buttons = BUTTONS.map(({ label, action, color }) => {
			left += edge("─ ");
			const from = 1 + visibleWidth(left);
			left += `${theme.fg(color, theme.bold(label))} `;
			return { from, to: from + label.length, action };
		});
		const hint = ` ${this.hint} ─`;
		// The buttons matter more than the hint.
		const right = visibleWidth(left) + hint.length <= inner ? theme.fg("dim", hint.slice(0, -1)) + edge("─") : "";
		if (visibleWidth(left) > inner) this.buttons = [];
		this.bottom = out.length;
		return [...out, edge("╰") + line(this.buttons.length ? left : "", right, "─") + edge("╯")];
	}

	private shown(files: BoxFile[]): BoxFile[] {
		// No "1 more file" line where the file itself would fit.
		return files.length > ROWS + 1 ? files.slice(0, ROWS) : files;
	}

	/** Fullscreen mode only: a click on a button settles everything, any other opens the review, at the file that was clicked. */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "click" || event.button !== "left") return undefined;
		const button = event.y === this.bottom && this.buttons.find((it) => event.x >= it.from && event.x < it.to);
		if (button) this.settle(button.action);
		else this.open(this.shown(this.files())[event.y - 1]?.path);
		return { handled: true };
	}

	invalidate(): void {}
}
