-- A fork is tree-linked: it records the chat it forked from and the entry it forked at, and copies none of the parent's rows.
-- Readers walk these links (`pim_projection.chat_transcript_resolved`, `transcriptPage`) to read the ancestors' entries up to each `parent_at`.
-- `omitted` holds the ancestor entries the fork took back (a retry from a message), which the walk then hides.
CREATE TABLE pim_projection.chat_fork_links (
	owner_id text NOT NULL,
	chat_id text NOT NULL,
	parent_chat_id text NOT NULL,
	parent_at bigint NOT NULL,
	partition_id uuid NOT NULL,
	commit_seq bigint NOT NULL,
	projection_version integer NOT NULL,
	omitted text[] NOT NULL DEFAULT '{}',
	PRIMARY KEY (owner_id, chat_id)
);
CREATE INDEX chat_fork_links_by_parent ON pim_projection.chat_fork_links (owner_id, parent_chat_id);

ALTER TABLE pim_projection.chat_fork_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE pim_projection.chat_fork_links FORCE ROW LEVEL SECURITY;
CREATE POLICY owner_rows ON pim_projection.chat_fork_links USING (owner_id = public.pim_current_owner_id()) WITH CHECK (owner_id = public.pim_current_owner_id());
GRANT SELECT ON pim_projection.chat_fork_links TO pim_gate;

-- A chat's whole transcript: its own entries and its ancestors' up to where each fork left them, the nearest chat's version of an entry winning, minus what a fork took back.
-- A chat with no link (every chat made before forks were linked) is just itself. Runs as the caller, so row-level security applies.
CREATE FUNCTION pim_projection.chat_transcript_resolved(p_owner text, p_chat text)
RETURNS TABLE (chat_id text, entry_id text, "position" bigint, partial boolean, message jsonb, ui_state jsonb)
LANGUAGE sql STABLE AS $$
	WITH RECURSIVE chain(chat_id, max_pos, depth, omitted) AS (
		SELECT p_chat, NULL::bigint, 0, '{}'::text[]
		UNION ALL
		SELECT l.parent_chat_id, LEAST(c.max_pos, l.parent_at), c.depth + 1, c.omitted || l.omitted
		FROM chain c JOIN pim_projection.chat_fork_links l ON l.owner_id = p_owner AND l.chat_id = c.chat_id
		WHERE c.depth < 64
	)
	SELECT t.chat_id, t.entry_id, t."position", t.partial, t.message, t.ui_state
	FROM chain c
	JOIN pim_projection.chat_transcript_projection t ON t.owner_id = p_owner AND t.stream_kind = 'chat' AND t.chat_id = c.chat_id
	WHERE (c.max_pos IS NULL OR t."position" <= c.max_pos) AND t.entry_id <> ALL (c.omitted)
	AND NOT EXISTS (
		SELECT 1 FROM chain c2 JOIN pim_projection.chat_transcript_projection t2 ON t2.owner_id = p_owner AND t2.stream_kind = 'chat' AND t2.chat_id = c2.chat_id AND t2.entry_id = t.entry_id
		WHERE c2.depth < c.depth AND (c2.max_pos IS NULL OR t2."position" <= c2.max_pos)
	)
$$;
