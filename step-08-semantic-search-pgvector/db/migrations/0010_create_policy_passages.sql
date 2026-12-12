-- Search by meaning (step 8): sales policy passages and product
-- descriptions, embedded with bge-m3 (1,024 dimensions) and searched by
-- cosine distance. Same forced-RLS pattern as every other business table
-- (0007_row_level_security.sql, 0009_create_company_settings.sql): the
-- company is part of every key, and a query with no org_id filter of its
-- own is still scoped by Postgres itself, not by the tool code.
CREATE EXTENSION IF NOT EXISTS vector;

-- One row per document version, so add_policy_document (prompt 6) can
-- replace a document's passages atomically: bump the version, don't
-- delete-then-insert the document identity itself.
CREATE TABLE policy_documents (
  org_id text NOT NULL,
  document_id text NOT NULL,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id)
);

ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON policy_documents
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON policy_documents FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents TO app_connector;

-- One row per passage (one numbered rule). The line number is what a
-- citation points at, so a person can open the document and check it.
CREATE TABLE policy_passages (
  org_id text NOT NULL,
  document_id text NOT NULL,
  line integer NOT NULL,
  content text NOT NULL,
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON policy_passages
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON policy_passages FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_passages TO app_connector;

-- find_products searches products by meaning the same way. products
-- already carries org_id and is already RLS-protected (0007); this just
-- adds the columns the search needs.
ALTER TABLE products ADD COLUMN description text;
ALTER TABLE products ADD COLUMN description_embedding vector(1024);
