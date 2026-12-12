// Durable sales reports with Cloudflare Workflows (step 13).
//
// Some jobs take minutes, run in several stages, wait for a person,
// or must survive a crash. A year-end sales report is exactly that:
// it reads a year of orders, computes the summaries, and then waits
// for a manager's approval before it is published. A tool call that
// tried to do all of that inside one request could be cut off, and
// anything kept in the Worker's memory would be lost, because a
// different copy of the Worker may answer the next call.
//
// So the tools here only do the fast parts. start_sales_report
// records the run in Neon (migration 0010), starts the
// generate-sales-report Workflow bound in this same Worker, and
// answers straight away with the run id. The Workflow runs the job
// as named durable steps (src/report-workflow.ts is the thin
// Cloudflare class; runGenerateSalesReport below is the logic, so
// the local suite can drive the exact same code with a fake step
// runner). get_report_status reads the report row for the signed-in
// company only. approve_report, admin only, sends the approval
// event the Workflow is waiting for with step.waitForEvent.
//
// The rules that keep a durable job safe in a multi-tenant server:
//
// - The Workflow params carry the step 07 tenant envelope
//   { orgId, userId, requestId }, built from the verified context,
//   never from tool input. No tool accepts an org_id or a user_id.
//   Every step's queries run through the tenant router, so
//   row-level security applies exactly as it does to a tool call,
//   and the report row is named by (org_id, report_id).
// - Authority is re-checked at run time, not captured at start
//   time. The first step re-reads the starter's membership; the
//   final publish step re-reads BOTH people right before
//   publishing: the approver must still be an admin of the company
//   and the starter must still be a member. If either has lost the
//   right since the approval was sent, the run ends refused with a
//   clear reason and nothing is published. The approval event
//   carries the approver's user id from the verified context of
//   approve_report, never from a tool argument, so a model cannot
//   approve as somebody else.
// - Every step is safe to retry (idempotent). Reads are keyset
//   pages over a fixed year, so a retried page returns the same
//   rows. The save step upserts the one report row and refuses to
//   overwrite a published, refused or failed row. The publish step
//   first checks whether the row is already published and then
//   changes nothing, so a retry after a successful publish cannot
//   unpublish or double-publish. Status updates never overwrite a
//   terminal state.
// - Waiting is cheap and bounded. While the Workflow waits for
//   approval it uses no CPU. The wait has a 7 day timeout: if no
//   admin approves in that time, the run ends refused with the
//   reason recorded, instead of waiting forever.

import { num } from "./db";
import { createTenantDataLayer, type TenantDataLayer, type TenantPools } from "./router";
import { makeEnvelope, type TenantEnvelope } from "./tenant";
import {
  requireAdmin,
  type MembershipStore,
  type TenantContext,
} from "./tenant-context";

export const REPORT_WORKFLOW_NAME = "generate-sales-report";
export const REPORT_APPROVAL_EVENT = "report-approved";
export const REPORT_CONFIRM_EVENT = "report-confirmed";
export const REPORT_APPROVAL_TIMEOUT = "7 days";
export const REPORT_PAGE_LINES = 200;

export class ReportValidationError extends Error {}

// ---- Shapes ----

export interface ReportParams {
  envelope: TenantEnvelope;
  reportId: string;
  runId: string;
  year: number;
  // Step 14: a report covering more than one year pauses in
  // input_required for the starter to confirm its size first.
  years?: number;
  confirmRequired?: boolean;
}

export interface ReportConfirmation {
  userId: string;
  orgId: string;
  confirm: boolean;
}

export interface ReportApproval {
  approverId: string;
  orgId: string;
}

export interface ReportLine {
  order_id: string;
  order_date: string;
  month: string;
  customer: string;
  product: string;
  quantity: number;
  revenue: number;
}

export interface ReportBucket {
  key: string;
  orders: number;
  quantity: number;
  revenue: number;
}

export interface ReportSummary {
  year: number;
  orders: number;
  lines: number;
  quantity: number;
  total_revenue: number;
  by_month: ReportBucket[];
  by_product: ReportBucket[];
  by_customer: ReportBucket[];
}

export type ReportStatusName =
  | "running"
  | "waiting_confirmation"
  | "waiting_approval"
  | "published"
  | "refused"
  | "failed"
  | "cancelled";

export interface StartedReport {
  run_id: string;
  report_id: string;
  company: string;
  year: number;
  years: number;
  status: string;
  current_step: string;
}

export interface ReportStatus {
  run_id: string;
  report_id: string;
  company: string;
  year: number;
  years: number;
  status: string;
  current_step: string;
  workflow_status: string | null;
  finished: boolean;
  error: string | null;
  refusal_reason: string | null;
  approved_by: string | null;
  summary: ReportSummary | null;
}

export interface ApprovedReport {
  run_id: string;
  report_id: string;
  company: string;
  status: string;
  approval_sent: boolean;
  already_published: boolean;
}

// ---- The Workflow binding seam ----
//
// The tools need three things from Cloudflare: create an instance,
// get an instance to send it the approval event, and read an
// instance status. That small shape is the seam, so the same
// service runs against the real GENERATE_SALES_REPORT binding in
// production and an in-memory fake in the local suite. The params
// are plain JSON: the tenant envelope, the report id and the year.

export interface ReportWorkflowInstance {
  id: string;
  status(): Promise<{
    status: string;
    error?: { name?: string; message: string };
    output?: unknown;
  }>;
  sendEvent(event: { type: string; payload: unknown }): Promise<void>;
  terminate?(): Promise<void>;
}

export interface ReportWorkflowBinding {
  create(options: { id: string; params: ReportParams }): Promise<{ id: string }>;
  get(id: string): Promise<ReportWorkflowInstance>;
}

/** Used when the GENERATE_SALES_REPORT binding is missing: refuse loudly. */
export function missingReportWorkflow(): ReportWorkflowBinding {
  const refuse = async (): Promise<never> => {
    throw new ReportValidationError(
      "The generate-sales-report Workflow is not bound to this Worker, so no report was started. " +
        "Check the workflows section of wrangler.jsonc (binding GENERATE_SALES_REPORT, " +
        "class GenerateSalesReportWorkflow), deploy again, and retry. Nothing was written."
    );
  };
  return { create: refuse, get: refuse };
}

// ---- Pure computation ----
//
// Money is summed in whole cents, line by line, so the totals never
// drift on floating point. Revenue per line is quantity times the
// unit price at the time of sale, the same line total the sales
// tools report.

function cents(value: number): number {
  return Math.round(value * 100);
}

function bucketize(
  lines: ReportLine[],
  keyOf: (line: ReportLine) => string
): ReportBucket[] {
  const buckets = new Map<
    string,
    { orders: Set<string>; quantity: number; revenueCents: number }
  >();
  for (const line of lines) {
    const key = keyOf(line);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { orders: new Set(), quantity: 0, revenueCents: 0 };
      buckets.set(key, bucket);
    }
    bucket.orders.add(line.order_id);
    bucket.quantity += line.quantity;
    bucket.revenueCents += cents(line.revenue);
  }
  return [...buckets.entries()]
    .map(([key, bucket]) => ({
      key,
      orders: bucket.orders.size,
      quantity: bucket.quantity,
      revenue: bucket.revenueCents / 100,
    }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

export function computeReportSummary(year: number, lines: ReportLine[]): ReportSummary {
  const orders = new Set(lines.map((line) => line.order_id));
  return {
    year,
    orders: orders.size,
    lines: lines.length,
    quantity: lines.reduce((sum, line) => sum + line.quantity, 0),
    total_revenue: lines.reduce((sum, line) => sum + cents(line.revenue), 0) / 100,
    by_month: bucketize(lines, (line) => line.month),
    by_product: bucketize(lines, (line) => line.product),
    by_customer: bucketize(lines, (line) => line.customer),
  };
}

export function validateReportYear(year: number | undefined, now = new Date()): number {
  const value = year ?? now.getFullYear();
  if (!Number.isInteger(value) || value < 2000 || value > now.getFullYear()) {
    throw new ReportValidationError(
      `Year ${String(year)} is not a year with sales to report. Give a whole year from 2000 to ${now.getFullYear()}, ` +
        "for example 2026, or leave it out for the current year. Nothing was started."
    );
  }
  return value;
}

function notFound(runId: string): ReportValidationError {
  // Identical answer whether the run does not exist or belongs to
  // another company: the difference would leak.
  return new ReportValidationError(
    `Report run "${runId}" was not found in your company. Check the run id from start_sales_report and try again.`
  );
}

interface ReportRow {
  report_id: string;
  run_id: string;
  started_by: string;
  year: number;
  years?: number;
  status: string;
  current_step: string;
  summary: ReportSummary | null;
  error: string | null;
  refusal_reason: string | null;
  approved_by: string | null;
}

function toRow(row: Record<string, unknown>): ReportRow {
  return {
    report_id: String(row.report_id),
    run_id: String(row.run_id),
    started_by: String(row.started_by),
    year: num(row.year),
    years: row.years === undefined || row.years === null ? 1 : num(row.years),
    status: String(row.status),
    current_step: String(row.current_step),
    summary:
      row.summary && typeof row.summary === "object"
        ? (row.summary as ReportSummary)
        : row.summary
          ? (JSON.parse(String(row.summary)) as ReportSummary)
          : null,
    error: row.error ? String(row.error) : null,
    refusal_reason: row.refusal_reason ? String(row.refusal_reason) : null,
    approved_by: row.approved_by ? String(row.approved_by) : null,
  };
}

async function readReport(
  data: TenantDataLayer,
  orgId: string,
  runId: string
): Promise<ReportRow | null> {
  const rows = await data.run((tx) =>
    tx.query(
      `SELECT report_id, run_id, started_by, year, years, status, current_step,
              summary, error, refusal_reason, approved_by
       FROM reports WHERE org_id = $1 AND run_id = $2`,
      [orgId, runId]
    )
  );
  return rows.length === 0 ? null : toRow(rows[0]);
}

const TERMINAL = ["published", "refused", "failed", "cancelled"];

// Move the visible current step forward, but never overwrite a
// terminal state: a late or retried step must not resurrect a
// published, refused or failed report.
async function setStep(
  data: TenantDataLayer,
  orgId: string,
  reportId: string,
  step: string,
  status?: ReportStatusName
): Promise<void> {
  await data.run((tx) =>
    tx.query(
      `UPDATE reports
       SET current_step = $3, status = COALESCE($4, status), updated_at = now()
       WHERE org_id = $1 AND report_id = $2
         AND status NOT IN ('published', 'refused', 'failed', 'cancelled')`,
      [orgId, reportId, step, status ?? null]
    )
  );
}

// ---- The service the tools call ----

export interface ReportService {
  startReport(ctx: TenantContext, year?: number, years?: number): Promise<StartedReport>;
  getReportStatus(ctx: TenantContext, runId: string): Promise<ReportStatus>;
  approveReport(ctx: TenantContext, runId: string): Promise<ApprovedReport>;
  confirmReport(ctx: TenantContext, runId: string, confirm: boolean): Promise<StartedReport>;
  cancelReport(ctx: TenantContext, runId: string): Promise<ReportStatus>;
}

export function createReportService(deps: {
  data: TenantDataLayer;
  workflow: ReportWorkflowBinding;
}): ReportService {
  const { data, workflow } = deps;
  return {
    async startReport(ctx, yearInput, yearsInput) {
      const year = validateReportYear(yearInput);
      const years = yearsInput ?? 1;
      if (!Number.isInteger(years) || years < 1 || years > 5 || year - years + 1 < 2000) {
        throw new ReportValidationError(
          "Years must be a whole number from 1 to 5, and the report cannot start before 2000. Nothing was started."
        );
      }
      const confirmRequired = years > 1;
      const runId = `rep-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const reportId = runId;
      // Record first, start second: the Workflow may run the
      // moment it is created, and its first step must find its row.
      await data.run((tx) =>
        tx.query(
          `INSERT INTO reports (org_id, report_id, run_id, started_by, year, years, status, current_step)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [ctx.orgId, reportId, runId, ctx.userId, year, years,
           confirmRequired ? "waiting_confirmation" : "running",
           confirmRequired ? "waiting for confirmation" : "queued"]
        )
      );
      try {
        await workflow.create({
          id: runId,
          params: { envelope: makeEnvelope(ctx), reportId, runId, year, years, confirmRequired },
        });
      } catch (error) {
        // The run is recorded but no Workflow is running it. Mark
        // it refused with the reason instead of leaving it running
        // forever, then say so plainly.
        const reason = error instanceof Error ? error.message : String(error);
        await data
          .run((tx) =>
            tx.query(
              `UPDATE reports SET status = 'refused', current_step = 'refused',
                      refusal_reason = $3, updated_at = now()
               WHERE org_id = $1 AND report_id = $2 AND status = 'running'`,
              [ctx.orgId, reportId, `Could not start the Workflow: ${reason}`]
            )
          )
          .catch(() => undefined);
        if (error instanceof ReportValidationError) throw error;
        throw new ReportValidationError(
          `Report run ${runId} was recorded but the Workflow could not be started: ${reason}. ` +
            "It is marked refused. Check the workflows binding in wrangler.jsonc and start the report again."
        );
      }
      return {
        run_id: runId,
        report_id: reportId,
        company: ctx.orgId,
        year,
        years,
        status: confirmRequired ? "waiting_confirmation" : "running",
        current_step: confirmRequired ? "waiting for confirmation" : "queued",
      };
    },

    async getReportStatus(ctx, runId) {
      const row = await readReport(data, ctx.orgId, runId);
      if (!row) throw notFound(runId);
      // The company check above comes first, so another company's
      // run id never even probes the Workflow instance. The
      // instance status is extra detail; the report row is the
      // record the tools trust if the binding cannot answer.
      let workflowStatus: string | null = null;
      let workflowError: string | null = null;
      try {
        const instance = await workflow.get(runId);
        const status = await instance.status();
        workflowStatus = status.status;
        workflowError = status.error?.message ?? null;
      } catch {
        workflowStatus = null;
      }
      return {
        run_id: row.run_id,
        report_id: row.report_id,
        company: ctx.orgId,
        year: row.year,
        years: row.years ?? 1,
        status: row.status,
        current_step: row.current_step,
        workflow_status: workflowStatus,
        finished: TERMINAL.includes(row.status),
        error: row.error ?? workflowError,
        refusal_reason: row.refusal_reason,
        approved_by: row.approved_by,
        summary: row.summary,
      };
    },

    async approveReport(ctx, runId) {
      // Admin only, checked here as well as in the tool handler, so
      // no future caller can forget the gate. A member gets a plain
      // 403-style refusal, not a silent no-op.
      requireAdmin(ctx, "approve sales reports");
      const row = await readReport(data, ctx.orgId, runId);
      if (!row) throw notFound(runId);
      if (row.status === "published") {
        return {
          run_id: row.run_id,
          report_id: row.report_id,
          company: ctx.orgId,
          status: row.status,
          approval_sent: false,
          already_published: true,
        };
      }
      if (row.status === "refused" || row.status === "failed") {
        throw new ReportValidationError(
          `Report run ${runId} already ended as ${row.status}` +
            `${row.refusal_reason ? `: ${row.refusal_reason}` : row.error ? `: ${row.error}` : ""}. ` +
            "Start a new report with start_sales_report instead of approving this one."
        );
      }
      // Running or waiting_approval: send the event. If the
      // Workflow has not reached its wait yet, Cloudflare buffers
      // the event and delivers it when the wait step runs. The
      // payload names the approver from the verified context; the
      // publish step re-checks that person is still an admin right
      // before publishing, so this approval is not a blank cheque.
      let instance: ReportWorkflowInstance;
      try {
        instance = await workflow.get(runId);
      } catch (error) {
        throw new ReportValidationError(
          `Report run ${runId} exists in your company, but its Workflow instance could not be found: ` +
            `${error instanceof Error ? error.message : String(error)}. ` +
            "Check get_report_status, and start a new report if the run is stuck."
        );
      }
      await instance.sendEvent({
        type: REPORT_APPROVAL_EVENT,
        payload: { approverId: ctx.userId, orgId: ctx.orgId } satisfies ReportApproval,
      });
      return {
        run_id: row.run_id,
        report_id: row.report_id,
        company: ctx.orgId,
        status: row.status,
        approval_sent: true,
        already_published: false,
      };
    },

    async confirmReport(ctx, runId, confirm) {
      const row = await readReport(data, ctx.orgId, runId);
      if (!row) throw notFound(runId);
      if (row.started_by !== ctx.userId) {
        throw new ReportValidationError(
          "Only the person who started this report can confirm its size. Nothing was changed."
        );
      }
      if (row.status !== "waiting_confirmation") {
        throw new ReportValidationError(
          `Report run ${runId} is ${row.status}, not waiting for confirmation. Nothing was changed.`
        );
      }
      const instance = await workflow.get(runId);
      await instance.sendEvent({
        type: REPORT_CONFIRM_EVENT,
        payload: { userId: ctx.userId, orgId: ctx.orgId, confirm } satisfies ReportConfirmation,
      });
      return {
        run_id: row.run_id, report_id: row.report_id, company: ctx.orgId,
        year: row.year, years: row.years ?? 1,
        status: row.status, current_step: row.current_step,
      };
    },

    async cancelReport(ctx, runId) {
      const row = await readReport(data, ctx.orgId, runId);
      if (!row) throw notFound(runId);
      if (!TERMINAL.includes(row.status)) {
        try {
          const instance = await workflow.get(runId);
          await instance.terminate?.();
        } catch { /* row state below is the record */ }
        await data.run((tx) =>
          tx.query(
            `UPDATE reports SET status = 'cancelled', current_step = 'cancelled',
                    refusal_reason = $3, updated_at = now()
             WHERE org_id = $1 AND report_id = $2
               AND status NOT IN ('published', 'refused', 'failed', 'cancelled')`,
            [ctx.orgId, row.report_id, "Cancelled by the user before it finished."]
          )
        );
      }
      return this.getReportStatus(ctx, runId);
    },
  };
}


// ---- The Workflow logic ----
//
// runGenerateSalesReport is written against a tiny step runner
// shape: do(name, fn) for a durable step and waitForEvent(name,
// options) for the approval wait. In production
// src/report-workflow.ts adapts the real Cloudflare WorkflowStep to
// this shape, with per-step retries. In the local suite a fake
// runner records the step names and delivers the approval, so the
// exact shipped logic is what gets tested. Only the Cloudflare
// runtime itself (durable step storage, retries after a crash, the
// waiting instance) is not proven locally; NOTES.md says so.

export interface ReportStepRunner {
  do<T>(name: string, fn: () => Promise<T>): Promise<T>;
  waitForEvent<T>(
    name: string,
    options: { type: string; timeout: string }
  ): Promise<{ payload: T }>;
}

export interface ReportRunOutcome {
  run_id: string;
  report_id: string;
  status: ReportStatusName;
  reason: string | null;
  summary: ReportSummary | null;
}

interface PageCursor {
  order_date: string;
  order_id: string;
  product_id: string;
}

interface ReportPage {
  lines: ReportLine[];
  nextCursor: PageCursor | null;
}

// One page of order lines for the year, keyset-paged on
// (order_date, order_id, product_id) so a retried page reads the
// same rows and an order inserted mid-run with an earlier date
// cannot shift the pages. The query runs through the tenant data
// layer, so row-level security and the org_id filter both apply.
async function readReportPage(
  data: TenantDataLayer,
  orgId: string,
  year: number,
  years: number,
  cursor: PageCursor | null
): Promise<ReportPage> {
  const rows = await data.run((tx) =>
    tx.query(
      `SELECT o.order_id AS order_id,
              to_char(o.order_date, 'YYYY-MM-DD') AS order_date,
              to_char(o.order_date, 'YYYY-MM') AS month,
              c.name AS customer,
              p.name AS product,
              p.product_id AS product_id,
              oi.quantity AS quantity,
              (oi.quantity * oi.unit_price) AS revenue
       FROM orders o
       JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
       JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE o.org_id = $1
         AND o.order_date >= $2::date
         AND o.order_date < $3::date
         AND ($4::date IS NULL OR (o.order_date, o.order_id, oi.product_id) > ($4::date, $5, $6))
       ORDER BY o.order_date, o.order_id, oi.product_id
       LIMIT $7`,
      [
        orgId,
        `${year - years + 1}-01-01`,
        `${year + 1}-01-01`,
        cursor?.order_date ?? null,
        cursor?.order_id ?? null,
        cursor?.product_id ?? null,
        REPORT_PAGE_LINES,
      ]
    )
  );
  const lines: ReportLine[] = rows.map((row) => ({
    order_id: String(row.order_id),
    order_date: String(row.order_date),
    month: String(row.month),
    customer: String(row.customer),
    product: String(row.product),
    quantity: num(row.quantity),
    revenue: num(row.revenue),
  }));
  const last = rows[rows.length - 1];
  const nextCursor =
    rows.length === REPORT_PAGE_LINES && last
      ? {
          order_date: String(last.order_date),
          order_id: String(last.order_id),
          product_id: String(last.product_id),
        }
      : null;
  return { lines, nextCursor };
}

async function markRefused(
  data: TenantDataLayer,
  orgId: string,
  reportId: string,
  reason: string
): Promise<void> {
  await data.run((tx) =>
    tx.query(
      `UPDATE reports SET status = 'refused', current_step = 'refused',
              refusal_reason = $3, updated_at = now()
       WHERE org_id = $1 AND report_id = $2
         AND status NOT IN ('published', 'refused', 'failed', 'cancelled')`,
      [orgId, reportId, reason]
    )
  );
}

async function markCancelled(
  data: TenantDataLayer,
  orgId: string,
  reportId: string,
  reason: string
): Promise<void> {
  await data.run((tx) =>
    tx.query(
      `UPDATE reports SET status = 'cancelled', current_step = 'cancelled',
              refusal_reason = $3, updated_at = now()
       WHERE org_id = $1 AND report_id = $2
         AND status NOT IN ('published', 'refused', 'failed', 'cancelled')`,
      [orgId, reportId, reason]
    )
  );
}

export async function runGenerateSalesReport(
  deps: { store: MembershipStore; pools: TenantPools },
  params: ReportParams,
  step: ReportStepRunner
): Promise<ReportRunOutcome> {
  const { envelope, reportId, runId, year } = params ?? ({} as ReportParams);
  const years = params?.years ?? 1;
  const confirmRequired = params?.confirmRequired === true;
  if (
    !envelope ||
    typeof envelope.orgId !== "string" ||
    typeof envelope.userId !== "string" ||
    typeof reportId !== "string" ||
    typeof runId !== "string" ||
    !Number.isInteger(year)
  ) {
    // A malformed run can never succeed and must never guess a
    // company. End refused, write nothing anywhere.
    return {
      run_id: String(runId ?? ""),
      report_id: String(reportId ?? ""),
      status: "refused",
      reason: "Malformed report params: tenant envelope, report id, run id or year missing. Nothing was written.",
      summary: null,
    };
  }

  const route = (await deps.store.findRoute(envelope.orgId)) ?? {
    tier: "shared" as const,
    bindingName: "HYPERDRIVE",
  };
  const starterCtx: TenantContext = {
    orgId: envelope.orgId,
    orgName: envelope.orgId,
    userId: envelope.userId,
    userName: "",
    userEmail: "",
    role: "member",
    tier: route.tier,
    bindingName: route.bindingName,
    requestId: envelope.requestId || crypto.randomUUID(),
  };
  const data = createTenantDataLayer(starterCtx, deps.pools);
  const outcome = (
    status: ReportStatusName,
    reason: string | null,
    summary: ReportSummary | null
  ): ReportRunOutcome => ({ run_id: runId, report_id: reportId, status, reason, summary });

  try {
    // Step 1: authority and identity, re-read now. The starter
    // must still be a member, and the report row must exist in the
    // envelope's company and name the envelope's user as starter.
    // A forged envelope naming another company finds no row there
    // and writes nothing there; it never looks in another company.
    const verified = await step.do("verify starter membership", async () => {
      const memberships = await deps.store.listMemberships(envelope.userId);
      const membership = memberships.find((m) => m.orgId === envelope.orgId);
      const row = await readReport(data, envelope.orgId, runId);
      if (!row || row.report_id !== reportId || row.started_by !== envelope.userId) {
        return {
          ok: false as const,
          reason:
            `Report run ${runId} does not exist in the envelope's company for this starter. ` +
            "Nothing was written.",
          row: null,
        };
      }
      if (TERMINAL.includes(row.status)) {
        return { ok: false as const, reason: null, row };
      }
      if (!membership) {
        const reason =
          "The person who started this report is no longer a member of the company, " +
          "so the run was refused instead of reading company sales. Authority is " +
          "re-checked when durable work runs, not only when it is started.";
        await markRefused(data, envelope.orgId, reportId, reason);
        return { ok: false as const, reason, row };
      }
      await setStep(data, envelope.orgId, reportId, confirmRequired ? "waiting for confirmation" : "reading orders");
      return { ok: true as const, reason: null, row };
    });
    if (!verified.ok) {
      const status = (verified.row?.status as ReportStatusName) ?? "refused";
      return outcome(
        TERMINAL.includes(status) ? status : "refused",
        verified.reason ?? verified.row?.refusal_reason ?? verified.row?.error ?? null,
        verified.row?.summary ?? null
      );
    }

    // Step 14: a report covering more than one year waits in
    // input_required until the starter confirms its size. The
    // answer must come from the same company and user, and that
    // user must still be a member when it arrives; otherwise the
    // task is cancelled with a clear reason and reads nothing.
    if (confirmRequired) {
      let confirmation: ReportConfirmation;
      try {
        const event = await step.waitForEvent<ReportConfirmation>("wait for confirmation", {
          type: REPORT_CONFIRM_EVENT,
          timeout: REPORT_APPROVAL_TIMEOUT,
        });
        confirmation = event.payload;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!/timeout|timed out/i.test(message)) throw error;
        const reason = `No confirmation arrived within ${REPORT_APPROVAL_TIMEOUT}, so this ${years}-year report was cancelled before reading any sales.`;
        await step.do("record confirmation timeout", async () => {
          await markCancelled(data, envelope.orgId, reportId, reason);
          return { recorded: true };
        });
        return outcome("cancelled", reason, null);
      }
      const checked = await step.do("check confirmation", async () => {
        if (!confirmation || confirmation.orgId !== envelope.orgId || confirmation.userId !== envelope.userId) {
          const reason = "The confirmation did not come from the person who started this report, so it was cancelled and read no sales.";
          await markCancelled(data, envelope.orgId, reportId, reason);
          return { ok: false as const, reason };
        }
        const memberships = await deps.store.listMemberships(envelope.userId);
        if (!memberships.find((m) => m.orgId === envelope.orgId)) {
          const reason = "The person who started this report is no longer a member of the company, so it was cancelled instead of continuing.";
          await markCancelled(data, envelope.orgId, reportId, reason);
          return { ok: false as const, reason };
        }
        if (confirmation.confirm !== true) {
          const reason = "The starter did not confirm this large report, so it was cancelled before reading any sales.";
          await markCancelled(data, envelope.orgId, reportId, reason);
          return { ok: false as const, reason };
        }
        await setStep(data, envelope.orgId, reportId, "reading orders", "running");
        return { ok: true as const, reason: null };
      });
      if (!checked.ok) return outcome("cancelled", checked.reason, null);
    }

    // Steps 2..n: read the year in pages. Each page is its own
    // durable step, so a crash resumes at the next page instead of
    // starting again, and a retried page re-reads the same rows.
    const lines: ReportLine[] = [];
    let cursor: PageCursor | null = null;
    for (let page = 1; ; page++) {
      const pageCursor = cursor;
      const result: ReportPage = await step.do(
        `read orders page ${page}`,
        async () => {
          await setStep(data, envelope.orgId, reportId, "reading orders");
          return readReportPage(data, envelope.orgId, year, years, pageCursor);
        }
      );
      lines.push(...result.lines);
      cursor = result.nextCursor;
      if (!cursor) break;
    }

    // Compute: a pure step over the saved page results, so a retry
    // recomputes the identical summary.
    const summary = await step.do("compute totals", async () => {
      await setStep(data, envelope.orgId, reportId, "computing totals");
      return computeReportSummary(year, lines);
    });

    // Save: upsert the one report row. A retried save writes the
    // same summary to the same row; the WHERE guard means a row
    // that already reached a terminal state is never overwritten.
    const saved = await step.do("save report", async () => {
      const rows = await data.run((tx) =>
        tx.query(
          `UPDATE reports
           SET summary = $3::jsonb, status = 'waiting_approval',
               current_step = 'waiting for approval', error = NULL, updated_at = now()
           WHERE org_id = $1 AND report_id = $2
             AND status IN ('running', 'waiting_approval')
           RETURNING status`,
          [envelope.orgId, reportId, JSON.stringify(summary)]
        )
      );
      if (rows.length > 0) return { saved: true as const, status: "waiting_approval" };
      const row = await readReport(data, envelope.orgId, runId);
      return { saved: false as const, status: row?.status ?? "refused" };
    });
    if (!saved.saved) {
      const row = await readReport(data, envelope.orgId, runId);
      return outcome(
        (row?.status as ReportStatusName) ?? "refused",
        row?.refusal_reason ?? row?.error ?? "The report row was already finished, so it was not overwritten.",
        row?.summary ?? null
      );
    }

    // Wait for a manager. The instance uses no CPU while it waits.
    // A timeout is a business outcome, not a crash: record it as
    // refused with the reason, and end cleanly.
    let approval: ReportApproval;
    try {
      const event = await step.waitForEvent<ReportApproval>("wait for approval", {
        type: REPORT_APPROVAL_EVENT,
        timeout: REPORT_APPROVAL_TIMEOUT,
      });
      approval = event.payload;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/timeout|timed out/i.test(message)) throw error;
      const reason =
        `No admin approved this report within ${REPORT_APPROVAL_TIMEOUT}, so it was not published. ` +
        "Start a new report when an admin is ready to approve it.";
      await step.do("record approval timeout", async () => {
        await markRefused(data, envelope.orgId, reportId, reason);
        return { recorded: true };
      });
      return outcome("refused", reason, summary);
    }

    // Publish: re-check both people right before publishing. The
    // approver named in the event must still be an admin of this
    // company, and the starter must still be a member. Either
    // right lost since the approval was sent ends the run refused
    // with a clear reason; the summary stays saved but unpublished.
    const published = await step.do("publish report", async () => {
      const row = await readReport(data, envelope.orgId, runId);
      if (!row) {
        return {
          status: "refused" as ReportStatusName,
          reason: `Report run ${runId} does not exist in the envelope's company. Nothing was published.`,
        };
      }
      if (row.status === "published") {
        // A retry after a successful publish: already done, change
        // nothing, and do not re-judge people after the fact.
        return { status: "published" as ReportStatusName, reason: null };
      }
      if (TERMINAL.includes(row.status)) {
        return {
          status: row.status as ReportStatusName,
          reason: row.refusal_reason ?? row.error,
        };
      }
      await setStep(data, envelope.orgId, reportId, "publishing");
      if (
        !approval ||
        typeof approval.approverId !== "string" ||
        approval.orgId !== envelope.orgId
      ) {
        const reason =
          "The approval event did not name an approver for this company, so the report was not published.";
        await markRefused(data, envelope.orgId, reportId, reason);
        return { status: "refused" as ReportStatusName, reason };
      }
      const approverMemberships = await deps.store.listMemberships(approval.approverId);
      const approver = approverMemberships.find((m) => m.orgId === envelope.orgId);
      if (!approver || approver.role !== "admin") {
        const reason =
          "The admin who approved this report is no longer an admin of the company, " +
          "so it was not published. Authority is re-checked right before publishing, " +
          "not only when the approval was sent. An admin can start and approve a new report.";
        await markRefused(data, envelope.orgId, reportId, reason);
        return { status: "refused" as ReportStatusName, reason };
      }
      const starterMemberships = await deps.store.listMemberships(envelope.userId);
      const starter = starterMemberships.find((m) => m.orgId === envelope.orgId);
      if (!starter) {
        const reason =
          "The person who started this report is no longer a member of the company, " +
          "so it was not published. Authority is re-checked right before publishing, " +
          "not only when the run was started.";
        await markRefused(data, envelope.orgId, reportId, reason);
        return { status: "refused" as ReportStatusName, reason };
      }
      const rows = await data.run((tx) =>
        tx.query(
          `UPDATE reports
           SET status = 'published', current_step = 'published',
               approved_by = $3, published_at = now(), updated_at = now()
           WHERE org_id = $1 AND report_id = $2 AND status = 'waiting_approval'
           RETURNING status`,
          [envelope.orgId, reportId, approval.approverId]
        )
      );
      if (rows.length === 0) {
        const again = await readReport(data, envelope.orgId, runId);
        return {
          status: (again?.status as ReportStatusName) ?? "refused",
          reason: again?.refusal_reason ?? again?.error ?? null,
        };
      }
      return { status: "published" as ReportStatusName, reason: null };
    });
    return outcome(published.status, published.reason, summary);
  } catch (error) {
    // A step that keeps failing after its retries lands here. Try
    // to record the failure on the report row so get_report_status
    // shows it, then rethrow so the Workflow instance itself ends
    // errored in the dashboard instead of pretending to complete.
    const message = error instanceof Error ? error.message : String(error);
    await data
      .run((tx) =>
        tx.query(
          `UPDATE reports SET status = 'failed', current_step = 'failed',
                  error = $3, updated_at = now()
           WHERE org_id = $1 AND report_id = $2
             AND status NOT IN ('published', 'refused', 'failed', 'cancelled')`,
          [envelope.orgId, reportId, message]
        )
      )
      .catch(() => undefined);
    throw error;
  }
}
