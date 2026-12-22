-- Row-level security: the database itself filters every query to the
-- current company's rows, as a second guard behind the application code's
-- own org_id filters (book lessons 19.8 and 19.9).
--
-- FORCE makes the policy apply even to the table owner (neondb_owner),
-- which is why db/seed-company.mjs and db/migrate.mjs's demo-data load set
-- app.tenant_id too -- without FORCE, only non-owner roles like
-- app_connector would be checked, leaving a false sense of safety.
--
-- No `TO` clause on the policy, so it covers every role, not just
-- app_connector. current_setting('app.tenant_id', true) returns null when
-- no company is set, and `org_id = null` is never true, so a connection
-- with no tenant configured sees zero rows -- failing closed by
-- construction, not by remembering to check.
ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE suppliers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON suppliers
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON products
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE supplier_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON supplier_products
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE stock_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_movements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON stock_movements
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON purchase_orders
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE purchase_order_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_order_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON purchase_order_lines
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- RLS does not govern TRUNCATE at all (Postgres docs: "Operations that
-- apply to the whole table ... are not subject to row security"), so it's
-- the only gap closed by revoking the privilege outright instead.
REVOKE TRUNCATE ON suppliers, products, supplier_products, stock_movements, purchase_orders, purchase_order_lines FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE, DELETE ON suppliers, products, supplier_products, stock_movements, purchase_orders, purchase_order_lines TO app_connector;
