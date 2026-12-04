-- The majordomo and Pimbot are gone: every agent of a person is a permanent agent, a full peer, and an agent that a permanent agent starts for one task is a temporary agent.
--
-- The person's default agent (`owner_settings.default_agent`) is what a chat started without choosing an agent is answered by. It is any active permanent agent and has no privileges
-- of its own; without a setting, the person's oldest agent is it (`pim_app.default_agent_id()`).
--
-- A temporary agent is not a row of `pim_app.agents`: it is `ephemeral_agent` on the task's chat, `{ name, instructions, model?, apps?, parent }` (`parent` is the agent that started it), with no agent id. A chat with no agent id is answered
-- by the default agent only when it has no `ephemeral_agent` either. A temporary agent has no memory, so no memories reach its context and it is never napped; its chat is deleted (soft) with its parent.
--
-- This release does not follow the additive-migration rule (docs/operations.md, "Installing and updating"): the previous release reads `owner_settings.majordomo` and `pim_app.majordomo_id()`,
-- which go, so a rollback is the restore of the backup `update` took.

ALTER TABLE pim_app.conversations ADD COLUMN ephemeral_agent jsonb;
ALTER TABLE pim_app.conversations ADD CONSTRAINT conversation_ephemeral_agent_is_a_task
	CHECK (ephemeral_agent IS NULL OR (agent_id IS NULL AND kind = 'task' AND jsonb_typeof(ephemeral_agent) = 'object'));

-- A space migrated from v1 that never asked for its majordomo has the agent v1 marked as the default.
INSERT INTO pim_app.owner_settings (owner_id, key, value)
	SELECT DISTINCT ON (a.owner_id) a.owner_id, 'majordomo', to_jsonb(a.id) FROM pim_app.agents a
	WHERE a.deleted_at IS NULL AND a.config->'legacy'->>'isDefault' = 'true'
		AND NOT EXISTS (SELECT 1 FROM pim_app.owner_settings s WHERE s.owner_id = a.owner_id AND s.key = 'majordomo')
	ORDER BY a.owner_id, a.created_at
	ON CONFLICT (owner_id, key) DO NOTHING;
UPDATE pim_app.owner_settings SET key = 'default_agent'
	WHERE key = 'majordomo' AND NOT EXISTS (SELECT 1 FROM pim_app.owner_settings d WHERE d.owner_id = owner_settings.owner_id AND d.key = 'default_agent');
DELETE FROM pim_app.owner_settings WHERE key IN ('majordomo', 'pimbot', 'majordomo_introduced', 'majordomo_chat');

-- Pimbot is an ordinary agent from now on, and a majordomo no longer has a role of its own: its role is its name, as for any agent that was given none.
UPDATE pim_app.agents SET config = config - 'system' WHERE config->>'system' = 'pimbot';
UPDATE pim_app.agents SET role = name WHERE role = 'Majordomo';

CREATE FUNCTION pim_app.default_agent_id() RETURNS text LANGUAGE sql STABLE AS $$
	SELECT coalesce(
		(SELECT a.id FROM pim_app.owner_settings s JOIN pim_app.agents a ON a.owner_id = s.owner_id AND a.id = s.value #>> '{}' WHERE s.key = 'default_agent' AND a.deleted_at IS NULL),
		(SELECT id FROM pim_app.agents WHERE deleted_at IS NULL ORDER BY created_at LIMIT 1))
$$;

-- What the Runner reads of a chat: the agent that answers it (the default agent when it has none of its own and is not a temporary agent's), the memories that agent reads, and its settings.
-- A temporary agent has no row and no memory: `ephemeral` is what it was given, `agent` is null and `memories` is empty.
CREATE OR REPLACE FUNCTION pim_app.runner_context(p_owner text, p_chat uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pim_app, pg_temp AS $$
DECLARE
	previous text := coalesce(current_setting('pim.owner_id', true), '');
	agent_row pim_app.agents%ROWTYPE;
	eph jsonb;
	result jsonb;
	chat_model jsonb;
	chat_thinking text;
BEGIN
	PERFORM set_config('pim.owner_id', p_owner, true);
	IF p_chat IS NOT NULL THEN
		SELECT c.ephemeral_agent INTO eph FROM pim_app.conversations c WHERE c.owner_id = p_owner AND c.public_chat_id = p_chat;
		IF eph IS NULL THEN
			SELECT a.* INTO agent_row FROM pim_app.conversations c JOIN pim_app.agents a ON a.owner_id = c.owner_id AND a.id = c.agent_id
			WHERE c.owner_id = p_owner AND c.public_chat_id = p_chat AND a.deleted_at IS NULL;
		END IF;
		SELECT jsonb_build_object('provider', regexp_replace(c.model->>'provider', '^own:', ''), 'id', c.model->>'id') INTO chat_model
		FROM pim_app.conversations c WHERE c.owner_id = p_owner AND c.public_chat_id = p_chat AND c.model IS NOT NULL;
		SELECT c.thinking_level INTO chat_thinking FROM pim_app.conversations c WHERE c.owner_id = p_owner AND c.public_chat_id = p_chat;
	END IF;
	-- A chat started without choosing an agent answers as the person's default agent (owner_settings.default_agent); a temporary agent's chat never does.
	IF agent_row.id IS NULL AND eph IS NULL THEN
		SELECT a.* INTO agent_row FROM pim_app.agents a WHERE a.owner_id = p_owner AND a.id = pim_app.default_agent_id();
	END IF;
	result := jsonb_build_object(
		'username', (SELECT username FROM pim_app.accounts WHERE owner_id = p_owner),
		'agent', CASE WHEN agent_row.id IS NULL THEN NULL ELSE jsonb_build_object('id', agent_row.id, 'name', agent_row.name, 'instructions', agent_row.instructions, 'config', agent_row.config) END,
		'ephemeral', eph,
		'goals', coalesce((SELECT jsonb_agg(jsonb_build_object('id', g.id, 'title', g.title, 'steps', coalesce((SELECT jsonb_agg(jsonb_build_object('title', st.title, 'done', st.done) ORDER BY st.position)
			FROM pim_app.goal_steps st WHERE st.owner_id = g.owner_id AND st.goal_id = g.id), '[]'::jsonb)) ORDER BY g.created_at) FROM pim_app.goals g WHERE g.owner_id = p_owner AND g.status = 'active'), '[]'::jsonb),
		'memories', coalesce((SELECT jsonb_agg(jsonb_build_object('id', m.id, 'scope', m.scope, 'title', m.title) ORDER BY m.updated_at DESC) FROM (
			SELECT * FROM pim_app.memories WHERE owner_id = p_owner AND deleted_at IS NULL AND eph IS NULL AND (scope = 'everyone' OR scope = coalesce(agent_row.config->>'memoryScope', 'agent-' || coalesce(agent_row.id, '')) OR coalesce(agent_row.config->'memoryScopes', '[]'::jsonb) ? scope) ORDER BY updated_at DESC LIMIT 100) m), '[]'::jsonb),
		'chat_model', chat_model,
		'chat_thinking_level', to_jsonb(chat_thinking),
		'fallbacks', coalesce((SELECT value FROM pim_app.owner_settings WHERE owner_id = p_owner AND key = 'model_fallbacks'), '[]'::jsonb)
	);
	PERFORM set_config('pim.owner_id', previous, true);
	RETURN result;
END $$;

-- The connectors an agent works with: the list on the agent that answers a chat (the default agent when it has none of its own; a task's chat by the agent the task was handed to), or what a
-- temporary agent was given, with the tool permissions of the agent that started it (`parent`: a temporary agent has no choices of its own). `agent` is null when the person has no agent at all.
CREATE OR REPLACE FUNCTION pim_app.runner_chat_apps(p_owner text, p_chat uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pim_app, pg_temp AS $$
DECLARE
	previous text := coalesce(current_setting('pim.owner_id', true), '');
	chosen text;
	eph jsonb;
	result jsonb;
BEGIN
	PERFORM set_config('pim.owner_id', p_owner, true);
	IF p_chat IS NOT NULL THEN
		SELECT c.ephemeral_agent INTO eph FROM pim_app.conversations c WHERE c.owner_id = p_owner AND c.public_chat_id = p_chat;
	END IF;
	IF eph IS NOT NULL THEN
		result := jsonb_build_object('agent', eph->'parent', 'apps', coalesce(eph->'apps', '[]'::jsonb));
	ELSE
		SELECT c.agent_id INTO chosen FROM pim_app.conversations c JOIN pim_app.agents a ON a.owner_id = c.owner_id AND a.id = c.agent_id AND a.deleted_at IS NULL
			WHERE p_chat IS NOT NULL AND c.owner_id = p_owner AND c.public_chat_id = p_chat;
		chosen := coalesce(chosen, pim_app.default_agent_id());
		SELECT jsonb_build_object('agent', a.id, 'apps', coalesce(a.config->'apps', '[]'::jsonb)) INTO result FROM pim_app.agents a WHERE a.owner_id = p_owner AND a.id = chosen AND a.deleted_at IS NULL;
	END IF;
	PERFORM set_config('pim.owner_id', previous, true);
	RETURN coalesce(result, jsonb_build_object('agent', NULL, 'apps', '[]'::jsonb));
END $$;

-- The agents an agent knows of, for its prompt and for `delegate`: every agent of the person with what it is for (the roster), and those the chat's agent may hand a task to: any other agent,
-- never one already on the chain of tasks that led to this chat (so work never goes round in a circle), and no one at all once the chain is `p_max_depth` tasks long, as in v1. A visit hands
-- none, nor does a temporary agent, which knows of no agent; `delegating` says whether the chat may hand out a task at all, to a temporary agent too. A chat with no agent of its own is answered by the default agent (`pim_app.default_agent_id()`).
DROP FUNCTION pim_app.runner_agents(text, uuid, integer);
CREATE FUNCTION pim_app.runner_agents(p_owner text, p_chat uuid, p_max_depth integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pim_app, pg_temp AS $$
DECLARE
	previous text := coalesce(current_setting('pim.owner_id', true), '');
	default_id text;
	self_id text;
	v_kind text;
	v_agent text;
	v_temporary boolean;
	top_kind text;
	temporary boolean := false;
	chain text[] := ARRAY[]::text[];
	cur uuid := p_chat;
	hop integer := 0;
	roster jsonb;
	delegates jsonb;
	delegating boolean := true;
	asked_by text;
BEGIN
	PERFORM set_config('pim.owner_id', p_owner, true);
	default_id := pim_app.default_agent_id();
	self_id := default_id;
	WHILE cur IS NOT NULL AND hop < 20 LOOP
		SELECT c.agent_id, c.kind, c.ephemeral_agent IS NOT NULL INTO v_agent, v_kind, v_temporary FROM pim_app.conversations c WHERE c.owner_id = p_owner AND c.public_chat_id = cur;
		v_temporary := coalesce(v_temporary, false);
		IF hop = 0 THEN
			self_id := CASE WHEN v_temporary THEN NULL ELSE coalesce(v_agent, default_id) END;
			top_kind := v_kind;
			temporary := v_temporary;
		END IF;
		chain := chain || CASE WHEN v_temporary THEN '' ELSE coalesce(v_agent, default_id, '') END;
		SELECT t.started_by INTO cur FROM pim_app.tasks t WHERE t.owner_id = p_owner AND t.task_chat = cur ORDER BY t.created_at DESC LIMIT 1;
		hop := hop + 1;
	END LOOP;
	-- The agent that handed this chat its task, when it is a task's chat.
	SELECT a.name INTO asked_by FROM pim_app.tasks t JOIN pim_app.conversations r ON r.owner_id = t.owner_id AND r.public_chat_id = t.started_by AND r.ephemeral_agent IS NULL
		JOIN pim_app.agents a ON a.owner_id = t.owner_id AND a.id = coalesce(r.agent_id, default_id) WHERE t.owner_id = p_owner AND t.task_chat = p_chat ORDER BY t.created_at DESC LIMIT 1;
	-- A visit, a review, a temporary agent, and a chain of tasks that is as long as it may be hand no task, not even to a temporary agent.
	IF temporary OR top_kind IN ('visit', 'review') OR cardinality(chain) > p_max_depth THEN
		delegating := false;
	END IF;
	IF temporary THEN
		roster := '[]'::jsonb;
		delegates := '[]'::jsonb;
	ELSE
		SELECT coalesce(jsonb_agg(jsonb_build_object('id', a.id, 'name', a.name, 'role', coalesce(a.role, a.config->'legacy'->>'role', a.name),
				'description', coalesce(nullif(a.description, ''), a.config->'legacy'->>'description', '')) ORDER BY a.created_at), '[]'::jsonb)
			INTO roster FROM pim_app.agents a WHERE a.owner_id = p_owner AND a.deleted_at IS NULL;
		IF NOT delegating THEN
			delegates := '[]'::jsonb;
		ELSE
			SELECT coalesce(jsonb_agg(r ORDER BY r->>'name'), '[]'::jsonb) INTO delegates FROM jsonb_array_elements(roster) r WHERE NOT ((r->>'id') = ANY(chain));
		END IF;
	END IF;
	PERFORM set_config('pim.owner_id', previous, true);
	RETURN jsonb_build_object('self', self_id, 'temporary', temporary, 'delegating', delegating, 'agents', roster, 'delegates', delegates, 'startedBy', asked_by);
END $$;

REVOKE ALL ON FUNCTION pim_app.runner_agents(text, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pim_app.runner_agents(text, uuid, integer) TO pim_runtime;

-- A row of the sidebar says who started a chat that an agent started for a task: the agent the starting chat answers as, the default agent when it has none of its own.
CREATE OR REPLACE FUNCTION pim_app.task_started_by(p_owner text, p_chat uuid) RETURNS jsonb
	LANGUAGE sql STABLE
AS $$
	SELECT jsonb_build_object('session', t.started_by, 'agent', jsonb_build_object('id', coalesce(r.agent_id, m.value #>> '{}'), 'name', coalesce(a.name, 'An agent')), 'task', t.task_id, 'state', t.status)
	FROM pim_app.tasks t
	JOIN pim_app.conversations r ON r.owner_id = t.owner_id AND r.public_chat_id = t.started_by
	LEFT JOIN pim_app.owner_settings m ON m.owner_id = t.owner_id AND m.key = 'default_agent'
	LEFT JOIN pim_app.agents a ON a.owner_id = t.owner_id AND a.deleted_at IS NULL AND a.id = coalesce(r.agent_id, m.value #>> '{}')
	WHERE t.owner_id = p_owner AND t.task_chat = p_chat
	ORDER BY t.created_at DESC LIMIT 1
$$;

-- Live's read of the chat feed: a temporary agent's chat names its temporary agent, and is never answered as the default agent.
DROP FUNCTION pim_app.live_chat_feed(text, bigint, integer);
CREATE FUNCTION pim_app.live_chat_feed(p_owner text, p_after bigint, p_limit integer)
	RETURNS TABLE (owner_seq bigint, announced_at timestamptz, chat_id text, found boolean, deleted boolean, title text, unread boolean, archived boolean, model jsonb,
		created_at timestamptz, updated_at timestamptz, response_at timestamptz, agent_id text, agent_name text, started_by jsonb, project_id uuid, thinking_level text, ephemeral_agent jsonb)
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
	PERFORM set_config('pim.owner_id', p_owner, true);
	RETURN QUERY
		SELECT f.owner_seq, f.created_at, f.chat_id::text, c.public_chat_id IS NOT NULL, c.deleted_at IS NOT NULL, c.title,
			c.response_at IS NOT NULL AND (c.read_at IS NULL OR c.read_at < c.response_at), c.archived_at IS NOT NULL, c.model,
			c.created_at, c.updated_at, c.response_at, a.id, a.name, pim_app.task_started_by(f.owner_id, f.chat_id), c.project_id, c.thinking_level, c.ephemeral_agent
		FROM pim_app.chat_feed f
		LEFT JOIN pim_app.conversations c ON c.owner_id = f.owner_id AND c.public_chat_id = f.chat_id
		LEFT JOIN pim_app.agents a ON a.owner_id = f.owner_id AND a.deleted_at IS NULL AND c.ephemeral_agent IS NULL
			AND a.id = coalesce(c.agent_id, (SELECT s.value #>> '{}' FROM pim_app.owner_settings s WHERE s.owner_id = f.owner_id AND s.key = 'default_agent'))
		WHERE f.owner_id = p_owner AND f.owner_seq > p_after
		ORDER BY f.owner_seq LIMIT p_limit;
	PERFORM set_config('pim.owner_id', '', true);
END $$;
REVOKE ALL ON FUNCTION pim_app.live_chat_feed(text, bigint, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pim_app.live_chat_feed(text, bigint, integer) TO pim_live;

-- Chats made for a task (a temporary agent's among them), a trigger, a review or a visit, and archived or deleted chats have nothing to nap on: a temporary agent has no memory to write.
CREATE OR REPLACE FUNCTION pim_app.nap_candidates(p_idle_seconds integer, p_limit integer)
	RETURNS TABLE (owner_id text, public_chat_id uuid, title text, agent_id text, updated_at timestamptz)
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
	PERFORM set_config('pim.scope', 'all', true);
	RETURN QUERY
		SELECT c.owner_id, c.public_chat_id, c.title, c.agent_id, c.updated_at
		FROM pim_app.conversations c LEFT JOIN pim_app.chat_naps n ON n.owner_id = c.owner_id AND n.public_chat_id = c.public_chat_id
		WHERE c.deleted_at IS NULL AND c.archived_at IS NULL AND c.kind = 'normal' AND c.ephemeral_agent IS NULL
		  AND c.updated_at < now() - (p_idle_seconds || ' seconds')::interval AND (n.napped_at IS NULL OR n.napped_at < c.updated_at)
		ORDER BY c.updated_at LIMIT p_limit;
	PERFORM set_config('pim.scope', '', true);
END $$;

DROP FUNCTION pim_app.majordomo_id();
