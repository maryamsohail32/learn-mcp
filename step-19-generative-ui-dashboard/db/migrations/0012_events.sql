-- 0012: Sales events (step 15).
--
-- order.created and sales.threshold_reached are recorded here, one
-- row per event, named forever by (org_id, event_id). The unique
-- key is the deduplication rule: delivering the same event twice
-- inserts nothing the second time, so a client or consumer that
-- sees a copy can ignore it. Payloads are small and actionable
-- (order id, total, customer name; month, total, threshold) and
-- never carry full personal data. delivered_at is set by the
-- sales-events queue consumer after it re-checks the tenant
-- envelope and membership; list_recent_events reads these rows as
-- the poll fallback for clients without the Events extension.
--
-- Full business-table treatment: org_id in every key, forced
-- row-level security to stockroom_app with USING and WITH CHECK,
-- no TRUNCATE. Additive only, runs on BOTH tenant databases.
-- Prerequisite: connector role stockroom_app must already exist.

CREATE TABLE IF NOT EXISTS sales_events (
  org_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  event_type TEXT NOT NULL
    CHECK (event_type IN ('order.created', 'sales.threshold_reached')),
  payload JSONB NOT NULL,
  created_by TEXT NOT NULL,
  delivered_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, event_id)
);

CREATE INDEX IF NOT EXISTS sales_events_org_created_idx
  ON sales_events (org_id, created_at DESC);

ALTER TABLE sales_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON sales_events FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON sales_events TO stockroom_app;
REVOKE TRUNCATE ON sales_events FROM stockroom_app;
REVOKE TRUNCATE ON sales_events FROM PUBLIC;
