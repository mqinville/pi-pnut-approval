import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const temp = () => realpathSync(mkdtempSync(join(tmpdir(), "pnut-test-")));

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
