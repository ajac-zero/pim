// A Worker for `search-export-workerd.test.ts` only: it plays the host and the gateway around the search export, inside
// workerd, with a real queue between a family's Durable Object and `UserIndexDO`. Nothing deploys it.
import { DurableObject } from "cloudflare:workers";
import type { SearchCandidate } from "@pim/live/sink/search-sink";
import { UserIndexDO, type UserIndexNamespace, type UserIndexStub, userIndexName } from "../../src/do/user-index.ts";
import { armAlarm } from "../../src/sink/alarm.ts";
import type { ChatMetadata } from "../../src/sink/exporter.ts";
import type { MessageRef } from "../../src/sink/family-truth.ts";
import { searchGuard } from "../../src/sink/guard.ts";
import type { ChatSource } from "../../src/sink/mapping.ts";
import { consumeSearchQueue, type DeliveryReport, type SearchQueueDelivery, type SearchQueueMessage } from "../../src/sink/transport.ts";
import { type Family, fauxAssistantMessage, fauxToolCall, openFamily } from "./search-family.ts";

export { UserIndexDO };

type FamilyStub = {
	command(command: Command): Promise<void>;
	now(command: Command): Promise<unknown>;
	accept(metadata: ChatMetadata): Promise<unknown>;
	readSearchBatch(ref: Parameters<Family["exporter"]["readSearchBatch"]>[0]): ReturnType<Family["exporter"]["readSearchBatch"]>;
	searchDelivered(report: DeliveryReport): Promise<void>;
	visibleMessages(refs: readonly MessageRef[]): Promise<ReturnType<Family["exporter"]["visibleMessages"]>>;
};

interface Env {
	readonly FAMILY: { getByName(name: string): FamilyStub };
	readonly USER_INDEX: { getByName(name: string): UserIndexStub };
	readonly SEARCH_QUEUE: { send(message: SearchQueueMessage): Promise<unknown> };
}

/** Faults, in the isolate's memory: a restart of the runtime clears them. */
const faults = { indexDown: false, queueLost: false };
const counts = { published: 0, references: 0 };

const indexOf = (env: Env): UserIndexNamespace => ({
	getByName(name) {
		if (faults.indexDown) {
			const down = async (): Promise<never> => {
				throw new Error("index unreachable");
			};
			return { apply: down, search: down, beginRebuild: down, stageSnapshot: down, sealRebuild: down, commitRebuild: down };
		}
		return env.USER_INDEX.getByName(name);
	},
});

export type Command =
	| { readonly do: "newChat"; readonly chatId: string }
	| { readonly do: "say"; readonly chatId: string; readonly text: string; readonly replies: (string | { readonly tool: string })[] }
	| { readonly do: "fork"; readonly chatId: string; readonly from: string }
	| { readonly do: "retract"; readonly chatId: string; readonly after: string }
	| { readonly do: "rebuild" }
	| { readonly do: "forgetSearch" }
	| { readonly do: "awaiting" }
	| { readonly do: "health" };

const familyName = (ownerId: string, familyId: string) => `family:${ownerId}:${familyId}`;

/** The host of one family: one alarm runs what execution has queued, then search's round. */
export class FamilyDO extends DurableObject<Env> {
	readonly #ownerId: string;
	readonly #familyId: string;
	#opened: Promise<Family> | undefined;

	constructor(ctx: WorkerDOState, env: Env) {
		super(ctx, env);
		const [, ownerId, familyId] = ctx.id!.name!.split(":");
		this.#ownerId = ownerId!;
		this.#familyId = familyId!;
		this.#sql("CREATE TABLE IF NOT EXISTS test_ids (one INTEGER PRIMARY KEY, high INTEGER)");
		this.#sql("INSERT OR IGNORE INTO test_ids VALUES (1, 1)");
		this.#sql("CREATE TABLE IF NOT EXISTS test_commands (seq INTEGER PRIMARY KEY AUTOINCREMENT, command TEXT)");
		// A wake after a lost alarm finds what is left to do.
		void ctx.blockConcurrencyWhile(async () => {
			const family = await this.#family();
			await this.#arm(family.exporter.nextDeadline());
		});
	}

	#sql<T = unknown>(query: string, ...bindings: (string | number)[]): T[] {
		return (this.ctx.storage as unknown as { sql: { exec(q: string, ...b: (string | number)[]): { toArray(): T[] } } }).sql.exec(query, ...bindings).toArray();
	}

	#family(): Promise<Family> {
		const high = () => this.#sql<{ high: number }>("SELECT high FROM test_ids")[0]!.high;
		this.#opened ??= openFamily(this.ctx.storage as never, {
			ownerId: this.#ownerId,
			familyId: this.#familyId,
			ids: {
				lease: async (size) => {
					const first = high() + 1;
					this.#sql("UPDATE test_ids SET high = high + ?", size);
					return { first, last: high() };
				},
				seed: async (max) => void this.#sql("UPDATE test_ids SET high = max(high, ?)", max),
			},
			limits: { ackTimeoutMs: 300, maxBackoffMs: 1_000, batchChanges: 4, inlineBytes: 2_000, recoveryStepsPerTick: 1 },
		});
		return this.#opened;
	}

	#arm(at: number | null): Promise<void> {
		return armAlarm(this.ctx.storage, at);
	}

	async alarm(): Promise<void> {
		const family = await this.#family();
		for (const { seq, command } of this.#sql<{ seq: number; command: string }>("SELECT seq, command FROM test_commands ORDER BY seq")) {
			await this.#run(family, JSON.parse(command) as Command);
			this.#sql("DELETE FROM test_commands WHERE seq = ?", seq);
		}
		const next = await family.exporter.tick({
			send: async (message) => {
				if (faults.queueLost) return;
				counts.published++;
				if (message.batch === undefined) counts.references++;
				await this.env.SEARCH_QUEUE.send(message);
			},
			index: indexOf(this.env).getByName(userIndexName(this.#ownerId)),
		});
		await this.#arm(next);
	}

	async #run(family: Family, command: Command): Promise<unknown> {
		switch (command.do) {
			case "newChat":
				return family.newChat(command.chatId);
			case "say":
				return family.say(command.chatId, command.text, ...command.replies.map((r) => (typeof r === "string" ? r : fauxAssistantMessage([fauxToolCall("lookup", { q: r.tool })], { stopReason: "toolUse" }))));
			case "fork":
				return family.fork(command.from, command.chatId);
			case "retract": {
				const entry = (await family.entries(command.chatId)).find((e) => JSON.stringify(e.model).includes(command.after))!;
				return family.retract(command.chatId, entry.id);
			}
			case "rebuild":
				return family.exporter.requestRebuild();
			case "forgetSearch":
				// As a family that predates search: no exporter tables, and an outbox trimmed by others.
				for (const table of ["state", "chat", "message", "log", "log_part"]) this.#sql(`DROP TABLE IF EXISTS pim_search_${table}`);
				return family.trim();
			case "awaiting":
				return family.exporter.chatsAwaitingMetadata();
			case "health":
				// With the commands the alarm has yet to run: a family can be healthy before it has done any of them.
				return { ...family.exporter.health(), queued: this.#sql<{ n: number }>("SELECT count(*) AS n FROM test_commands")[0]!.n };
		}
	}

	/** Queues work for the alarm, as a host queues a command for its runner. */
	async command(command: Command): Promise<void> {
		this.#sql("INSERT INTO test_commands (command) VALUES (?)", JSON.stringify(command));
		await this.#arm(Date.now());
	}

	/** Runs at once and arms nothing: what a process that dies after its commit leaves behind. */
	async now(command: Command): Promise<unknown> {
		return this.#run(await this.#family(), command);
	}

	async accept(metadata: ChatMetadata): Promise<unknown> {
		const { exporter } = await this.#family();
		const result = exporter.acceptChatMetadata(metadata);
		await this.#arm(exporter.nextDeadline());
		return result;
	}

	async readSearchBatch(ref: Parameters<Family["exporter"]["readSearchBatch"]>[0]) {
		return (await this.#family()).exporter.readSearchBatch(ref);
	}

	async searchDelivered(report: DeliveryReport): Promise<void> {
		const { exporter } = await this.#family();
		await exporter.searchDelivered(report);
		await this.#arm(exporter.nextDeadline());
	}

	async visibleMessages(refs: readonly MessageRef[]) {
		return (await this.#family()).exporter.visibleMessages(refs);
	}
}

export type Call =
	| { readonly call: "command"; readonly ownerId: string; readonly familyId: string; readonly command: Command }
	| { readonly call: "now"; readonly ownerId: string; readonly familyId: string; readonly command: Command }
	| { readonly call: "accept"; readonly ownerId: string; readonly familyId: string; readonly metadata: ChatMetadata }
	| { readonly call: "search"; readonly ownerId: string; readonly familyId: string; readonly query: string; readonly app: Record<string, ChatSource> }
	| { readonly call: "faults"; readonly set: Partial<typeof faults> }
	| { readonly call: "counts" };

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const body = (await request.json()) as Call;
		try {
			if (body.call === "faults") return Response.json(Object.assign(faults, body.set));
			if (body.call === "counts") return Response.json(counts);
			const family = env.FAMILY.getByName(familyName(body.ownerId, body.familyId));
			if (body.call === "command") return Response.json({ queued: await family.command(body.command) });
			if (body.call === "now") return Response.json({ result: (await family.now(body.command)) ?? null });
			if (body.call === "accept") return Response.json(await family.accept(body.metadata));
			const guard = searchGuard({
				chats: async (ids) => ids.flatMap((chatId) => (body.app[chatId] ? [{ chatId, ...body.app[chatId] }] : [])),
				messages: async (refs) => family.visibleMessages(refs),
			});
			const search = (candidates: SearchCandidate[]) => guard(candidates);
			return Response.json(await env.USER_INDEX.getByName(userIndexName(body.ownerId)).search(body.ownerId, { query: body.query, limit: 50 }, search));
		} catch (error) {
			return Response.json({ thrown: String(error) }, { status: 500 });
		}
	},
	async queue(batch: { messages: SearchQueueDelivery[] }, env: Env): Promise<void> {
		await consumeSearchQueue(batch, { index: indexOf(env), family: (ownerId, familyId) => env.FAMILY.getByName(familyName(ownerId, familyId)) });
	},
};
