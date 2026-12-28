import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { after, test } from "node:test";
import { paneExists } from "../src/rex.ts";
import { PaneServer } from "../src/server.ts";
import { temp, until } from "./helpers.ts";

const cleanup: (() => void)[] = [];
after(() => cleanup.forEach((it) => it()));

async function setup() {
	const handled: any[] = [];
	const server = new PaneServer(join(temp(), "s"), async (it) => void handled.push(it), () => {});
	await server.start();
	cleanup.push(() => server.stop());
	/** A client that answers a check with what `answer` returns, as it is. */
	const client = async (answer: (check: number, socket: Socket) => unknown) => {
		let connected = false;
		const socket = connect(server.path, () => (connected = true));
		socket.on("data", (data) => {
			for (const line of String(data).trim().split("\n")) {
				const message = JSON.parse(line);
				assert.equal(message.id, undefined, "a request of the pane has that number too");
				const reply = message.t === "check" && answer(message.check, socket);
				if (reply) socket.write(`${typeof reply === "string" ? reply : JSON.stringify(reply)}\n`);
			}
		});
		cleanup.push(() => socket.destroy());
		await until("connected", () => connected);
		await new Promise((done) => setTimeout(done, 20));
		return socket;
	};
	return { server, client, handled };
}
const says = (dirty: unknown) => (check: number) => ({ t: "checked", check, dirty });

test("check: every pane has to answer, and one with unsaved text is enough", async () => {
	const { server, client, handled } = await setup();
	await assert.rejects(server.check("/a"), /not connected/);
	await client(says(false));
	assert.equal(await server.check("/a"), false);
	await client(says(true));
	assert.equal(await server.check("/a"), true);
	await client(() => undefined);
	await assert.rejects(server.check("/a", 50), /did not answer/);
	assert.deepEqual(handled, [], "answers are not requests");
});

test("check: no answer, a late one, a wrong one or a closed connection is never taken for a no", async () => {
	for (const reply of ["not json", {}, { t: "checked" }, { t: "checked", check: 999, dirty: false }, { t: "dirty" }]) {
		const { server, client } = await setup();
		await client(() => reply);
		await assert.rejects(server.check("/a", 50), /did not answer/, JSON.stringify(reply));
	}
	for (const dirty of [undefined, null, "no", 0]) {
		const { server, client } = await setup();
		await client(says(dirty));
		await assert.rejects(server.check("/a"), /did not answer/);
	}

	const late = await setup();
	let first: number | undefined;
	// Answers each check with the number of the one before.
	await late.client((check) => {
		const reply = first && says(false)(first);
		first = check;
		return reply;
	});
	await assert.rejects(late.server.check("/a", 50));
	await assert.rejects(late.server.check("/a", 50), "the answer to the first check is not one to the second");

	for (const close of [(_: number, socket: Socket) => void socket.destroy(), (_: number, socket: Socket) => void socket.end()]) {
		const gone = await setup();
		await gone.client(close);
		const start = Date.now();
		await assert.rejects(gone.server.check("/a", 5000), /did not answer/);
		assert.ok(Date.now() - start < 2000, "at once");
	}
	const stopped = await setup();
	await stopped.client(() => void stopped.server.stop());
	await assert.rejects(stopped.server.check("/a", 5000), /did not answer/);
});

test("restart reclaims only a review socket in the temporary folder, never a file or a link", async () => {
	const dir = temp();
	const file = join(dir, "pnut-1-12345678.sock");
	const link = join(dir, "pnut-2-12345678.sock");
	writeFileSync(file, "unrelated");
	symlinkSync(file, link);
	for (const old of [file, link, join(temp(), "pnut-3-12345678.sock")]) {
		const path = join(dir, "current.sock");
		const server = new PaneServer(path, async () => {}, () => {});
		try {
			await server.start(old);
			assert.equal(server.path, path);
			assert.equal(readFileSync(file, "utf8"), "unrelated");
			assert.ok(existsSync(link));
		} finally {
			server.stop();
		}
	}
});

test("a pane is gone only if Rex says so", async () => {
	const dir = temp();
	const before = { ...process.env };
	Object.assign(process.env, { REX_BIN_DIR: dir, REX_BLOCK: "block:self" });
	const rex = (script: string) => {
		writeFileSync(join(dir, "rex"), `#!/bin/sh\n${script}\n`);
		chmodSync(join(dir, "rex"), 0o755);
	};
	// As Rex 1.0.1 says it. With -s it looks in all sessions: the pane may have been moved to another one.
	const missing = (id: string, code = 3) => `echo 'Error: block target "${id}" not found: session scope: no open block has ID "${id}"' >&2; exit ${code}`;
	try {
		rex('echo "{}"');
		assert.equal(await paneExists("block:1"), true);
		rex(missing("block:1"));
		assert.equal(await paneExists("block:1"), false);
		rex(`case "$*" in *"-s block:1 block:1"*) echo "{}";; *) ${missing("block:1")};; esac`);
		assert.equal(await paneExists("block:1"), true);
		for (const script of ['echo "Error: connection refused" >&2; exit 1', "exit 3", missing("block:2"), missing("block:1", 1), "kill -9 $$"]) {
			rex(script);
			await assert.rejects(paneExists("block:1"), script);
		}
	} finally {
		process.env = before;
	}
});
