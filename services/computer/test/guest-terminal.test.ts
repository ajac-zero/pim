import { execFileSync } from "node:child_process";
import { afterEach, expect, it, vi } from "vitest";
import { GuestTerminals, type GuestPty } from "../guest-terminal.ts";
import { handle } from "../pim-computer.ts";

const cleanup: GuestTerminals[] = [];
afterEach(async () => { for (const terminals of cleanup.splice(0)) await terminals.closeAll(); vi.useRealTimers(); });
function fixture() {
	let output!: ReadableStreamDefaultController<Uint8Array>;
	let end!: (value: unknown) => void;
	const ended = new Promise((resolve) => { end = resolve; });
	const cancel = vi.fn();
	const pty: GuestPty = {
		output: new ReadableStream({ start(controller) { output = controller; }, cancel }),
		write: vi.fn(async () => {}), resize: vi.fn(),
		close: vi.fn(async () => { end({ type: "closed" }); }), ended,
	};
	const spawn = vi.fn(async () => pty);
	const terminals = new GuestTerminals(spawn); cleanup.push(terminals);
	return { terminals, spawn, pty, output, end, cancel };
}
it("streams exact bytes, replays a lost response, acknowledges output and forwards control input and resize once", async () => {
	const f = fixture(); const { id } = await f.terminals.open(80, 24);
	expect(f.spawn).toHaveBeenCalledWith(80, 24);
	const pending = f.terminals.read(id, 0);
	const bytes = Buffer.from("\x1b[31mhello\r\nλ"); f.output.enqueue(bytes);
	const read = await pending;
	expect(Buffer.from(read.data, "base64")).toEqual(bytes);
	expect(await f.terminals.read(id, 0)).toEqual(read);
	await f.terminals.input(id, 1, "\x03\x1b[A\t", 100, 40);
	await f.terminals.input(id, 1, "\x03\x1b[A\t", 100, 40);
	expect(f.pty.write).toHaveBeenCalledExactlyOnceWith("\x03\x1b[A\t");
	expect(f.pty.resize).toHaveBeenCalledExactlyOnceWith(100, 40);
	await expect(f.terminals.input(id, 3, "x", 80, 24)).rejects.toThrow("sequence");
	f.output.close(); f.end({ type: "exit", code: 0 });
	expect(await f.terminals.read(id, read.offset)).toEqual({ data: "", offset: bytes.length, ended: true });
	await expect(f.terminals.read(id, 0)).rejects.toThrow("offset");
});
it("hangs up abandoned shells and wakes pending readers on close", async () => {
	vi.useFakeTimers(); const f = fixture(); const { id } = await f.terminals.open(80, 24);
	await vi.advanceTimersByTimeAsync(30_001);
	expect(f.pty.close).toHaveBeenCalledOnce();
	await expect(f.terminals.read(id, 0)).rejects.toThrow("expired");
});
it("bounds retained output with backpressure until the reader acknowledges it", async () => {
	const f = fixture(); const { id } = await f.terminals.open(80, 24);
	f.output.enqueue(new Uint8Array(262144));
	const first = await f.terminals.read(id, 0);
	expect(first.offset).toBe(262144);
	f.output.enqueue(Buffer.from("next"));
	await new Promise((resolve) => setTimeout(resolve, 10));
	expect(await f.terminals.read(id, 0)).toEqual(first);
	const next = await f.terminals.read(id, first.offset);
	expect(Buffer.from(next.data, "base64").toString()).toBe("next");
	expect(f.pty.close).not.toHaveBeenCalled();
});
it("never falls back to the host shell and rejects malformed sizes and input", async () => {
	const f = fixture(); const exec = vi.fn(); const root = "/unused";
	await expect(handle({ root, exec, guestTerminals: f.terminals }, "pty_open", { cols: 80, rows: 24 })).rejects.toThrow("managed unkernel");
	const machine = { backend: "unkernel" as const, root, exec, guestTerminals: f.terminals };
	await expect(handle(machine, "pty_open", { cols: 0, rows: 24 })).rejects.toThrow("size");
	const { id } = await handle(machine, "pty_open", { cols: 80, rows: 24 }) as { id: string };
	await expect(handle(machine, "pty_input", { id, sequence: 1, cols: 80, rows: 24, data: "a".repeat(16385) })).rejects.toThrow("input");
	expect(exec).not.toHaveBeenCalled();
});

it("keeps terminal ids local to one computer and releases pending readers on hangup", async () => {
	const a = fixture(); const b = fixture();
	const { id } = await a.terminals.open(80, 24);
	await expect(b.terminals.read(id, 0)).rejects.toThrow("expired");
	await expect(b.terminals.input(id, 1, "whoami\r", 80, 24)).rejects.toThrow("expired");
	const pending = a.terminals.read(id, 0);
	await a.terminals.close(id);
	expect(await pending).toEqual({ data: "", offset: 0, ended: true });
	expect(b.pty.write).not.toHaveBeenCalled();
});

it("waits for final output after the process has ended without ending or waking a pending read early", async () => {
	vi.useFakeTimers();
	const f = fixture(); const { id } = await f.terminals.open(80, 24);
	let settled = false;
	const pending = f.terminals.read(id, 0).then((read) => { settled = true; return read; });
	f.end({ type: "exit", code: 0 });
	await vi.advanceTimersByTimeAsync(0);
	expect(settled).toBe(false);
	// A terminal query's late response must not fail and make the UI discard the remaining output.
	await f.terminals.input(id, 1, "\x1b[1;1R", 80, 24);
	expect(f.pty.write).not.toHaveBeenCalled();
	const final = Buffer.from("\r\nfinal λ\r\n");
	f.output.enqueue(final);
	const read = await pending;
	expect(read).toEqual({ data: final.toString("base64"), offset: final.length, ended: false });
	f.output.close();
	expect(await f.terminals.read(id, read.offset)).toEqual({ data: "", offset: final.length, ended: true });
});

it("drains every final byte across multiple relay buffers after early process exit", async () => {
	const f = fixture(); const { id } = await f.terminals.open(80, 24);
	f.end({ type: "exit", code: 0 });
	await f.pty.ended;
	// One final chunk is larger than two relay buffers, so the producer must wait for acknowledgements twice.
	const expected = Buffer.alloc(2 * 262144 + 31);
	for (let i = 0; i < expected.length; i++) expected[i] = i % 251;
	f.output.enqueue(expected); f.output.close();
	const chunks: Buffer[] = [];
	let offset = 0; let ended = false;
	for (let i = 0; i < 6 && !ended; i++) {
		const read = await f.terminals.read(id, offset);
		const bytes = Buffer.from(read.data, "base64");
		expect(bytes.length).toBeLessThanOrEqual(262144);
		if (!read.ended) expect(await f.terminals.read(id, offset)).toMatchObject({ data: read.data, offset: read.offset });
		chunks.push(bytes); offset = read.offset; ended = read.ended;
	}
	expect(ended).toBe(true);
	expect(offset).toBe(expected.length);
	expect(Buffer.concat(chunks)).toEqual(expected);
	expect(f.pty.close).not.toHaveBeenCalled();
});

it("cancels output and releases the reader when closed while final output waits for buffer space", async () => {
	const f = fixture(); const { id } = await f.terminals.open(80, 24);
	f.end({ type: "exit", code: 0 });
	f.output.enqueue(Buffer.alloc(262145));
	const first = await f.terminals.read(id, 0);
	expect(first.offset).toBe(262144);
	expect(first.ended).toBe(false);
	await f.terminals.close(id);
	expect(f.cancel).toHaveBeenCalledOnce();
	expect(f.pty.output.locked).toBe(false);
	expect(f.pty.close).toHaveBeenCalledOnce();
	await expect(f.terminals.read(id, first.offset)).rejects.toThrow("expired");
});

it("loads in the managed computer's native Node TypeScript runtime without a transpiler", () => {
	const module = new URL("../guest-terminal.ts", import.meta.url).href;
	const result = execFileSync(process.execPath, ["--input-type=module", "-e", `import { GuestTerminals } from ${JSON.stringify(module)}; const terminals = new GuestTerminals(async () => { throw new Error('unused'); }); await terminals.closeAll(); console.log('loaded');`], { encoding: "utf8" });
	expect(result.trim()).toBe("loaded");
});

function persistentFixture() {
	const views: { session: string | undefined; pty: GuestPty }[] = [];
	const kept = new Set<string>();
	const spawn = vi.fn(async (_cols: number, _rows: number, session?: string) => {
		const f = fixture(); views.push({ session, pty: f.pty }); kept.add(session ?? "main");
		return f.pty;
	});
	const persistence = { list: vi.fn(async () => [...kept]), kill: vi.fn(async (session: string) => kept.delete(session)) };
	const terminals = new GuestTerminals(spawn, persistence); cleanup.push(terminals);
	return { terminals, spawn, persistence, views, kept };
}
it("opens named sessions, detaches a closed view without ending its session, and reattaches", async () => {
	const f = persistentFixture();
	const first = await f.terminals.open(80, 24, "main");
	await f.terminals.open(80, 24, "build");
	expect(f.spawn.mock.calls.map((call) => call[2])).toEqual(["main", "build"]);
	expect(await f.terminals.sessions()).toEqual({ persistent: true, sessions: ["main", "build"] });
	await f.terminals.close(first.id);
	expect(f.views[0]!.pty.close).toHaveBeenCalledOnce();
	expect(f.persistence.kill).not.toHaveBeenCalled();
	expect((await f.terminals.sessions()).sessions).toEqual(["main", "build"]);
	const again = await f.terminals.open(100, 30, "main");
	expect(f.spawn).toHaveBeenLastCalledWith(100, 30, "main");
	await expect(f.terminals.read(first.id, 0)).rejects.toThrow("expired");
	await expect(f.terminals.read(again.id, 0).then(() => "readable")).resolves.toBe("readable");
});
it("ends a session only when asked to, and allows eight views at once", async () => {
	const f = persistentFixture();
	expect(await f.terminals.kill("build")).toEqual({ killed: false });
	for (let i = 0; i < 8; i++) await f.terminals.open(80, 24, `s${i}`);
	await expect(f.terminals.open(80, 24, "s9")).rejects.toThrow("Close an existing terminal");
	expect(await f.terminals.kill("s3")).toEqual({ killed: true });
	expect(f.persistence.kill).toHaveBeenCalledWith("s3");
	expect((await f.terminals.sessions()).sessions).not.toContain("s3");
});
it("keeps an unkernel computer's terminals non-persistent and its session calls honest", async () => {
	const f = fixture();
	expect(await f.terminals.sessions()).toEqual({ persistent: false, sessions: [] });
	await expect(f.terminals.open(80, 24, "main")).rejects.toThrow("not persistent");
	await expect(f.terminals.kill("main")).rejects.toThrow("not persistent");
	const machine = { backend: "unkernel" as const, root: "/unused", exec: vi.fn(), guestTerminals: f.terminals };
	expect(await handle(machine, "pty_sessions", {})).toEqual({ persistent: false, sessions: [] });
	expect(f.spawn).not.toHaveBeenCalled();
	await handle(machine, "pty_open", { cols: 80, rows: 24 });
	expect(f.spawn).toHaveBeenCalledExactlyOnceWith(80, 24);
});
