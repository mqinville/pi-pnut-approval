import { execFile } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { find } from "../src/rex.ts";

export const nvim = find("nvim")!;

// After test hooks have closed the panes and sessions, remove only fixtures this process created.
const fixtures: string[] = [];
process.once("exit", () => {
	for (const dir of fixtures) rmSync(dir, { recursive: true, force: true });
});

export function temp(): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "pnut-test-")));
	fixtures.push(dir);
	return dir;
}

export async function until(what: string, check: () => unknown, ms = 5000): Promise<void> {
	const end = Date.now() + ms;
	while (!(await check())) {
		if (Date.now() > end) throw new Error(`timed out: ${what}`);
		await new Promise((done) => setTimeout(done, 20));
	}
}

/** Something that a test finishes when it wants to. */
export function deferred<T = void>() {
	let done!: (value: T) => void;
	const promise = new Promise<T>((it) => (done = it));
	return { promise, done };
}

/** Let everything run that waits for nothing but promises. What has not happened after this waits for something else. */
export const turn = () => new Promise<void>((done) => setImmediate(done));

/** Look into a running Neovim, and type in it. */
export function remote(address: string) {
	const run = promisify(execFile);
	const lua = async (code: string) => {
		const { stdout, stderr } = await run(nvim, ["--server", address, "--remote-expr", `luaeval('vim.json.encode({(function() ${code.replaceAll("'", "''")} end)()})')`], { timeout: 5000 });
		return JSON.parse((stdout || stderr).trim())[0];
	};
	return { lua, keys: (keys: string) => run(nvim, ["--server", address, "--remote-send", keys]) };
}
