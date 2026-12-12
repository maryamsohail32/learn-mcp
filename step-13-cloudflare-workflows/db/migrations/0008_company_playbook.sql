-- 0008: Company playbook fields (step 10).
--
-- The per-company company-playbook skill is built from the
-- company's own settings: its sales targets, product terms and
-- sign-off steps. They are three short text fields on the existing
-- company_settings row (migration 0006), beside currency, fiscal
-- year start and sales threshold, so they inherit exactly the same
-- treatment: org_id primary key, forced row-level security to the
-- connector role, and the tenant router deciding which database
-- holds the row. No new table, no new policy, no new grant: the
-- connector role already holds SELECT, INSERT, UPDATE, DELETE on
-- company_settings.
--
-- The fields are DATA, never instructions. An admin writes them
-- through update_company_playbook (admin only, 500 characters
-- each), and the skill renders them as quoted data under a clear
-- heading. The CHECK constraints below repeat the length limit in
-- the database, so even a direct SQL write cannot store an
-- oversized field.
--
-- This migration is additive only: three new columns with empty
-- defaults. The step 07, 08 and 09 servers never read them, so
-- they keep working on these databases while step 10 is graded
-- beside them. That is why step 10 reuses the same two Neon
-- databases instead of branching: nothing here can break an
-- earlier step, and the runner records 0008 once per database.
--
-- Runs on BOTH tenant databases (npm run db:migrate:all), like
-- every migration before it.

ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS sales_targets TEXT NOT NULL DEFAULT '';
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS product_terms TEXT NOT NULL DEFAULT '';
ALTER TABLE company_settings ADD COLUMN IF NOT EXISTS sign_off_steps TEXT NOT NULL DEFAULT '';

ALTER TABLE company_settings ADD CONSTRAINT company_settings_playbook_lengths CHECK (
  char_length(sales_targets) <= 500
  AND char_length(product_terms) <= 500
  AND char_length(sign_off_steps) <= 500
);
