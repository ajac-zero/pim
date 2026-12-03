-- Folders (projects) nest: a folder may sit in another folder of the same space. Existing projects have no parent, so they stay at the top level.
-- Cycles and depth are checked where a folder is placed (`packages/server/src/compat/projects.ts`), under a per-space lock; a folder cannot be its own parent here.
ALTER TABLE pim_app.projects ADD COLUMN parent_id uuid;
ALTER TABLE pim_app.projects ADD CONSTRAINT project_parent_owner
	FOREIGN KEY (owner_id, parent_id) REFERENCES pim_app.projects (owner_id, id);
ALTER TABLE pim_app.projects ADD CONSTRAINT project_not_own_parent CHECK (parent_id IS DISTINCT FROM id);
CREATE INDEX projects_by_parent ON pim_app.projects (owner_id, parent_id) WHERE parent_id IS NOT NULL;
