-- 0005: Row-level security (RLS) on every business table.
--
-- Book lessons 19.8 and 19.9: the database itself must keep each
-- company's rows apart, so that one missing WHERE clause in the code
-- can never leak another company's orders. Every business table gets
-- the same treatment:
--   ALTER TABLE ... ENABLE ROW LEVEL SECURITY;
--   ALTER TABLE ... FORCE ROW LEVEL SECURITY;
--   CREATE POLICY tenant_isolation ... FOR ALL TO stockroom_app
--     USING (org_id = current_setting('app.tenant_id', true))
--     WITH CHECK (org_id = current_setting('app.tenant_id', true));
--
-- ENABLE turns the policies on. FORCE makes them apply even to the
-- table's owner, so no role you connect as can skip them by accident.
-- USING decides which rows a query may see, update or delete.
-- WITH CHECK decides which rows it may write. Both read the same
-- setting, app.tenant_id, which forTenant (src/tenant.ts) sets inside
-- each tool call's transaction from the verified token.
--
-- Failing closed: current_setting('app.tenant_id', true) returns NULL
-- when no company is set, and org_id = NULL is never true, so a query
-- with no company set sees no rows at all. There is no "default"
-- company to fall back to.
--
-- PREREQUISITE: the connector role stockroom_app must exist before
-- this migration runs. Create it first by running
-- db/connector-role.sql in the Neon SQL Editor (see the Steps file).
-- The role's password is never
-- in this file: it lives in the Hyperdrive connection string only.
-- This migration runs as the owner role (neondb_owner), which is the
-- only role that may change the schema.
--
-- Least privilege, in the same file:
-- - The connector role gets SELECT, INSERT, UPDATE, DELETE on the
--   business tables, and nothing else. No CREATE, no ALTER, no DROP,
--   no TRUNCATE: TRUNCATE ignores row-level security entirely, so it
--   is never granted to the connector role, and the owner role's
--   connection string never reaches the Worker (it is only used by
--   the migration and seed scripts on your own PC).
-- - ALTER ROLE ... NOBYPASSRLS states the same explicitly: the
--   connector role can never skip the policies.
-- - Future tables the owner creates later get the same grants
--   automatically (ALTER DEFAULT PRIVILEGES), so a new table cannot
--   silently escape the pattern.
--
-- What this file does NOT create: no SECURITY DEFINER functions, no
-- views, no materialized views. There is nothing for the connector
-- role to reach around the policies through. The data matrix script
-- (scripts/matrix-test.ts) checks this from the catalog on every run.
--
-- One note about the seed script: its cross-company copy (demo
-- company into your company) still works after this migration,
-- because it connects as the OWNER role and these policies are
-- written TO stockroom_app only; they bind the connector role, not
-- the owner. The same copy attempted as the connector role would
-- be refused, which is exactly the protection the Worker lives
-- under. (Verified in local testing: as the owner, the seed copied
-- all 466 demo rows into a fresh company with this migration
-- already applied.)

-- ---- customers ----
ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON customers FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- ---- categories ----
ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON categories FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- ---- products ----
ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON products FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- ---- orders ----
ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON orders FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- ---- order_items ----
ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON order_items FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- ---- staging.flat_sales ----
ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.flat_sales FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- ---- staging.sales_1nf ----
ALTER TABLE staging.sales_1nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.sales_1nf FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON staging.sales_1nf FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- ---- Least privilege for the connector role ----
GRANT SELECT, INSERT, UPDATE, DELETE ON customers TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON categories TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON products TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON orders TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON order_items TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON staging.flat_sales TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON staging.sales_1nf TO stockroom_app;

-- TRUNCATE is never granted: it ignores row-level security, so no
-- role the Worker uses may ever hold it. (REVOKE of a privilege that
-- was never granted is harmless; it documents the intent.)
REVOKE TRUNCATE ON customers, categories, products, orders, order_items FROM stockroom_app;
REVOKE TRUNCATE ON staging.flat_sales, staging.sales_1nf FROM stockroom_app;
REVOKE TRUNCATE ON customers, categories, products, orders, order_items FROM PUBLIC;
REVOKE TRUNCATE ON staging.flat_sales, staging.sales_1nf FROM PUBLIC;

-- The connector role may not create tables or change the schema.
REVOKE CREATE ON SCHEMA public FROM stockroom_app;
REVOKE CREATE ON SCHEMA staging FROM stockroom_app;

-- The connector role can never skip the policies.
ALTER ROLE stockroom_app NOBYPASSRLS;

-- Future tables the owner creates get the same grants automatically.
ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA public
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO stockroom_app;
ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner IN SCHEMA staging
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO stockroom_app;
