-- Replace single-folder project membership with multi-tag support per chat (slash-delimited nested tags like "MS/AI").
-- Historical pim_app.projects rows and conversations.project_id remain in place for append-only migration safety, and every
-- existing folder assignment is losslessly backfilled into conversations.tags.
ALTER TABLE pim_app.conversations ADD COLUMN IF NOT EXISTS tags text[] NOT NULL DEFAULT '{}';
CREATE INDEX IF NOT EXISTS conversations_tags_idx ON pim_app.conversations USING gin (tags);

-- Announce tag changes through the existing chat feed so every open tab updates in real time.
DROP TRIGGER IF EXISTS chat_feed_tags_update ON pim_app.conversations;
CREATE TRIGGER chat_feed_tags_update AFTER UPDATE OF tags ON pim_app.conversations FOR EACH ROW
	WHEN (OLD.tags IS DISTINCT FROM NEW.tags) EXECUTE FUNCTION pim_app.chat_feed_announce();

-- Losslessly migrate existing folder paths (including nested subfolders) into slash-separated tags.
ALTER TABLE pim_app.projects NO FORCE ROW LEVEL SECURITY;
ALTER TABLE pim_app.conversations NO FORCE ROW LEVEL SECURITY;
WITH RECURSIVE paths AS (
	SELECT id, owner_id, btrim(name) AS path FROM pim_app.projects WHERE parent_id IS NULL
	UNION ALL
	SELECT p.id, p.owner_id, paths.path || '/' || btrim(p.name)
	FROM pim_app.projects p
	JOIN paths ON paths.id = p.parent_id AND paths.owner_id = p.owner_id
)
UPDATE pim_app.conversations c
SET tags = ARRAY[paths.path]
FROM paths
WHERE c.owner_id = paths.owner_id
  AND c.project_id = paths.id
  AND cardinality(c.tags) = 0
  AND paths.path <> '';
ALTER TABLE pim_app.conversations FORCE ROW LEVEL SECURITY;
ALTER TABLE pim_app.projects FORCE ROW LEVEL SECURITY;

-- Live's read of the chat feed now carries tags text[] instead of project_id.
DROP FUNCTION pim_app.live_chat_feed(text, bigint, integer);
CREATE FUNCTION pim_app.live_chat_feed(p_owner text, p_after bigint, p_limit integer)
	RETURNS TABLE (owner_seq bigint, announced_at timestamptz, chat_id text, found boolean, deleted boolean, title text, unread boolean, archived boolean, model jsonb,
		created_at timestamptz, updated_at timestamptz, response_at timestamptz, agent_id text, agent_name text, started_by jsonb, tags text[], thinking_level text, ephemeral_agent jsonb)
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
	PERFORM set_config('pim.owner_id', p_owner, true);
	RETURN QUERY
		SELECT f.owner_seq, f.created_at, f.chat_id::text, c.public_chat_id IS NOT NULL, c.deleted_at IS NOT NULL, c.title,
			c.response_at IS NOT NULL AND (c.read_at IS NULL OR c.read_at < c.response_at), c.archived_at IS NOT NULL, c.model,
			c.created_at, c.updated_at, c.response_at, a.id, a.name, pim_app.task_started_by(f.owner_id, f.chat_id), c.tags, c.thinking_level, c.ephemeral_agent
		FROM pim_app.chat_feed f
		LEFT JOIN pim_app.conversations c ON c.owner_id = f.owner_id AND c.public_chat_id = f.chat_id
		LEFT JOIN pim_app.agents a ON a.owner_id = f.owner_id AND a.deleted_at IS NULL AND c.ephemeral_agent IS NULL
			AND a.id = coalesce(c.agent_id, pim_app.default_agent_id())
		WHERE f.owner_id = p_owner AND f.owner_seq > p_after
		ORDER BY f.owner_seq LIMIT p_limit;
	PERFORM set_config('pim.owner_id', '', true);
END $$;
REVOKE ALL ON FUNCTION pim_app.live_chat_feed(text, bigint, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pim_app.live_chat_feed(text, bigint, integer) TO pim_live;
