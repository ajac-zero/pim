/**
 * How a chat's commands reach the conversation family that keeps it. The Gate admits every command into the application's ledger, and the owner's
 * `RunnerDO` hands each on: to the runtime's inbox for PostgreSQL's chats, and to the family's object for its own (`CommandRelay`). The object stores a
 * command before it answers, so a delivery that fails is made again, and one made twice is taken once. Commands written straight into the runtime's
 * inbox, such as a coding thread's wake, are taken from there for a family too: no PostgreSQL Runner ever claims its partition.
 */
import { CommandHeld, type ElsewhereCommand } from "@pim/server/command-relay";
import { Db as RuntimeDb } from "@pim/runtime/db";
import { FAMILY_HOLDER } from "@pim/runtime/directory";
import { PartitionInbox } from "@pim/runtime/signals";
import { settledWithin } from "@pim/runtime/watchdog";
import type { WorkerEnv } from "../env.ts";
import { familyOf } from "./changes.ts";

/** How long a family has to store a command: one that does not answer must not hold up the owner's other chats. */
const DELIVER_MS = 15_000;

/** A refusal is the family's answer and ends the command; anything thrown leaves it queued. */
export async function deliverToFamily(env: WorkerEnv, command: ElsewhereCommand): Promise<void> {
	if (!env.FAMILY) throw new Error("A chat is kept in a conversation family, and FAMILY is not bound");
	const { ownerId, partitionId, ...delivered } = command;
	const scope = { ownerId, partitionId, kind: "family" as const };
	const delivering = Promise.resolve(familyOf(env, scope).deliver(scope, delivered));
	// Delivered again later, it is still taken once: the family stores it by its command id.
	if (!(await settledWithin(delivering.catch(() => undefined), DELIVER_MS))) throw new Error("A conversation family did not take a command in time");
	const answer = await delivering;
	// A family being handed back takes new work once PostgreSQL holds it.
	if (!answer.ok && answer.code === "family_draining") throw new CommandHeld(answer.message);
	if (!answer.ok) console.warn("family refused a command", JSON.stringify({ kind: command.kind, commandId: command.commandId, status: answer.status, code: answer.code }));
}

/** What was written into the runtime's inbox for this owner's families. How many it handed over. */
export async function deliverRuntimeInbox(env: WorkerEnv, db: RuntimeDb, ownerId: string): Promise<number> {
	const { rows } = await db.read<{ partition_id: string; seq: string; command_id: string; pi_request_id: string; kind: string; public_chat_id: string | null; payload: Record<string, unknown> }>(
		ownerId,
		`SELECT c.partition_id, c.seq, c.command_id, c.pi_request_id, c.kind, c.public_chat_id, c.payload FROM pim_runtime.command_inbox c
		 JOIN pim_runtime.partitions p ON p.owner_id = c.owner_id AND p.partition_id = c.partition_id
		 WHERE c.owner_id = $1 AND p.holder_id = $2 AND c.done_at IS NULL ORDER BY c.seq LIMIT 100`,
		[ownerId, FAMILY_HOLDER],
	);
	const inbox = new PartitionInbox(db);
	/** A family that could not be reached keeps what follows in order, and holds up no other. */
	const unreached = new Set<string>();
	let failure: unknown;
	let handed = 0;
	for (const row of rows) {
		if (unreached.has(row.partition_id)) continue;
		try {
			if (row.public_chat_id !== null) await deliverToFamily(env, { commandId: row.command_id, ownerId, partitionId: row.partition_id, publicChatId: row.public_chat_id, piRequestId: row.pi_request_id, kind: row.kind, payload: row.payload });
			await inbox.completeCommand(ownerId, row.partition_id, Number(row.seq));
			handed++;
		} catch (error) {
			unreached.add(row.partition_id);
			failure = error;
		}
	}
	// Writing the command marked the partition as needing a Runner, which it never does.
	if (rows.length > 0) {
		// Only while the family is still its object's: one handed back meanwhile has just been marked for a Runner. The lock waits for a handover that is committing.
		await db.read(
			ownerId,
			`DELETE FROM pim_runtime.due_work d WHERE d.owner_id = $1 AND d.partition_id IN (SELECT p.partition_id FROM pim_runtime.partitions p WHERE p.owner_id = $1 AND p.partition_id = ANY($2::uuid[]) AND p.holder_id = $3 FOR SHARE)
			 AND NOT EXISTS (SELECT 1 FROM pim_runtime.command_inbox c WHERE c.owner_id = d.owner_id AND c.partition_id = d.partition_id AND c.done_at IS NULL)`,
			[ownerId, [...new Set(rows.map((row) => row.partition_id))], FAMILY_HOLDER],
		);
	}
	if (failure !== undefined) throw failure;
	return handed;
}
