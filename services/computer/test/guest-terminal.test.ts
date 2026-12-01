import { afterEach, expect, it, vi } from "vitest";
import { GuestTerminals, type GuestPty } from "../guest-terminal.ts";
import { handle } from "../pim-computer.ts";

const cleanup: GuestTerminals[] = [];
afterEach(async () => { for (const terminals of cleanup.splice(0)) await terminals.closeAll(); vi.useRealTimers(); });
function fixture() {
	let output!: ReadableStreamDefaultController<Uint8Array>;
	let end!: (value: unknown) => void;
	const ended = new Promise((resolve) => { end = resolve; });
	const pty: GuestPty = {
		output: new ReadableStream({ start(controller) { output = controller; } }),
		write: vi.fn(async () => {}), resize: vi.fn(),
		close: vi.fn(async () => { end({ type: "closed" }); }), ended,
	};
	const spawn = vi.fn(async () => pty);
	const terminals = new GuestTerminals(spawn); cleanup.push(terminals);
	return { terminals, spawn, pty, output, end };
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
