-- Which store a static app's files live in, recorded at open time and never changed by reopening it the other way.
-- NULL is a Pim app: its root and document root are the objects under /workspace. A computer_id is an Outpost app,
-- opened from that Outpost's shell: its files are that one computer's, served fail-closed while it is connected
-- and never from the objects, even where the objects hold a file at the same path. The composite foreign key
-- restricts deletion of the computer row, so an Outpost app cannot quietly become a Pim app by losing its computer.
ALTER TABLE pim_app.computer_apps ADD COLUMN IF NOT EXISTS computer_id text;
ALTER TABLE pim_app.computer_apps DROP CONSTRAINT IF EXISTS computer_apps_computer_fk;
ALTER TABLE pim_app.computer_apps ADD CONSTRAINT computer_apps_computer_fk
	FOREIGN KEY (owner_id, computer_id) REFERENCES pim_app.computers (owner_id, id) ON DELETE RESTRICT;
