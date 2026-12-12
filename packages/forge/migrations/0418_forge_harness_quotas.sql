-- The latest subscription quota snapshot each person has for each harness (Muse Code, Codex, Antigravity,
-- Mistral Vibe): what its windows have left and when they reset, read around turns and on demand. One row per
-- (person, harness), replaced by each newer reading; disconnecting a harness deletes its row.
create table pim_forge.forge_harness_quotas (
	owner_id text not null,
	harness text not null,
	snapshot jsonb not null,
	updated_at timestamptz not null default now(),
	primary key (owner_id, harness)
);
alter table pim_forge.forge_harness_quotas enable row level security;
create policy gate_owner on pim_forge.forge_harness_quotas for all to pim_gate using (owner_id = public.pim_current_owner_id()) with check (owner_id = public.pim_current_owner_id());
create policy service_all on pim_forge.forge_harness_quotas for all to pim_forge, pim_maintenance using (true) with check (true);
