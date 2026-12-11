-- 0006: Company settings (step 07).
--
-- One row per company: its currency, the day its fiscal year
-- starts, and a sales threshold. Book lesson 19.11: per-company
-- settings and rules, stored as data, never as per-company code.
--
-- This table is a business table like the other seven, so it gets
-- exactly the same treatment as migration 0005 gave them:
-- - org_id is the primary key and part of every access.
-- - Row-level security is ENABLEd and FORCEd, with one policy TO
--   the connector role (stockroom_app): rows are visible and
--   writable only when org_id equals the company set for the
--   current transaction (app.tenant_id, set by forTenant from the
--   verified token). With no company set, the setting is NULL and
--   no row matches: the table fails closed like the others.
-- - The connector role gets SELECT, INSERT, UPDATE, DELETE and
--   never TRUNCATE (TRUNCATE ignores row-level security).
--
-- This migration runs on BOTH tenant databases: the shared one and
-- every dedicated enterprise one (npm run db:migrate:all applies
-- the same numbered files to each). A company's settings live in
-- its own database, beside its orders.
--
-- PREREQUISITE, same as 0005: the connector role stockroom_app
-- must already exist in this database (db/connector-role.sql),
-- because the policy is written TO that role.

CREATE TABLE IF NOT EXISTS company_settings (
  org_id TEXT PRIMARY KEY,
  currency TEXT NOT NULL DEFAULT 'PKR',
  fiscal_year_start TEXT NOT NULL DEFAULT '2026-07-01',
  sales_threshold NUMERIC(12,2) NOT NULL DEFAULT 100000,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by TEXT
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON company_settings TO stockroom_app;
REVOKE TRUNCATE ON company_settings FROM stockroom_app;
REVOKE TRUNCATE ON company_settings FROM PUBLIC;
