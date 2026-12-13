-- A fallback model that answered a chat's request becomes the chat's selected model, so the chat does not bounce back to the model that just failed on the person's next
-- message (which would also break its prompt cache), and so the chat runs on the fallback's context window from then on. The Runner connects as pim_runtime, which has
-- no grant on pim_app.conversations, so the promotion goes through this function, like the other runner_* reads and writes (0604).
--
-- The model is stored exactly as PUT /api/sessions/:id/model stores it (compat/model.ts): the web app's provider id, which is `own:<id>` for a person's own provider
-- and the Runner's id otherwise (`shared:<id>` for a shared provider, a built-in service, or `gateway`), while the Runner names an own provider by its bare row id.
-- runner_context strips the `own:` prefix back off for the Runner.
--
-- The update is a compare-and-swap on the model the request was made to (`p_from_provider`/`p_from_id`, in the Runner's naming): a chat with no model of its own
-- (its model is null and the request ran on its agent's or the default) is promoted only while it still has none, and a chat whose selected model is the one the
-- request ran on only while that has not changed, so a model the person chose by hand while the turn was running is never overwritten. A thinking level the
-- fallback does not take goes back to the default (null), as the model route clamps it. True when the chat now runs on the fallback (already promoted counts).
CREATE FUNCTION pim_app.runner_promote_fallback(p_owner text, p_chat uuid, p_provider text, p_model_id text, p_from_provider text, p_from_id text, p_thinking_levels text[]) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pim_app, pg_temp AS $$
DECLARE
	previous text := coalesce(current_setting('pim.owner_id', true), '');
	bare text := regexp_replace(p_provider, '^own:', '');
	stored_provider text := bare;
	current_provider text;
	current_id text;
	updated integer;
BEGIN
	IF p_chat IS NULL OR bare = '' OR p_model_id IS NULL OR p_model_id = '' OR p_from_provider IS NULL OR p_from_provider = '' OR p_from_id IS NULL OR p_from_id = '' THEN
		RETURN false;
	END IF;
	PERFORM set_config('pim.owner_id', p_owner, true);
	IF EXISTS (SELECT 1 FROM pim_app.providers WHERE owner_id = p_owner AND id = bare AND coalesce(config->>'shared', 'false') <> 'true') THEN
		stored_provider := 'own:' || bare;
	END IF;
	SELECT regexp_replace(c.model->>'provider', '^own:', ''), c.model->>'id' INTO current_provider, current_id
	FROM pim_app.conversations c WHERE c.owner_id = p_owner AND c.public_chat_id = p_chat AND c.deleted_at IS NULL;
	IF NOT FOUND THEN
		PERFORM set_config('pim.owner_id', previous, true);
		RETURN false;
	END IF;
	IF current_provider = bare AND current_id = p_model_id THEN
		-- Already the chat's model (a redelivered promotion), nothing to change.
		PERFORM set_config('pim.owner_id', previous, true);
		RETURN true;
	END IF;
	UPDATE pim_app.conversations c
	SET model = jsonb_build_object('provider', stored_provider, 'id', p_model_id),
		thinking_level = CASE WHEN p_thinking_levels IS NULL OR c.thinking_level = ANY (p_thinking_levels) THEN c.thinking_level END
	WHERE c.owner_id = p_owner AND c.public_chat_id = p_chat AND c.deleted_at IS NULL
		AND (c.model IS NULL OR (regexp_replace(c.model->>'provider', '^own:', '') = regexp_replace(p_from_provider, '^own:', '') AND c.model->>'id' = p_from_id));
	GET DIAGNOSTICS updated = ROW_COUNT;
	PERFORM set_config('pim.owner_id', previous, true);
	RETURN updated > 0;
END $$;

REVOKE ALL ON FUNCTION pim_app.runner_promote_fallback(text, uuid, text, text, text, text, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION pim_app.runner_promote_fallback(text, uuid, text, text, text, text, text[]) TO pim_runtime;
