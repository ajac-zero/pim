-- Keep the legacy single-computer slot separate from separately paired Outposts and
-- managed PimOS machines so legacy pair/unpair never revokes them, enforce
-- case-insensitive uniqueness of active Outpost names per owner, and enforce at most
-- one active legacy default per owner under concurrency. Also bind hosted app backends
-- to the Outpost where their running version was deployed.
ALTER TABLE pim_app.computers
	ADD COLUMN IF NOT EXISTS is_legacy_default boolean NOT NULL DEFAULT true;

-- On upgrades of deployments that already ran server migration 0631 (`machine` column),
-- managed PimOS machines must not be treated as legacy single-computer slots.
DO $$
BEGIN
	IF EXISTS (
		SELECT 1 FROM information_schema.columns
		WHERE table_schema = 'pim_app' AND table_name = 'computers' AND column_name = 'machine'
	) THEN
		EXECUTE 'UPDATE pim_app.computers SET is_legacy_default = false WHERE machine IS NOT NULL AND is_legacy_default = true';
	END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS computers_active_owner_name_idx
	ON pim_app.computers (owner_id, lower(btrim(name)))
	WHERE revoked_at IS NULL AND btrim(name) <> '';

CREATE UNIQUE INDEX IF NOT EXISTS computers_active_owner_legacy_default_idx
	ON pim_app.computers (owner_id)
	WHERE revoked_at IS NULL AND is_legacy_default = true;

ALTER TABLE pim_app.artifacts
	ADD COLUMN IF NOT EXISTS backend_computer_id text;
