import { execFile } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { join } from "node:path";

/** The review pane. `socket` tells whether it belongs to this pi process. */
export interface PaneRef {
	block: string;
	layer: string;
	socket: string;
}

const isProgram = (path: string) => {
	try {
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
};

/** Absolute path of a program: a new pane does not have pi's PATH. */
export function find(name: string, extra: string[] = []): string | undefined {
	return [...extra, ...(process.env.PATH ?? "").split(":"), "/opt/homebrew/bin", "/usr/local/bin"]
		.filter(Boolean)
		.map((dir) => join(dir, name))
		.find(isProgram);
}

function rex(args: string[]): Promise<any> {
	const program = find("rex", [process.env.REX_BIN_DIR ?? ""]);
	if (!program) return Promise.reject(new Error("the rex command was not found"));
	return new Promise((done, fail) =>
		execFile(program, args, { timeout: 15_000, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
			if (error) return fail(Object.assign(new Error(stderr.replace(/^Error:\s*/, "").trim() || error.message), { status: error.code }));
			done(stdout.trim() ? JSON.parse(stdout) : undefined);
		}),
	);
}

/** pi's own pane. */
const self = () => process.env.REX_BLOCK ?? "";
const call = (method: string, params: object) => rex(["api", "call", "-s", self(), method, JSON.stringify(params)]);

/** Why the pane can't open here, if it can't. */
export function unavailable(): string | undefined {
	if (!self()) return "pi is not running in a Rex pane";
	if (!find("rex", [process.env.REX_BIN_DIR ?? ""])) return "the rex command was not found";
	if (!find("nvim")) return "nvim was not found";
	return undefined;
}

/** Start a program in a minimized floating pane over pi's window. The focus stays where it is. */
export async function openPane(command: string[], cwd: string, env: Record<string, string>): Promise<Omit<PaneRef, "socket">> {
	const { block } = await rex(["block", "inspect", self(), "--json"]);
	const created = await call("session.new_layer", {
		window_id: block.window_id,
		bounds: [0.04, 0.04, 0.92, 0.92],
		focus: false,
		layout: { block: { flavor: "com.superlogical.terminal.shell", label: "review", options: { command, cwd, env } } },
	});
	const pane = { block: created.block_ids[0], layer: created.layer_id };
	await call("session.set_layer_state", { layer_id: pane.layer, state: "minimized" });
	return pane;
}

export const showPane = (layer: string, focus = true) => call("session.set_layer_state", { layer_id: layer, state: "normal", focus });

export async function hidePane(layer: string): Promise<void> {
	await call("session.set_layer_state", { layer_id: layer, state: "minimized" });
	await call("session.focus_block", { block_id: self() });
}

/** Looks in all sessions, because a pane can be moved to another one. Throws if Rex can't say. */
export const paneExists = (block: string): Promise<boolean> =>
	rex(["block", "inspect", "-s", block, block, "--json"]).then(
		() => true,
		(error) => {
			if (error.status === 3 && error.message.startsWith(`block target "${block}" not found`)) return false;
			throw error;
		},
	);
