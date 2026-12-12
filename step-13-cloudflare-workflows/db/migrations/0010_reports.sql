-- 0010: Sales reports (step 13).
--
-- A year-end sales report is a durable job: the start_sales_report
-- tool records the run here, starts the generate-sales-report
-- Workflow with the tenant envelope as its params, and answers
-- straight away with the run id. The Workflow then reads a year of
-- orders in pages, computes totals by month, product and customer,
-- saves the finished summary into this table, and waits for an
-- admin's approval before a final publish step marks it published.
-- This table is the report's memory that the tools read:
-- get_report_status reads only this row (plus the Workflow
-- instance status when the binding answers), and approve_report
-- checks this row belongs to the caller's company before it sends
-- the approval event.
--
-- Idempotency lives in the key: (org_id, report_id) names one run
-- forever, and run_id is the same id the Workflow instance carries,
-- unique per company, so a retried save step upserts the same row
-- instead of creating a second report, and a retried publish step
-- finds the row already published and changes nothing.
--
-- The table gets the full business-table treatment: org_id in
-- every key, forced row-level security to the connector role with
-- USING and WITH CHECK on the company set for the transaction, and
-- no TRUNCATE. Additive only: one new table that earlier step
-- servers never read, so steps 07 to 12 keep working on these
-- databases while step 13 is graded beside them. Runs on BOTH
-- tenant databases (npm run db:migrate:all). Prerequisite, same as
-- 0005 and 0009: the connector role stockroom_app must already
-- exist.

CREATE TABLE IF NOT EXISTS reports (
  org_id TEXT NOT NULL,
  report_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  started_by TEXT NOT NULL,
  year INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running', 'waiting_approval', 'published', 'refused', 'failed')),
  current_step TEXT NOT NULL DEFAULT 'queued',
  summary JSONB,
  error TEXT,
  refusal_reason TEXT,
  approved_by TEXT,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id),
  UNIQUE (org_id, run_id)
);

ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reports FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON reports TO stockroom_app;
REVOKE TRUNCATE ON reports FROM stockroom_app;
REVOKE TRUNCATE ON reports FROM PUBLIC;
