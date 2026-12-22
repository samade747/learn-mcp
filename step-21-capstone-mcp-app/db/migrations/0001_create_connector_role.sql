-- A least-privilege role for the deployed Worker: can read and write the
-- business tables, but can't change the schema and has no BYPASSRLS, so
-- row-level security (added in 0003) actually applies to it. Created by
-- plain SQL, not the Neon console/API, because a role made there joins
-- neon_superuser and gets BYPASSRLS automatically, which would skip every
-- RLS policy.
--
-- This capstone's own app_connector role was created directly through the
-- Neon API with a freshly generated password instead of by this file
-- (SECURITY.md risk #1, carried over from step 5: never a hard-coded
-- credential in a committed migration). The DO block below is therefore a
-- no-op against this step's actual branches -- it exists so a learner who
-- deploys this schema onto a fresh database from scratch (no role created
-- by hand first) still ends up with one, before 0003's policies reference
-- it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_connector') THEN
    CREATE ROLE app_connector WITH LOGIN NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD 'changeme-run-ALTER-ROLE-immediately-after-this-migration';
  END IF;
END
$$;

GRANT CONNECT ON DATABASE neondb TO app_connector;
GRANT USAGE ON SCHEMA public TO app_connector;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_connector;
