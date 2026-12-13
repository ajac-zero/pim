// What an open app hears of at once: PostgreSQL announces the rows that change (approvals, notifications, settings, visits) whichever process wrote them, the Gate's bridge tells
// Pulse, and a socket that asks to watch a file hears of its changes. Over a real PostgreSQL with every migration; Pulse is in memory.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { App } from "@pim/app/app";
import { connect } from "@pim/app/db";
import { MemoryObjectStore } from "@pim/app/objects";
import type { FileEvent } from "@pim/app/relay";
import { MemoryPulse, type Notice } from "@pim/live/server/pulse";
import { serveSays } from "../src/live-says.ts";
import { NoticeDemand, startNoticeBridge } from "../src/notice-bridge.ts";
import { createStack, type Stack } from "./support/stack.ts";

let stack: Stack;
let app: App;
let pulse: MemoryPulse;
let ada: string;
let bob: string;
let stopBridge: () => Promise<void>;
const heard: Record<string, Notice[]> = {};

const until = async <T>(what: string, look: () => T | undefined | false, ms = 5_000): Promise<T> => {
	const end = Date.now() + ms;
	for (;;) {
		const found = look();
		if (found) return found;
		if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
};
const notices = (owner: string, kind: string) => (heard[owner] ?? []).filter((n) => n.kind === kind);

beforeAll(async () => {
	stack = await createStack();
	app = new App(connect(stack.url("gate"), 4), new MemoryObjectStore());
	pulse = new MemoryPulse();
	const a = await app.identity.register({ username: "ada", bootstrap: await app.identity.issueClaim("bootstrap", null, 3_600_000) });
	await app.identity.setRegistrationOpen({ kind: "user", ownerId: a.ownerId, role: "admin", sessionId: "s" }, true);
	const b = await app.identity.register({ username: "bob" });
	[ada, bob] = [a.ownerId, b.ownerId];
	for (const owner of [ada, bob]) pulse.subscribeNotices(owner, (notice) => (heard[owner] ??= []).push(notice));
	stopBridge = startNoticeBridge(app, pulse, stack.url("gate"));
	// The listener connects in the background: a first change made before it is listening would be missed, as it would in a deployment (the app reloads on reconnect).
	await new Promise((resolve) => setTimeout(resolve, 300));
});
afterAll(async () => {
	await stopBridge?.();
	await app?.db.end();
	await stack?.drop();
});

describe("what changed in a person's space, told to their open apps", () => {
	it("announces empty project creation, rename, move and deletion only to its owner's tabs", async () => {
		const project = await app.db.owner(ada, async (tx) => (await tx.query("INSERT INTO pim_app.projects (id, owner_id, name) VALUES (gen_random_uuid(), $1, 'Research') RETURNING id", [ada])).rows[0].id);
		await until("project creation", () => notices(ada, "projects").length === 1);
		await app.db.owner(ada, (tx) => tx.query("UPDATE pim_app.projects SET name = 'Renamed' WHERE id = $1", [project]));
		await until("project rename", () => notices(ada, "projects").length === 2);
		const inside = await app.db.owner(ada, async (tx) => (await tx.query("INSERT INTO pim_app.projects (id, owner_id, name, parent_id) VALUES (gen_random_uuid(), $1, 'Inside', $2) RETURNING id", [ada, project])).rows[0].id);
		await until("subfolder creation", () => notices(ada, "projects").length === 3);
		await app.db.owner(ada, (tx) => tx.query("UPDATE pim_app.projects SET parent_id = NULL WHERE id = $1", [inside]));
		await until("folder move", () => notices(ada, "projects").length === 4);
		await app.db.owner(ada, (tx) => tx.query("DELETE FROM pim_app.projects WHERE id = ANY($1::uuid[])", [[project, inside]]));
		await until("empty project deletion", () => notices(ada, "projects").length === 6);
		expect(notices(bob, "projects")).toEqual([]);
	});
	it("tells of an approval filed and decided, with what the app reads of it, and only its owner", async () => {
		await app.db.owner(ada, (tx) => tx.query("INSERT INTO pim_app.approvals (id, owner_id, public_chat_id, tool, args, timeout_policy, expires_at) VALUES ('ap-1',$1,NULL,'http_request','{\"summary\":\"GET x\"}','deny', now() + interval '1 hour')", [ada]));
		const filed = await until("the approval", () => notices(ada, "approval")[0]);
		expect(filed.data).toMatchObject({ id: "ap-1", action: "http_request", status: "pending" });
		await app.db.owner(ada, (tx) => tx.query("UPDATE pim_app.approvals SET state = 'approved', decided_by = 'user', decided_at = now() WHERE id = 'ap-1'"));
		await until("its decision", () => notices(ada, "approval").length === 2);
		expect(notices(ada, "approval")[1]!.data).toMatchObject({ id: "ap-1", status: "approved" });
		expect(notices(bob, "approval")).toEqual([]);
	});

	it("tells of a notification, with its title and body for a toast", async () => {
		await app.db.owner(ada, (tx) => tx.query("INSERT INTO pim_app.notifications (id, owner_id, kind, title, body) VALUES ('n-1',$1,'general','Reminder','Water the plants')", [ada]));
		const made = await until("the notification", () => notices(ada, "notification")[0]);
		expect(made.data).toMatchObject({ id: "n-1", kind: "general", title: "Reminder", body: "Water the plants", session: null });
		// A scheduled task's notification is one of its own kind, which the toast shows the same way.
		await app.db.owner(ada, (tx) => tx.query("INSERT INTO pim_app.notifications (id, owner_id, kind, title, body) VALUES ('n-2',$1,'scheduled','Water the plants','')", [ada]));
		const scheduled = await until("the scheduled notification", () => notices(ada, "notification").find((n) => (n.data as { id?: string }).id === "n-2"));
		expect(scheduled.data).toMatchObject({ id: "n-2", kind: "scheduled", title: "Water the plants" });
	});

	it("tells of a changed setting, but not of the model's or the default agent's bookkeeping, and of a visit", async () => {
		await app.db.owner(bob, (tx) => tx.query("INSERT INTO pim_app.owner_settings (owner_id, key, value) VALUES ($1,'default_agent','\"a_x\"')", [bob]));
		await app.db.owner(bob, (tx) => tx.query("INSERT INTO pim_app.owner_settings (owner_id, key, value) VALUES ($1,'settings.colorMode','\"dark\"')", [bob]));
		await until("the setting", () => notices(bob, "settings").length === 1);
		await app.db.owner(bob, (tx) => tx.query("INSERT INTO pim_app.visits (id, owner_id, visitor) VALUES ('v1',$1,$2)", [bob, ada]));
		await until("the visit", () => notices(bob, "visits").length === 1);
		expect(notices(bob, "settings")).toHaveLength(1);
		expect(notices(ada, "settings")).toEqual([]);
	});

	it("a bridge given a demand listens only while the demand stands, and holds no connection otherwise", async () => {
		const demand = new NoticeDemand();
		const pulse2 = new MemoryPulse();
		const heard2: Notice[] = [];
		pulse2.subscribeNotices(ada, (notice) => heard2.push(notice));
		const stopDemandBridge = startNoticeBridge(app, pulse2, stack.url("gate"), demand);
		const listening = async () => Number(((await app.db.pool.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE query ILIKE 'LISTEN pim_notice'")).rows[0] as { n: number }).n);
		const waitUntil = async (what: string, look: () => Promise<boolean>) => {
			const end = Date.now() + 5_000;
			while (!(await look())) {
				if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
		};
		const project = async (name: string) => app.db.owner(ada, async (tx) => (await tx.query("INSERT INTO pim_app.projects (id, owner_id, name) VALUES (gen_random_uuid(), $1, $2) RETURNING id", [ada, name])).rows[0].id);
		try {
			const base = await listening();
			// No demand: no connection, and a change is not heard through this bridge.
			await project("Quiet");
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(heard2).toEqual([]);
			expect(await listening()).toBe(base);
			// Demand stands: it connects and hears.
			demand.set(true);
			await waitUntil("this bridge to listen", async () => (await listening()) > base);
			await project("Heard");
			await until("a notice through the demanded bridge", () => heard2.length === 1, 5_000);
			// Demand ends: the connection closes cleanly and changes go unheard through it.
			demand.set(false);
			await waitUntil("this bridge to disconnect", async () => (await listening()) === base);
			await project("Unheard");
			await new Promise((resolve) => setTimeout(resolve, 500));
			expect(heard2).toHaveLength(1);
			expect(await listening()).toBe(base);
			// Demand again: it reconnects and hears once more.
			demand.set(true);
			await waitUntil("this bridge to listen again", async () => (await listening()) > base);
			await project("Heard again");
			await until("a notice after reconnecting", () => heard2.length === 2, 5_000);
		} finally {
			await stopDemandBridge();
		}
	});
});
describe("watching a file over the Live socket", () => {
	it("holds a file for as long as a socket does, tells of its changes, and lets go with the socket", async () => {
		const watched: string[] = [];
		const unwatched: string[] = [];
		let listener: ((event: FileEvent) => void) | undefined;
		(app.relay as unknown as { acquire: unknown }).acquire = async () => ({
			onFileEvent: (l: (event: FileEvent) => void) => ((listener = l), () => (listener = undefined)),
			watch: async (path: string) => (watched.push(path), { watching: true, exists: true, sha256: "abc", size: 3 }),
			unwatch: async (path: string) => (unwatched.push(path), true),
		});
		const stop = serveSays(app, pulse);
		try {
			await pulse.publishSay(ada, { kind: "watch_file", data: { path: "/workspace/notes/a.md" }, connection: "c1" });
			await pulse.publishSay(ada, { kind: "watch_file", data: { path: "/etc/passwd" }, connection: "c1" }); // not one of the person's files
			const first = await until("the file as it is", () => notices(ada, "file_changed")[0]);
			expect(first.data).toEqual({ path: "/workspace/notes/a.md", kind: "modified", sha256: "abc", size: 3 });
			expect(watched).toEqual(["/workspace/notes/a.md"]);
			// An agent changes it: the socket's app hears.
			listener!({ event: "file_changed", path: "/workspace/notes/a.md", kind: "modified", sha256: "def", size: 4, mtime: 1 } as FileEvent);
			await until("the change", () => notices(ada, "file_changed").length === 2);
			expect(notices(ada, "file_changed")[1]!.data).toEqual({ path: "/workspace/notes/a.md", kind: "modified", sha256: "def", size: 4 });
			// The socket ends: what it held goes.
			await pulse.publishSay(ada, { kind: "closed", connection: "c1" });
			await until("the computer to stop watching", () => unwatched.length === 1);
			expect(unwatched).toEqual(["/workspace/notes/a.md"]);
		} finally {
			stop();
		}
	});

	it("tells an app to watch its files again when it lets go of one this process never heard it hold, once for each socket", async () => {
		(app.relay as unknown as { acquire: unknown }).acquire = async () => ({ onFileEvent: () => () => undefined, watch: async () => ({ watching: true, exists: true, sha256: "abc", size: 3 }), unwatch: async () => true });
		const stop = serveSays(app, pulse);
		try {
			// The socket c9 opened its file before this process started: letting it go is the first this process hears of it.
			await pulse.publishSay(ada, { kind: "unwatch_file", data: { path: "/workspace/notes/old.md" }, connection: "c9" });
			await pulse.publishSay(ada, { kind: "unwatch_file", data: { path: "/workspace/notes/other.md" }, connection: "c9" });
			await until("the resync", () => notices(ada, "file_resync").length === 1);
			// A socket this process knows (it watched through it) is not asked to start over.
			await pulse.publishSay(ada, { kind: "watch_file", data: { path: "/workspace/notes/a.md" }, connection: "c10" });
			await pulse.publishSay(ada, { kind: "unwatch_file", data: { path: "/workspace/notes/a.md" }, connection: "c10" });
			await until("the file as it is", () => notices(ada, "file_changed").length > 0);
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(notices(ada, "file_resync")).toHaveLength(1);
		} finally {
			stop();
		}
	});
});
