/** A page of a chat's transcript from wherever its records are: PostgreSQL's projections, or whoever keeps it (`App.keptChats`). */
import type { App } from "@pim/app/app";
import { transcriptPage, type TranscriptPage } from "@pim/live/projections/snapshots";

export async function chatPage(app: App, ownerId: string, chatId: string, options: { before?: string | null; limit?: number } = {}): Promise<TranscriptPage> {
	const kept = await app.keptChats?.(ownerId, chatId);
	return kept ? kept.page(options) : transcriptPage(app.db.pool, ownerId, chatId, options);
}
