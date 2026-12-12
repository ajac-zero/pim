-- Migration 0418 gave pim_gate a row-level policy on forge_harness_quotas but no table privilege, so an
-- installation that applied migration 0602's one-time GRANT ON ALL TABLES before 0418 existed never granted
-- the Gate anything on the new table and its quota reads failed with permission denied. The Gate reads a
-- person's latest reading for thread status and the vault, and deletes it when the person disconnects the
-- harness; the Forge worker writes readings as pim_forge, so the Gate needs no insert or update here.
grant select, delete on pim_forge.forge_harness_quotas to pim_gate;
