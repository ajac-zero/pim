-- A temporary agent can be given only some of a connector's tools (`ephemeral_agent.appTools`: for a connector in `apps`, the names of the tools it may use). `runner_chat_apps` now says which, as `appTools`,
-- for the Runner to hold the agent to: the list only narrows what the agent that started it may use, and never switches on a tool that is off for it. A permanent agent has none, and so every tool its person set for it.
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
		result := jsonb_build_object('agent', eph->'parent', 'apps', coalesce(eph->'apps', '[]'::jsonb), 'appTools', coalesce(eph->'appTools', '{}'::jsonb));
	ELSE
		SELECT c.agent_id INTO chosen FROM pim_app.conversations c JOIN pim_app.agents a ON a.owner_id = c.owner_id AND a.id = c.agent_id AND a.deleted_at IS NULL
			WHERE p_chat IS NOT NULL AND c.owner_id = p_owner AND c.public_chat_id = p_chat;
		chosen := coalesce(chosen, pim_app.default_agent_id());
		SELECT jsonb_build_object('agent', a.id, 'apps', coalesce(a.config->'apps', '[]'::jsonb), 'appTools', '{}'::jsonb) INTO result FROM pim_app.agents a WHERE a.owner_id = p_owner AND a.id = chosen AND a.deleted_at IS NULL;
	END IF;
	PERFORM set_config('pim.owner_id', previous, true);
	RETURN coalesce(result, jsonb_build_object('agent', NULL, 'apps', '[]'::jsonb, 'appTools', '{}'::jsonb));
END $$;
