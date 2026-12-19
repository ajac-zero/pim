// These run against the real file system, which keeps modes and inodes.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chromiumLaunchOptions, prepareBrowserProfile, pipeBrowser, handle, type Machine, newerProgram, supervision } from "../pim-computer";

let root: string;
let machine: Machine;

beforeEach(async () => {
	root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pim-files-")));
	machine = { root, exec: async () => ({ exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, truncated: false }) };
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

const write = (target: string, text: string, extra: Record<string, unknown> = {}) => handle(machine, "write", { path: target, data: Buffer.from(text).toString("base64"), ...extra });

it("keeps a file's mode when it replaces it, with a new file in its place", async () => {
	await fs.writeFile(path.join(root, "run.sh"), "old", { mode: 0o750 });
	await fs.chmod(path.join(root, "run.sh"), 0o750);
	const before = (await fs.stat(path.join(root, "run.sh"))).ino;
	await write("/workspace/run.sh", "new");
	expect((await fs.stat(path.join(root, "run.sh"))).mode & 0o777).toBe(0o750);
	// Not a rewrite in place: a reader that has the old file open never sees a partial one.
	expect((await fs.stat(path.join(root, "run.sh"))).ino).not.toBe(before);
	// A new file takes the mode it is given.
	await write("/workspace/private.txt", "x", { mode: 0o600 });
	expect((await fs.stat(path.join(root, "private.txt"))).mode & 0o777).toBe(0o600);
});

it("leaves no temporary file when a conditional write is refused or fails", async () => {
	await fs.writeFile(path.join(root, "a.txt"), "one");
	await expect(write("/workspace/a.txt", "two", { expectedHash: "0".repeat(64) })).rejects.toMatchObject({ code: "conflict" });
	await fs.mkdir(path.join(root, "dir"));
	await expect(write("/workspace/dir", "x")).rejects.toMatchObject({ code: "EISDIR" });
	expect((await fs.readdir(root)).sort()).toEqual(["a.txt", "dir"]);
	expect(await fs.readFile(path.join(root, "a.txt"), "utf8")).toBe("one");
});

it("checks a conditional write against the hash of a file too large to report one", async () => {
	const big = Buffer.alloc(5 * 1024 * 1024 + 123, 0x61);
	const bigHash = createHash("sha256").update(big).digest("hex");
	await fs.writeFile(path.join(root, "big.bin"), big);
	// The right version is replaced whole, though no hash was ever reported for it.
	const replaced = await handle(machine, "write", { path: "/workspace/big.bin", data: Buffer.from("new").toString("base64"), expectedHash: bigHash });
	expect(replaced).toMatchObject({ size: 3 });
	expect(await fs.readFile(path.join(root, "big.bin"), "utf8")).toBe("new");
	// A version that is not the file's is refused and leaves it untouched.
	await fs.writeFile(path.join(root, "big.bin"), big);
	await expect(handle(machine, "write", { path: "/workspace/big.bin", data: Buffer.from("new").toString("base64"), expectedHash: "0".repeat(64) })).rejects.toMatchObject({ code: "conflict" });
	expect(await fs.readFile(path.join(root, "big.bin"))).toEqual(big);
	const stat = await handle(machine, "stat", { path: "/workspace/big.bin" }) as { sha256: string | null };
	expect(stat.sha256).toBeNull();
});

it("puts a staged file in place under the same condition, and refuses through a link out of the folder", async () => {
	await handle(machine, "write", { path: "/workspace/.dest.bin.pim-transfer-1.tmp", data: Buffer.from("part-").toString("base64") });
	await handle(machine, "write", { path: "/workspace/.dest.bin.pim-transfer-1.tmp", data: Buffer.from("two").toString("base64"), append: true });
	await handle(machine, "write", { path: "/workspace/dest.bin", from: "/workspace/.dest.bin.pim-transfer-1.tmp", expectedHash: "absent" });
	expect(await fs.readFile(path.join(root, "dest.bin"), "utf8")).toBe("part-two");
	// The same staging under a stale condition is refused.
	await handle(machine, "write", { path: "/workspace/.dest.bin.pim-transfer-2.tmp", data: Buffer.from("x").toString("base64") });
	await expect(handle(machine, "write", { path: "/workspace/dest.bin", from: "/workspace/.dest.bin.pim-transfer-2.tmp", expectedHash: "absent" })).rejects.toMatchObject({ code: "conflict" });
	expect(await fs.readFile(path.join(root, "dest.bin"), "utf8")).toBe("part-two");
	// A link out of the files folder is not followed for a read or a write.
	const outside = await fs.mkdtemp(path.join(os.tmpdir(), "pim-outside-"));
	try {
		await fs.writeFile(path.join(outside, "secret.txt"), "outside");
		await fs.symlink(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));
		await expect(handle(machine, "read", { path: "/workspace/escape.txt" })).rejects.toMatchObject({ code: "EACCES" });
		await expect(handle(machine, "write", { path: "/workspace/escape.txt", data: Buffer.from("x").toString("base64") })).rejects.toMatchObject({ code: "EACCES" });
		expect(await fs.readFile(path.join(outside, "secret.txt"), "utf8")).toBe("outside");
	} finally {
		await fs.rm(outside, { recursive: true, force: true });
	}
});

it("restarts to update only for a program that is not the one running", async () => {
	const running = path.join(root, "pim-computer.ts");
	await fs.writeFile(running, "export const v = 1;\n");
	const serve = (body: string, status = 200) => vi.fn(async () => new Response(body, { status })) as unknown as typeof fetch;
	// A newer one, with the trailing slash of the address dropped.
	const newer = serve("export const v = 2;\n");
	expect(await newerProgram("https://pim.example/", running, newer)).toBe("export const v = 2;\n");
	expect(newer).toHaveBeenCalledWith("https://pim.example/pim-computer.ts", expect.anything());
	// The same one, so a restart would only come back here: no loop.
	expect(await newerProgram("https://pim.example", running, serve("export const v = 1;\n"))).toBeNull();
	// Not a program: a page, nothing, an error answer, or no answer.
	expect(await newerProgram("https://pim.example", running, serve("<!doctype html><title>Pim</title>"))).toBeNull();
	expect(await newerProgram("https://pim.example", running, serve(" \n"))).toBeNull();
	expect(await newerProgram("https://pim.example", running, serve("export const v = 2;", 502))).toBeNull();
	expect(await newerProgram("https://pim.example", running, vi.fn(async () => Promise.reject(new Error("offline"))) as unknown as typeof fetch)).toBeNull();
});

it("exits to update only where something starts it again", () => {
	expect(supervision({ PIM_COMPUTER_TOKEN_FILE: "/t" }, 4242, false)).toBe("service");
	expect(supervision({}, 4242, true)).toBe("container");
	expect(supervision({}, 1, false)).toBe("container");
	// A terminal: it stays up, and tells the person to update.
	expect(supervision({}, 4242, false)).toBeNull();
});

it("canonicalizes browser upload and download paths and rejects workspace escapes", async () => {
	await fs.writeFile(path.join(root, "upload.txt"), "safe");
	await fs.symlink(path.join(root, "upload.txt"), path.join(root, "alias"));
	expect(await handle(machine, "browser_path", { path: "/workspace/alias" })).toEqual({ path: path.join(root, "upload.txt") });
	await fs.mkdir(path.join(root, "downloads"));
	expect(await handle(machine, "browser_path", { path: "/workspace/downloads", directory: true })).toEqual({ path: path.join(root, "downloads") });
	await expect(handle(machine, "browser_path", { path: "/workspace/downloads" })).rejects.toMatchObject({ code: "EINVAL" });
	await fs.symlink(os.tmpdir(), path.join(root, "outside"));
	await expect(handle(machine, "browser_path", { path: "/workspace/outside" })).rejects.toMatchObject({ code: "EACCES" });
	await expect(handle(machine, "browser_path", { path: "/workspace/../etc/passwd" })).rejects.toBeDefined();
	await fs.rm(path.join(root, "downloads"), { recursive: true });
	await fs.symlink(os.tmpdir(), path.join(root, "downloads"));
	await expect(handle(machine, "browser_path", { path: "/workspace/downloads", directory: true })).rejects.toMatchObject({ code: "EACCES" });
});

it("builds portable Chromium flags with opt-in pipe and proxy isolation and repairs profile permissions", async () => {
	const profile = path.join(root, "profile");
	await fs.mkdir(profile, { mode: 0o755 });
	await prepareBrowserProfile(profile);
	expect((await fs.stat(profile)).mode & 0o777).toBe(0o700);
	const args = chromiumLaunchOptions(profile, false, true, "http://egress:8080");
	expect(args).toEqual(expect.arrayContaining(["--remote-debugging-pipe", "--user-data-dir=" + profile, "--password-store=basic", "--use-mock-keychain", "--proxy-server=http://egress:8080", "--proxy-bypass-list=<-loopback>"]));
	expect(args.some((arg) => arg.startsWith("--remote-debugging-port"))).toBe(false);
	expect(chromiumLaunchOptions(profile, true, false, "")).toContain("--remote-debugging-port=0");
});

it("carries concurrent CDP connections over the native pipe without a TCP port", async () => {
	const executable = path.join(root, "chrome.cjs");
	await fs.writeFile(executable, "#!" + process.execPath + "\n" + `
const fs = require('node:fs');
const input = fs.createReadStream(null, { fd: 3 });
let buffer = '';
input.on('data', chunk => {
 buffer += chunk.toString(); let end;
 while ((end = buffer.indexOf('\\0')) !== -1) {
  const message = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
  if (message.method === 'Browser.close') process.exit(0);
  fs.writeSync(4, JSON.stringify({ id: message.id, result: { method: message.method } }) + '\\0');
 }
});
`, { mode: 0o755 });
	const host = pipeBrowser(executable, path.join(root, "pipe-profile"), false, false);
	const receive = () => { let answer!: (raw: string) => void; const result = new Promise<string>(resolve => { answer = resolve; }); return { result, answer }; };
	const one = receive(), two = receive();
	const [a, b] = await Promise.all([host.connect(one.answer, () => {}), host.connect(two.answer, () => {})]);
	a.send(JSON.stringify({ id: 1, method: "Browser.getVersion" }));
	b.send(JSON.stringify({ id: 1, method: "Target.getTargets" }));
	expect(JSON.parse(await one.result)).toEqual({ id: 1, result: { method: "Browser.getVersion" } });
	expect(JSON.parse(await two.result)).toEqual({ id: 1, result: { method: "Target.getTargets" } });
	expect(await host.running()).toBe(true);
	await host.stop();
	expect(await host.running()).toBe(false);
});

it("serializes competing conditional writers, including aliases, without clobbering", async () => {
	await fs.writeFile(path.join(root, "shared.md"), "original");
	await fs.symlink(path.join(root, "shared.md"), path.join(root, "alias.md"));
	const { sha256 } = await handle(machine, "stat", { path: "/workspace/shared.md" }) as { sha256: string };
	const results = await Promise.allSettled([
		write("/workspace/shared.md", "first", { expectedHash: sha256 }),
		write("/workspace/alias.md", "second", { expectedHash: sha256 }),
	]);
	expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
	expect(results.find((result) => result.status === "rejected")).toMatchObject({ reason: { code: "conflict" } });
	expect(["first", "second"]).toContain(await fs.readFile(path.join(root, "shared.md"), "utf8"));
});

it("reads scoped static assets on managed computers and refuses traversal and links", async () => {
	await fs.mkdir(path.join(root, "app", "assets"), { recursive: true });
	await fs.writeFile(path.join(root, "app", "index.html"), '<script type="module" src="assets/main.js"></script>');
	await fs.writeFile(path.join(root, "app", "assets", "main.js"), "export default 1;");
	await fs.writeFile(path.join(root, "secret"), "private");
	const scoped = (op: string, args = {}) => handle({ ...machine, backend: "unkernel" }, op, { root: "/workspace/app", path: "", ...args });
	expect(await scoped("static_list")).toMatchObject({ entries: [{ name: "assets", type: "directory" }, { name: "index.html", type: "file" }] });
	expect(await scoped("static_read", { path: "assets/main.js" })).toMatchObject({ data: Buffer.from("export default 1;").toString("base64") });
	for (const path of ["../secret", "/workspace/secret", "assets/../../secret", "assets\\..\\secret", "assets/./main.js"]) await expect(scoped("static_read", { path })).rejects.toMatchObject({ code: "EACCES" });
	const before = await scoped("static_identity");
	await fs.writeFile(path.join(root, "app", "assets", "main.js"), "changed");
	expect(await scoped("static_identity")).not.toEqual(before);
	await fs.symlink(path.join(root, "secret"), path.join(root, "app", "link"));
	await expect(scoped("static_read", { path: "link" })).rejects.toMatchObject({ code: "EACCES" });
	await expect(scoped("static_identity")).rejects.toMatchObject({ code: "EACCES" });
	await fs.symlink(path.join(root, "app"), path.join(root, "linked-app"));
	await expect(scoped("static_read", { root: "/workspace/linked-app", path: "index.html" })).rejects.toMatchObject({ code: "EACCES" });
});

it("requires conditional revisions for scoped writes and returns a reusable revision", async () => {
	await fs.mkdir(path.join(root, "docs"));
	const args = { root: "/workspace/docs", path: "new.md", text: "one", expectedHash: "absent" };
	const result = await handle(machine, "static_write", args) as { sha256: string };
	await expect(handle(machine, "static_write", { ...args, text: "lost" })).rejects.toMatchObject({ code: "conflict" });
	await expect(handle(machine, "static_write", { ...args, expectedHash: undefined })).rejects.toMatchObject({ code: "EINVAL" });
	await handle(machine, "static_write", { ...args, text: "two", expectedHash: result.sha256 });
	expect(await fs.readFile(path.join(root, "docs", "new.md"), "utf8")).toBe("two");
});

it("materializes binary migration files in newly created scoped folders without following links", async () => {
	await handle(machine, "static_mkdir", { root: "/workspace", path: "notes/id/assets" });
	const data = Buffer.from([0, 255, 17, 128]);
	const result = await handle(machine, "static_write", { root: "/workspace/notes", path: "id/assets/image", data: data.toString("base64"), expectedRevision: "absent" }) as { revision: string };
	expect(await handle(machine, "static_read", { root: "/workspace/notes", path: "id/assets/image" })).toMatchObject({ data: data.toString("base64"), revision: result.revision });
	await fs.symlink(os.tmpdir(), path.join(root, "notes", "escape"));
	await expect(handle(machine, "static_mkdir", { root: "/workspace/notes", path: "escape/created" })).rejects.toMatchObject({ code: "EACCES" });
});

it("rejects files too large for the authenticated transport with a useful error", async () => {
	await fs.writeFile(path.join(root, "large.js"), Buffer.alloc(524_289));
	await expect(handle(machine, "static_read", { root: "/workspace", path: "large.js" })).rejects.toMatchObject({ code: "EFBIG", message: expect.stringContaining("512 KiB") });
	await expect(handle(machine, "static_write", { root: "/workspace", path: "new", text: "x".repeat(524_289), expectedRevision: "absent" })).rejects.toMatchObject({ code: "EFBIG" });
});

it("pins every asset revision in the content identity for validation after a raced read", async () => {
	await fs.mkdir(path.join(root, "app"));
	await fs.writeFile(path.join(root, "app", "index.html"), "original");
	const before = await handle(machine, "static_identity", { root: "/workspace/app" }) as { identity: string; files: Record<string, string> };
	const original = await handle(machine, "static_read", { root: "/workspace/app", path: "index.html" }) as { revision: string };
	expect(before.files["index.html"]).toBe(original.revision);
	await fs.writeFile(path.join(root, "app", "index.html"), "changed after identity");
	const raced = await handle(machine, "static_read", { root: "/workspace/app", path: "index.html" }) as { revision: string };
	expect(before.files["index.html"]).not.toBe(raced.revision);
});

const isLinux = process.platform === "linux";
const isMacOS = process.platform === "darwin";

it.runIf(isLinux).each(["static_read", "static_write", "static_list", "static_identity", "static_mkdir"])("pins ancestors when an attacker substitutes a symlink during %s", async (op) => {
	const outside = await fs.mkdtemp(path.join(os.tmpdir(), "pim-outside-"));
	await fs.mkdir(path.join(root, "docs"));
	await fs.writeFile(path.join(root, "docs", "file"), "inside");
	await fs.writeFile(path.join(outside, "file"), "secret");
	const original = fs.open;
	let swapped = false;
	const spy = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
		const result = await original(...args);
		if (!swapped && String(args[0]).endsWith("/docs")) {
			swapped = true;
			await fs.rename(path.join(root, "docs"), path.join(root, "held"));
			await fs.symlink(outside, path.join(root, "docs"));
		}
		return result;
	});
	try {
		const result = await handle(machine, op, { root: "/workspace/docs", path: op === "static_mkdir" ? "new/sub" : ["static_list", "static_identity"].includes(op) ? "" : "file", text: "changed", expectedRevision: (await import("node:crypto")).createHash("sha256").update("inside").digest("hex") });
		expect(swapped).toBe(true);
		if (op === "static_read") expect(result).toMatchObject({ data: Buffer.from("inside").toString("base64") });
		expect(await fs.readFile(path.join(outside, "file"), "utf8")).toBe("secret");
		expect(await fs.readdir(outside)).toEqual(["file"]);
	} catch (error) {
		// Traversals reopened after substitution must fail closed.
		expect(error).toMatchObject({ code: "EACCES" });
		expect(await fs.readFile(path.join(outside, "file"), "utf8")).toBe("secret");
	} finally {
		spy.mockRestore();
		await fs.rm(outside, { recursive: true, force: true });
	}
});

it("serializes scoped CAS writers even when each has different directory descriptors", async () => {
	await fs.mkdir(path.join(root, "docs"));
	const args = { root: "/workspace/docs", path: "file", text: "first", expectedRevision: "absent" };
	const results = await Promise.allSettled([handle(machine, "static_write", args), handle(machine, "static_write", { ...args, text: "second" })]);
	expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
	expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "conflict" } });
});

it("shares conditional write locks between scoped apps and the shared-file primitive", async () => {
	await fs.mkdir(path.join(root, "docs"));
	const results = await Promise.allSettled([
		handle(machine, "static_write", { root: "/workspace/docs", path: "file", text: "app", expectedRevision: "absent" }),
		write("/workspace/docs/file", "agent", { expectedHash: "absent" }),
	]);
	expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
	expect(results.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "conflict" } });
});

it.runIf(isLinux)("fails closed when descriptor-relative procfs access is unavailable", async () => {
	const original = fs.stat;
	const spy = vi.spyOn(fs, "stat").mockImplementation((...args: Parameters<typeof fs.stat>) => {
		if (String(args[0]).startsWith("/proc/self/fd/")) return Promise.reject(Object.assign(new Error("unavailable"), { code: "ENOENT" }));
		return original(...args);
	});
	try {
		await expect(handle(machine, "static_list", { root: "/workspace", path: "" })).rejects.toMatchObject({ code: "ENOTSUP" });
	} finally { spy.mockRestore(); }
});

it.runIf(isMacOS)("fails closed on macOS when the native descriptor-relative helper is unavailable", async () => {
	const previous = process.env.PIM_MACOS_HELPER_BIN;
	process.env.PIM_MACOS_HELPER_BIN = "";
	try {
		await expect(handle(machine, "static_list", { root: "/workspace", path: "" })).rejects.toMatchObject({ code: "ENOTSUP" });
	} finally {
		if (previous === undefined) delete process.env.PIM_MACOS_HELPER_BIN;
		else process.env.PIM_MACOS_HELPER_BIN = previous;
	}
});

it.runIf(isLinux)("keeps temporary-file metadata operations on the open file after a malicious leaf replacement", async () => {
	await fs.mkdir(path.join(root, "docs"));
	await fs.writeFile(path.join(root, "docs", "file"), "original");
	await fs.chmod(path.join(root, "docs", "file"), 0o640);
	const secret = path.join(root, "secret");
	await fs.writeFile(secret, "private", { mode: 0o600 });
	const original = fs.open;
	let swapped = false;
	const spy = vi.spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof fs.open>) => {
		const handle = await original(...args);
		const name = String(args[0]);
		if (name.includes(".pim-")) {
			const sync = handle.sync.bind(handle);
			handle.sync = async () => {
				await sync();
				await fs.rename(name, name + ".held");
				await fs.symlink(secret, name);
				swapped = true;
			};
		}
		return handle;
	});
	try {
		await handle(machine, "static_write", { root: "/workspace/docs", path: "file", text: "new", expectedRevision: (await import("node:crypto")).createHash("sha256").update("original").digest("hex") });
		expect(swapped).toBe(true);
		expect((await fs.stat(secret)).mode & 0o777).toBe(0o600);
		expect(await fs.readFile(secret, "utf8")).toBe("private");
		await expect(handle(machine, "static_read", { root: "/workspace/docs", path: "file" })).rejects.toMatchObject({ code: "EACCES" });
	} finally { spy.mockRestore(); }
});
