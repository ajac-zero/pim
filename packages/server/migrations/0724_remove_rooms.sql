-- Group chats (rooms, 0646) are gone. What an old room left behind becomes ordinary data:
--   * a seat (a hidden conversation an agent had in a room, `room_of`) is deleted, as a person's deleting a chat does; the sidebar's feed announces it as deleted;
--   * the membership rows go; the host chat of a room, and any chat of kind 'group', stays and is a normal chat with its remaining history (its "[From Name]" messages are plain
--     text from now on).
-- The chat feed's reader and the memory nap's candidates no longer read the room columns. The columns (`room_of`, `room_mode`, `room_members.seat_chat_id`), the table `room_members`,
-- the functions `runner_room` and `live_post_provenance`, and the 'group' value that the kind's check allows are not dropped here: the previous release still reads them, and a
-- migration must be compatible with it (docs/operations.md, "Installing and updating"). A later release drops them once no supported image does.

UPDATE pim_app.conversations SET deleted_at = now() WHERE room_of IS NOT NULL AND deleted_at IS NULL;
DELETE FROM pim_app.room_members;
UPDATE pim_app.conversations SET kind = 'normal' WHERE kind = 'group';

DROP FUNCTION pim_app.live_chat_feed(text, bigint, integer);
CREATE FUNCTION pim_app.live_chat_feed(p_owner text, p_after bigint, p_limit integer)
	RETURNS TABLE (owner_seq bigint, announced_at timestamptz, chat_id text, found boolean, deleted boolean, title text, unread boolean, archived boolean, model jsonb,
		created_at timestamptz, updated_at timestamptz, response_at timestamptz, agent_id text, agent_name text, started_by jsonb, project_id uuid, thinking_level text)
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
	PERFORM set_config('pim.owner_id', p_owner, true);
	RETURN QUERY
		SELECT f.owner_seq, f.created_at, f.chat_id::text, c.public_chat_id IS NOT NULL, c.deleted_at IS NOT NULL, c.title,
			c.response_at IS NOT NULL AND (c.read_at IS NULL OR c.read_at < c.response_at), c.archived_at IS NOT NULL, c.model,
			c.created_at, c.updated_at, c.response_at, a.id, a.name, pim_app.task_started_by(f.owner_id, f.chat_id), c.project_id, c.thinking_level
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

-- Chats made for a task, a trigger, a review or a visit, and archived or deleted chats have nothing to nap on.
CREATE OR REPLACE FUNCTION pim_app.nap_candidates(p_idle_seconds integer, p_limit integer)
	RETURNS TABLE (owner_id text, public_chat_id uuid, title text, agent_id text, updated_at timestamptz)
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
	PERFORM set_config('pim.scope', 'all', true);
	RETURN QUERY
		SELECT c.owner_id, c.public_chat_id, c.title, c.agent_id, c.updated_at
		FROM pim_app.conversations c LEFT JOIN pim_app.chat_naps n ON n.owner_id = c.owner_id AND n.public_chat_id = c.public_chat_id
		WHERE c.deleted_at IS NULL AND c.archived_at IS NULL AND c.kind = 'normal'
		  AND c.updated_at < now() - (p_idle_seconds || ' seconds')::interval AND (n.napped_at IS NULL OR n.napped_at < c.updated_at)
		ORDER BY c.updated_at LIMIT p_limit;
	PERFORM set_config('pim.scope', '', true);
END $$;
