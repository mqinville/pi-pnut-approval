import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { basename, dirname } from "node:path";

type Message = Record<string, any>;

/** Only reclaim stale sockets, never an unrelated file at the remembered path. */
function abandoned(path: string): Promise<boolean> {
	const stat = lstatSync(path, { throwIfNoEntry: false });
	if (!stat) return Promise.resolve(true);
	if (!stat.isSocket() || stat.uid !== process.getuid?.()) return Promise.resolve(false);
	return new Promise((done) => {
		const socket = connect(path, () => (socket.destroy(), done(false)));
		socket.on("error", (error: NodeJS.ErrnoException) => done(error.code === "ENOENT" || error.code === "ECONNREFUSED"));
	});
}

/** JSON lines over a Unix socket. The path stays the same across /reload, so Neovim can reconnect. */
export class PaneServer {
	path: string;
	private server?: Server;
	private starting?: Promise<void>;
	private sockets = new Set<Socket>();
	private checks = new Map<number, { waiting: Set<Socket>; dirty: boolean; done: (dirty?: boolean) => void }>();
	private lastCheck = 0;
	private connecting = new Set<(connected: boolean) => void>();
	/** Called when the last connection closes. */
	onEmpty?: () => void;
	private readonly handle: (message: Message) => Promise<Message | void>;
	private readonly connected: () => void;

	constructor(path: string, handle: (message: Message) => Promise<Message | void>, connected: () => void) {
		this.path = path;
		this.handle = handle;
		this.connected = connected;
	}

	get isConnected(): boolean {
		return this.sockets.size > 0;
	}

	/** `old` is where a pane from before pi restarted still looks for it. It is used if nobody else listens there. */
	start(old?: string): Promise<void> {
		return (this.starting ??= this.listen(old).catch((error) => {
			this.starting = this.server = undefined;
			throw error;
		}));
	}

	private async listen(old?: string): Promise<void> {
		if (old && old !== this.path && dirname(old) === dirname(this.path) && /^pnut-\d+-[0-9a-f]{8}\.sock$/.test(basename(old)) && (await abandoned(old))) this.path = old;
		if (lstatSync(this.path, { throwIfNoEntry: false })) {
			if (!(await abandoned(this.path))) throw new Error(`Review socket path is already in use: ${this.path}`);
			unlinkSync(this.path);
		}
		const server = createServer((socket) => this.accept(socket));
		this.server = server;
		await new Promise<void>((done, fail) => server.once("error", fail).listen(this.path, done));
		chmodSync(this.path, 0o600);
		server.unref();
	}

	private accept(socket: Socket): void {
		this.sockets.add(socket);
		for (const done of this.connecting) done(true);
		socket.setEncoding("utf8");
		socket.on("error", () => {});
		socket.on("close", () => {
			for (const check of this.checks.values()) if (check.waiting.has(socket)) check.done();
			if (this.sockets.delete(socket) && !this.sockets.size) this.onEmpty?.();
		});
		const parts: string[] = [];
		socket.on("data", (data: string) => {
			if (!this.sockets.has(socket)) return;
			const lines = data.split("\n");
			while (lines.length > 1) {
				const line = parts.splice(0).join("") + lines.shift();
				void this.receive(socket, line);
			}
			if (lines[0]) parts.push(lines[0]);
		});
		this.connected();
	}

	private async receive(socket: Socket, line: string): Promise<void> {
		let message: Message;
		try {
			message = JSON.parse(line);
		} catch {
			return;
		}
		if (!message || typeof message !== "object") return;
		if (message.t === "checked") return this.checked(socket, message);
		const reply = await this.handle(message).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
		if (message.id !== undefined && socket.writable) socket.write(`${JSON.stringify({ ...reply, id: message.id })}\n`);
	}

	send(message: Message): void {
		for (const socket of this.sockets) socket.write(`${JSON.stringify(message)}\n`);
	}

	/** Wait for a pane that is about to connect. */
	async connection(ms: number): Promise<boolean> {
		if (this.isConnected) return true;
		return new Promise<boolean>((resolve) => {
			const done = (connected: boolean) => {
				this.connecting.delete(done);
				clearTimeout(timer);
				resolve(connected);
			};
			const timer = setTimeout(() => done(false), ms);
			this.connecting.add(done);
		});
	}

	/**
	 * Ask every connected pane whether it has unsaved text, of one file or of any. Throws unless all of them answer.
	 * The number is not an `id`: that would be the reply to a request of the pane, also for a pane that does not know this.
	 */
	check(path?: string, ms = 1000): Promise<boolean> {
		if (!this.isConnected) return Promise.reject(new Error("the review pane is not connected"));
		const check = ++this.lastCheck;
		return new Promise((resolve, reject) => {
			const done = (dirty?: boolean) => {
				clearTimeout(timer);
				this.checks.delete(check);
				if (dirty === undefined) reject(new Error("the review pane did not answer"));
				else resolve(dirty);
			};
			const timer = setTimeout(done, ms);
			this.checks.set(check, { waiting: new Set(this.sockets), dirty: false, done });
			this.send({ t: "check", check, path });
		});
	}

	private checked(socket: Socket, message: Message): void {
		const check = this.checks.get(message.check);
		if (!check?.waiting.has(socket)) return;
		if (typeof message.dirty !== "boolean") return check.done();
		check.dirty ||= message.dirty;
		check.waiting.delete(socket);
		if (!check.waiting.size) check.done(check.dirty);
	}

	stop(): void {
		for (const done of this.connecting) done(false);
		for (const check of [...this.checks.values()]) check.done();
		for (const socket of this.sockets) socket.end();
		this.sockets.clear();
		this.server?.close();
		this.server = this.starting = undefined;
	}
}
