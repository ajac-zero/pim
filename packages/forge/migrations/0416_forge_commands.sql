-- Durable structured telemetry for every command a coding thread runs (harness shell tools and explicit checks):
-- who ran it, where, when, how it ended and where its output is. Fields a harness does not report stay null
-- (unknown), never zero: a duration with no source timestamps, a cost nobody reported, a working directory
-- nobody emitted. Rows are written when a command starts and finalized when it ends, so in-flight commands
-- are visible and a cancellation finalizes them; they survive restarts because they are rows, not memory.
create table pim_forge.forge_commands (
	command_id text primary key,
	thread_id text not null references pim_forge.forge_threads (thread_id) on delete cascade,
	owner_id text not null,
	turn_operation text,
	kind text not null default 'shell',
	command text not null,
	cwd text,
	destination text not null default '',
	workspace_id text,
	status text not null default 'running' check (status in ('running', 'completed', 'failed', 'cancelled', 'timed_out')),
	exit_code integer,
	started_at timestamptz,
	ended_at timestamptz,
	duration_ms bigint,
	output_ref text,
	output text not null default '',
	meta jsonb not null default '{}',
	seq bigint generated always as identity,
	created_at timestamptz not null default now()
);
create index forge_commands_thread_seq on pim_forge.forge_commands (thread_id, seq);
create index forge_commands_owner on pim_forge.forge_commands (owner_id, thread_id);
alter table pim_forge.forge_commands enable row level security;
create policy gate_owner on pim_forge.forge_commands for all to pim_gate using (owner_id = public.pim_current_owner_id()) with check (owner_id = public.pim_current_owner_id());
create policy service_all on pim_forge.forge_commands for all to pim_forge, pim_maintenance using (true) with check (true);
