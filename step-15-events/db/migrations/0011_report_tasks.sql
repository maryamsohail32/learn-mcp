-- 0011: Report tasks (step 14).
--
-- The step 13 reports table becomes the task store behind the MCP
-- Tasks extension: the task handle is the run id, tasks/get reads
-- this row for the caller's company only, and two new states join
-- the lifecycle. waiting_confirmation is input_required for a
-- report covering more than one year, answered through
-- tasks/update by the starter only. cancelled is the terminal
-- state for tasks/cancel, a declined confirmation, a confirmation
-- timeout, or a starter removed while the task waited.
-- Additive only: one new column and a wider status check that
-- earlier step servers never write, so steps 07 to 13 keep
-- working on these databases. Runs on BOTH tenant databases
-- (npm run db:migrate:all).

ALTER TABLE reports ADD COLUMN IF NOT EXISTS years INTEGER NOT NULL DEFAULT 1;

ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_status_check;
ALTER TABLE reports ADD CONSTRAINT reports_status_check
  CHECK (status IN ('running', 'waiting_confirmation', 'waiting_approval',
                    'published', 'refused', 'failed', 'cancelled'));
