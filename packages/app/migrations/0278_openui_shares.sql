-- A share link for a `.openui` file: kind 'openui', the file's workspace path as the resource, and a copy holding
-- its path, its mode ('view' or 'interactive') and the roots a viewer may read under. The file's bytes are not
-- copied: the link reads the live file, and only it and what sits under those roots.
ALTER TABLE pim_app.shares DROP CONSTRAINT IF EXISTS shares_kind_check;
ALTER TABLE pim_app.shares ADD CONSTRAINT shares_kind_check CHECK (kind IN ('agent', 'app', 'chat', 'note', 'openui'));
