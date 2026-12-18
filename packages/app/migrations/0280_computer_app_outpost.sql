-- Which store a static app's files live in, recorded at open time. Registration is store-scoped: the same root may be
-- registered once per store, each under its own id and link, and opening it in one store never retargets another's link.
--   computer_id ''        the app was opened in Pim: its root and document root are the objects under /workspace.
--   computer_id '<id>'    the app was opened from that Outpost's shell: its files are that one computer's, served
--                         fail-closed while it is connected and never from the objects, even at the same path.
--   computer_id NULL      registered before this column existed, with no durable record proving its store yet
--                         (server migration 0733 binds the rows its evidence proves; the rest stay unbound until the
--                         app is reopened from the store that holds it, which binds that same row and link).
-- A trigger, not a foreign key, validates a device binding, because '' (Pim) and NULL (unbound) are not computers:
-- a non-empty computer_id must name a computer row of the same owner, so an Outpost app cannot quietly become a
-- Pim app by losing its computer, and an unbound row cannot acquire a device that is not the owner's.
ALTER TABLE pim_app.computer_apps ADD COLUMN IF NOT EXISTS computer_id text;

CREATE OR REPLACE FUNCTION pim_app.computer_apps_store_check() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pim_app
AS $$
BEGIN
	IF NEW.computer_id IS NOT NULL AND NEW.computer_id <> ''
		AND NOT EXISTS (SELECT 1 FROM pim_app.computers c WHERE c.owner_id = NEW.owner_id AND c.id = NEW.computer_id) THEN
		RAISE EXCEPTION 'computer_apps.computer_id % is not a computer of %', NEW.computer_id, NEW.owner_id USING ERRCODE = '23503';
	END IF;
	RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS computer_apps_store_check ON pim_app.computer_apps;
CREATE TRIGGER computer_apps_store_check
	BEFORE INSERT OR UPDATE OF computer_id, owner_id ON pim_app.computer_apps
	FOR EACH ROW EXECUTE FUNCTION pim_app.computer_apps_store_check();

-- One registration per (owner, store, root) and per (owner, store, manifest): the store is part of the identity, so
-- Pim and each Outpost hold their own row, id and link for the same root or manifest without colliding or retargeting.
ALTER TABLE pim_app.computer_apps DROP CONSTRAINT IF EXISTS computer_apps_owner_id_root_key;
ALTER TABLE pim_app.computer_apps DROP CONSTRAINT IF EXISTS computer_apps_owner_id_manifest_id_key;
CREATE UNIQUE INDEX IF NOT EXISTS computer_apps_store_root_key
	ON pim_app.computer_apps (owner_id, (COALESCE(computer_id, '')), root);
CREATE UNIQUE INDEX IF NOT EXISTS computer_apps_store_manifest_key
	ON pim_app.computer_apps (owner_id, (COALESCE(computer_id, '')), manifest_id) WHERE manifest_id IS NOT NULL;
