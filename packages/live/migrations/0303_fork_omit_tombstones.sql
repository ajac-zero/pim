-- A parent that retries from an earlier message omits entries a fork may still read. While a fork depends on them the rows are kept and
-- tombstoned with the commit that omitted them; a reader sees a tombstoned row only through a fork link older than that commit.
ALTER TABLE pim_projection.chat_transcript_projection ADD COLUMN omitted_at_seq bigint;

CREATE OR REPLACE FUNCTION pim_projection.chat_transcript_resolved(p_owner text, p_chat text)
RETURNS TABLE (chat_id text, entry_id text, "position" bigint, partial boolean, message jsonb, ui_state jsonb)
LANGUAGE sql STABLE AS $$
	WITH RECURSIVE chain(chat_id, max_pos, depth, omitted, cut) AS (
		SELECT p_chat, NULL::bigint, 0, '{}'::text[], NULL::bigint
		UNION ALL
		-- `cut` is the commit of the link into this ancestor: the hop where the descendant branched from it.
		SELECT l.parent_chat_id, LEAST(c.max_pos, l.parent_at), c.depth + 1, c.omitted || l.omitted, l.commit_seq
		FROM chain c JOIN pim_projection.chat_fork_links l ON l.owner_id = p_owner AND l.chat_id = c.chat_id
		WHERE c.depth < 64
	)
	SELECT t.chat_id, t.entry_id, t."position", t.partial, t.message, t.ui_state
	FROM chain c
	JOIN pim_projection.chat_transcript_projection t ON t.owner_id = p_owner AND t.stream_kind = 'chat' AND t.chat_id = c.chat_id
	WHERE (c.max_pos IS NULL OR t."position" <= c.max_pos) AND t.entry_id <> ALL (c.omitted)
	AND (t.omitted_at_seq IS NULL OR (c.depth > 0 AND t.omitted_at_seq > c.cut))
	AND NOT EXISTS (
		SELECT 1 FROM chain c2 JOIN pim_projection.chat_transcript_projection t2 ON t2.owner_id = p_owner AND t2.stream_kind = 'chat' AND t2.chat_id = c2.chat_id AND t2.entry_id = t.entry_id
		WHERE c2.depth < c.depth AND (c2.max_pos IS NULL OR t2."position" <= c2.max_pos)
		AND (t2.omitted_at_seq IS NULL OR (c2.depth > 0 AND t2.omitted_at_seq > c2.cut))
	)
$$;
