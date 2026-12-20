-- A least-privilege role for the deployed Worker: can read and write the
-- business tables, but can't change the schema and has no BYPASSRLS, so
-- row-level security (added in 0006) actually applies to it. Created by
-- plain SQL, not the Neon console/API, because a role made there joins
-- neon_superuser and gets BYPASSRLS automatically, which would skip every
-- RLS policy.
--
-- SECURITY.md risk #1: every step through 15 hard-coded this role's real
-- password in this same file and committed it to a public repo. The
-- password below is a placeholder, not a credential — run
-- `ALTER ROLE app_connector WITH PASSWORD '<a freshly generated secret>';`
-- immediately after this migration applies, against every branch that runs
-- it, and keep that value only in .dev.vars / Hyperdrive's own config,
-- never in a committed file.
CREATE ROLE app_connector WITH LOGIN NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD 'changeme-run-ALTER-ROLE-immediately-after-this-migration';

GRANT CONNECT ON DATABASE neondb TO app_connector;
GRANT USAGE ON SCHEMA public TO app_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON customers, categories, products, orders, order_items TO app_connector;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_connector;
