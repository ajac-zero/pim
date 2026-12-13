import { describe, expect, it } from "vitest";
import { attachOutpostConnection, type OutpostSocket } from "../src/sockets.ts";

class MockSocket implements OutpostSocket {
	readonly readyState = 1;
	readonly sent: (string | Uint8Array)[] = [];
	readonly closes: [number | undefined, string | undefined][] = [];
	#message: ((data: string | Uint8Array) => void) | null = null;
	#close: (() => void) | null = null;

	send(data: string | Uint8Array): void {
		this.sent.push(data);
	}
	close(code?: number, reason?: string): void {
		this.closes.push([code, reason]);
	}
	onMessage(callback: (data: string | Uint8Array) => void): void {
		this.#message = callback;
	}
	onClose(callback: () => void): void {
		this.#close = callback;
	}
	onError(): void {}
	emit(data: string | Uint8Array): void {
		this.#message?.(data);
	}
	emitClose(): void {
		this.#close?.();
	}
}

const fakeConnection = (frames: (string | Uint8Array)[]) => ({ receive: (frame: string | Uint8Array) => void frames.push(frame) });

describe("attachOutpostConnection (portable socket, no ws)", () => {
	it("buffers frames sent before the Relay finishes registering, then delivers them in order", async () => {
		const frames: (string | Uint8Array)[] = [];
		const conn = fakeConnection(frames);
		const disconnected: unknown[] = [];
		let seenToken: string | undefined;
		const app = {
			relay: {
				connect: async (token: string) => {
					seenToken = token;
					await new Promise((resolve) => setTimeout(resolve, 15));
					return conn;
				},
				disconnected: (c: unknown) => void disconnected.push(c),
			},
		} as never;
		const socket = new MockSocket();

		const pending = attachOutpostConnection(app, "pimc_token", socket);
		socket.emit("hello");
		socket.emit(new Uint8Array([1, 2]));
		await pending;
		expect(seenToken).toBe("pimc_token");
		expect(frames).toEqual(["hello", new Uint8Array([1, 2])]);

		socket.emit("later");
		expect(frames).toEqual(["hello", new Uint8Array([1, 2]), "later"]);

		socket.emitClose();
		expect(disconnected).toEqual([conn]);
	});

	it("closes the socket with 4003 when the Relay refuses the connection", async () => {
		const app = {
			relay: {
				connect: async () => {
					throw new Error("nope");
				},
				disconnected: () => undefined,
			},
		} as never;
		const socket = new MockSocket();
		await attachOutpostConnection(app, "pimc_token", socket);
		expect(socket.closes).toEqual([[4003, "nope"]]);
	});
});
