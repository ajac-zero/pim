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
	readonly handle: OutpostExecHandle = {
		write: () => {},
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
describe("probe", () => {
	it("reads a file over 1 MiB in bounded chunks and writes it back the same way", async () => {
		const t = new FakeTransport();
		const big = new Uint8Array(1_500_000).map((_, i) => i % 251);
		t.files.set("thread-one/big.bin", big);
		const p = provider(t);
		const ref = await p.create(spec("thread-one"));
		expect(ref).toEqual({ id: "thread-one", providerId: "outpost:owner:pc1", sessionId: "thread-one" });
		const ws = (await p.get(ref))!;
		console.log("CP before read"); const read = await ws.readFile("/workspace/big.bin");
		expect(read).toEqual(big);
		const reads = t.calls.filter((c) => c.op === "coding_ws_read");
		expect(reads.length).toBeGreaterThan(1);
		for (const r of reads) expect(Number(r.args.length)).toBeLessThanOrEqual(256 * 1024);

		t.calls.length = 0;
		console.log("CP before write", read.byteLength); await ws.writeFile("big.bin", big, 0o600);
		expect(await ws.readFile("big.bin")).toEqual(big);
		const writes = t.calls.filter((c) => c.op === "coding_ws_write");
		expect(writes[0]!.args.truncate).toBe(true);
		expect(writes[0]!.args.mode).toBe(0o600);
		expect(writes.map((w) => Number(w.args.offset))).toEqual(writes.map((_, i) => i * 256 * 1024));
	});
});
