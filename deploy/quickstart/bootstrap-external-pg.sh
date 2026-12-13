#!/bin/sh
# Creates the PostgreSQL roles Pim needs on an external, managed database (Neon, RDS, Cloudflare Hyperdrive, ...), ready
# for deploy/quickstart/compose.external.yaml. Idempotent: safe to re-run; a re-run creates nothing, resets no password,
# and simply re-asserts the grants, so the credentials in the deployment's URLs keep working.
#
# Run it as the database's owner login — on Neon that is `neondb_owner` (a member of `neon_superuser`, with CREATEROLE),
# never a superuser — against the database Pim will use:
#
#   PIM_MIGRATOR_DB_PASSWORD='...' PIM_ALL_DB_PASSWORD='...' \
#     EXTERNAL_PG_ADMIN_URL='postgres://neondb_owner:...@host:5432/neondb?sslmode=require' \
#     sh bootstrap-external-pg.sh
#
# Or with ordinary PG* variables (PGHOST, PGUSER, PGPASSWORD, PGDATABASE) and any extra psql arguments:
#
#   PIM_MIGRATOR_DB_PASSWORD='...' PIM_ALL_DB_PASSWORD='...' PGUSER=neondb_owner sh bootstrap-external-pg.sh -h host -d neondb
#
# Passwords are URL-safe (no @ : / ?) and are set when each login is created, because a non-superuser must not ALTER
# another role — PostgreSQL refuses it (`permission denied to alter role`), even to the role's creator. To rotate a
# password later, ALTER ROLE as an administrator (the managed provider's console), then update the matching URL in .env.
# Nothing here needs superuser: creating roles takes CREATEROLE, granting on the database and its public schema takes
# owning them, and no statement sets a per-role timeout GUC — Pim enforces its statement timeout transaction-locally
# instead, which is also what PgBouncer in transaction mode (Neon's pooled `-pooler` endpoint) requires.
set -eu
: "${PIM_MIGRATOR_DB_PASSWORD:?set PIM_MIGRATOR_DB_PASSWORD (the pim_migrator login's password)}"
: "${PIM_ALL_DB_PASSWORD:?set PIM_ALL_DB_PASSWORD (the pim_all_login login's password)}"

if [ -n "${EXTERNAL_PG_ADMIN_URL:-}" ]; then
	set -- "$EXTERNAL_PG_ADMIN_URL" "$@"
fi

psql -v ON_ERROR_STOP=1 \
	-v migrator_password="$PIM_MIGRATOR_DB_PASSWORD" \
	-v all_password="$PIM_ALL_DB_PASSWORD" \
	"$@" <<'SQL'
-- The five NOLOGIN process roles, pim_migrator and the one login, as in the local Quickstart's postgres-init.sh and
-- 0001_foundation.sql (@pim/contracts). Each is created only when absent, with its full privilege ceiling and password.
-- The two logins are created through \gexec rather than inside the DO block: psql does not substitute :'variable'
-- inside a $$...$$ dollar-quoted block, so their passwords arrive through format('%L') on an ordinary statement instead.
DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pim_gate') THEN CREATE ROLE pim_gate NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB; END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pim_runtime') THEN CREATE ROLE pim_runtime NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB; END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pim_live') THEN CREATE ROLE pim_live NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB; END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pim_forge') THEN CREATE ROLE pim_forge NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB; END IF;
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pim_maintenance') THEN CREATE ROLE pim_maintenance NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB; END IF;
END
$$;
SELECT format('CREATE ROLE pim_migrator LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB', :'migrator_password') WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pim_migrator') \gexec
SELECT format('CREATE ROLE pim_all_login LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB CONNECTION LIMIT 70', :'all_password') WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'pim_all_login') \gexec

-- The one login is a member of the five process roles and nothing else (a re-grant on a re-run is a harmless warning),
-- and its idle-transaction timeout matches the local Quickstart's.
GRANT pim_gate, pim_runtime, pim_live, pim_forge, pim_maintenance TO pim_all_login;
ALTER ROLE pim_all_login SET idle_in_transaction_session_timeout = '30s';

-- Only the migrator creates objects. The database name is whatever this bootstrap was pointed at, so an external
-- database need not be called `pim`.
DO $$
DECLARE dbname text := current_database();
BEGIN
	EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', dbname);
	EXECUTE format('GRANT CONNECT ON DATABASE %I TO pim_migrator, pim_all_login', dbname);
	EXECUTE format('GRANT CREATE ON DATABASE %I TO pim_migrator', dbname);
END
$$;
GRANT USAGE, CREATE ON SCHEMA public TO pim_migrator;
GRANT USAGE ON SCHEMA public TO pim_gate, pim_runtime, pim_live, pim_forge, pim_maintenance;
SQL
