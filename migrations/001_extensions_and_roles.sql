-- =============================================================================
-- ScholarAgent — 001 Extensions & Database Identities
-- PostgreSQL 16 + pgvector
--
-- Three identities, separated by design:
--   scholaragent_migrator  LOGIN  NOSUPERUSER  BYPASSRLS
--     DDL / schema owner. migrations/run.ts and the evaluation/DLS escape hatch
--     (withServiceClient) connect as this role. BYPASSRLS is required because
--     FORCE ROW LEVEL SECURITY applies even to the table owner; the positive
--     control in eval:seed must still be able to prove a canary is retrievable.
--   scholaragent_runtime   LOGIN  NOSUPERUSER  NOBYPASSRLS  NOINHERIT
--     Application and worker pool (RUNTIME_DATABASE_URL / DATABASE_URL).
--     NOINHERIT so membership in scholaragent_app does not leak table DML onto
--     raw query() — those paths must SET LOCAL ROLE or hold an explicit GRANT.
--   scholaragent_app       NOLOGIN NOSUPERUSER NOBYPASSRLS
--     Never a connection. Entered via SET LOCAL ROLE inside RLS transactions.
--
-- Apply with `npm run migrate`. The bootstrap superuser (Docker POSTGRES_USER)
-- is used only to create extensions and these roles; it must not serve requests.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS schema_migrations (
  version     TEXT PRIMARY KEY,
  applied_at  TIMESTAMPTZ DEFAULT now()
);

-- =============================================================================
-- Roles
-- =============================================================================

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'scholaragent_migrator') THEN
    CREATE ROLE scholaragent_migrator
      LOGIN
      NOSUPERUSER
      BYPASSRLS
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION;
  ELSE
    ALTER ROLE scholaragent_migrator
      LOGIN
      NOSUPERUSER
      BYPASSRLS
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION;
  END IF;
END
$$;

COMMENT ON ROLE scholaragent_migrator IS
  'Schema owner and evaluation/DLS role. LOGIN NOSUPERUSER BYPASSRLS. '
  'Passwords are set by migrations/run.ts from PG_MIGRATOR_PASSWORD.';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'scholaragent_runtime') THEN
    CREATE ROLE scholaragent_runtime
      LOGIN
      NOSUPERUSER
      NOBYPASSRLS
      NOINHERIT
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION;
  ELSE
    ALTER ROLE scholaragent_runtime
      LOGIN
      NOSUPERUSER
      NOBYPASSRLS
      NOINHERIT
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION;
  END IF;
END
$$;

COMMENT ON ROLE scholaragent_runtime IS
  'Application/worker connecting role. LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT. '
  'Passwords are set by migrations/run.ts from PG_RUNTIME_PASSWORD.';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'scholaragent_app') THEN
    CREATE ROLE scholaragent_app
      NOLOGIN
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION;
  ELSE
    ALTER ROLE scholaragent_app
      NOLOGIN
      NOSUPERUSER
      NOBYPASSRLS
      NOCREATEDB
      NOCREATEROLE
      NOREPLICATION;
  END IF;
END
$$;

COMMENT ON ROLE scholaragent_app IS
  'Unprivileged application role. Entered via SET LOCAL ROLE so RLS policies '
  'are always evaluated. Must never hold SUPERUSER, BYPASSRLS, or LOGIN.';

-- SET LOCAL ROLE scholaragent_app requires membership. NOINHERIT on runtime
-- means membership does not automatically confer scholaragent_app's table DML.
GRANT scholaragent_app TO scholaragent_runtime;

-- Later migration files SET ROLE scholaragent_migrator so tables they create
-- are owned by the migrator rather than the bootstrap superuser.
DO $$
BEGIN
  EXECUTE format('GRANT scholaragent_migrator TO %I', current_user);
END
$$;

-- =============================================================================
-- Ownership, schema access, default privileges
-- =============================================================================

ALTER TABLE schema_migrations OWNER TO scholaragent_migrator;

DO $$
BEGIN
  EXECUTE format(
    'GRANT CONNECT ON DATABASE %I TO scholaragent_migrator, scholaragent_runtime',
    current_database()
  );
END
$$;

GRANT USAGE, CREATE ON SCHEMA public TO scholaragent_migrator;
GRANT USAGE ON SCHEMA public TO scholaragent_runtime;
GRANT USAGE ON SCHEMA public TO scholaragent_app;

-- Objects created by the migrator (002–004, and any later file that SET ROLE
-- scholaragent_migrator) inherit these table/sequence grants. 004 then tightens
-- them with explicit GRANT/REVOKE per table. Default privileges attach to the
-- role named in FOR ROLE, not to whoever runs this file.
ALTER DEFAULT PRIVILEGES FOR ROLE scholaragent_migrator IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO scholaragent_app;

ALTER DEFAULT PRIVILEGES FOR ROLE scholaragent_migrator IN SCHEMA public
  GRANT USAGE, SELECT ON SEQUENCES TO scholaragent_app;

-- =============================================================================
-- Self-check — roles only (table FORCE RLS is asserted in 004)
-- =============================================================================

DO $$
DECLARE
  bad text;
BEGIN
  SELECT rolname INTO bad
    FROM pg_roles
   WHERE rolname = 'scholaragent_app'
     AND (rolsuper OR rolbypassrls OR rolcanlogin);

  IF bad IS NOT NULL THEN
    RAISE EXCEPTION
      'scholaragent_app must be NOLOGIN NOSUPERUSER NOBYPASSRLS.';
  END IF;

  SELECT rolname INTO bad
    FROM pg_roles
   WHERE rolname = 'scholaragent_runtime'
     AND (rolsuper OR rolbypassrls OR NOT rolcanlogin OR rolinherit);

  IF bad IS NOT NULL THEN
    RAISE EXCEPTION
      'scholaragent_runtime must be LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT.';
  END IF;

  SELECT rolname INTO bad
    FROM pg_roles
   WHERE rolname = 'scholaragent_migrator'
     AND (rolsuper OR NOT rolbypassrls OR NOT rolcanlogin);

  IF bad IS NOT NULL THEN
    RAISE EXCEPTION
      'scholaragent_migrator must be LOGIN NOSUPERUSER BYPASSRLS.';
  END IF;

  IF NOT pg_has_role('scholaragent_runtime', 'scholaragent_app', 'member') THEN
    RAISE EXCEPTION
      'scholaragent_runtime is not a member of scholaragent_app; SET LOCAL ROLE would fail.';
  END IF;
END
$$;

INSERT INTO schema_migrations (version) VALUES ('001_extensions_and_roles')
  ON CONFLICT (version) DO NOTHING;
