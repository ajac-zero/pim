/**
 * The person's files as pi-durable's `ExecutionEnv` (a `FileSystem` and a `Shell`), for the tools that ask the harness for the call's environment (`runtime.env()`) instead of Pim's own `file_*`
 * tools. The files are the space's (`SpaceWorkspace`) in the one store the caller bound: Pim's objects for the space env the agent host makes, or one bound Outpost's folder where a caller binds it. The shell is the computer's alone: with
 * none connected, `exec` answers `shell_unavailable` at once. It runs a command as asked and does not ask a person first, as the `shell` tool does, so only tools that do their own approval may use it.
 *
 * A folder exists while it has a file in it (the objects keep no empty folders), so `createDir` of a new folder is made when a file is written into it, and a temporary folder is only a name.
 */
import { posix } from "node:path";
import type { Context } from "@earendil-works/chord/context";
import {
	type BinaryReader,
	type DirReader,
	type ExecutionEnv,
	ExecutionError,
	err,
	type FileChange,
	FileError,
	type FileInfo,
	type FileWatcher,
	LineScanner,
	ok,
	type Result,
	type ShellExecOptions,
	type ShellExecResult,
	StreamDecoder,
	type TextLine,
	type TextLineReader,
	type WatchTarget,
} from "@earendil-works/pi-durable/env";
import { BadRequestError, NotFoundError, PimError } from "@pim/app/errors";
import { type SpaceWorkspace, WORKSPACE_ROOT, WorkspaceConflict, workspacePath } from "@pim/app/workspace";
import { ForbiddenError } from "@pim/contracts/authz";

/** How much of a file one read asks for: what one answer of the computer's bus carries. */
const CHUNK = 524_288;
const DEFAULT_COMMAND_MS = 120_000;
const COMMAND_OUTPUT_BYTES = 262_144;
const NO_SHELL = "No computer is connected, so there is no shell. The person can pair one in Settings → Computer.";

export type SpaceEnvOptions = {
	/** The person's files, asked for when first used. */
	workspace: () => Promise<SpaceWorkspace>;
	/** What equal ids share: the files of one person. */
	id: string;
	/** Where relative paths start; /workspace unless given. */
	cwd?: string;
};

function toFileError(error: unknown, path: string): FileError {
	if (error instanceof FileError) return error;
	const message = error instanceof Error ? error.message : String(error);
	const cause = error instanceof Error ? error : undefined;
	if (error instanceof NotFoundError) return new FileError("not_found", message, path, cause);
	if (error instanceof ForbiddenError) return new FileError("permission_denied", message, path, cause);
	if (error instanceof BadRequestError) return new FileError("permission_denied", message, path, cause);
	if (error instanceof PimError && error.code === "is_directory") return new FileError("is_directory", message, path, cause);
	if (error instanceof PimError && error.code === "not_directory") return new FileError("not_directory", message, path, cause);
	return new FileError("unknown", message, path, cause);
}

const aborted = (context: Context, path: string): Result<never, FileError> | undefined => (context.abortSignal?.aborted ? err(new FileError("aborted", "aborted", path)) : undefined);
const quote = (word: string) => `'${word.replace(/'/g, `'\\''`)}'`;

export function createSpaceExecutionEnv(options: SpaceEnvOptions): ExecutionEnv {
	const cwd = options.cwd?.startsWith(`${WORKSPACE_ROOT}/`) || options.cwd === WORKSPACE_ROOT ? options.cwd : WORKSPACE_ROOT;
	let held: Promise<SpaceWorkspace> | undefined;
	const space = () => (held ??= options.workspace());
	const resolve = (path: string) => (path.startsWith("/") ? posix.normalize(path) : posix.resolve(env.cwd, path));

	/** Runs one operation on the files, as a result: a failure is a `FileError`, and an aborted call is one before and after. */
	async function run<T>(path: string, context: Context, work: (files: SpaceWorkspace, resolved: string) => Promise<T>): Promise<Result<T, FileError>> {
		const resolved = resolve(path);
		const before = aborted(context, resolved);
		if (before) return before;
		try {
			const value = await work(await space(), workspacePath(resolved));
			return context.abortSignal?.aborted ? err(new FileError("aborted", "aborted", resolved)) : ok(value);
		} catch (error) {
			return err(toFileError(error, resolved));
		}
	}

	/** A file read in pieces from `offset`, up to `length` bytes. */
	async function bytes(files: SpaceWorkspace, path: string, offset: number, length: number): Promise<Uint8Array> {
		const parts: Uint8Array[] = [];
		let total = 0;
		while (total < length) {
			const part = (await files.read(path, offset + total, Math.min(CHUNK, length - total))).bytes;
			if (part.length === 0) break;
			parts.push(part);
			total += part.length;
		}
		return Buffer.concat(parts);
	}
	const wholeFile = async (files: SpaceWorkspace, path: string): Promise<Uint8Array> => {
		const stat = await files.stat(path);
		if (stat.isDirectory) throw new PimError(400, "is_directory", `EISDIR: illegal operation on a directory, read '${path}'`);
		return bytes(files, path, 0, stat.size);
	};
	const infoOf = (path: string, stat: { isDirectory: boolean; size: number; mtimeMs: number }): FileInfo => ({ name: posix.basename(path), path, kind: stat.isDirectory ? "directory" : "file", size: stat.size, mtimeMs: stat.mtimeMs });
	const asBytes = (content: string | Uint8Array) => (typeof content === "string" ? Buffer.from(content, "utf8") : content);

	/** A write that holds to the file as it was read, so two writers do not lose each other's change: read again and tried again, a few times, when the file changed under it. */
	async function change(files: SpaceWorkspace, path: string, next: (current: Uint8Array) => Uint8Array): Promise<void> {
		for (let attempt = 0; ; attempt++) {
			const stat = await files.stat(path).catch((error) => (error instanceof NotFoundError ? null : Promise.reject(error)));
			if (stat?.isDirectory) throw new PimError(400, "is_directory", `EISDIR: illegal operation on a directory, open '${path}'`);
			const current = stat ? await wholeFile(files, path) : new Uint8Array();
			try {
				await files.write(path, next(current), stat ? (stat.sha256 ?? undefined) : "absent");
				return;
			} catch (error) {
				if (!(error instanceof WorkspaceConflict) || attempt >= 10) throw error;
			}
		}
	}

	const textReader = (files: SpaceWorkspace, path: string): TextLineReader => {
		const decoder = new StreamDecoder();
		let offset = 0;
		let buffered = "";
		let ended = false;
		let closed = false;
		return {
			async readLine(context: Context): Promise<Result<TextLine | undefined, FileError>> {
				const before = aborted(context, path);
				if (before) return before;
				if (closed) return err(new FileError("invalid", "Text line reader is closed", path));
				try {
					let newline = buffered.indexOf("\n");
					while (newline === -1 && !ended) {
						const chunk = await bytes(files, path, offset, CHUNK);
						offset += chunk.length;
						ended = chunk.length === 0;
						const text = ended ? decoder.decode() : decoder.decode(chunk);
						const found = text.indexOf("\n");
						if (found !== -1) newline = buffered.length + found;
						buffered += text;
					}
					if (newline !== -1) {
						const text = buffered.slice(0, newline);
						buffered = buffered.slice(newline + 1);
						return ok({ text, terminated: true });
					}
					if (buffered.length === 0) return ok(undefined);
					const text = buffered;
					buffered = "";
					return ok({ text, terminated: false });
				} catch (error) {
					return err(toFileError(error, path));
				}
			},
			async close() {
				closed = true;
				buffered = "";
			},
		};
	};

	const binaryReader = (files: SpaceWorkspace, path: string): BinaryReader => {
		let closed = false;
		const open = <T>(context: Context, work: () => Promise<T>): Promise<Result<T, FileError>> => {
			const before = aborted(context, path);
			if (before) return Promise.resolve(before);
			if (closed) return Promise.resolve(err(new FileError("invalid", "Binary reader is closed", path)));
			return work().then((value) => ok(value), (error) => err(toFileError(error, path)));
		};
		return {
			info: (context) => open(context, async () => infoOf(path, await files.stat(path))),
			read: (offset, length, context) => {
				if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) return Promise.resolve(err(new FileError("invalid", "Offset and length must be non-negative safe integers", path)));
				return open(context, () => bytes(files, path, offset, length));
			},
			scanLines: (range, context) =>
				open(context, async () => {
					let scanner: LineScanner;
					try {
						scanner = new LineScanner(range.startLine, range.endLine);
					} catch {
						throw new FileError("invalid", "Invalid line range", path);
					}
					for (let offset = 0; ; ) {
						const chunk = await bytes(files, path, offset, CHUNK);
						if (chunk.length === 0) return scanner.finish();
						scanner.push(chunk);
						offset += chunk.length;
					}
				}),
			async close() {
				closed = true;
			},
		};
	};

	const dirReader = (entries: FileInfo[]): DirReader => {
		let next = 0;
		let closed = false;
		return {
			async next(maxEntries, context) {
				const before = aborted(context, "");
				if (before) return before;
				if (closed) return err(new FileError("invalid", "Directory reader is closed"));
				if (!Number.isSafeInteger(maxEntries) || maxEntries <= 0) return err(new FileError("invalid", "maxEntries must be a positive safe integer"));
				const page = entries.slice(next, next + maxEntries);
				next += page.length;
				return ok({ entries: page, done: next >= entries.length });
			},
			async close() {
				closed = true;
			},
		};
	};

	const env: ExecutionEnv = {
		id: options.id,
		cwd,
		absolutePath: async (path) => ok(resolve(path)),
		joinPath: async (parts) => ok(posix.join(...parts)),
		canonicalPath: (path, context) => run(path, context, async (_files, resolved) => resolved),
		exists: (path, context) => run(path, context, async (files, resolved) => files.stat(resolved).then(() => true, (error) => (error instanceof NotFoundError ? false : Promise.reject(error)))),
		readTextFile: (path, context) => run(path, context, async (files, resolved) => Buffer.from(await wholeFile(files, resolved)).toString("utf8")),
		openTextLineReader: (path, context) =>
			run(path, context, async (files, resolved) => {
				const stat = await files.stat(resolved);
				if (stat.isDirectory) throw new PimError(400, "is_directory", `EISDIR: illegal operation on a directory, read '${resolved}'`);
				return textReader(files, resolved);
			}),
		async readTextLines(path, linesOptions, context) {
			if (linesOptions?.maxLines !== undefined && linesOptions.maxLines <= 0) return ok([]);
			const opened = await env.openTextLineReader(path, context);
			if (!opened.ok) return opened;
			const lines: string[] = [];
			try {
				while (linesOptions?.maxLines === undefined || lines.length < linesOptions.maxLines) {
					const line = await opened.value.readLine(context);
					if (!line.ok) return line;
					if (line.value === undefined) break;
					lines.push(line.value.text);
				}
				return ok(lines);
			} finally {
				await opened.value.close(context);
			}
		},
		readBinaryFile: (path, context) => run(path, context, (files, resolved) => wholeFile(files, resolved)),
		openBinaryReader: (path, _options, context) =>
			run(path, context, async (files, resolved) => {
				const stat = await files.stat(resolved);
				if (stat.isDirectory) throw new PimError(400, "is_directory", `EISDIR: illegal operation on a directory, read '${resolved}'`);
				return binaryReader(files, resolved);
			}),
		writeFile: (path, content, context) => run(path, context, async (files, resolved) => void (await files.write(resolved, asBytes(content)))),
		appendFile: (path, content, context) => run(path, context, (files, resolved) => change(files, resolved, (current) => Buffer.concat([current, asBytes(content)]))),
		truncateFile: (path, size, context) =>
			run(path, context, (files, resolved) =>
				change(files, resolved, (current) => {
					const next = new Uint8Array(size);
					next.set(current.subarray(0, size));
					return next;
				}),
			),
		flushFile: (path, context) => run(path, context, async () => undefined),
		flushDir: (path, context) => run(path, context, async (files, resolved) => {
			if (!(await files.stat(resolved)).isDirectory) throw new PimError(400, "not_directory", `ENOTDIR: not a directory, '${resolved}'`);
		}),
		renameFile: (from, to, context) =>
			run(from, context, async (files, source) => {
				const target = workspacePath(resolve(to));
				const stat = await files.stat(source);
				if (!stat.isDirectory) {
					await files.write(target, await wholeFile(files, source));
					return void (await files.delete(source));
				}
				for (const found of await files.find("**", source)) if (found.type === "file") await files.write(posix.join(target, posix.relative(source, found.path)), await wholeFile(files, found.path));
				await files.delete(source, true);
			}),
		fileInfo: (path, context) => run(path, context, async (files, resolved) => infoOf(resolved, await files.stat(resolved))),
		listDir: (path, context) => run(path, context, async (files, resolved) => (await files.readdir(resolved)).map((e) => infoOf(posix.join(resolved, e.name), e))),
		openDirReader: (path, context) => run(path, context, async (files, resolved) => dirReader((await files.readdir(resolved)).map((e) => infoOf(posix.join(resolved, e.name), e)))),
		async watch(targets: readonly WatchTarget[], _onChange: (change: FileChange) => void): Promise<Result<FileWatcher, FileError>> {
			return err(new FileError("not_supported", "The person's files are not watched", targets[0]?.path));
		},
		createDir: (path, _options, context) =>
			run(path, context, async (files, resolved) => {
				// The objects keep a folder only through the files in it; a computer has real ones.
				if (files.computer) await files.computer.call("mkdir", { path: resolved, recursive: true });
			}),
		remove: (path, removeOptions, context) =>
			run(path, context, async (files, resolved) => {
				try {
					await files.delete(resolved, removeOptions?.recursive === true);
				} catch (error) {
					if (!(error instanceof NotFoundError && removeOptions?.force === true)) throw error;
				}
			}),
		createTempDir: (prefix, context) => run(`${WORKSPACE_ROOT}/.tmp/${prefix ?? "tmp-"}${crypto.randomUUID()}`, context, async (_files, resolved) => resolved),
		createTempFile: (tempOptions, context) =>
			run(`${WORKSPACE_ROOT}/.tmp/${tempOptions?.prefix ?? "tmp-"}${crypto.randomUUID()}${tempOptions?.suffix ?? ""}`, context, async (files, resolved) => {
				await files.write(resolved, new Uint8Array(), "absent");
				return resolved;
			}),
		async exec(command: string | readonly string[], execOptions: ShellExecOptions | undefined, context: Context): Promise<Result<ShellExecResult, ExecutionError>> {
			if (context.abortSignal?.aborted) return err(new ExecutionError("aborted", "aborted"));
			const computer = (await space()).computer;
			if (!computer) return err(new ExecutionError("shell_unavailable", NO_SHELL));
			const timeoutMs = execOptions?.timeout === undefined ? DEFAULT_COMMAND_MS : execOptions.timeout * 1000;
			try {
				const at = execOptions?.cwd ? workspacePath(resolve(execOptions.cwd)) : env.cwd;
				const result = await computer.call<{ exitCode: number | null; signal: string | null; stdout: string; stderr: string; timedOut?: boolean }>("exec", { command: typeof command === "string" ? command : command.map(quote).join(" "), cwd: at, timeoutMs, maxBytes: COMMAND_OUTPUT_BYTES, ...(execOptions?.env ? { env: execOptions.env } : {}) }, timeoutMs + 15_000);
				if (result.stdout) execOptions?.onOutput?.(result.stdout, context, { stream: "stdout" });
				if (result.stderr) execOptions?.onOutput?.(result.stderr, context, { stream: "stderr" });
				if (result.timedOut) return err(new ExecutionError("timeout", `Stopped after ${timeoutMs / 1000} seconds`));
				return ok({ exitCode: result.exitCode ?? 1 });
			} catch (error) {
				return err(new ExecutionError("spawn_error", error instanceof Error ? error.message : String(error), error instanceof Error ? error : undefined));
			}
		},
		async cleanup() {},
	};
	return env;
}
