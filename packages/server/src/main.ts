/**
 * The process entrypoint, matching `deploy/compose/compose.yaml` and `deploy/k8s/`: `node main.ts <role>` where the role is `migrate` (the
 * one-shot SQL runner) or one of `gate | live | runner | forge | canvas | relay | maintenance | all-in-one` (`PIM_ROLE` of the contracts). It reads
 * `loadProcessConfig(process.env)`, serves `/healthz`, `/readyz` and `POST /drain` on `PIM_HTTP_PORT` (8080) and Prometheus metrics on
 * `PIM_METRICS_PORT` (9464), and drains on SIGTERM.
 */
import { loadProcessConfig, PROCESS_ROLES, rolesOf, type PimProcessRole } from "@pim/contracts/platform";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import pg from "pg";
import { createHost, type Host } from "./host.ts";
import { migrateAll } from "./migrate.ts";
import { markRestored, postRestoreSafetyPass, runnerMayStart } from "@pim/ops/backup/reconcile";
import { MemoryPulse } from "@pim/live/server/pulse";
import { localRelayBus, natsRelayBus, type RelayBus } from "./relay-bus.ts";
import { type Env, type Hooks, NatsPulse, type Role, startForge, startGate, startLive, startMaintenance, startRunner } from "./roles.ts";
import { WakeBus } from "./wake-bus.ts";
import { NoticeDemand } from "./notice-bridge.ts";

export type Process = {
	host: Host;
	roles: Role[];
	close(): Promise<void>;
	drain(): Promise<void>;
	/** The in-process wake bus, when every role runs in this process (`all-in-one`); undefined for a process running one role. */
	wakeBus?: WakeBus;
};

export async function migrateCommand(env: Env): Promise<number[]> {
	if (!env.PIM_DATABASE_URL) throw new Error("PIM_DATABASE_URL is required to migrate");
	const pool = new pg.Pool({ connectionString: env.PIM_DATABASE_URL, max: 2 });
	try {
		return await migrateAll(pool);
	} finally {
		await pool.end();
	}
}

/** Starts the roles `command` names in this process. */
export async function startProcess(command: string, env: Env, hooks: Hooks = {}): Promise<Process> {
	if (!(PROCESS_ROLES as readonly string[]).includes(command)) throw new Error(`Unknown role ${command}; one of migrate, ${PROCESS_ROLES.join(", ")}`);
	const config = loadProcessConfig({ ...env, PIM_ROLE: command });
	const roles = rolesOf(config.role as PimProcessRole);
	const host = await createHost({ port: Number(env.PIM_HTTP_PORT ?? 8080), metricsPort: Number(env.PIM_METRICS_PORT ?? 9464), ingressSecret: env.PIM_INGRESS_SECRET });
	const started: Role[] = [];
	// Gate, Live and the Forge-facing loops publish and hear on Pulse, and the Gate and relay containers reach each other's computers on it. A process that runs every role and was given no NATS
	// keeps both in memory, one Pulse and one Relay bus that its Gate, Live and Runner share.
	const usesPulse = roles.includes("gate") || roles.includes("live") || roles.includes("relay") || roles.includes("canvas");
	const pulse = usesPulse ? (config.natsUrl ? await NatsPulse.connect(config.natsUrl) : new MemoryPulse()) : undefined;
	const bus: RelayBus | undefined = pulse instanceof NatsPulse ? natsRelayBus(pulse) : pulse ? localRelayBus() : undefined;
	const local = pulse && !(pulse instanceof NatsPulse) && bus ? { pulse, bus } : undefined;
	// Every role in one process, every write that moves work between them is made here, so the loops poll nothing:
	// they sleep until the wake bus says a write landed (a process running some of the roles keeps its polls and
	// `LISTEN`s, because the writes that wake it happen elsewhere).
	const wakeBus = (["gate", "live", "runner", "forge", "maintenance"] as const).every((r) => roles.includes(r)) ? new WakeBus() : undefined;
	// In an `all-in-one` the Gate's notice bridge listens only while this process's hub has a socket open.
	const noticeDemand = wakeBus ? new NoticeDemand() : undefined;
	try {
		for (const role of roles) {
			if (role === "gate" || role === "canvas" || role === "relay") {
				// The relay runs the Gate's sockets; the retired canvas process name remains a Gate alias for existing deployments.
				if (started.some((s) => s.name === "gate")) continue;
				started.push(await startGate(config, env, host, pulse, bus, wakeBus, noticeDemand));
			} else if (role === "live") started.push(await startLive(config, env, host, hooks, pulse!, wakeBus, noticeDemand));
			else if (role === "runner") started.push(await startRunner(config, env, host, hooks, local, wakeBus));
			else if (role === "forge") started.push(await startForge(config, env, host, hooks, bus, wakeBus));
			else if (role === "maintenance") started.push(await startMaintenance(config, env, host, hooks, wakeBus));
		}
	} catch (error) {
		await Promise.allSettled(started.map((r) => r.close()));
		await pulse?.close();
		await host.close();
		throw error;
	}
	host.started();
	const proc: Process = {
		host,
		roles: started,
		wakeBus,
		async drain() {
			await fetch(`http://127.0.0.1:${host.port}/drain`, { method: "POST" });
		},
		async close() {
			await Promise.allSettled(started.map((r) => r.close()));
			await pulse?.close();
			await host.close();
		},
	};
	return proc;
}

/** The command line: `migrate`, or a role; exits non-zero when it cannot start. */
export async function main(argv = process.argv.slice(2), env: Env = process.env): Promise<void> {
	const command = argv[0] ?? env.PIM_ROLE;
	if (!command) throw new Error("Name a role: migrate, " + PROCESS_ROLES.join(", "));
	if (command === "post-restore") {
		// After a restore and before any Runner starts (scripts/backup/compose-restore.sh): the restore fence and the safety pass, as the schema owner.
		if (!env.PIM_DATABASE_URL || !env.PIM_RESTORE_ID) throw new Error("PIM_DATABASE_URL and PIM_RESTORE_ID are required for post-restore");
		const pool = new pg.Pool({ connectionString: env.PIM_DATABASE_URL, max: 2 });
		try {
			await markRestored(pool, env.PIM_RESTORE_ID);
			const summary = await postRestoreSafetyPass(pool, { restoreId: env.PIM_RESTORE_ID });
			console.log(JSON.stringify({ event: "pim.post_restore", ...summary, runnersMayStart: await runnerMayStart(pool) }));
		} finally {
			await pool.end();
		}
		return;
	}
	if (command === "migrate") {
		const applied = await migrateCommand(env);
		console.log(JSON.stringify({ event: "pim.migrate", applied }));
		return;
	}
	// Signals are handled from the first moment, so one that arrives while the roles are still starting stops them cleanly too.
	let proc: Process | undefined;
	let stopping = false;
	let early = false;
	const stop = async (signal: string) => {
		if (stopping) return;
		stopping = true;
		console.log(JSON.stringify({ event: "pim.stopping", signal }));
		if (!proc) {
			early = true;
			return;
		}
		await proc.drain().catch(() => undefined);
		await proc.close();
		process.exit(0);
	};
	process.on("SIGTERM", () => void stop("SIGTERM"));
	process.on("SIGINT", () => void stop("SIGINT"));
	proc = await startProcess(command, env);
	console.log(JSON.stringify({ event: "pim.started", role: command, port: proc.host.port, metricsPort: proc.host.metricsPort }));
	if (early) {
		await proc.close();
		process.exit(0);
	}
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
	main().catch((error) => {
		console.error(JSON.stringify({ event: "pim.failed", error: String(error?.message ?? error) }));
		process.exit(1);
	});
}
