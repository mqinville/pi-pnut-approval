import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
