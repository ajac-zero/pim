#!/bin/sh
# Runs once, on an empty data directory, before anything connects (the postgres image's docker-entrypoint-initdb.d). It makes what 0001_foundation.sql (@pim/contracts) expects:
#   - the five NOLOGIN process roles pim_gate, pim_runtime, pim_live, pim_forge and pim_maintenance (the same roles deploy/compose creates);
#   - pim_migrator, the only role that owns schema objects and runs migrations; and
#   - pim_all_login, the one login of the `pim` container: a member of all five process roles and nothing else.
# Neither login is a superuser, can bypass row-level security, create roles or create databases: the policies on owner_id = public.pim_current_owner_id() bind every query Pim makes, as in the full stack.
set -eu
psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" <<SQL
CREATE ROLE pim_gate NOLOGIN;
CREATE ROLE pim_runtime NOLOGIN;
CREATE ROLE pim_live NOLOGIN;
CREATE ROLE pim_forge NOLOGIN;
CREATE ROLE pim_maintenance NOLOGIN;

CREATE ROLE pim_migrator LOGIN PASSWORD '${PIM_MIGRATOR_DB_PASSWORD}' NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB;
CREATE ROLE pim_all_login LOGIN PASSWORD '${PIM_ALL_DB_PASSWORD}' IN ROLE pim_gate, pim_runtime, pim_live, pim_forge, pim_maintenance NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB CONNECTION LIMIT 70;
ALTER ROLE pim_all_login SET idle_in_transaction_session_timeout = '30s';

-- Only the migrator creates objects.
REVOKE ALL ON DATABASE ${POSTGRES_DB} FROM PUBLIC;
GRANT CONNECT ON DATABASE ${POSTGRES_DB} TO pim_migrator, pim_all_login;
GRANT CREATE ON DATABASE ${POSTGRES_DB} TO pim_migrator;
-- 0001 creates public.pim_schema_migrations and public.pim_current_owner_id() as the migrator.
GRANT USAGE, CREATE ON SCHEMA public TO pim_migrator;
GRANT USAGE ON SCHEMA public TO pim_gate, pim_runtime, pim_live, pim_forge, pim_maintenance;
SQL
