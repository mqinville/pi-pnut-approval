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
