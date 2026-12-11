-- What a model call was for, apart from a chat's own requests: the background job that asked for it (naming a chat, a progress line, memory work,
-- compaction…), and its cache writes split by retention, so a 1-hour write is never priced or reported as a 5-minute one. Rows from before keep the
-- defaults (no task, no split); the total they carry is unchanged, and reports read the split only where it was kept.
ALTER TABLE pim_app.model_calls ADD COLUMN task text, ADD COLUMN cache_write_5m_tokens bigint NOT NULL DEFAULT 0, ADD COLUMN cache_write_1h_tokens bigint NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION pim_app.record_model_call(p_owner text, p_id text, p_run_kind text, p_chat uuid, p_provider text, p_model text, p_input bigint, p_output bigint, p_cost bigint,
	p_cache_read bigint DEFAULT 0, p_cache_write bigint DEFAULT 0, p_agent text DEFAULT NULL, p_detail jsonb DEFAULT NULL) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pim_app, pg_temp AS $$
DECLARE
	previous text := coalesce(current_setting('pim.owner_id', true), '');
	inserted integer;
BEGIN
	PERFORM set_config('pim.owner_id', p_owner, true);
	INSERT INTO pim_app.model_calls (id, owner_id, run_kind, task, public_chat_id, provider, model, input_tokens, output_tokens, cost_microusd, cache_read_tokens, cache_write_tokens, cache_write_5m_tokens, cache_write_1h_tokens, agent_id,
		stop_reason, latency_ms, error, request, turn_index, tool_count, prompt_bytes, cache_trace)
	VALUES (p_id, p_owner, p_run_kind, nullif(left(p_detail ->> 'task', 60), ''), p_chat, p_provider, p_model, greatest(p_input, 0), greatest(p_output, 0), greatest(p_cost, 0), greatest(coalesce(p_cache_read, 0), 0), greatest(coalesce(p_cache_write, 0), 0), greatest(coalesce((p_detail ->> 'cacheWrite5m')::bigint, 0), 0), greatest(coalesce((p_detail ->> 'cacheWrite1h')::bigint, 0), 0), p_agent,
		left(p_detail ->> 'stopReason', 40), (p_detail ->> 'latencyMs')::integer, left(p_detail ->> 'error', 4000), p_detail -> 'request', (p_detail ->> 'turnIndex')::integer, (p_detail ->> 'toolCount')::integer, (p_detail ->> 'promptBytes')::integer,
		p_detail -> 'cacheTrace')
	ON CONFLICT DO NOTHING;
	GET DIAGNOSTICS inserted = ROW_COUNT;
	PERFORM set_config('pim.owner_id', previous, true);
	RETURN inserted > 0;
END $$;

-- The person's background-task choices (Settings → Model): which side jobs are on at all. The Runner may read only this one setting besides its models.
CREATE FUNCTION pim_app.runner_background_tasks(p_owner text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pim_app, pg_temp AS $$
DECLARE
	previous text := coalesce(current_setting('pim.owner_id', true), '');
	result jsonb;
BEGIN
	PERFORM set_config('pim.owner_id', p_owner, true);
	SELECT value INTO result FROM pim_app.owner_settings WHERE owner_id = p_owner AND key = 'background_tasks';
	PERFORM set_config('pim.owner_id', previous, true);
	RETURN result;
END $$;

REVOKE ALL ON FUNCTION pim_app.runner_background_tasks(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pim_app.runner_background_tasks(text) TO pim_runtime;

-- One chat's cache-retention choice and the kind of conversation it is, for the Runner's workload-based retention policy. No chat (the home
-- conversation) reads as no choice and no kind.
CREATE FUNCTION pim_app.runner_cache_policy(p_owner text, p_chat uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pim_app, pg_temp AS $$
DECLARE
	previous text := coalesce(current_setting('pim.owner_id', true), '');
	result jsonb;
BEGIN
	PERFORM set_config('pim.owner_id', p_owner, true);
	SELECT jsonb_build_object('choice', c.cache_retention, 'kind', c.kind) INTO result
	FROM pim_app.conversations c WHERE c.owner_id = p_owner AND c.public_chat_id = p_chat;
	PERFORM set_config('pim.owner_id', previous, true);
	RETURN coalesce(result, jsonb_build_object('choice', null, 'kind', null));
END $$;

REVOKE ALL ON FUNCTION pim_app.runner_cache_policy(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pim_app.runner_cache_policy(text, uuid) TO pim_runtime;

-- A coding thread's harness asks the same questions (its background switches, a chat's cache policy) through the same definer functions, as it reads the chosen model (migration 0719).
GRANT EXECUTE ON FUNCTION pim_app.runner_background_tasks(text), pim_app.runner_cache_policy(text, uuid) TO pim_forge;
