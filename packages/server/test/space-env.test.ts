// The person's files as pi-durable's `ExecutionEnv`: the file operations on the objects behind /workspace in Pim's own store, then on one bound computer's, and the shell, which only a computer has.
import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { type ExecutionEnv, type FileError, type Result } from "@earendil-works/pi-durable/env";
import { App } from "@pim/app/app";
import { connect as connectApp } from "@pim/app/db";
import { MemoryObjectStore } from "@pim/app/objects";
import { ComputerError, type Computer } from "@pim/app/relay";
import { ComputerWorkspace, ObjectWorkspace } from "@pim/app/workspace";
import type { Principal } from "@pim/contracts/identity";
import { createSpaceExecutionEnv } from "../src/space-env.ts";
import { createStack, type Stack } from "./support/stack.ts";

const ctx = BACKGROUND_CONTEXT;
let stack: Stack;
let app: App;
let p: Principal;
let n = 0;
beforeAll(async () => {
	stack = await createStack();
	app = new App(connectApp(stack.url("gate"), 4), new MemoryObjectStore());
	const registered = await app.identity.register({ username: "ada", bootstrap: await app.identity.issueClaim("bootstrap", null, 3_600_000) });
	p = { kind: "agent", ownerId: registered.ownerId, agentId: "pim" } as Principal;
});
afterAll(async () => {
	await app?.db.end();
	await stack?.drop();
});

const objects = () => new ObjectWorkspace({ db: app.db, objects: app.objects, authz: app.identity.authz }, p);
const envOver = (cwd?: string): ExecutionEnv => createSpaceExecutionEnv({ id: "space:ada", ...(cwd ? { cwd } : {}), workspace: async () => objects() });
/** An env bound to one computer: its files are that computer's alone, and its shell is the computer's. */
const envOn = (computer: Computer, cwd?: string): ExecutionEnv => createSpaceExecutionEnv({ id: "space:ada", ...(cwd ? { cwd } : {}), workspace: async () => new ComputerWorkspace(computer) });
const dir = () => `/workspace/e${++n}`;
const value = <T>(result: Result<T, FileError>): T => {
	if (!result.ok) throw result.error;
	return result.value;
};
const failure = <T>(result: Result<T, FileError>): FileError => {
	if (result.ok) throw new Error("expected a failure");
	return result.error;
};
const text = (bytes: Uint8Array) => Buffer.from(bytes).toString("utf8");
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe("the person's files as an execution environment", () => {
	it("reads and writes text and bytes, with folders made as files are written, relative to its working folder", async () => {
		const base = dir();
		const env = envOver(base);
		expect(env.cwd).toBe(base);
		expect(env.id).toBe("space:ada");
		expect(value(await env.absolutePath("notes/a.md", ctx))).toBe(`${base}/notes/a.md`);
		expect(value(await env.joinPath([base, "x", "../y.txt"], ctx))).toBe(`${base}/y.txt`);
		value(await env.writeFile("notes/a.md", "héllo\nworld\n", ctx));
		value(await env.writeFile(`${base}/bin.dat`, new Uint8Array([0, 1, 2, 255]), ctx));
		expect(value(await env.readTextFile("notes/a.md", ctx))).toBe("héllo\nworld\n");
		expect(Array.from(value(await env.readBinaryFile("bin.dat", ctx)))).toEqual([0, 1, 2, 255]);
		expect(value(await env.exists("notes", ctx))).toBe(true);
		expect(value(await env.exists("notes/none.md", ctx))).toBe(false);
		expect(failure(await env.readTextFile("none.md", ctx)).code).toBe("not_found");
		expect(failure(await env.readTextFile("notes", ctx)).code).toBe("is_directory");
		expect(failure(await env.listDir("bin.dat", ctx)).code).toBe("not_directory");
		expect(failure(await env.writeFile("notes", "x", ctx)).code).toBe("is_directory");
		expect(failure(await env.writeFile("bin.dat/inside", "x", ctx)).code).toBe("not_directory");
	});

	it("keeps to /workspace, and stops at an aborted call", async () => {
		const env = envOver();
		for (const outside of ["/etc/passwd", "/workspace/../etc/passwd", "../../etc"]) expect(failure(await env.readTextFile(outside, ctx)).code, outside).toBe("permission_denied");
		expect(failure(await env.writeFile("/tmp/x", "x", ctx)).code).toBe("permission_denied");
		const controller = new AbortController();
		controller.abort();
		expect(failure(await env.readTextFile("/workspace/a", withAbortSignal(controller.signal, ctx))).code).toBe("aborted");
		const bad = await env.watch([{ path: "/workspace" }], () => undefined, ctx);
		expect(failure(bad).code).toBe("not_supported");
	});

	it("reads text a line at a time, over what is bigger than one read, as the whole file reads", async () => {
		const base = dir();
		const env = envOver();
		const lines = Array.from({ length: 30_000 }, (_, i) => `line ${i} ${"x".repeat(30)}`);
		const body = `${lines.join("\n")}\n`;
		expect(Buffer.byteLength(body)).toBeGreaterThan(1_000_000);
		value(await env.writeFile(`${base}/big.txt`, body, ctx));
		expect(value(await env.readTextLines(`${base}/big.txt`, undefined, ctx))).toEqual(lines);
		expect(value(await env.readTextLines(`${base}/big.txt`, { maxLines: 3 }, ctx))).toEqual(lines.slice(0, 3));
		expect(value(await env.readTextLines(`${base}/big.txt`, { maxLines: 0 }, ctx))).toEqual([]);
		expect(value(await env.readTextFile(`${base}/big.txt`, ctx))).toBe(body);
		// A last line with no newline is not terminated, and a CR stays in the line.
		value(await env.writeFile(`${base}/ends.txt`, "a\r\nb\nc", ctx));
		const reader = value(await env.openTextLineReader(`${base}/ends.txt`, ctx));
		expect(value(await reader.readLine(ctx))).toEqual({ text: "a\r", terminated: true });
		expect(value(await reader.readLine(ctx))).toEqual({ text: "b", terminated: true });
		expect(value(await reader.readLine(ctx))).toEqual({ text: "c", terminated: false });
		expect(value(await reader.readLine(ctx))).toBeUndefined();
		await reader.close(ctx);
		expect(failure(await reader.readLine(ctx)).code).toBe("invalid");
	});

	it("reads ranges of a file's bytes across reads, and finds where its lines are", async () => {
		const base = dir();
		const env = envOver();
		const bytes = new Uint8Array(1_300_000).map((_, i) => (i * 7 + (i >> 8)) & 0xff);
		value(await env.writeFile(`${base}/blob.bin`, bytes, ctx));
		const reader = value(await env.openBinaryReader(`${base}/blob.bin`, undefined, ctx));
		expect(value(await reader.info(ctx))).toMatchObject({ name: "blob.bin", kind: "file", size: 1_300_000 });
		// A range that spans the 512 KiB reads the environment makes of it.
		expect(sha(value(await reader.read(500_000, 600_000, ctx)))).toBe(sha(bytes.subarray(500_000, 1_100_000)));
		expect(value(await reader.read(1_299_990, 100, ctx))).toHaveLength(10);
		expect(value(await reader.read(2_000_000, 10, ctx))).toHaveLength(0);
		expect(failure(await reader.read(-1, 10, ctx)).code).toBe("invalid");
		await reader.close(ctx);
		value(await env.writeFile(`${base}/lines.txt`, "one\ntwo\nthree\nfour", ctx));
		const lines = value(await env.openBinaryReader(`${base}/lines.txt`, undefined, ctx));
		// Lines 1 and 2 are "two\nthree": bytes 4 to 13 of 18, in a file with 3 newlines.
		expect(value(await lines.scanLines({ startLine: 1, endLine: 3 }, ctx))).toMatchObject({ newlines: 3, start: 4, end: 13, firstLineEnd: 7, lastLineStart: 8 });
		expect(failure(await env.openBinaryReader(base, undefined, ctx)).code).toBe("is_directory");
	});

	it("appends, truncates and renames, a file or a folder with what is in it", async () => {
		const base = dir();
		const env = envOver();
		value(await env.appendFile(`${base}/log.txt`, "one\n", ctx));
		value(await env.appendFile(`${base}/log.txt`, new TextEncoder().encode("two\n"), ctx));
		expect(value(await env.readTextFile(`${base}/log.txt`, ctx))).toBe("one\ntwo\n");
		value(await env.truncateFile(`${base}/log.txt`, 3, ctx));
		expect(value(await env.readTextFile(`${base}/log.txt`, ctx))).toBe("one");
		value(await env.truncateFile(`${base}/log.txt`, 5, ctx));
		expect(Array.from(value(await env.readBinaryFile(`${base}/log.txt`, ctx)))).toEqual([111, 110, 101, 0, 0]);
		// Concurrent appends are none lost.
		await Promise.all(Array.from({ length: 5 }, (_, i) => env.appendFile(`${base}/race.txt`, `${i}\n`, ctx)));
		expect(value(await env.readTextLines(`${base}/race.txt`, undefined, ctx)).sort()).toEqual(["0", "1", "2", "3", "4"]);
		value(await env.writeFile(`${base}/tree/a.txt`, "a", ctx));
		value(await env.writeFile(`${base}/tree/deep/b.txt`, "b", ctx));
		value(await env.renameFile(`${base}/tree`, `${base}/moved`, ctx));
		expect(value(await env.exists(`${base}/tree`, ctx))).toBe(false);
		expect(value(await env.readTextFile(`${base}/moved/deep/b.txt`, ctx))).toBe("b");
		value(await env.renameFile(`${base}/moved/a.txt`, `${base}/a2.txt`, ctx));
		expect(value(await env.readTextFile(`${base}/a2.txt`, ctx))).toBe("a");
		expect(failure(await env.renameFile(`${base}/none`, `${base}/x`, ctx)).code).toBe("not_found");
	});

	it("describes files and folders, lists them in pages, and removes them", async () => {
		const base = dir();
		const env = envOver();
		for (const f of ["a.txt", "b.txt", "c.txt", "d/e.txt"]) value(await env.writeFile(`${base}/${f}`, f, ctx));
		expect(value(await env.fileInfo(`${base}/a.txt`, ctx))).toMatchObject({ name: "a.txt", path: `${base}/a.txt`, kind: "file", size: 5 });
		expect(value(await env.fileInfo(`${base}/d`, ctx))).toMatchObject({ name: "d", kind: "directory" });
		expect(failure(await env.fileInfo(`${base}/none`, ctx)).code).toBe("not_found");
		expect(value(await env.listDir(base, ctx)).map((e) => `${e.kind} ${e.name}`)).toEqual(["directory d", "file a.txt", "file b.txt", "file c.txt"]);
		const pages = value(await env.openDirReader(base, ctx));
		const first = value(await pages.next(3, ctx));
		expect(first.entries).toHaveLength(3);
		expect(first.done).toBe(false);
		expect(value(await pages.next(3, ctx))).toMatchObject({ entries: [{ name: "c.txt" }], done: true });
		expect(failure(await pages.next(0, ctx)).code).toBe("invalid");
		value(await env.remove(`${base}/a.txt`, undefined, ctx));
		expect(failure(await env.remove(`${base}/d`, undefined, ctx)).code).toBe("is_directory");
		value(await env.remove(`${base}/d`, { recursive: true }, ctx));
		expect(failure(await env.remove(`${base}/gone`, undefined, ctx)).code).toBe("not_found");
		value(await env.remove(`${base}/gone`, { force: true }, ctx));
		expect(value(await env.listDir(base, ctx)).map((e) => e.name)).toEqual(["b.txt", "c.txt"]);
		// Temporary files are files in /workspace/.tmp, and a folder with no file in it is only a name.
		const temp = value(await env.createTempFile({ prefix: "t-", suffix: ".txt" }, ctx));
		expect(temp).toMatch(/^\/workspace\/\.tmp\/t-[0-9a-f-]+\.txt$/);
		expect(value(await env.readTextFile(temp, ctx))).toBe("");
		expect(value(await env.createTempDir("d-", ctx))).toMatch(/^\/workspace\/\.tmp\/d-/);
		value(await env.createDir(`${base}/empty`, { recursive: true }, ctx));
		value(await env.flushFile(`${base}/b.txt`, ctx));
		value(await env.flushDir(base, ctx));
		expect(value(await env.canonicalPath(`${base}/../${base.slice(11)}/b.txt`, ctx))).toBe(`${base}/b.txt`);
	});

	it("has no shell without a computer, and runs commands on one that is connected", async () => {
		const none = await envOver().exec("ls", undefined, ctx);
		expect(none.ok).toBe(false);
		if (!none.ok) expect(none.error).toMatchObject({ code: "shell_unavailable", message: expect.stringContaining("Settings → Computer") });
		const calls: { op: string; args: Record<string, unknown> }[] = [];
		let answer: object = { exitCode: 0, signal: null, stdout: "out\n", stderr: "warn\n" };
		const computer = { info: null, protocol: 2, call: async (op: string, args: Record<string, unknown>) => (calls.push({ op, args }), answer) } as unknown as Computer;
		const env = envOn(computer, "/workspace/proj");
		const heard: string[] = [];
		const ran = await env.exec("echo out; echo warn >&2", { timeout: 5, onOutput: (chunk, _context, info) => void heard.push(`${info.stream}:${chunk}`), env: { A: "1" } }, ctx);
		expect(ran).toEqual({ ok: true, value: { exitCode: 0 } });
		expect(heard).toEqual(["stdout:out\n", "stderr:warn\n"]);
		expect(calls[0]).toMatchObject({ op: "exec", args: { command: "echo out; echo warn >&2", cwd: "/workspace/proj", timeoutMs: 5000, env: { A: "1" } } });
		// A program and its arguments are quoted, not read by a shell; a failing command is a result, not an error.
		answer = { exitCode: 3, signal: null, stdout: "", stderr: "" };
		expect(await env.exec(["grep", "it's", "a file"], { cwd: "/workspace/other" }, ctx)).toEqual({ ok: true, value: { exitCode: 3 } });
		expect(calls[1]!.args).toMatchObject({ command: "'grep' 'it'\\''s' 'a file'", cwd: "/workspace/other" });
		answer = { exitCode: null, signal: "SIGTERM", stdout: "", stderr: "", timedOut: true };
		const late = await env.exec("sleep 99", { timeout: 1 }, ctx);
		expect(late.ok === false && late.error.code).toBe("timeout");
		expect((await env.exec("ls", { cwd: "/etc" }, ctx)).ok).toBe(false);
		// A computer that fails is an error of the command.
		const broken = { info: null, protocol: 2, call: async () => { throw new ComputerError(502, "no shell here"); } } as unknown as Computer;
		const failed = await envOn(broken).exec("ls", undefined, ctx);
		expect(failed.ok === false && failed.error).toMatchObject({ code: "spawn_error", message: "no shell here" });
	});

	it("a Pim env reads only Pim's files and a bound computer's env only that computer's, at the same path", async () => {
		const base = dir();
		const held = new Map<string, Buffer>();
		const computer = {
			info: null,
			protocol: 2,
			call: async (op: string, args: Record<string, any>) => {
				if (op === "mkdir") return null;
				const missing = () => new ComputerError(502, "ENOENT: no such file or directory", { code: "ENOENT" });
				if (op === "stat") {
					const file = held.get(args.path);
					if (!file) throw missing();
					return { isDirectory: false, size: file.length, sha256: sha(file), mtime: 1 };
				}
				if (op === "read") {
					const file = held.get(args.path);
					if (!file) throw missing();
					return { data: file.subarray(args.offset, args.offset + args.length).toString("base64"), size: file.length };
				}
				if (op === "write") return held.set(args.path, Buffer.from(args.data, "base64")), { sha256: null, size: 0, mtime: 1 };
				throw new Error(`unexpected ${op}`);
			},
		} as unknown as Computer;
		held.set(`${base}/same.txt`, Buffer.from("on the computer"));
		await objects().write(`${base}/same.txt`, Buffer.from("in Pim"));
		await objects().write(`${base}/only-in-pim.txt`, Buffer.from("saved in Pim"));
		const pim = envOver();
		expect(value(await pim.readTextFile(`${base}/same.txt`, ctx))).toBe("in Pim");
		expect(value(await pim.readTextFile(`${base}/only-in-pim.txt`, ctx))).toBe("saved in Pim");
		value(await pim.writeFile(`${base}/written.txt`, "written in Pim", ctx));
		expect(held.has(`${base}/written.txt`)).toBe(false);
		expect(held.get(`${base}/same.txt`)?.toString()).toBe("on the computer");
		const device = envOn(computer);
		expect(value(await device.readTextFile(`${base}/same.txt`, ctx))).toBe("on the computer");
		expect(failure(await device.readTextFile(`${base}/only-in-pim.txt`, ctx)).code).toBe("not_found");
		expect(failure(await device.readTextFile(`${base}/written.txt`, ctx)).code).toBe("not_found");
	});
});
