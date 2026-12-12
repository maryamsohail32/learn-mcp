-- Connector role setup: stockroom_app, the least-privilege role the
-- Worker connects as (through Hyperdrive in production, and through
-- CONNECTOR_DATABASE_URL for the data matrix script).
--
-- Run this ONCE per Neon branch, as the owner role (neondb_owner),
-- in the Neon SQL Editor, AFTER migrations 0001 to 0004 have run and
-- BEFORE migration 0005. Order on the step-06 branch:
--   1. Create the branch (it carries the step-05 data and tables).
--   2. Run this file in the SQL Editor.
--   3. Run: npm run db:migrate   (applies 0005, which needs the role
--      to exist, because its policies are written TO stockroom_app).
--
-- BEFORE YOU RUN IT: replace CHANGE_ME below with a long random
-- password (for example: openssl rand -hex 24). That password goes in
-- exactly two places: this file when you run it (never commit the
-- filled-in version), and the Hyperdrive connection string. It is
-- never in git and never in the Worker code.
--
-- What the role may do: read and write business ROWS in the seven
-- business tables. Nothing else. No CREATE, no ALTER, no DROP: it
-- cannot change the schema. NOBYPASSRLS means it can never skip the
-- row-level security policies. TRUNCATE is revoked explicitly:
-- TRUNCATE ignores row-level security completely, so the connector
-- role must never hold it (book lesson 19.10).
--
-- The owner role (neondb_owner) keeps migrations and seeding. Its
-- connection string never reaches the Worker.
--
-- This file is safe to run twice: the CREATE is guarded, and the
-- grants and revokes simply land again.

-- Create the role if it does not exist yet, then set its password
-- and its NOBYPASSRLS flag either way.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app LOGIN PASSWORD 'CHANGE_ME' NOBYPASSRLS;
  END IF;
END
$$;
ALTER ROLE stockroom_app WITH LOGIN PASSWORD 'CHANGE_ME' NOBYPASSRLS;

-- The role needs to see the two schemas before it can use any table
-- in them. USAGE is not CREATE: it cannot make tables of its own.
GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT USAGE ON SCHEMA staging TO stockroom_app;
REVOKE CREATE ON SCHEMA public FROM stockroom_app;
REVOKE CREATE ON SCHEMA staging FROM stockroom_app;

-- Read and write rows in the seven business tables. (Migration 0005
-- grants the same set again when it installs the policies; granting
-- twice is harmless.)
GRANT SELECT, INSERT, UPDATE, DELETE ON customers TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON categories TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON products TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON orders TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON order_items TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON staging.flat_sales TO stockroom_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON staging.sales_1nf TO stockroom_app;

-- TRUNCATE ignores row-level security, so it is revoked explicitly,
-- for the connector role and for PUBLIC.
REVOKE TRUNCATE ON customers, categories, products, orders, order_items FROM stockroom_app;
REVOKE TRUNCATE ON staging.flat_sales, staging.sales_1nf FROM stockroom_app;
REVOKE TRUNCATE ON customers, categories, products, orders, order_items FROM PUBLIC;
REVOKE TRUNCATE ON staging.flat_sales, staging.sales_1nf FROM PUBLIC;

-- Nothing here creates a function, a view or a materialized view, and
-- nothing is SECURITY DEFINER: there is no side door around the
-- policies for this role to walk through.
