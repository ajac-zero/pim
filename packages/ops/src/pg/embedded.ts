// A real PostgreSQL for tests and rehearsals, run from the `embedded-postgres` binaries with
// the durability settings a production server has (fsync, full_page_writes, synchronous_commit all on).
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";

export type EmbeddedPostgres = {
	readonly port: number;
	readonly dataDir: string;
	/** A connection string for a database on this server. */
	url(database?: string, user?: string): string;
	/** A new empty database. */
	createDatabase(name: string): Promise<void>;
	stop(): Promise<void>;
};

export type EmbeddedOptions = {
	readonly dataDir?: string;
	/** Extra `-c key=value` server settings; the durability ones cannot be turned off here. */
	readonly settings?: Readonly<Record<string, string>>;
	readonly keepData?: boolean;
	/** The directory already holds an initialised cluster (a restored backup): start it, do not run initdb. */
	readonly existing?: boolean;
	/** Archive WAL to this directory (`archive_mode=on`), which point-in-time recovery needs. */
	readonly archiveDir?: string;
	/** Chooses the loopback port to bind on each startup attempt; defaults to an OS-assigned free port. */
	readonly pickPort?: () => Promise<number>;
};

const FORBIDDEN = new Set(["fsync", "full_page_writes", "synchronous_commit"]);
const START_ATTEMPTS = 5;

function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = createServer();
		probe.listen(0, "127.0.0.1", () => {
			const { port } = probe.address() as { port: number };
			probe.close(() => resolve(port));
		});
		probe.on("error", reject);
	});
}

async function waitTcpReady(port: number, timeoutMs = 5_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	while (Date.now() < deadline) {
		const error = await new Promise<Error | null>((resolve) => {
			const socket = connect({ host: "127.0.0.1", port });
			socket.setTimeout(500, () => {
				socket.destroy();
				resolve(new Error("timed out"));
			});
			socket.once("connect", () => {
				socket.destroy();
				resolve(null);
			});
			socket.once("error", (err) => {
				socket.destroy();
				resolve(err);
			});
		});
		if (!error) return;
		lastError = error;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	throw new Error(`Embedded PostgreSQL did not accept TCP connections on 127.0.0.1:${port}`, { cause: lastError });
}

export async function startEmbeddedPostgres(options: EmbeddedOptions = {}): Promise<EmbeddedPostgres> {
	for (const key of Object.keys(options.settings ?? {})) if (FORBIDDEN.has(key)) throw new Error(`${key} is a durability setting and stays on`);
	const { default: EmbeddedPg } = await import("embedded-postgres");
	const dataDir = options.dataDir ?? (await mkdtemp(join(tmpdir(), "pim-pg-")));
	if (options.archiveDir) await mkdir(options.archiveDir, { recursive: true });
	const pickPort = options.pickPort ?? freePort;
	// Bind only IPv4 loopback with no Unix socket so PostgreSQL fails fast instead of silently starting on ::1 or /tmp when a port collides.
	const postgresFlags = [
		"-c", "listen_addresses=127.0.0.1",
		"-c", "unix_socket_directories=",
		"-c", "fsync=on",
		"-c", "full_page_writes=on",
		"-c", "synchronous_commit=on",
		...(options.archiveDir ? ["-c", "wal_level=replica", "-c", "archive_mode=on", "-c", `archive_command=cp %p ${options.archiveDir}/%f`] : []),
		...Object.entries(options.settings ?? {}).flatMap(([key, value]) => ["-c", `${key}=${value}`]),
	];
	let initialized = options.existing === true;
	let server: InstanceType<typeof EmbeddedPg> | undefined;
	let port = 0;
	for (let attempt = 1; attempt <= START_ATTEMPTS; attempt++) {
		port = await pickPort();
		const logs: string[] = [];
		const record = (chunk: unknown) => {
			if (logs.length < 200) logs.push(String(chunk));
		};
		const candidate = new EmbeddedPg({
			databaseDir: join(dataDir, "data"),
			user: "postgres",
			password: "postgres",
			port,
			persistent: true,
			postgresFlags,
			onLog: record,
			onError: record,
		});
		if (!initialized) {
			await candidate.initialise();
			initialized = true;
		}
		let started = false;
		try {
			await candidate.start();
			started = true;
			await waitTcpReady(port);
			server = candidate;
			break;
		} catch (error) {
			if (started) await candidate.stop().catch(() => undefined);
			const output = logs.join("");
			const portTaken = /Address already in use|could not bind IPv4|could not create any TCP\/IP sockets/i.test(output);
			if (!portTaken || attempt === START_ATTEMPTS) {
				if (!options.keepData && !options.dataDir) await rm(dataDir, { recursive: true, force: true }).catch(() => undefined);
				throw new Error(`Embedded PostgreSQL failed to start on 127.0.0.1:${port} (attempt ${attempt}/${START_ATTEMPTS})${output ? `:\n${output.trim()}` : ""}`, { cause: error });
			}
		}
	}
	const running = server!;
	const url = (database = "postgres", user = "postgres") => `postgres://${user}:postgres@127.0.0.1:${port}/${database}`;
	return {
		port,
		dataDir,
		url,
		async createDatabase(name) {
			const admin = new pg.Client({ connectionString: url() });
			await admin.connect();
			try {
				await admin.query(`CREATE DATABASE "${name.replace(/[^a-z0-9_]/gi, "")}"`);
			} finally {
				await admin.end();
			}
		},
		async stop() {
			await running.stop();
			if (!options.keepData) await rm(dataDir, { recursive: true, force: true });
		},
	};
}
