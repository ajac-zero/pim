-- Projects belong to a space. Existing conversations remain unassigned.
CREATE TABLE pim_app.projects (
	id uuid PRIMARY KEY,
	owner_id text NOT NULL REFERENCES pim_app.accounts (owner_id),
	name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 100),
	created_at timestamptz NOT NULL DEFAULT now(),
	UNIQUE (owner_id, id)
);
SELECT pim_app.seal_tenant('pim_app.projects');
GRANT SELECT, INSERT, UPDATE, DELETE ON pim_app.projects TO pim_gate;
ALTER TABLE pim_app.conversations ADD COLUMN project_id uuid;
ALTER TABLE pim_app.conversations ADD CONSTRAINT conversation_project_owner
	FOREIGN KEY (owner_id, project_id) REFERENCES pim_app.projects (owner_id, id);
CREATE INDEX conversations_by_project ON pim_app.conversations (owner_id, project_id, updated_at DESC)
	WHERE project_id IS NOT NULL AND deleted_at IS NULL;
