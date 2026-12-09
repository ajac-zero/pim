-- Durable autosave verification, dirty-worktree snapshot metadata, coordinated teardown quiescence state, immutable destroy intent, and operation-lifetime workspace pins.
-- Every column is nullable or defaulted so the previous release keeps reading and writing unchanged.
alter table pim_forge.forge_autosaves
	add column if not exists sha256 text,
	add column if not exists format text,
	add column if not exists manifest jsonb;

alter table pim_forge.forge_threads
	add column if not exists workspace_generation bigint not null default 0,
	add column if not exists teardown_state text not null default 'none' check (teardown_state in ('none', 'quiescing', 'destroying')),
	add column if not exists destroy_intent jsonb;

create table if not exists pim_forge.forge_workspace_pins (
	pin_id text primary key,
	thread_id text not null references pim_forge.forge_threads(thread_id) on delete cascade,
	workspace_id text not null,
	purpose text not null,
	holder text not null,
	expires_at timestamptz not null,
	created_at timestamptz not null default now()
);

create index if not exists forge_workspace_pins_thread_idx on pim_forge.forge_workspace_pins(thread_id, expires_at);

do $$
begin
	alter table pim_forge.forge_workspace_pins enable row level security;
	if not exists (select 1 from pg_policies where schemaname = 'pim_forge' and tablename = 'forge_workspace_pins' and policyname = 'gate_owner') then
		create policy gate_owner on pim_forge.forge_workspace_pins for all to pim_gate
			using (exists (select 1 from pim_forge.forge_threads th where th.thread_id = forge_workspace_pins.thread_id))
			with check (exists (select 1 from pim_forge.forge_threads th where th.thread_id = forge_workspace_pins.thread_id));
	end if;
	if not exists (select 1 from pg_policies where schemaname = 'pim_forge' and tablename = 'forge_workspace_pins' and policyname = 'service_all') then
		create policy service_all on pim_forge.forge_workspace_pins for all to pim_forge, pim_maintenance
			using (true) with check (true);
	end if;
	if exists (select 1 from pg_roles where rolname = 'pim_gate') then
		grant select, insert, update, delete on pim_forge.forge_workspace_pins to pim_gate;
	end if;
	if exists (select 1 from pg_roles where rolname = 'pim_forge') then
		grant select, insert, update, delete on pim_forge.forge_workspace_pins to pim_forge;
	end if;
	if exists (select 1 from pg_roles where rolname = 'pim_maintenance') then
		grant select, insert, update, delete on pim_forge.forge_workspace_pins to pim_maintenance;
	end if;
end $$;
