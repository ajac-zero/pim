-- An additional push target, authorized for one existing thread without changing its checkout or original branch.
alter table pim_forge.forge_threads add column pull_request_grant jsonb;
