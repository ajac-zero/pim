-- Durable execution ownership: one row per operation executing on a thread's placement (the turn that admitted
-- it, each explicit check, each push or merge). A pool slot is freed only when the last operation releases, so
-- one operation ending can never free admission another still-running operation of the same thread is using.
-- Rows whose operation died with its process (no live workspace pin, no lease, nothing pending) are reconciled
-- by the scheduler sweep; retained storage alone never creates a row.
create table pim_forge.forge_execution_ops (
	operation_id text primary key,
	thread_id text not null references pim_forge.forge_threads (thread_id) on delete cascade,
	pool_id text not null,
	owner_id text not null,
	kind text not null,
	created_ms bigint not null
);
create index forge_execution_ops_thread on pim_forge.forge_execution_ops (thread_id);
alter table pim_forge.forge_execution_ops enable row level security;
create policy gate_owner on pim_forge.forge_execution_ops for all to pim_gate using (owner_id = public.pim_current_owner_id()) with check (owner_id = public.pim_current_owner_id());
create policy service_all on pim_forge.forge_execution_ops for all to pim_forge, pim_maintenance using (true) with check (true);
