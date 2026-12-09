-- Durable autosave verification and dirty-worktree snapshot metadata.
-- Every column is nullable so the previous release keeps reading and writing forge_autosaves unchanged.
alter table pim_forge.forge_autosaves
	add column if not exists sha256 text,
	add column if not exists format text,
	add column if not exists manifest jsonb;
