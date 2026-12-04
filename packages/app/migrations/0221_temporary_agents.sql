-- A temporary agent is an agent that a permanent agent starts for one task. It is not a row of `pim_app.agents`: it is `ephemeral_agent` on the task's chat, `{ name, instructions, model?, apps?, parent }`
-- (`parent` is the agent that started it), with no agent id. A chat with no agent id is answered by the person's default agent only when it has no `ephemeral_agent` either.
ALTER TABLE pim_app.conversations ADD COLUMN ephemeral_agent jsonb;
ALTER TABLE pim_app.conversations ADD CONSTRAINT conversation_ephemeral_agent_is_a_task
	CHECK (ephemeral_agent IS NULL OR (agent_id IS NULL AND kind = 'task' AND jsonb_typeof(ephemeral_agent) = 'object'));

-- The person's default agent: the agent `owner_settings.default_agent` names, which answers a chat started without choosing an agent and has no privilege of its own, or else the person's oldest agent.
-- It reads the owner the session is for (`pim.owner_id`) itself, so it names the person's own agent whether or not row-level security applies where it is called, as in a function that runs as its owner.
CREATE FUNCTION pim_app.default_agent_id() RETURNS text LANGUAGE sql STABLE AS $$
	SELECT coalesce(
		(SELECT a.id FROM pim_app.owner_settings s JOIN pim_app.agents a ON a.owner_id = s.owner_id AND a.id = s.value #>> '{}'
			WHERE s.key = 'default_agent' AND s.owner_id = current_setting('pim.owner_id', true) AND a.deleted_at IS NULL),
		(SELECT id FROM pim_app.agents WHERE owner_id = current_setting('pim.owner_id', true) AND deleted_at IS NULL ORDER BY created_at LIMIT 1))
$$;
