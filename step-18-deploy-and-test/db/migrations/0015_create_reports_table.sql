-- Tracks one generate_sales_report Workflow run per row, so get_report_status
-- can answer from Neon without asking the Workflow engine itself, and so the
-- run survives being looked up from a different copy of the Worker than the
-- one that started it (AGENTS.md: stateless servers). report_id is the same
-- id as the Workflow instance, so the Cloudflare dashboard and this table
-- always agree on what a run is called.
CREATE TABLE reports (
  org_id text NOT NULL,
  report_id uuid NOT NULL,
  year integer NOT NULL,
  started_by text NOT NULL,
  -- processing: still reading/summarizing. awaiting_approval: summary saved,
  -- waiting on step.waitForEvent. published: approved and done. refused:
  -- either nobody approved before the timeout, or the authority recheck
  -- right before publishing found the approver or starter no longer
  -- qualified (AGENTS.md "Authority at run time").
  status text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'awaiting_approval', 'published', 'refused')),
  current_step text,
  summary jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (org_id, report_id)
);

ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE ON reports TO app_connector;
