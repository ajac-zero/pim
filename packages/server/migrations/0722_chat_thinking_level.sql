-- The reasoning effort ("thinking level") a person chose for one chat alone, kept with the chat like its model (0670), as the web app's prompt input names it: one of off, minimal, low,
-- medium, high, xhigh and max; null until they choose, when the chat thinks at Pim's default. runner_context hands it to the Runner, which uses it for the chat's next turn when the
-- model the chat runs on takes it. The chat feed announces a change of it, so the other tabs see it, and Live's read of the feed returns it.
ALTER TABLE pim_app.conversations ADD COLUMN thinking_level text CHECK (thinking_level IN ('off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'));

CREATE OR REPLACE FUNCTION pim_app.runner_context(p_owner text, p_chat uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pim_app, pg_temp AS $$
DECLARE
	previous text := coalesce(current_setting('pim.owner_id', true), '');
	agent_row pim_app.agents%ROWTYPE;
	result jsonb;
	chat_model jsonb;
	chat_thinking text;
BEGIN
	PERFORM set_config('pim.owner_id', p_owner, true);
	IF p_chat IS NOT NULL THEN
		SELECT a.* INTO agent_row FROM pim_app.conversations c JOIN pim_app.agents a ON a.owner_id = c.owner_id AND a.id = c.agent_id
		WHERE c.owner_id = p_owner AND c.public_chat_id = p_chat AND a.deleted_at IS NULL;
		SELECT jsonb_build_object('provider', regexp_replace(c.model->>'provider', '^own:', ''), 'id', c.model->>'id') INTO chat_model
		FROM pim_app.conversations c WHERE c.owner_id = p_owner AND c.public_chat_id = p_chat AND c.model IS NOT NULL;
		SELECT c.thinking_level INTO chat_thinking FROM pim_app.conversations c WHERE c.owner_id = p_owner AND c.public_chat_id = p_chat;
	END IF;
	-- A chat started without choosing an agent answers as the person's majordomo (owner_settings.majordomo, named by the web app's compatibility routes).
	IF agent_row.id IS NULL THEN
		SELECT a.* INTO agent_row FROM pim_app.agents a WHERE a.owner_id = p_owner AND a.id = pim_app.majordomo_id();
	END IF;
	result := jsonb_build_object(
		'username', (SELECT username FROM pim_app.accounts WHERE owner_id = p_owner),
		'agent', CASE WHEN agent_row.id IS NULL THEN NULL ELSE jsonb_build_object('id', agent_row.id, 'name', agent_row.name, 'instructions', agent_row.instructions, 'config', agent_row.config, 'majordomo', agent_row.id = pim_app.majordomo_id()) END,
		'skills', coalesce((SELECT jsonb_agg(jsonb_build_object('name', s.name, 'description', s.description) ORDER BY s.name) FROM pim_app.skills s
			WHERE s.owner_id = p_owner AND agent_row.id IS NOT NULL AND agent_row.config->'skills' ? s.name), '[]'::jsonb),
		'goals', coalesce((SELECT jsonb_agg(jsonb_build_object('id', g.id, 'title', g.title, 'steps', coalesce((SELECT jsonb_agg(jsonb_build_object('title', st.title, 'done', st.done) ORDER BY st.position)
			FROM pim_app.goal_steps st WHERE st.owner_id = g.owner_id AND st.goal_id = g.id), '[]'::jsonb)) ORDER BY g.created_at) FROM pim_app.goals g WHERE g.owner_id = p_owner AND g.status = 'active'), '[]'::jsonb),
		'memories', coalesce((SELECT jsonb_agg(jsonb_build_object('id', m.id, 'scope', m.scope, 'title', m.title) ORDER BY m.updated_at DESC) FROM (
			SELECT * FROM pim_app.memories WHERE owner_id = p_owner AND deleted_at IS NULL AND (agent_row.id = pim_app.majordomo_id() OR scope = 'everyone' OR scope = coalesce(agent_row.config->>'memoryScope', 'agent-' || coalesce(agent_row.id, '')) OR coalesce(agent_row.config->'memoryScopes', '[]'::jsonb) ? scope) ORDER BY updated_at DESC LIMIT 100) m), '[]'::jsonb),
		'contacts', coalesce((SELECT jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'about', left(a.instructions, 160)) ORDER BY a.name) FROM pim_app.agents a
			WHERE a.owner_id = p_owner AND a.deleted_at IS NULL AND agent_row.id IS NOT NULL AND (agent_row.config->'contacts' ? a.id OR agent_row.config->'delegates' ? a.id)), '[]'::jsonb),
		'chat_model', chat_model,
		'chat_thinking_level', to_jsonb(chat_thinking),
		'fallbacks', coalesce((SELECT value FROM pim_app.owner_settings WHERE owner_id = p_owner AND key = 'model_fallbacks'), '[]'::jsonb)
	);
	PERFORM set_config('pim.owner_id', previous, true);
	RETURN result;
END $$;

DROP TRIGGER chat_feed_update ON pim_app.conversations;
CREATE TRIGGER chat_feed_update AFTER UPDATE OF title, archived_at, read_at, response_at, agent_id, model, thinking_level, deleted_at ON pim_app.conversations FOR EACH ROW
	WHEN (OLD.title IS DISTINCT FROM NEW.title OR OLD.archived_at IS DISTINCT FROM NEW.archived_at OR OLD.read_at IS DISTINCT FROM NEW.read_at OR OLD.response_at IS DISTINCT FROM NEW.response_at
		OR OLD.agent_id IS DISTINCT FROM NEW.agent_id OR OLD.model IS DISTINCT FROM NEW.model OR OLD.thinking_level IS DISTINCT FROM NEW.thinking_level OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at)
	EXECUTE FUNCTION pim_app.chat_feed_announce();

DROP FUNCTION pim_app.live_chat_feed(text, bigint, integer);
CREATE FUNCTION pim_app.live_chat_feed(p_owner text, p_after bigint, p_limit integer)
	RETURNS TABLE (owner_seq bigint, announced_at timestamptz, chat_id text, found boolean, deleted boolean, seat boolean, title text, unread boolean, archived boolean, model jsonb,
		created_at timestamptz, updated_at timestamptz, response_at timestamptz, agent_id text, agent_name text, started_by jsonb, project_id uuid, thinking_level text)
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
	PERFORM set_config('pim.owner_id', p_owner, true);
	RETURN QUERY
		SELECT f.owner_seq, f.created_at, f.chat_id::text, c.public_chat_id IS NOT NULL, c.deleted_at IS NOT NULL, c.room_of IS NOT NULL, c.title,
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
