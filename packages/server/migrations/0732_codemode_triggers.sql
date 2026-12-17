-- Codemode triggers: a trigger whose source is a script the server runs durably in the sandboxd sidecar and
-- replays from a journal (packages/server/src/codemode-triggers.ts). The state row is the script's durable
-- memory for one generation: its journal of sleep/wake/tool outcomes, the seed `arg` the last
-- `continueAsNew` handed it, and the lease that keeps two maintenance ticks from running it at once.
ALTER TABLE pim_app.triggers DROP CONSTRAINT triggers_source_check;
ALTER TABLE pim_app.triggers ADD CONSTRAINT triggers_source_check CHECK (source IN ('time', 'connector_event', 'poll', 'stream', 'process', 'file', 'codemode'));

CREATE TABLE pim_app.trigger_codemode_state (
	owner_id text NOT NULL REFERENCES pim_app.accounts (owner_id),
	trigger_id text NOT NULL,
	generation integer NOT NULL DEFAULT 1,
	status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready', 'sleeping', 'running', 'completed', 'failed')),
	wake_at timestamptz,
	lease_until timestamptz,
	seed_arg jsonb,
	journal jsonb NOT NULL DEFAULT '[]'::jsonb,
	journal_bytes integer NOT NULL DEFAULT 0,
	last_error text,
	updated_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (owner_id, trigger_id),
	FOREIGN KEY (owner_id, trigger_id) REFERENCES pim_app.triggers (owner_id, id) ON DELETE CASCADE
);
CREATE INDEX trigger_codemode_state_due ON pim_app.trigger_codemode_state (status, wake_at) WHERE status IN ('ready', 'sleeping');
SELECT pim_app.seal_tenant('pim_app.trigger_codemode_state');
GRANT SELECT, INSERT, UPDATE, DELETE ON pim_app.trigger_codemode_state TO pim_gate;
-- As approvals (0603) and watches (0641): maintenance finds the scripts that are due across owners by setting
-- pim.scope to 'all' to read, and writes one owner at a time.
CREATE POLICY sweep_scope ON pim_app.trigger_codemode_state FOR SELECT USING (current_setting('pim.scope', true) = 'all');
