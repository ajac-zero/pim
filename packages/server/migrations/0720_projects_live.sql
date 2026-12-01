-- Keep project membership current on other tabs through the existing chat feed.
CREATE TRIGGER chat_feed_project_update AFTER UPDATE OF project_id ON pim_app.conversations FOR EACH ROW
 WHEN (OLD.project_id IS DISTINCT FROM NEW.project_id) EXECUTE FUNCTION pim_app.chat_feed_announce();

DROP FUNCTION pim_app.live_chat_feed(text, bigint, integer);
CREATE FUNCTION pim_app.live_chat_feed(p_owner text, p_after bigint, p_limit integer)
	RETURNS TABLE (owner_seq bigint, announced_at timestamptz, chat_id text, found boolean, deleted boolean, seat boolean, title text, unread boolean, archived boolean, model jsonb,
		created_at timestamptz, updated_at timestamptz, response_at timestamptz, agent_id text, agent_name text, started_by jsonb, project_id uuid)
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
	PERFORM set_config('pim.owner_id', p_owner, true);
	RETURN QUERY
		SELECT f.owner_seq, f.created_at, f.chat_id::text, c.public_chat_id IS NOT NULL, c.deleted_at IS NOT NULL, c.room_of IS NOT NULL, c.title,
			c.response_at IS NOT NULL AND (c.read_at IS NULL OR c.read_at < c.response_at), c.archived_at IS NOT NULL, c.model,
			c.created_at, c.updated_at, c.response_at, a.id, a.name, pim_app.task_started_by(f.owner_id, f.chat_id), c.project_id
		FROM pim_app.chat_feed f
		LEFT JOIN pim_app.conversations c ON c.owner_id = f.owner_id AND c.public_chat_id = f.chat_id
		LEFT JOIN pim_app.agents a ON a.owner_id = f.owner_id AND a.deleted_at IS NULL
			AND a.id = coalesce(c.agent_id, (SELECT s.value #>> '{}' FROM pim_app.owner_settings s WHERE s.owner_id = f.owner_id AND s.key = 'majordomo'))
		WHERE f.owner_id = p_owner AND f.owner_seq > p_after
		ORDER BY f.owner_seq LIMIT p_limit;
	PERFORM set_config('pim.owner_id', '', true);
END $$;
REVOKE ALL ON FUNCTION pim_app.live_chat_feed(text, bigint, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pim_app.live_chat_feed(text, bigint, integer) TO pim_live;
