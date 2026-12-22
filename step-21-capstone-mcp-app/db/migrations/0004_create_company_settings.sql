-- Per-company settings, cached in SETTINGS_KV the same "cache the read,
-- invalidate on the write" shape the sales assistant's own
-- get_company_settings/update_company_settings tools already use.
CREATE TABLE company_settings (
  org_id text PRIMARY KEY,
  currency text NOT NULL DEFAULT 'USD',
  low_stock_alert_pct numeric NOT NULL DEFAULT 20 CHECK (low_stock_alert_pct >= 0),
  approval_required_above_cents integer NOT NULL DEFAULT 0 CHECK (approval_required_above_cents >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON company_settings
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON company_settings FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON company_settings TO app_connector;
