// Per-owner Runner shards claim and settle only their owner's work: a relay scoped to one owner never claims
// another owner's queued commands (migration 0731's relay_claim overload), and a settler scoped to one owner
// never ends another owner's tasks (its tasks_open/task_waits_open overloads). Unscoped, both behave as before.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { App } from "@pim/app/app";
import { connect as connectApp } from "@pim/app/db";
import { MemoryObjectStore } from "@pim/app/objects";
import { PartitionDirectory } from "@pim/runtime/directory";
import { PartitionInbox } from "@pim/runtime/signals";
import { CommandRelay } from "../src/command-relay.ts";
import { settleTasks } from "../src/task-settler.ts";
import { createStack, type Stack } from "./support/stack.ts";

const A = "o_shard_a";
const B = "o_shard_b";

describe("owner-scoped relay and task settler", () => {
	let stack: Stack;
	let app: App;
	let runtimePool: pg.Pool;
	const seeded = new Map<string, { partitionId: string; chatId: string; taskChatId: string; taskId: string }>();

	beforeAll(async () => {
		stack = await createStack();
		app = new App(connectApp(stack.url("gate"), 4), new MemoryObjectStore());
		runtimePool = new pg.Pool({ connectionString: stack.url("runtime"), max: 4 }).on("error", () => {});
		for (const [ownerId, username] of [
			[A, "shard-a"],
			[B, "shard-b"],
		] as const) {
			const partitionId = randomUUID();
			const chatId = randomUUID();
			const taskChatId = randomUUID();
			const taskId = `task-${ownerId}`;
			seeded.set(ownerId, { partitionId, chatId, taskChatId, taskId });
			const admin = stack.admin;
			await admin.query("INSERT INTO pim_app.accounts (owner_id, username, status) VALUES ($1, $2, 'active')", [ownerId, username]);
			await admin.query("INSERT INTO pim_app.partitions (owner_id, partition_id) VALUES ($1, $2)", [ownerId, partitionId]);
			await admin.query("INSERT INTO pim_app.conversations (public_chat_id, owner_id, partition_id, conversation_id) VALUES ($1, $2, $3, 1)", [chatId, ownerId, partitionId]);
			await admin.query("INSERT INTO pim_app.conversations (public_chat_id, owner_id, partition_id, conversation_id, kind) VALUES ($1, $2, $3, 2, 'task')", [taskChatId, ownerId, partitionId]);
			await admin.query("INSERT INTO pim_runtime.partitions (owner_id, partition_id, kind) VALUES ($1, $2, 'family')", [ownerId, partitionId]);
			await admin.query("INSERT INTO pim_runtime.conversation_partitions (owner_id, conversation_id, partition_id, public_chat_id) VALUES ($1, 2, $2, $3)", [ownerId, partitionId, chatId]);
			await admin.query("INSERT INTO pim_runtime.conversation_partitions (owner_id, conversation_id, partition_id, public_chat_id) VALUES ($1, 3, $2, $3)", [ownerId, partitionId, taskChatId]);
			await admin.query("INSERT INTO pim_app.accepted_commands (owner_id, command_id, kind, public_chat_id, pi_request_id, payload) VALUES ($1, $2, 'user_message', $3, $4, '{\"content\":\"hi\"}'::jsonb)", [ownerId, `cmd-${ownerId}`, chatId, `pi-${ownerId}`]);
			await admin.query("INSERT INTO pim_app.command_inbox (owner_id, command_id) VALUES ($1, $2)", [ownerId, `cmd-${ownerId}`]);
			await admin.query(
				"INSERT INTO pim_app.tasks (task_id, owner_id, started_by, task_chat, origin_principal, title, status, wake_request) VALUES ($1, $2, $3, $4, '{}'::jsonb, 'a task', 'working', $5)",
				[taskId, ownerId, chatId, taskChatId, `req-${ownerId}`],
			);
			await admin.query(
				"INSERT INTO pim_runtime.submissions (owner_id, partition_id, id, conversation_id, status, request_id, record) VALUES ($1, $2, $3, 3, 'unanswered', $4, '{\"reason\":\"no answer\"}')",
				[ownerId, partitionId, ownerId === A ? 901 : 902, `w:req-${ownerId}`],
			);
		}
	});
	afterAll(async () => {
		await runtimePool?.end().catch(() => undefined);
		await stack?.drop();
	});

	const relay = (ownerId?: string) =>
		new CommandRelay({
			pool: runtimePool,
			db: stack.runtime,
			inbox: new PartitionInbox(stack.runtime),
			directory: new PartitionDirectory(stack.runtime),
			holder: ownerId ? `worker-runner:${ownerId}` : "worker-runner",
			...(ownerId ? { ownerId } : {}),
		});
	const taskStatus = async (ownerId: string) => (await stack.admin.query<{ status: string }>("SELECT status FROM pim_app.tasks WHERE owner_id = $1", [ownerId])).rows[0]!.status;
	const runtimeCommands = async (ownerId: string) => (await stack.admin.query<{ command_id: string }>("SELECT command_id FROM pim_runtime.command_inbox WHERE owner_id = $1 ORDER BY command_id", [ownerId])).rows.map((row) => row.command_id);

	it("a relay scoped to A hands over only A's command and never claims B's row; an unscoped relay then hands over B's", async () => {
		expect(await relay(A).tick()).toBe(1);
		expect(await runtimeCommands(A)).toEqual([`cmd-${A}`]);
		expect(await runtimeCommands(B)).toEqual([]);
		// B's queued row was never even claimed, let alone handed over.
		const bRow = (await stack.admin.query<{ claimed_by: string | null; claimed_until: Date | null }>("SELECT claimed_by, claimed_until FROM pim_app.command_inbox WHERE owner_id = $1", [B])).rows[0]!;
		expect(bRow).toEqual({ claimed_by: null, claimed_until: null });

		expect(await relay().tick()).toBe(1);
		expect(await runtimeCommands(B)).toEqual([`cmd-${B}`]);
	});

	it("a family on another host that cannot be reached keeps its own commands in order and holds up no other", async () => {
		const owner = "o_shard_c";
		const [down, up] = [randomUUID(), randomUUID()];
		await stack.admin.query("INSERT INTO pim_app.accounts (owner_id, username, status) VALUES ($1, 'shard-c', 'active')", [owner]);
		for (const partitionId of [down, up]) {
			const chatId = randomUUID();
			await stack.admin.query("INSERT INTO pim_app.partitions (owner_id, partition_id) VALUES ($1, $2)", [owner, partitionId]);
			await stack.admin.query("INSERT INTO pim_app.conversations (public_chat_id, owner_id, partition_id, conversation_id) VALUES ($1, $2, $3, 1)", [chatId, owner, partitionId]);
			await stack.admin.query("INSERT INTO pim_runtime.partitions (owner_id, partition_id, kind, holder_id, lease_expires_at) VALUES ($1, $2, 'family', 'do:family', 'infinity')", [owner, partitionId]);
			for (const n of partitionId === down ? [1, 2] : [3]) {
				await stack.admin.query("INSERT INTO pim_app.accepted_commands (owner_id, command_id, kind, public_chat_id, pi_request_id, payload) VALUES ($1, $2, 'user_message', $3, $2, '{\"content\":\"hi\"}'::jsonb)", [owner, `c${n}`, chatId]);
				await stack.admin.query("INSERT INTO pim_app.command_inbox (owner_id, command_id) VALUES ($1, $2)", [owner, `c${n}`]);
			}
		}
		let reachable = false;
		const delivered: string[] = [];
		const gateway = new CommandRelay({
			pool: runtimePool,
			db: stack.runtime,
			inbox: new PartitionInbox(stack.runtime),
			directory: new PartitionDirectory(stack.runtime),
			holder: `worker-runner:${owner}`,
			ownerId: owner,
			// One claim at a time, fewer than wait for the family that is down: what was admitted after them is still reached.
			batch: 1,
			elsewhere: async (command) => {
				if (!reachable && command.partitionId === down) throw new Error("unreachable");
				delivered.push(command.commandId);
			},
		});

		expect(await gateway.tick()).toBe(1);
		expect(delivered).toEqual(["c3"]);
		reachable = true;
		expect(await gateway.tick()).toBe(2);
		expect(delivered).toEqual(["c3", "c1", "c2"]);
	});

	it("a settler scoped to A ends only A's settled task; an unscoped settler then ends B's", async () => {
		expect(await settleTasks({ pool: runtimePool, db: stack.runtime, app, ownerId: A })).toBe(true);
		expect(await taskStatus(A)).toBe("failed");
		expect(await taskStatus(B)).toBe("working");

		expect(await settleTasks({ pool: runtimePool, db: stack.runtime, app })).toBe(true);
		expect(await taskStatus(B)).toBe("failed");
	});
});
