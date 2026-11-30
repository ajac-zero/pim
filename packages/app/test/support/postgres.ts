import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import type { TestProject } from "vitest/node";

declare module "vitest" {
	export interface ProvidedContext {
		pgAdminUrl: string;
	}
}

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

/** Starts one real PostgreSQL for the whole run, in a temporary directory, on a free port. Each test file makes its own database in it. */
export default async function setup(project: TestProject) {
	const dir = mkdtempSync(join(tmpdir(), "pim-app-pg-"));
	let initialized = false;
	let pg: EmbeddedPostgres | undefined;
	let port = 0;
	for (let attempt = 1; attempt <= 5; attempt++) {
		port = await freePort();
		const logs: string[] = [];
		const record = (chunk: unknown) => {
			if (logs.length < 200) logs.push(String(chunk));
		};
		const candidate = new EmbeddedPostgres({
			databaseDir: join(dir, "data"),
			user: "pim",
			password: "pim",
			port,
			persistent: true,
			initdbFlags: ["--locale=C", "--lc-messages=C", "--encoding=UTF8"],
			postgresFlags: ["-c", "listen_addresses=127.0.0.1", "-c", "unix_socket_directories="],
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
			pg = candidate;
			break;
		} catch (error) {
			if (started) await candidate.stop().catch(() => undefined);
			const output = logs.join("");
			const portTaken = /Address already in use|could not bind IPv4|could not create any TCP\/IP sockets/i.test(output);
			if (!portTaken || attempt === 5) {
				rmSync(dir, { recursive: true, force: true });
				throw new Error(`Embedded PostgreSQL failed to start on 127.0.0.1:${port} (attempt ${attempt}/5)${output ? `:\n${output.trim()}` : ""}`, { cause: error });
			}
		}
	}
	const running = pg!;
	project.provide("pgAdminUrl", `postgres://pim:pim@127.0.0.1:${port}/postgres`);
	return async () => {
		await running.stop();
		rmSync(dir, { recursive: true, force: true });
	};
}
