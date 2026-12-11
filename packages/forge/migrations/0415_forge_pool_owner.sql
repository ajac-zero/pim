-- A pool may belong to one person and one of their paired outposts: their own machine is their coding backend, never a shared pool another person can be placed on. A null owner is a deployment pool, as every pool was before.
alter table pim_forge.forge_pools add column owner_id text;
alter table pim_forge.forge_pools add column computer_id text;
create index forge_pools_owner on pim_forge.forge_pools (owner_id, computer_id) where owner_id is not null;
