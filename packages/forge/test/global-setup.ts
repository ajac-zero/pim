// One real PostgreSQL (the embedded binary) for the whole run. Every stack gets its own database copied from a migrated
// template (test/stack.ts), so test files run side by side in separate workers without sharing tables or advisory locks
// (both are database-scoped). Roles are cluster-wide and stay shared; the template's job is to run the foundation's
// role creation once here instead of racing it from every worker. No test file mutates a shared role (rls.test.ts
// creates one distinctly-named login of its own).
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import { Client, Pool } from "pg";
import type { TestProject } from "vitest/node";
import { migrate, type Db } from "../src/db";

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

export default async function setup(project: TestProject) {
	const dir = mkdtempSync(join(tmpdir(), "forge-pg-"));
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
			user: "forge",
			password: "forge",
			port,
			persistent: true,
			// Room for every worker's pool at once (the default 100 is tight when four workers hold pools of 20), and
			// fsync off, as the runtime's test cluster does: this cluster is thrown away with the run, and the tests
			// check logic, not disks; with fsync on, copying the template database per stack dominates the run.
			postgresFlags: ["-c", "listen_addresses=127.0.0.1", "-c", "unix_socket_directories=", "-c", "max_connections=200", "-c", "fsync=off"],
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
	const pgUrl = `postgres://forge:forge@127.0.0.1:${port}/postgres`;
	// The template: migrated once here, then copied per stack. Nothing may stay connected while it is copied, so it is
	// marked a template that refuses connections once built; stacks connect to their copies, never to it.
	const template = `tpl_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
	try {
		const root = new Client({ connectionString: pgUrl });
		await root.connect();
		try {
			await root.query(`create database ${template}`);
			const pool = new Pool({ connectionString: pgUrl.replace(/\/postgres$/, `/${template}`), max: 2 });
			try {
				await migrate(pool as unknown as Db);
			} finally {
				await pool.end().catch(() => undefined);
			}
			await root.query(`alter database ${template} with is_template true allow_connections false`);
		} finally {
			await root.end().catch(() => undefined);
		}
	} catch (error) {
		// The cluster is already running: a failed template build must stop it and remove its directory, not leak both
		// into every later run on this machine.
		await running.stop().catch(() => undefined);
		rmSync(dir, { recursive: true, force: true });
		throw error;
	}
	project.provide("pgUrl" as never, pgUrl as never);
	project.provide("pgTemplate" as never, template as never);
	return async () => {
		// Drop any per-stack databases a failed run never closed, then the template, before the cluster stops. A
		// failure while dropping must not skip stopping the cluster or removing its directory.
		let failure: unknown;
		const cleanup = new Client({ connectionString: pgUrl });
		try {
			await cleanup.connect();
			const { rows } = await cleanup.query<{ datname: string }>("select datname from pg_database where datname ~ '^t_[0-9]'");
			for (const { datname } of rows) {
				if (!/^t_\w+$/.test(datname)) throw new Error(`Refusing to drop unexpected database ${datname}`);
				await cleanup.query(`drop database if exists ${datname} with (force)`);
			}
			await cleanup.query(`alter database ${template} with is_template false`);
			await cleanup.query(`drop database if exists ${template} with (force)`);
		} catch (error) {
			failure = error;
		}
		await cleanup.end().catch(() => undefined);
		try {
			await running.stop();
		} catch (error) {
			failure ??= error;
		}
		rmSync(dir, { recursive: true, force: true });
		if (failure) throw failure;
	};
}
