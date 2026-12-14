/**
 * Tells a person's open apps of what happened in their space at once: a notification, an approval, a changed setting, a task, a visit (`../migrations/0676_notices.sql`).
 * Whichever process wrote the row, PostgreSQL announces it (`pim_notice`); the process that runs this reads the row as its owner and puts it on Pulse, from which every Live
 * replica forwards it to that owner's sockets. A notice is a hint: a lost one costs a reload, and each Gate replica says the same thing, so Live drops the repeats by `key`.
 */
import type { App } from "@pim/app/app";
import type { Pulse } from "@pim/live/server/pulse";
import pg from "pg";
import { webApproval } from "./routes/boot.ts";
import { notificationOf } from "./routes/notifications.ts";

type Heard = { owner: string; kind: string; id: string | null; key: string };

/** What a heard NOTIFY says to the owner's apps, or null when there is nothing to say (the row is gone, or the kind is not one). */
export async function noticeOf(app: App, heard: Heard): Promise<{ kind: string; data?: unknown } | null> {
	switch (heard.kind) {
		case "approval": {
			const row = await app.db.owner(heard.owner, async (tx) => (await tx.query("SELECT * FROM pim_app.approvals WHERE id = $1", [heard.id])).rows[0]);
			return row ? { kind: "approval", data: webApproval(row) } : null;
		}
		case "notification": {
			const row = await notificationOf(app, heard.owner, String(heard.id));
			return row ? { kind: "notification", data: row } : null;
		}
		case "tasks":
			return { kind: "tasks", data: { session: heard.id } };
		case "projects":
		case "settings":
		case "visits":
			return { kind: heard.kind };
		default:
			return null;
	}
}

/**
 * Whether anyone is listening for notices: in an `all-in-one` process the bridge's `LISTEN` connection is held only
 * while a Live socket is open in the same process (the hub counts them), so a quiet process holds no database
 * connection at all and a hosted database beside it can suspend. A Gate process of its own has no local hub and
 * passes no demand: its bridge listens always, as before, because its notices serve other processes' sockets too.
 */
export class NoticeDemand {
	#wanted = false;
	readonly #subs = new Set<(wanted: boolean) => void>();

	get wanted(): boolean {
		return this.#wanted;
	}

	set(wanted: boolean): void {
		if (wanted === this.#wanted) return;
		this.#wanted = wanted;
		for (const fn of [...this.#subs]) {
			try {
				fn(wanted);
			} catch {
				// A hearer that throws does not stop the others hearing.
			}
		}
	}

	on(fn: (wanted: boolean) => void): () => void {
		this.#subs.add(fn);
		return () => void this.#subs.delete(fn);
	}
}

/** Listens for `pim_notice` and tells Pulse. Returns how to stop. */
export function startNoticeBridge(app: App, pulse: Pick<Pulse, "publishNotice">, databaseUrl: string, demand?: NoticeDemand): () => Promise<void> {
	let stopped = false;
	let client: pg.Client | undefined;
	let chain: Promise<void> = Promise.resolve();
	let timer: ReturnType<typeof setTimeout> | undefined;
	/** The current reconnect delay: doubled on each failure up to a minute, reset by a successful `LISTEN`. */
	let backoff = 1_000;
	const wanted = () => !stopped && (demand === undefined || demand.wanted);
	const scheduleReconnect = () => {
		if (stopped || timer !== undefined || !wanted()) return;
		const delay = backoff;
		backoff = Math.min(backoff * 2, 60_000);
		timer = setTimeout(() => {
			timer = undefined;
			void connect();
		}, delay);
		timer.unref?.();
	};
	const disconnect = async () => {
		if (timer !== undefined) clearTimeout(timer);
		timer = undefined;
		const current = client;
		client = undefined;
		await current?.end().catch(() => undefined);
	};
	const connect = async () => {
		if (!wanted() || client !== undefined) return;
		const next = new pg.Client({ connectionString: databaseUrl });
		client = next;
		next.on("error", () => undefined);
		next.on("end", () => {
			// Our own deliberate close (demand ended, or stop) already cleared the way; a server-side end — a
			// suspended compute, a restarted database — reconnects at the backoff, never in a one-second storm.
			if (client === next) client = undefined;
			scheduleReconnect();
		});
		next.on("notification", (message) => {
			let heard: Heard;
			try {
				heard = JSON.parse(message.payload ?? "") as Heard;
			} catch {
				return;
			}
			// One at a time, so the apps hear of changes in the order they happened.
			chain = chain.then(async () => {
				const notice = await noticeOf(app, heard).catch(() => null);
				if (notice) await pulse.publishNotice(heard.owner, { ...notice, key: heard.key }).catch(() => undefined);
			});
		});
		try {
			await next.connect();
			await next.query("LISTEN pim_notice");
			backoff = 1_000;
		} catch {
			if (client === next) client = undefined;
			await next.end().catch(() => undefined);
			scheduleReconnect();
		}
		// Demand ended (or stop was called) while connecting: the new client is not kept.
		if (!wanted() && client === next) await disconnect();
	};
	const offDemand = demand?.on((now) => {
		if (now) void connect();
		else void disconnect();
	});
	if (wanted()) void connect();
	return async () => {
		stopped = true;
		offDemand?.();
		await disconnect();
		await chain;
	};
}
