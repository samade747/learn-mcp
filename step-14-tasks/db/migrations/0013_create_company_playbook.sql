-- Per-company playbook data (step 10): plain text an admin writes, rendered
-- into the company-playbook skill as quoted data, never as instructions.
-- Same row-level-security shape as company_settings (0009).
CREATE TABLE company_playbook (
  org_id text PRIMARY KEY,
  sales_targets text NOT NULL DEFAULT '',
  product_terms text NOT NULL DEFAULT '',
  signoff_steps text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON company_playbook
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON company_playbook FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON company_playbook TO app_connector;
