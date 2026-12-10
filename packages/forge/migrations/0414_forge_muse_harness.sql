-- Muse Code is a coding harness: a thread may name it. The check on the harness column is the one 0412 made, so find it by what it checks.
do $$
declare
	existing text;
begin
	for existing in
		select conname from pg_constraint
		where conrelid = 'pim_forge.forge_threads'::regclass and contype = 'c' and pg_get_constraintdef(oid) like '%harness%'
	loop
		execute format('alter table pim_forge.forge_threads drop constraint %I', existing);
	end loop;
end $$;
alter table pim_forge.forge_threads add constraint forge_threads_harness_check check (harness in ('pi', 'claude-code', 'codex', 'antigravity', 'muse', 'mistral-vibe', 'amp'));
