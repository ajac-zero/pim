-- Per-owner Runner shards (the Worker RunnerDO named runner:<owner>) claim and settle only their own owner's work.
-- Additive overloads beside relay_claim (0602), tasks_open and task_waits_open (0691): a scoped caller names its owner and
-- the function never picks another owner's rows, while the originals keep serving unscoped callers unchanged.

CREATE FUNCTION pim_app.relay_claim(p_runner text, p_limit integer, p_lease_ms integer, p_owner text)
	RETURNS TABLE (owner_id text, command_id text, kind text, public_chat_id uuid, pi_request_id text, payload jsonb, accepted_at timestamptz, partition_id uuid, provisional_conversation_id bigint)
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
DECLARE o text; owners text[];
BEGIN
	IF p_owner IS NULL THEN
		RETURN QUERY SELECT * FROM pim_app.relay_claim(p_runner, p_limit, p_lease_ms);
		RETURN;
	END IF;
	PERFORM set_config('pim.scope', 'all', true);
	SELECT array_agg(d.owner_id) INTO owners FROM (SELECT DISTINCT i.owner_id FROM pim_app.command_inbox i WHERE i.owner_id = p_owner AND i.available_at <= now() AND (i.claimed_until IS NULL OR i.claimed_until < now()) LIMIT p_limit) d;
	PERFORM set_config('pim.scope', '', true);
	FOREACH o IN ARRAY coalesce(owners, ARRAY[]::text[]) LOOP
		PERFORM set_config('pim.owner_id', o, true);
		RETURN QUERY
			WITH picked AS (
				UPDATE pim_app.command_inbox i SET claimed_by = p_runner, claimed_until = now() + (p_lease_ms || ' milliseconds')::interval
				WHERE i.owner_id = p_owner AND i.seq IN (SELECT x.seq FROM pim_app.command_inbox x WHERE x.owner_id = p_owner AND x.available_at <= now() AND (x.claimed_until IS NULL OR x.claimed_until < now()) ORDER BY x.seq LIMIT p_limit FOR UPDATE SKIP LOCKED)
				RETURNING i.seq, i.command_id)
			SELECT c.owner_id, c.command_id, c.kind, c.public_chat_id, c.pi_request_id, c.payload, c.accepted_at, v.partition_id, v.conversation_id
			FROM picked p JOIN pim_app.accepted_commands c ON c.command_id = p.command_id
			JOIN pim_app.conversations v ON v.public_chat_id = c.public_chat_id ORDER BY p.seq;
	END LOOP;
	PERFORM set_config('pim.owner_id', '', true);
END $$;

CREATE FUNCTION pim_app.tasks_open(p_limit integer, p_owner text)
	RETURNS TABLE (owner_id text, task_id text, task_chat uuid, wake_request text, waits_on_tasks boolean)
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
	IF p_owner IS NULL THEN
		RETURN QUERY SELECT * FROM pim_app.tasks_open(p_limit);
		RETURN;
	END IF;
	PERFORM set_config('pim.scope', 'all', true);
	RETURN QUERY
		SELECT t.owner_id, t.task_id, t.task_chat, t.wake_request,
			EXISTS (SELECT 1 FROM pim_app.tasks k WHERE k.owner_id = t.owner_id AND k.started_by = t.task_chat AND k.status IN ('working', 'auth-required'))
		FROM pim_app.tasks t JOIN pim_app.conversations c ON c.owner_id = t.owner_id AND c.public_chat_id = t.task_chat
		WHERE t.owner_id = p_owner AND t.status IN ('working', 'auth-required') AND t.wake_request IS NOT NULL AND c.deleted_at IS NULL
		ORDER BY t.updated_at LIMIT p_limit;
	PERFORM set_config('pim.scope', '', true);
END $$;

CREATE FUNCTION pim_app.task_waits_open(p_limit integer, p_owner text)
	RETURNS TABLE (owner_id text, batch text, waiter_task bigint)
	LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog
AS $$
BEGIN
	IF p_owner IS NULL THEN
		RETURN QUERY SELECT * FROM pim_app.task_waits_open(p_limit);
		RETURN;
	END IF;
	PERFORM set_config('pim.scope', 'all', true);
	RETURN QUERY
		SELECT DISTINCT t.owner_id, t.batch, t.waiter_task FROM pim_app.tasks t
		WHERE t.owner_id = p_owner AND t.waits AND t.waiter_task IS NOT NULL AND t.status IN ('completed', 'failed', 'canceled')
			AND NOT EXISTS (SELECT 1 FROM pim_app.tasks k WHERE k.owner_id = t.owner_id AND k.batch = t.batch AND k.status IN ('working', 'auth-required'))
		LIMIT p_limit;
	PERFORM set_config('pim.scope', '', true);
END $$;

REVOKE ALL ON FUNCTION pim_app.relay_claim(text, integer, integer, text), pim_app.tasks_open(integer, text), pim_app.task_waits_open(integer, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pim_app.relay_claim(text, integer, integer, text), pim_app.tasks_open(integer, text), pim_app.task_waits_open(integer, text) TO pim_runtime;
