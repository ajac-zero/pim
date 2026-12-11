import { describe, expect, it } from "vitest";
import { OutpostWorkspaceProvider, type OutpostExecHandle, type OutpostExecInput, type OutpostTransport } from "../src/workspace/outpost";
import { type ExecEvent, WorkspaceBusyError, WorkspacePathError, type WorkspaceSpec } from "../src/workspace/types";

const spec = (sessionId: string): WorkspaceSpec => ({ sessionId, image: "x", repo: { url: "", ref: "HEAD", branch: "" }, limits: { cpu: 1, memMiB: 256, diskMiB: 64, pids: 64, wallClockMin: null }, egress: { allow: [] }, gitAuth: { mode: "none" } });

type Call = { op: string; args: Record<string, unknown> };

/** A scripted device: files are byte arrays, exec events are pushed by the test through the handle it captures. */
class FakeTransport implements OutpostTransport {
	readonly calls: Call[] = [];
	readonly files = new Map<string, Uint8Array>();
	execInput: OutpostExecInput | undefined;
	onEvent: ((event: ExecEvent) => void) | undefined;
	stdinData = "";
	readonly handle: OutpostExecHandle = {
		write: (data: string) => {
			this.stdinData += data;
		},
		endStdin: () => {
			this.stdinEnded = true;
		},
		abort: () => {
			this.aborted = true;
		},
		setPaused: (paused: boolean) => {
			this.pauses.push(paused);
		},
	};
	stdinEnded = false;
	aborted = false;
	readonly pauses: boolean[] = [];
	failWith: { code?: string; message: string } | undefined;

	async call<T = unknown>(op: string, args: Record<string, unknown>): Promise<T> {
		this.calls.push({ op, args });
		if (this.failWith) throw Object.assign(new Error(this.failWith.message), this.failWith.code ? { code: this.failWith.code } : {});
		const path = String(args.path ?? "");
		const key = `${String(args.sessionId)}/${path}`;
		switch (op) {
			case "coding_ws_create":
			case "coding_ws_remove":
			case "coding_ws_destroy":
			case "coding_ws_unfreeze":
				this.files.delete(key);
				return {} as T;
			case "coding_ws_stat":
				if (path === "") return { name: "", type: "dir", size: 0, mode: 0o755, mtimeMs: 0 } as T;
				return { name: path.split("/").pop(), type: "file", size: this.files.get(key)?.byteLength ?? 0, mode: 0o644, mtimeMs: 0 } as T;
			case "coding_ws_read": {
				const data = this.files.get(key) ?? new Uint8Array(0);
				const offset = Number(args.offset);
				const length = Number(args.length);
				return { data: Buffer.from(data.subarray(offset, offset + length)).toString("base64") } as T;
			}
			case "coding_ws_write": {
				const offset = Number(args.offset);
				if (args.truncate === true || offset === 0) this.files.set(key, new Uint8Array(0));
				const current = this.files.get(key) ?? new Uint8Array(0);
				const chunk = new Uint8Array(Buffer.from(String(args.data), "base64"));
				const next = new Uint8Array(Math.max(current.byteLength, offset + chunk.byteLength));
				next.set(current);
				next.set(chunk, offset);
				this.files.set(key, next);
				return {} as T;
			}
			case "coding_ws_list":
				return [] as T;
			case "coding_ws_list_sessions":
				return [{ sessionId: "thread-one", createdAt: 7 }] as T;
			case "coding_ws_quiesce":
				return { token: "tok", instanceId: "inst" } as T;
			default:
				return {} as T;
		}
	}

	async openExec(input: OutpostExecInput, onEvent: (event: ExecEvent) => void): Promise<OutpostExecHandle> {
		this.execInput = input;
		this.onEvent = onEvent;
		return this.handle;
	}

	emit(event: ExecEvent): void {
		this.onEvent?.(event);
	}
}

const provider = (t: FakeTransport) => new OutpostWorkspaceProvider({ transport: t, id: "outpost:owner:pc1" });

describe("OutpostWorkspaceProvider", () => {
	it("reads a file over 1 MiB in bounded chunks and writes it back the same way", async () => {
		const t = new FakeTransport();
		const big = new Uint8Array(1_500_000).map((_, i) => i % 251);
		t.files.set("thread-one/big.bin", big);
		const p = provider(t);
		const ref = await p.create(spec("thread-one"));
		expect(ref).toEqual({ id: "thread-one", providerId: "outpost:owner:pc1", sessionId: "thread-one" });
		const ws = (await p.get(ref))!;
		const read = await ws.readFile("/workspace/big.bin");
		expect(read).toEqual(big);
		const reads = t.calls.filter((c) => c.op === "coding_ws_read");
		expect(reads.length).toBeGreaterThan(1);
		for (const r of reads) expect(Number(r.args.length)).toBeLessThanOrEqual(256 * 1024);

		t.calls.length = 0;
		await ws.writeFile("big.bin", big, 0o600);
		expect(await ws.readFile("big.bin")).toEqual(big);
		const writes = t.calls.filter((c) => c.op === "coding_ws_write");
		expect(writes[0]!.args.truncate).toBe(true);
		expect(writes[0]!.args.mode).toBe(0o600);
		expect(writes.map((w) => Number(w.args.offset))).toEqual(writes.map((_, i) => i * 256 * 1024));
	});

	it("hashes a session id the device cannot name, and finds the workspace by the same name", async () => {
		const t = new FakeTransport();
		const p = provider(t);
		const ref = await p.create(spec("Thread_With Upper.case"));
		expect(ref.id).toMatch(/^s[0-9a-f]{40}$/);
		expect(ref.sessionId).toBe("Thread_With Upper.case");
		expect(await p.get(ref)).not.toBeNull();
		expect(await p.get({ ...ref, id: "someone-elses" })).toBeNull();
	});

	it("streams stdout and stderr in order, ends stdin, and pauses the device when its consumer is behind", async () => {
		const t = new FakeTransport();
		const p = provider(t);
		const ws = (await p.get(await p.create(spec("thread-one"))))!;
		const events: ExecEvent[] = [];
		const consume = (async () => {
			for await (const e of ws.exec(["sh", "-c", "x"], { timeoutMs: 5_000, stdin: "hi" })) events.push(e);
		})();
		// Let the exec open, then outrun the consumer.
		await new Promise((r) => setTimeout(r, 10));
		t.emit({ type: "stdout", data: "a" });
		for (let i = 0; i < 300; i++) t.emit({ type: "stderr", data: "e" });
		expect(t.pauses).toContain(true);
		t.emit({ type: "stdout", data: "b" });
		t.emit({ type: "exit", code: 3 });
		await consume;
		expect(t.stdinEnded).toBe(true);
		expect(t.execInput?.cmd).toEqual(["sh", "-c", "x"]);
		expect(events[0]).toEqual({ type: "stdout", data: "a" });
		expect(events.at(-2)).toEqual({ type: "stdout", data: "b" });
		expect(events.at(-1)).toEqual({ type: "exit", code: 3 });
	});

	it("aborting the caller's signal aborts the device exec and ends with one exit", async () => {
		const t = new FakeTransport();
		const p = provider(t);
		const ws = (await p.get(await p.create(spec("thread-one"))))!;
		const ac = new AbortController();
		const events: ExecEvent[] = [];
		const consume = (async () => {
			for await (const e of ws.exec(["sleep", "9"], { timeoutMs: 5_000, signal: ac.signal })) events.push(e);
		})();
		await new Promise((r) => setTimeout(r, 10));
		ac.abort();
		await new Promise((r) => setTimeout(r, 10));
		expect(t.aborted).toBe(true);
		t.emit({ type: "exit", code: null, signal: "SIGKILL" });
		await consume;
		expect(events.at(-1)).toEqual({ type: "exit", code: null, signal: "SIGKILL" });
	});

	it("aborting ends a pending iterator even when the transport never sends an exit (its registration is gone)", async () => {
		const t = new FakeTransport();
		const p = provider(t);
		const ws = (await p.get(await p.create(spec("thread-one"))))!;
		const ac = new AbortController();
		const iterator = ws.exec(["sleep", "9"], { timeoutMs: 5_000, signal: ac.signal })[Symbol.asyncIterator]();
		const pending = iterator.next();
		await new Promise((r) => setTimeout(r, 10));
		ac.abort();
		const first = await Promise.race([pending, new Promise<string>((r) => setTimeout(() => r("hung"), 2_000))]);
		expect(first).toEqual({ done: false, value: { type: "exit", code: null, signal: "SIGKILL" } });
		expect(await iterator.next()).toEqual({ done: true, value: undefined });
		expect(t.aborted).toBe(true);
	});

	it("aborting while the exec is still opening ends the stream, and the late handle is aborted", async () => {
		const t = new FakeTransport();
		let release!: () => void;
		let lateAborted = false;
		t.openExec = async (_input, onEvent) => {
			t.onEvent = onEvent;
			await new Promise<void>((r) => (release = r));
			return { write: () => {}, endStdin: () => { t.stdinEnded = true; }, abort: () => { lateAborted = true; } };
		};
		const p = provider(t);
		const ws = (await p.get(await p.create(spec("thread-one"))))!;
		const ac = new AbortController();
		const iterator = ws.exec(["sleep", "9"], { timeoutMs: 5_000, signal: ac.signal })[Symbol.asyncIterator]();
		const pending = iterator.next();
		await new Promise((r) => setTimeout(r, 10));
		ac.abort();
		const first = await Promise.race([pending, new Promise<string>((r) => setTimeout(() => r("hung"), 2_000))]);
		expect(first).toEqual({ done: false, value: { type: "exit", code: null, signal: "SIGKILL" } });
		release();
		await new Promise((r) => setTimeout(r, 20));
		expect(lateAborted).toBe(true);
	});

	it("stdin rides in bounded frames after the open, never whole in the request", async () => {
		const t = new FakeTransport();
		const sizes: number[] = [];
		const original = t.handle.write.bind(t.handle);
		t.handle.write = (d: string) => {
			sizes.push(Buffer.byteLength(d));
			original(d);
		};
		const p = provider(t);
		const ws = (await p.get(await p.create(spec("thread-one"))))!;
		const stdin = `${"x".repeat(600_000)}é${"y".repeat(600_000)}`;
		const consume = (async () => {
			for await (const _e of ws.exec(["cat"], { timeoutMs: 5_000, stdin })) {}
		})();
		await new Promise((r) => setTimeout(r, 10));
		t.emit({ type: "exit", code: 0 });
		await consume;
		expect(t.execInput?.stdin).toBeUndefined();
		expect(sizes.length).toBeGreaterThan(1);
		expect(Math.max(...sizes)).toBeLessThanOrEqual(16 * 1024);
		expect(t.stdinData).toBe(stdin);
		expect(t.stdinEnded).toBe(true);
	});

	it("pauses on queued bytes, not only on queued events", async () => {
		const t = new FakeTransport();
		const p = provider(t);
		const ws = (await p.get(await p.create(spec("thread-one"))))!;
		const events: ExecEvent[] = [];
		const consume = (async () => {
			for await (const e of ws.exec(["big"], { timeoutMs: 5_000 })) events.push(e);
		})();
		await new Promise((r) => setTimeout(r, 10));
		for (let i = 0; i < 40; i++) t.emit({ type: "stdout", data: "z".repeat(32 * 1024) });
		expect(t.pauses).toContain(true);
		t.emit({ type: "exit", code: 0 });
		await consume;
		expect(events.filter((e) => e.type === "stdout").length).toBe(40);
	});

	it("refuses paths that escape the session without asking the device", async () => {
		const t = new FakeTransport();
		const p = provider(t);
		const ws = (await p.get(await p.create(spec("thread-one"))))!;
		const before = t.calls.length;
		await expect(ws.readFile("../outside")).rejects.toBeInstanceOf(WorkspacePathError);
		await expect(ws.readFile("/etc/passwd")).rejects.toBeInstanceOf(WorkspacePathError);
		expect(t.calls.length).toBe(before);
	});

	it("maps a frozen device answer to WorkspaceBusyError and carries quiesce tokens both ways", async () => {
		const t = new FakeTransport();
		const p = provider(t);
		const ref = await p.create(spec("thread-one"));
		const frozen = await p.quiesce(ref);
		expect(frozen).toEqual({ token: "tok", instanceId: "inst" });
		await p.destroySafe(ref, frozen);
		expect(t.calls.at(-1)).toMatchObject({ op: "coding_ws_destroy", args: { quiesceToken: "tok", instanceId: "inst" } });
		t.failWith = { message: "session is frozen for teardown", code: "session_frozen" };
		await expect(p.quiesce(ref)).rejects.toBeInstanceOf(WorkspaceBusyError);
	});
});
