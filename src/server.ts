import { chmodSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";

type Message = Record<string, any>;

/** JSON lines over a Unix socket. The path stays the same across /reload, so Neovim can reconnect. */
export class PaneServer {
	readonly path: string;
	private server?: Server;
	private sockets = new Set<Socket>();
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

	async start(): Promise<void> {
		if (this.server) return;
		rmSync(this.path, { force: true });
		const server = createServer((socket) => this.accept(socket));
		this.server = server;
		await new Promise<void>((done, fail) => server.once("error", fail).listen(this.path, done));
		chmodSync(this.path, 0o600);
		server.unref();
	}

	private accept(socket: Socket): void {
		this.sockets.add(socket);
		socket.setEncoding("utf8");
		socket.on("error", () => {});
		socket.on("close", () => {
			if (this.sockets.delete(socket) && !this.sockets.size) this.onEmpty?.();
		});
		const parts: string[] = [];
		socket.on("data", (data: string) => {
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
		const reply = await this.handle(message).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
		if (message.id !== undefined && socket.writable) socket.write(`${JSON.stringify({ ...reply, id: message.id })}\n`);
	}

	send(message: Message): void {
		for (const socket of this.sockets) socket.write(`${JSON.stringify(message)}\n`);
	}

	stop(): void {
		for (const socket of this.sockets) socket.end();
		this.sockets.clear();
		this.server?.close();
		this.server = undefined;
	}
}
