-- 0013: Audit log (step 16).
--
-- Who called which security-sensitive tool, when, and the result:
-- allowed, refused, confirmed, or confirmation_requested. Detail is
-- short and redacted before insert (src/security.ts): never secrets,
-- never full personal data. Admins read their own company's log
-- through list_audit_log.
--
-- Full business-table treatment: org_id in every key, forced
-- row-level security to stockroom_app with USING and WITH CHECK,
-- no TRUNCATE. Additive only, runs on BOTH tenant databases.
-- Prerequisite: connector role stockroom_app must already exist.

CREATE TABLE IF NOT EXISTS audit_log (
  id BIGINT GENERATED ALWAYS AS IDENTITY,
  org_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  tool TEXT NOT NULL,
  result TEXT NOT NULL
    CHECK (result IN ('allowed', 'refused', 'confirmed', 'confirmation_requested')),
  detail TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, id)
);

CREATE INDEX IF NOT EXISTS audit_log_org_created_idx
  ON audit_log (org_id, created_at DESC);

ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON audit_log TO stockroom_app;
REVOKE TRUNCATE ON audit_log FROM stockroom_app;
REVOKE TRUNCATE ON audit_log FROM PUBLIC;
