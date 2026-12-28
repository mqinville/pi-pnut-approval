import { constants } from "node:fs";
import { access, mkdir, readFile } from "node:fs/promises";
import { createEditToolDefinition, createWriteToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Review } from "./review.ts";

/**
 * pi's own `edit` and `write`, with the last step, writing the file, going through the review. That step runs inside
 * pi's mutation queue, so parallel edits of one file are recorded one by one with the exact text before each.
 */
export function trackedTools(cwd: string, review: Review) {
	const writeFile = (path: string, content: string) => review.write(path, content);
	return [
		createEditToolDefinition(cwd, {
			operations: { readFile: (path) => readFile(path), access: (path) => access(path, constants.R_OK | constants.W_OK), writeFile },
		}),
		createWriteToolDefinition(cwd, { operations: { writeFile, mkdir: async (dir) => void (await mkdir(dir, { recursive: true })) } }),
	] as const;
}
