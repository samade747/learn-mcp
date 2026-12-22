-- Row-level security: the database itself filters every query to the
-- current company's rows, as a second guard behind the application code's
-- own org_id filters (book lessons 19.8 and 19.9).
--
-- FORCE makes the policy apply even to the table owner (neondb_owner),
-- which is why db/seed-company.mjs and db/migrate.mjs's demo-data load now
-- set app.tenant_id too — without FORCE, only non-owner roles like
-- app_connector would be checked, leaving a false sense of safety.
--
-- No `TO` clause on the policy, so it covers every role, not just
-- app_connector. current_setting('app.tenant_id', true) returns null when
-- no company is set, and `org_id = null` is never true, so a connection
-- with no tenant configured sees zero rows — failing closed by
-- construction, not by remembering to check.
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON customers
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON categories
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON products
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON orders
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_items
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- RLS does not govern TRUNCATE at all (confirmed in the Postgres docs: "
-- Operations that apply to the whole table ... are not subject to row
-- security"), so it's the only gap closed by revoking the privilege
-- outright instead. (The owner keeps TRUNCATE regardless — ownership
-- grants it implicitly and REVOKE can't remove it — but app_connector was
-- never granted it, so this is a defense-in-depth no-op for app_connector
-- and a reminder for any future role.)
REVOKE TRUNCATE ON customers, categories, products, orders, order_items FROM PUBLIC;
