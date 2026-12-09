-- Durable autosave verification, dirty-worktree snapshot metadata, and coordinated teardown quiescence state.
-- Every column is nullable or defaulted so the previous release keeps reading and writing unchanged.
alter table pim_forge.forge_autosaves
	add column if not exists sha256 text,
	add column if not exists format text,
	add column if not exists manifest jsonb;

alter table pim_forge.forge_threads
	add column if not exists workspace_generation bigint not null default 0,
	add column if not exists teardown_state text not null default 'none' check (teardown_state in ('none', 'quiescing', 'destroying'));
