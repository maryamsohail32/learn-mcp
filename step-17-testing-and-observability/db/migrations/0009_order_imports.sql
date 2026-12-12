-- 0009: Bulk order imports (step 12).
--
-- A bulk import is background work: the bulk_import_orders tool
-- records the import and its rows here, puts batches of row numbers
-- on the order-imports queue, and answers straight away with an
-- import id. The Worker's queue consumer then writes each row as a
-- real order, in the background, with retries. These two tables are
-- the import's memory:
--
-- - imports: one row per import (who started it, how many rows,
--   running, finished or refused, and why if refused).
-- - import_rows: one row per CSV row, with its raw fields, its
--   state (pending, done, failed, refused), the order it created,
--   or the reason it failed. get_import_status reads only these.
--
-- Idempotency lives in the keys: (org_id, import_id, row_number)
-- names one CSV row forever, and orders gains import_id and
-- import_row_number with a unique index, so a queue message
-- delivered twice (at-least-once delivery) can never create the
-- same row's order twice. The consumer also checks the row state
-- first and skips rows already done, failed or refused.
--
-- Both tables get the full business-table treatment: org_id in
-- every key, forced row-level security to the connector role with
-- USING and WITH CHECK on the company set for the transaction, and
-- no TRUNCATE. Additive only: two new tables and two nullable
-- columns on orders that earlier step servers never read, so steps
-- 07 to 11 keep working on these databases while step 12 is graded
-- beside them. Runs on BOTH tenant databases
-- (npm run db:migrate:all). Prerequisite, same as 0005: the
-- connector role stockroom_app must already exist.

CREATE TABLE IF NOT EXISTS imports (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  started_by TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'finished', 'refused')),
  total_rows INTEGER NOT NULL,
  refusal_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE IF NOT EXISTS import_rows (
  org_id TEXT NOT NULL,
  import_id TEXT NOT NULL,
  row_number INTEGER NOT NULL,
  customer TEXT NOT NULL,
  product TEXT NOT NULL,
  quantity TEXT NOT NULL,
  order_date TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'done', 'failed', 'refused')),
  order_id TEXT,
  error TEXT,
  processed_at TIMESTAMPTZ,
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id)
);

ALTER TABLE orders ADD COLUMN IF NOT EXISTS import_id TEXT;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS import_row_number INTEGER;
CREATE UNIQUE INDEX IF NOT EXISTS orders_import_row_unique
  ON orders (org_id, import_id, import_row_number)
  WHERE import_id IS NOT NULL;

ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON imports FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON import_rows FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON imports TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON import_rows TO stockroom_app;
REVOKE TRUNCATE ON imports, import_rows FROM stockroom_app;
REVOKE TRUNCATE ON imports, import_rows FROM PUBLIC;
