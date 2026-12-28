/**
 * Live's event log as the owner's socket object reads it: a conversation family's chats are replayed from the family's own log, over RPC, and everything
 * else from the log given. New events of a family's chat reach subscribers with their hints, so streaming reads neither.
 */
import type { LiveEvent, ProjectionCursor } from "@pim/live/contracts";
import type { EventLog, Resolved } from "@pim/live/server/log-store";
import type { WorkerEnv } from "../env.ts";
import { familyOf } from "./changes.ts";
import { familyOfChat } from "./routing.ts";

export const chatOfTopic = (topic: string): string | undefined => (topic.startsWith("chat:") ? topic.slice("chat:".length) : undefined);

export class FamilyEventLog implements EventLog {
	readonly learnsFromHints: boolean;
	constructor(
		private readonly env: WorkerEnv,
		private readonly others: EventLog,
	) {
		this.learnsFromHints = others.learnsFromHints ?? false;
	}

	async #family(ownerId: string, topic: string) {
		const chat = chatOfTopic(topic);
		const scope = chat === undefined ? undefined : await familyOfChat(this.env, ownerId, chat);
		return scope && { chat: chat!, scope, stub: familyOf(this.env, scope) };
	}

	async append(ownerId: string, event: LiveEvent): Promise<void> {
		if (!(await this.#family(ownerId, event.topic))) await this.others.append(ownerId, event);
	}

	async bounds(ownerId: string, topic: string): Promise<{ head: number; min: number | null }> {
		const family = await this.#family(ownerId, topic);
		return family ? family.stub.liveBounds(family.scope, family.chat) : this.others.bounds(ownerId, topic);
	}

	async read(ownerId: string, topic: string, after: number, limit: number): Promise<LiveEvent[]> {
		const family = await this.#family(ownerId, topic);
		return family ? family.stub.liveRead(family.scope, family.chat, after, limit) : this.others.read(ownerId, topic, after, limit);
	}

	async heads(ownerId: string, topics: string[]): Promise<Map<string, number>> {
		const heads = new Map<string, number>();
		const others: string[] = [];
		for (const topic of topics) {
			const family = await this.#family(ownerId, topic);
			if (!family) others.push(topic);
			else heads.set(topic, (await family.stub.liveBounds(family.scope, family.chat)).head);
		}
		if (others.length > 0) for (const [topic, head] of await this.others.heads(ownerId, others)) heads.set(topic, head);
		return heads;
	}

	async resolve(ownerId: string, topic: string, cursor: ProjectionCursor): Promise<Resolved> {
		const family = await this.#family(ownerId, topic);
		return family ? family.stub.liveResolve(family.scope, family.chat, cursor) : this.others.resolve(ownerId, topic, cursor);
	}

	/** Whether this is a family's chat, whose events come from the family alone. */
	async keptByFamily(ownerId: string, topic: string): Promise<boolean> {
		return (await this.#family(ownerId, topic)) !== undefined;
	}
}
