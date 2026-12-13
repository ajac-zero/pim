-- Migration 0418 gave pim_gate a row-level policy on forge_harness_quotas but no table privilege, so an
-- installation that applied migration 0602's one-time GRANT ON ALL TABLES before 0418 existed never granted
-- the Gate anything on the new table and its quota reads failed with permission denied. The Gate's four
-- paths onto this table are each owner-scoped and each needs its own right: thread status and the vault read
-- a person's latest reading, a quota refresh stores the new reading, and disconnecting the harness deletes
-- it. The worker stores readings as pim_forge the same way, but it is a different process, so it cannot
-- cover the Gate's refresh. Row-level security still confines every one of these to the scoped owner.
grant select, insert, update, delete on pim_forge.forge_harness_quotas to pim_gate;
