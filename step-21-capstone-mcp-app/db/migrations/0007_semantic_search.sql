-- 0007: Search by meaning with pgvector (step 08).
--
-- ADDITIVE ONLY, on purpose: this migration runs on the same two
-- databases the live step 07 server uses (the shared step-07 branch
-- and the enterprise project), so it must not change or drop
-- anything step 07 depends on. It only adds:
-- - the pgvector extension (Neon supports it; CREATE EXTENSION is
--   the whole setup),
-- - policy_documents and policy_passages: each company's sales
--   policy split into one passage per rule, every passage carrying
--   its document and line so an answer can cite exactly where it
--   came from, plus its embedding vector(1024) from bge-m3,
-- - description and description_embedding columns on products, so
--   find_products can search the catalog by meaning. Existing rows
--   get NULLs; the Worker fills them lazily on first use.
--
-- The new tables get exactly the treatment migration 0005 gave the
-- business tables: org_id in every key, row-level security ENABLEd
-- and FORCEd, one policy TO the connector role (stockroom_app)
-- with USING and WITH CHECK on the company set for the current
-- transaction (app.tenant_id, set by forTenant from the verified
-- token). With no company set, no row matches: search fails closed
-- like every other table. The connector role gets SELECT, INSERT,
-- UPDATE, DELETE and never TRUNCATE.
--
-- This migration runs on BOTH tenant databases through
-- npm run db:migrate:all, the same numbered files as always. A
-- company's passages live in its own database, beside its orders:
-- the shared company's in the shared database under RLS, the
-- enterprise company's in its dedicated database.
--
-- PREREQUISITE, same as 0005 and 0006: the connector role
-- stockroom_app must already exist in this database
-- (db/connector-role.sql), because the policies are written TO
-- that role. On Maryam's two live databases it already does.

CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS policy_documents (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, document_id),
  UNIQUE (org_id, title)
);

CREATE TABLE IF NOT EXISTS policy_passages (
  org_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  line INTEGER NOT NULL,
  content TEXT NOT NULL,
  embedding vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  FOREIGN KEY (org_id, document_id)
    REFERENCES policy_documents (org_id, document_id)
    ON DELETE CASCADE
);

ALTER TABLE products ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE products ADD COLUMN IF NOT EXISTS description_embedding vector(1024);

ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_documents FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON policy_passages FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_passages TO stockroom_app;
REVOKE TRUNCATE ON policy_documents FROM stockroom_app;
REVOKE TRUNCATE ON policy_passages FROM stockroom_app;
REVOKE TRUNCATE ON policy_documents FROM PUBLIC;
REVOKE TRUNCATE ON policy_passages FROM PUBLIC;

-- HNSW indexes for nearest-neighbour search by cosine distance.
-- At this size (a handful of passages, 11 products) Postgres would
-- scan the table happily without them; they are here so the shape
-- is right when the tables grow, and NOTES.md says when they start
-- to matter. Creating them on near-empty tables is instant.
CREATE INDEX IF NOT EXISTS policy_passages_embedding_idx
  ON policy_passages USING hnsw (embedding vector_cosine_ops);
CREATE INDEX IF NOT EXISTS products_description_embedding_idx
  ON products USING hnsw (description_embedding vector_cosine_ops);
