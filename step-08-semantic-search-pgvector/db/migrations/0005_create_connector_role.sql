-- A least-privilege role for the deployed Worker: can read and write the
-- business tables, but can't change the schema and has no BYPASSRLS, so
-- row-level security (added in 0006) actually applies to it. Created by
-- plain SQL, not the Neon console/API, because a role made there joins
-- neon_superuser and gets BYPASSRLS automatically, which would skip every
-- RLS policy.
CREATE ROLE app_connector WITH LOGIN NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD 'CdktrlJvwCHrCKA3dXhFNJF519eJC';

GRANT CONNECT ON DATABASE neondb TO app_connector;
GRANT USAGE ON SCHEMA public TO app_connector;
GRANT SELECT, INSERT, UPDATE, DELETE ON customers, categories, products, orders, order_items TO app_connector;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_connector;
