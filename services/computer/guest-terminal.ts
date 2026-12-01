import { randomUUID } from "node:crypto";

/** The PTY contract of the pinned unkernel SDK (js/core/tty.ts). */
export type GuestPty = {
	output: ReadableStream<Uint8Array>;
	write(data: string): Promise<void>;
	resize(cols: number, rows: number): void;
	close(): Promise<void>;
	ended: Promise<unknown>;
};
type Session = { pty: GuestPty; reader: ReadableStreamDefaultReader<Uint8Array>; bytes: Buffer; offset: number; processEnded: boolean; outputDrained: boolean; closed: boolean; timer?: ReturnType<typeof setTimeout>; wake?: () => void; reading: boolean; sequence: number; drain?: () => void };
const LEASE_MS = 30_000;
const MAX_BYTES = 262_144;

/** A computer-local lease: no host shell, credentials, or externally reachable listener. */
export class GuestTerminals {
	#sessions = new Map<string, Session>();
	#opening = false;
	#spawn: (cols: number, rows: number) => Promise<GuestPty>;
	constructor(spawn: (cols: number, rows: number) => Promise<GuestPty>) { this.#spawn = spawn; }
	#renew(id: string, session: Session) {
		clearTimeout(session.timer);
		session.timer = setTimeout(() => { void this.close(id).catch(() => {}); }, LEASE_MS);
		session.timer.unref();
	}
	async open(cols: number, rows: number) {
		if (this.#opening || this.#sessions.size >= 2) throw new Error("Close an existing terminal before opening another");
		this.#opening = true;
		try {
			const pty = await this.#spawn(cols, rows);
			const id = randomUUID();
			const reader = pty.output.getReader();
			const session: Session = { pty, reader, bytes: Buffer.alloc(0), offset: 0, processEnded: false, outputDrained: false, closed: false, reading: false, sequence: 0 };
			this.#sessions.set(id, session);
			this.#renew(id, session);
			// Process exit can precede the final output chunks. Only the reader marks output drained.
			void pty.ended.catch(() => {}).finally(() => { session.processEnded = true; });
			void (async () => {
				try {
					while (!session.closed) {
						const { value: chunk, done } = await reader.read();
						if (done) break;
						for (let start = 0; start < chunk.length; start += MAX_BYTES) {
							const part = chunk.subarray(start, start + MAX_BYTES);
							while (!session.closed && session.bytes.length + part.length > MAX_BYTES) {
								await new Promise<void>((resolve) => { session.drain = resolve; });
							}
							if (session.closed) break;
							session.bytes = Buffer.concat([session.bytes, part]);
							session.wake?.();
						}
					}
				} catch { if (!session.closed) session.bytes = Buffer.concat([session.bytes, Buffer.from("\r\nTerminal connection lost.\r\n")]); }
				finally { session.outputDrained = true; reader.releaseLock(); session.wake?.(); }
			})();
			return { id };
		} finally { this.#opening = false; }
	}
	#get(id: string) {
		const session = this.#sessions.get(id);
		if (!session) throw new Error("Terminal expired or disconnected; open a new terminal");
		this.#renew(id, session);
		return session;
	}
	async read(id: string, offset: number) {
		const s = this.#get(id);
		if (s.reading) throw new Error("Terminal already has an output reader");
		if (!Number.isSafeInteger(offset) || offset < s.offset || offset > s.offset + s.bytes.length) throw new Error("Invalid terminal output offset");
		s.bytes = s.bytes.subarray(offset - s.offset); s.offset = offset;
		s.drain?.(); s.drain = undefined;
		s.reading = true;
		try {
			if (!s.bytes.length && !s.outputDrained && !s.closed) await new Promise<void>((resolve) => {
				const timer = setTimeout(() => { s.wake = undefined; resolve(); }, 8_000);
				s.wake = () => { clearTimeout(timer); s.wake = undefined; resolve(); };
			});
			return { data: s.bytes.toString("base64"), offset: s.offset + s.bytes.length, ended: s.outputDrained || s.closed };
		} finally { s.reading = false; }
	}
	async input(id: string, sequence: number, data: string, cols: number, rows: number) {
		const s = this.#get(id);
		// xterm may answer a final terminal query after process exit. Ignore that input while output drains.
		if (s.processEnded || s.outputDrained) return;
		if (sequence <= s.sequence) return;
		if (sequence !== s.sequence + 1) throw new Error("Terminal input out of sequence");
		s.sequence = sequence;
		s.pty.resize(cols, rows);
		await s.pty.write(data);
	}
	async close(id: string) {
		const s = this.#sessions.get(id);
		if (!s) return;
		this.#sessions.delete(id); clearTimeout(s.timer); s.closed = true; s.wake?.(); s.drain?.();
		// Cancellation also releases a reader waiting for output, not just one waiting for buffer space.
		try { if (!s.outputDrained) await s.reader.cancel(); } finally { await s.pty.close(); }
	}
	async closeAll() { await Promise.all([...this.#sessions.keys()].map((id) => this.close(id))); }
}
