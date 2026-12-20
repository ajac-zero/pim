-- The `generate_image` tool is gone (it drew through an undocumented Codex backend, and agents reached for it over the
-- tools that do the job better), and with it the second ChatGPT sign-in that existed only to draw: the sealed credential
-- of migration 0645, and the three definer functions a Runner read and refreshed it with (`runner_chatgpt_images`,
-- `runner_chatgpt_images_lock`, `runner_chatgpt_images_put`). Nothing else reads either, so both go.
--
-- This release does not follow the additive-migration rule (docs/operations.md, "Installing and updating"): the previous
-- release reads the table and its functions, so a deployment that moves to this one cannot move back without the backup
-- `update` took.

DROP FUNCTION pim_app.runner_chatgpt_images(text);
DROP FUNCTION pim_app.runner_chatgpt_images_lock(text);
DROP FUNCTION pim_app.runner_chatgpt_images_put(text, text);
-- The table's row-level security policy and its grants go with it.
DROP TABLE pim_app.chatgpt_image_credentials;
