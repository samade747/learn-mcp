-- Maps a company to its isolation tier and which Hyperdrive binding its
-- queries should go through. Lives only in the shared database: a
-- dedicated tenant's own database never needs to know its own tier, since
-- its mere existence as a separate database already is the isolation.
-- Absence of a row means "shared tier, default binding" — a brand-new
-- company is shared by default without anyone having to insert a row for
-- it first.
CREATE TABLE tenants (
  org_id text PRIMARY KEY,
  tier text NOT NULL DEFAULT 'shared' CHECK (tier IN ('shared', 'enterprise')),
  database_binding text NOT NULL DEFAULT 'HYPERDRIVE',
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON tenants
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON tenants FROM PUBLIC;

-- The deployed server only ever reads this table to decide routing; it
-- never writes its own tier. Provisioning a dedicated tenant is an admin
-- operation run with the owner role, never a tool.
GRANT SELECT ON tenants TO app_connector;
