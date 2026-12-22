-- Tracks a bulk_import_stock_count run (Extra: background work, NOTES.md)
-- and each of its CSV rows, so get_import_status can report progress
-- without touching the queue, and so the queue consumer can tell a
-- never-seen row from a retried one -- the primary key on
-- stock_import_rows is what makes a retried message idempotent:
-- re-processing row 7 of an import just finds it already "done" or
-- "failed" and skips it, never double-applying the same stock movement.
CREATE TABLE stock_imports (
  org_id text NOT NULL,
  import_id uuid NOT NULL,
  started_by text NOT NULL,
  -- processing: rows are still being consumed. done: every row reached a
  -- final state (done/failed). refused: the user who started it lost
  -- access partway through (AGENTS.md "Authority at run time") and the
  -- remaining rows were never attempted.
  status text NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'done', 'refused')),
  total_rows integer NOT NULL,
  rows_done integer NOT NULL DEFAULT 0,
  rows_failed integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  PRIMARY KEY (org_id, import_id)
);

ALTER TABLE stock_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON stock_imports
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON stock_imports FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON stock_imports TO app_connector;

CREATE TABLE stock_import_rows (
  org_id text NOT NULL,
  import_id uuid NOT NULL,
  row_number integer NOT NULL,
  -- pending: written by bulk_import_stock_count, not yet consumed. done/
  -- failed: the consumer reached a final state. refused: skipped because
  -- the import itself was refused (see stock_imports.status above).
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed', 'refused')),
  sku text,
  counted_qty integer,
  error text,
  PRIMARY KEY (org_id, import_id, row_number)
);

ALTER TABLE stock_import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE stock_import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON stock_import_rows
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON stock_import_rows FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON stock_import_rows TO app_connector;
