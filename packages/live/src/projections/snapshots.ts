/**
 * The bounded, paginated HTTP reads every page loads from, with or without a WebSocket. Each page is read in
 * one SQL query inside a repeatable-read transaction, as the owner, together with its topic's newest log row,
 * so `liveCursor` is exactly the position the page reflects: subscribing with it replays nothing twice and
 * misses nothing. It is null when the topic has no events yet; subscribing without a cursor then replays from
 * the start.
 */
import type { TranscriptMessage } from "@pim/shared/transcript";
import { serializeCursor } from "@pim/contracts/live-seam";
import type { PartitionId } from "@pim/contracts/identity";
import type { Pool } from "pg";
import { SIDEBAR_TOPIC, chatTopic, codingTopic } from "../contracts.ts";
import { withOwner } from "../owner-tx.ts";

export const MAX_PAGE = 200;

export type TranscriptPage = {
	messages: (TranscriptMessage & { partial: boolean; uiState: Record<string, unknown> })[];
	/** Pass as `before` for the page of older messages; null when this page starts the transcript. */
	nextBefore: string | null;
	/** A chat's inputs queued behind its running turn (pi's inbox items), as of `liveCursor`; empty for a coding thread. */
	queue: unknown[];
	liveCursor: string | null;
};

export type SidebarPage = {
	sessions: { chatId: string; title: string | null; busy: boolean; unread: boolean; stalled: boolean; updatedAt: number; summary: unknown }[];
	coding: { threadId: string; title: string | null; harness: string | null; state: string; running: boolean; unread: boolean; updatedAt: number; summary: unknown }[];
	/** Pass as `after` for the next page: `<updatedAt>:<id>` of the last session; null at the end. */
	nextAfter: string | null;
	liveCursor: string | null;
};

type CursorRow = { partition_id: string; projection_version: number; commit_seq: string } | null;

const clamp = (limit: number | undefined) => Math.max(1, Math.min(MAX_PAGE, Math.floor(limit ?? 50)));

const formatCursor = (row: CursorRow): string | null =>
	row ? serializeCursor({ partitionId: row.partition_id as PartitionId, projectionVersion: row.projection_version, commitSeq: BigInt(row.commit_seq) }) : null;

/** The newest `limit` messages of a chat or coding thread (older than `before`, a position), oldest first. */
export function transcriptPage(pool: Pool, ownerId: string, id: string, options: { kind?: "chat" | "coding"; before?: string | null; limit?: number } = {}): Promise<TranscriptPage> {
	const kind = options.kind ?? "chat";
	const limit = clamp(options.limit);
	const topic = kind === "chat" ? chatTopic(id) : codingTopic(id);
	return withOwner(
		pool,
		ownerId,
		async (client) => {
			type Row = { message: TranscriptMessage; partial: boolean; ui_state: Record<string, unknown>; position: string };
			const { rows } = await client.query<{ rows: Row[]; queue: unknown[] | null; cursor: CursorRow }>(
				// A fork's transcript is its own entries and its ancestors', read up the fork links to where each fork left them; the nearest chat's version of an entry wins, and what a fork took back stays hidden.
				// Each chat of the chain is read newest first and stops at the page, so a long ancestor is not read whole.
				`WITH RECURSIVE chain(chat_id, max_pos, depth, omitted, cut) AS (
					SELECT $3::text, NULL::bigint, 0, '{}'::text[], NULL::bigint
					UNION ALL
					SELECT l.parent_chat_id, LEAST(c.max_pos, l.parent_at), c.depth + 1, c.omitted || l.omitted, l.commit_seq
					FROM chain c JOIN pim_projection.chat_fork_links l ON l.owner_id = $1 AND l.chat_id = c.chat_id
					WHERE $2 = 'chat' AND c.depth < 64
				),
				page_rows AS (
					SELECT x.message, x.partial, x.ui_state, x.position
					FROM chain c
					CROSS JOIN LATERAL (
						SELECT t.message, t.partial, t.ui_state, t.position
						FROM pim_projection.chat_transcript_projection t
						WHERE t.owner_id = $1 AND t.stream_kind = $2 AND t.chat_id = c.chat_id AND ($4::bigint IS NULL OR t.position < $4::bigint) AND (c.max_pos IS NULL OR t.position <= c.max_pos)
							AND t.entry_id <> ALL (c.omitted)
							AND (t.omitted_at_seq IS NULL OR (c.depth > 0 AND t.omitted_at_seq > c.cut))
							AND NOT EXISTS (
								SELECT 1 FROM chain c2 JOIN pim_projection.chat_transcript_projection t2 ON t2.owner_id = $1 AND t2.stream_kind = $2 AND t2.chat_id = c2.chat_id AND t2.entry_id = t.entry_id
								WHERE c2.depth < c.depth AND (c2.max_pos IS NULL OR t2.position <= c2.max_pos)
								AND (t2.omitted_at_seq IS NULL OR (c2.depth > 0 AND t2.omitted_at_seq > c2.cut))
							)
						ORDER BY t.position DESC
						LIMIT $5
					) x
					ORDER BY x.position DESC
					LIMIT $5
				),
				queue_row AS (
					SELECT queue
					FROM pim_projection.sidebar_session_projection
					WHERE $2 = 'chat' AND owner_id = $1 AND chat_id = $3
					LIMIT 1
				),
				cursor_row AS (
					SELECT partition_id, projection_version, commit_seq
					FROM pim_projection.live_stream_heads
					WHERE owner_id = $1 AND topic = $6 AND partition_id IS NOT NULL
				)
				SELECT
					coalesce(
						(SELECT json_agg(json_build_object('message', message, 'partial', partial, 'ui_state', ui_state, 'position', position::text) ORDER BY position DESC) FROM page_rows),
						'[]'::json
					) AS rows,
					(SELECT queue FROM queue_row) AS queue,
					(SELECT json_build_object('partition_id', partition_id, 'projection_version', projection_version, 'commit_seq', commit_seq::text) FROM cursor_row) AS cursor`,
				[ownerId, kind, id, options.before ?? null, limit + 1, topic],
			);
			const result = rows[0];
			const fetched = result?.rows ?? [];
			const more = fetched.length > limit;
			const page = fetched.slice(0, limit).reverse();
			return {
				messages: page.map((row) => ({ ...row.message, partial: row.partial, uiState: row.ui_state })),
				nextBefore: more ? String(page[0]!.position) : null,
				queue: result?.queue ?? [],
				liveCursor: formatCursor(result?.cursor ?? null),
			};
		},
		{ snapshot: true },
	);
}

/** The most recently active chats and coding threads, with the sidebar topic's cursor. `done` lists only the Done chats and `query` only those whose title holds it, so both page through every chat there is; neither lists coding threads. */
export function sidebarPage(pool: Pool, ownerId: string, options: { after?: string | null; limit?: number; done?: boolean; query?: string | null } = {}): Promise<SidebarPage> {
	const limit = clamp(options.limit);
	const includeCoding = !options.after && !options.done && !options.query;
	const [afterAt, afterId] = options.after ? [Number(options.after.slice(0, options.after.indexOf(":"))), options.after.slice(options.after.indexOf(":") + 1)] : [null, null];
	return withOwner(
		pool,
		ownerId,
		async (client) => {
			type SessionRow = { chat_id: string; title: string | null; busy: boolean; unread: boolean; stalled: boolean; updated_at: string; summary: unknown };
			type CodingRow = { thread_id: string; title: string | null; harness: string | null; state: string; running: boolean; unread: boolean; updated_at: string; summary: unknown };
			const { rows } = await client.query<{ sessions: SessionRow[]; coding: CodingRow[]; cursor: CursorRow }>(
				`WITH session_rows AS (
					SELECT chat_id, title, busy, unread, stalled, updated_at, summary
					FROM pim_projection.sidebar_session_projection
					WHERE owner_id = $1 AND ($2::bigint IS NULL OR (updated_at, chat_id) < ($2::bigint, $3::text))
						-- A row projected before Done says \`archived\`.
						AND (NOT $8::boolean OR coalesce(summary->>'done', summary->>'archived') = 'true')
						AND ($9::text IS NULL OR strpos(lower(title), lower($9::text)) > 0)
					ORDER BY updated_at DESC, chat_id DESC
					LIMIT $4
				),
				coding_rows AS (
					SELECT thread_id, title, harness, state, running, unread, updated_at, summary
					FROM pim_projection.coding_thread_projection
					WHERE $5::boolean AND owner_id = $1
					ORDER BY updated_at DESC, thread_id DESC
					LIMIT $6
				),
				cursor_row AS (
					SELECT partition_id, projection_version, commit_seq
					FROM pim_projection.live_stream_heads
					WHERE owner_id = $1 AND topic = $7 AND partition_id IS NOT NULL
				)
				SELECT
					coalesce(
						(SELECT json_agg(json_build_object('chat_id', chat_id, 'title', title, 'busy', busy, 'unread', unread, 'stalled', stalled, 'updated_at', updated_at::text, 'summary', summary) ORDER BY updated_at DESC, chat_id DESC) FROM session_rows),
						'[]'::json
					) AS sessions,
					coalesce(
						(SELECT json_agg(json_build_object('thread_id', thread_id, 'title', title, 'harness', harness, 'state', state, 'running', running, 'unread', unread, 'updated_at', updated_at::text, 'summary', summary) ORDER BY updated_at DESC, thread_id DESC) FROM coding_rows),
						'[]'::json
					) AS coding,
					(SELECT json_build_object('partition_id', partition_id, 'projection_version', projection_version, 'commit_seq', commit_seq::text) FROM cursor_row) AS cursor`,
				[ownerId, afterAt, afterId, limit + 1, includeCoding, limit, SIDEBAR_TOPIC, options.done ?? false, options.query || null],
			);
			const result = rows[0];
			const allSessions = result?.sessions ?? [];
			const more = allSessions.length > limit;
			const shown = allSessions.slice(0, limit);
			const last = shown.at(-1);
			return {
				sessions: shown.map((row) => ({ chatId: row.chat_id, title: row.title, busy: row.busy, unread: row.unread, stalled: row.stalled, updatedAt: Number(row.updated_at), summary: row.summary })),
				coding: (result?.coding ?? []).map((row) => ({ threadId: row.thread_id, title: row.title, harness: row.harness, state: row.state, running: row.running, unread: row.unread, updatedAt: Number(row.updated_at), summary: row.summary })),
				nextAfter: more && last ? `${last.updated_at}:${last.chat_id}` : null,
				liveCursor: formatCursor(result?.cursor ?? null),
			};
		},
		{ snapshot: true },
	);
}
