// Step 13 workflows suite: durable sales reports, approval, isolation.
//
// What is real here: the shipped report service and Workflow logic
// (src/reports.ts) against a real embedded PostgreSQL cluster with
// the shipped migrations (0010 included, 0007 skipped locally for
// pgvector as in the tenancy suite), the shipped connector role
// with forced row-level security, two companies in one shared
// database, and the real MCP server over an in-memory transport.
//
// What is faked, honestly: the Cloudflare Workflow runtime itself.
// An in-memory binding stands in for create/get/sendEvent/status,
// and a fake step runner records the named durable steps, can run
// one step function twice to simulate a retry, can hold the publish
// step at a gate so a demotion or removal lands between approval
// and publish, and can make the approval wait time out. The
// membership store is a mutable in-memory map behind the shipped
// MembershipStore interface, so demotion and removal mid-run are
// one line; the tenancy suite proves the real D1-backed store.
// Only the deployed Worker proves Cloudflare stores step results,
// retries a failed step after a crash, and wakes a waiting
// instance when approve_report sends the event; NOTES.md says the
// same.
//
// Exit code: 0 only when every check passes.

import EmbeddedPostgres from "embedded-postgres";
import { Client } from "pg";
import { Client as McpClient, InMemoryTransport } from "@modelcontextprotocol/client";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { createPostgresAdapter } from "../../src/db";
import { createTenantDataLayer, type TenantPools } from "../../src/router";
import {
  ForbiddenError,
  type Membership,
  type MembershipStore,
  type TenantContext,
} from "../../src/tenant-context";
import { createSettingsService, memorySettingsCache } from "../../src/settings";
import { createPlaybookService } from "../../src/skills";
import { testEmbedder } from "../../src/embed";
import { createRetrievalService, sqlRetrievalStore } from "../../src/retrieval";
import { memoryUserStateRegistry } from "../../src/user-state";
import { createImportService, memoryImportQueue } from "../../src/imports";
import {
  ReportValidationError,
  computeReportSummary,
  createReportService,
  runGenerateSalesReport,
  validateReportYear,
  type ReportParams,
  type ReportRunOutcome,
  type ReportStepRunner,
  type ReportWorkflowBinding,
  type ReportWorkflowInstance,
} from "../../src/reports";
import { buildServer, type ServerDeps } from "../../src/index";
import { runMigrations } from "../../scripts/migrate";
import { COPY_STATEMENTS } from "../../scripts/seed-my-company";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MIGRATIONS_DIR = join(ROOT, "db", "migrations");
const ROLE_FILE = join(ROOT, "db", "connector-role.sql");

const DEMO = "00000000-0000-0000-0000-000000000001";
const ORG_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ORG_C = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const PORT = 5552;
const OWNER_PW = "ownerpw";
const APP_PW = "shared-app-pw";

const ownerUrl = `postgresql://neondb_owner:${OWNER_PW}@127.0.0.1:${PORT}/tenantdb`;
const appUrl = `postgresql://stockroom_app:${APP_PW}@127.0.0.1:${PORT}/tenantdb`;
const superUrl = `postgresql://postgres:testpw@127.0.0.1:${PORT}/postgres`;

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

function ctxFor(orgId: string, userId: string, role: "admin" | "member" = "admin"): TenantContext {
  return {
    orgId,
    orgName: orgId === ORG_A ? "Maryam's company" : "Carol's company",
    userId,
    userName: userId,
    userEmail: `${userId}@example.com`,
    role,
    tier: "shared",
    bindingName: "HYPERDRIVE",
    requestId: "test-request",
  };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The in-memory Workflow binding: create records the params, events
// are buffered until the wait step asks for them (as Cloudflare
// does), and status is whatever the harness last set.
class FakeWorkflowBinding implements ReportWorkflowBinding {
  instances = new Map<
    string,
    {
      params: ReportParams;
      events: { type: string; payload: unknown }[];
      waiters: { type: string; resolve: (event: { payload: never }) => void }[];
      workflowStatus: string;
    }
  >();

  async create(options: { id: string; params: ReportParams }): Promise<{ id: string }> {
    if (this.instances.has(options.id)) throw new Error(`instance ${options.id} already exists`);
    this.instances.set(options.id, {
      params: JSON.parse(JSON.stringify(options.params)) as ReportParams,
      events: [],
      waiters: [],
      workflowStatus: "running",
    });
    return { id: options.id };
  }

  async get(id: string): Promise<ReportWorkflowInstance> {
    const instance = this.instances.get(id);
    if (!instance) throw new Error(`instance ${id} not found`);
    return {
      id,
      status: async () => ({ status: instance.workflowStatus }),
      sendEvent: async (event) => {
        const waiterIndex = instance.waiters.findIndex((w) => w.type === event.type);
        if (waiterIndex >= 0) {
          const [waiter] = instance.waiters.splice(waiterIndex, 1);
          waiter.resolve({ payload: event.payload as never });
        } else {
          instance.events.push(event);
        }
      },
    };
  }

  waitForEvent<T>(id: string, type: string): Promise<{ payload: T }> {
    const instance = this.instances.get(id);
    if (!instance) return Promise.reject(new Error(`instance ${id} not found`));
    const bufferedIndex = instance.events.findIndex((e) => e.type === type);
    if (bufferedIndex >= 0) {
      const [event] = instance.events.splice(bufferedIndex, 1);
      return Promise.resolve({ payload: event.payload as T });
    }
    return new Promise((resolve) => {
      instance.waiters.push({ type, resolve: resolve as (event: { payload: never }) => void });
    });
  }

  eventCount(id: string): number {
    return this.instances.get(id)?.events.length ?? 0;
  }

  setStatus(id: string, status: string): void {
    const instance = this.instances.get(id);
    if (instance) instance.workflowStatus = status;
  }
}

// The fake step runner: records step names in order, optionally
// runs one named step twice (a retry), holds the publish step at a
// gate (so authority can change between approval and publish), or
// makes the approval wait time out.
function fakeRunner(
  binding: FakeWorkflowBinding,
  runId: string,
  options: {
    repeatStep?: string;
    timeoutWait?: boolean;
    publishGate?: Promise<void>;
  } = {}
): ReportStepRunner & { names: string[] } {
  const names: string[] = [];
  return {
    names,
    async do(name, fn) {
      names.push(name);
      if (name === "publish report" && options.publishGate) await options.publishGate;
      const result = await fn();
      if (options.repeatStep === name) return fn();
      return result;
    },
    async waitForEvent(name, waitOptions) {
      names.push(name);
      if (options.timeoutWait) {
        throw new Error(`waitForEvent "${name}" timed out after ${waitOptions.timeout}`);
      }
      return binding.waitForEvent(runId, waitOptions.type);
    },
  };
}

async function main(): Promise<void> {
  console.log("== Workflows suite: durable sales reports, approval, isolation ==");

  // ---- Pure computation, no database needed ----
  console.log("\n-- Report computation --");
  const summary = computeReportSummary(2026, [
    { order_id: "ORD-1", order_date: "2026-01-05", month: "2026-01", customer: "Korangi Supplies", product: "Sugar 5kg", quantity: 2, revenue: 1700 },
    { order_id: "ORD-1", order_date: "2026-01-05", month: "2026-01", customer: "Korangi Supplies", product: "Wheat Flour 10kg", quantity: 1, revenue: 1450.5 },
    { order_id: "ORD-2", order_date: "2026-02-10", month: "2026-02", customer: "Gulshan Grocery", product: "Sugar 5kg", quantity: 3, revenue: 2550 },
  ]);
  check("totals: 2 orders, 3 lines, quantity 6, revenue 5700.50",
    summary.orders === 2 && summary.lines === 3 && summary.quantity === 6 &&
      summary.total_revenue === 5700.5,
    JSON.stringify({ orders: summary.orders, revenue: summary.total_revenue }));
  check("buckets by month, product and customer add up to the same total",
    summary.by_month.map((b) => `${b.key}:${b.revenue}`).join(",") === "2026-01:3150.5,2026-02:2550" &&
      summary.by_product.find((b) => b.key === "Sugar 5kg")?.revenue === 4250 &&
      summary.by_customer.find((b) => b.key === "Korangi Supplies")?.orders === 1);
  let yearThrew = false;
  try {
    validateReportYear(2999);
  } catch (error) {
    yearThrew = error instanceof ReportValidationError;
  }
  check("a future year is refused with guidance, nothing started", yearThrew);

  // ---- One real Postgres cluster, two companies, shipped schema ----
  const pg = new EmbeddedPostgres({
    databaseDir: mkdtempSync(join(tmpdir(), "step13-pg-")),
    user: "postgres",
    password: "testpw",
    port: PORT,
    persistent: false,
    createPostgresUser: typeof process.getuid === "function" && process.getuid() === 0,
  });
  await pg.initialise();
  await pg.start();
  try {
    const admin = new Client({ connectionString: superUrl });
    await admin.connect();
    await admin.query(
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neondb_owner') THEN
         CREATE ROLE neondb_owner LOGIN PASSWORD '${OWNER_PW}' SUPERUSER; END IF; END $$;`
    );
    await admin.query(`CREATE DATABASE tenantdb OWNER neondb_owner`);
    await admin.end();

    const owner = createPostgresAdapter(ownerUrl);
    const all = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
    const first4Dir = mkdtempSync(join(tmpdir(), "step13-mig-"));
    for (const f of all.filter((f) => f.slice(0, 4) < "0005")) {
      copyFileSync(join(MIGRATIONS_DIR, f), join(first4Dir, f));
    }
    await runMigrations(owner, first4Dir, () => {});
    for (const org of [ORG_A, ORG_C]) {
      for (const copy of COPY_STATEMENTS) await owner.query(copy.query, [org, DEMO]);
    }
    const roleSql = readFileSync(ROLE_FILE, "utf8").replaceAll("CHANGE_ME", APP_PW);
    const roleClient = new Client({ connectionString: ownerUrl });
    await roleClient.connect();
    await roleClient.query(roleSql);
    await roleClient.end();
    await runMigrations(owner, MIGRATIONS_DIR, () => {}, ["0007_semantic_search"]);

    const pools: TenantPools = { HYPERDRIVE: createPostgresAdapter(appUrl) };
    const ctxA = ctxFor(ORG_A, "u-maryam", "admin");
    const ctxMember = ctxFor(ORG_A, "u-member", "member");
    const ctxApprover = ctxFor(ORG_A, "u-approver", "admin");
    const ctxC = ctxFor(ORG_C, "u-carol", "admin");
    const dataA = createTenantDataLayer(ctxA, pools);
    const dataC = createTenantDataLayer(ctxC, pools);

    // Mutable membership behind the shipped interface.
    const members = new Map<string, Membership[]>([
      ["u-maryam", [{ orgId: ORG_A, orgName: "Maryam's company", role: "admin", createdAt: 1 }]],
      ["u-member", [{ orgId: ORG_A, orgName: "Maryam's company", role: "member", createdAt: 2 }]],
      ["u-approver", [{ orgId: ORG_A, orgName: "Maryam's company", role: "admin", createdAt: 3 }]],
      ["u-carol", [{ orgId: ORG_C, orgName: "Carol's company", role: "admin", createdAt: 1 }]],
    ]);
    let failMembershipFor: string | null = null;
    const store: MembershipStore = {
      listMemberships: async (userId) => {
        if (failMembershipFor === userId) throw new Error("membership store unavailable");
        return members.get(userId) ?? [];
      },
      findRoute: async () => null,
    };

    const binding = new FakeWorkflowBinding();
    const serviceA = createReportService({ data: dataA, workflow: binding });
    const serviceC = createReportService({ data: dataC, workflow: binding });

    const runCore = (
      params: ReportParams,
      runner: ReportStepRunner
    ): Promise<ReportRunOutcome> =>
      runGenerateSalesReport({ store, pools }, params, runner).then(
        (outcome) => {
          binding.setStatus(params.runId, "complete");
          return outcome;
        },
        (error: unknown) => {
          binding.setStatus(params.runId, "errored");
          throw error;
        }
      );

    const waitForStatus = async (
      service: typeof serviceA,
      ctx: TenantContext,
      runId: string,
      wanted: string
    ) => {
      for (let i = 0; i < 100; i++) {
        const status = await service.getReportStatus(ctx, runId);
        if (status.status === wanted) return status;
        await sleep(50);
      }
      return service.getReportStatus(ctx, runId);
    };

    const reportCount = async (runId: string) => {
      const rows = await dataA.run((tx) =>
        tx.query(`SELECT COUNT(*) AS n FROM reports WHERE org_id = $1 AND run_id = $2`, [ORG_A, runId])
      );
      return Number(rows[0]?.n);
    };

    console.log("\n-- Start: record, create instance, answer straight away --");
    const started = await serviceA.startReport(ctxA, 2026);
    const params = binding.instances.get(started.run_id)?.params;
    check("start returns a run id and creates the Workflow with the tenant envelope",
      started.run_id.startsWith("rep-") && params?.envelope.orgId === ORG_A &&
        params?.envelope.userId === "u-maryam" && params?.year === 2026,
      started.run_id);
    const queued = await serviceA.getReportStatus(ctxA, started.run_id);
    check("status before the Workflow runs: running, queued, no summary yet",
      queued.status === "running" && queued.current_step === "queued" &&
        !queued.finished && queued.summary === null);

    console.log("\n-- Run: pages, totals, save, then wait for approval --");
    const runner = fakeRunner(binding, started.run_id);
    const corePromise = runCore(params as ReportParams, runner);
    const waiting = await waitForStatus(serviceA, ctxA, started.run_id, "waiting_approval");
    check("the run builds the report and waits for approval, summary saved",
      waiting.status === "waiting_approval" &&
        waiting.current_step === "waiting for approval" && waiting.summary !== null);
    const seeded = waiting.summary as NonNullable<typeof waiting.summary>;
    const bucketSum = (buckets: { revenue: number }[]) =>
      Math.round(buckets.reduce((sum, b) => sum + b.revenue, 0) * 100) / 100;
    check("summary matches the seeded year: 50 orders, revenue 635090, buckets agree",
      seeded.orders === 50 && seeded.total_revenue === 635090 &&
        bucketSum(seeded.by_month) === 635090 &&
        bucketSum(seeded.by_product) === 635090 &&
        bucketSum(seeded.by_customer) === 635090,
      `${seeded.orders} orders, ${seeded.lines} lines, ${seeded.total_revenue}`);

    console.log("\n-- Isolation and the admin gate, while it waits --");
    let memberThrew = false;
    try {
      await serviceA.approveReport(ctxMember, started.run_id);
    } catch (error) {
      memberThrew = error instanceof ForbiddenError && error.message.includes("403");
    }
    check("a member approving gets a plain 403 refusal, no event sent",
      memberThrew && binding.eventCount(started.run_id) === 0);
    let crossMessage = "";
    try {
      await serviceC.getReportStatus(ctxC, started.run_id);
    } catch (error) {
      crossMessage = error instanceof Error ? error.message : "";
    }
    let madeUpMessage = "";
    try {
      await serviceC.getReportStatus(ctxC, "rep-000000000000");
    } catch (error) {
      madeUpMessage = error instanceof Error ? error.message : "";
    }
    check("company C asking for A's run gets the identical not-found answer",
      crossMessage.replace(started.run_id, "X") ===
        madeUpMessage.replace("rep-000000000000", "X") &&
        crossMessage.includes("was not found in your company"));
    let crossApproveThrew = false;
    try {
      await serviceC.approveReport(ctxC, started.run_id);
    } catch (error) {
      crossApproveThrew = error instanceof ReportValidationError;
    }
    check("company C's admin cannot approve A's run, and no event is sent",
      crossApproveThrew && binding.eventCount(started.run_id) === 0);

    console.log("\n-- Approve: publish re-checks, then publishes --");
    const approved = await serviceA.approveReport(ctxA, started.run_id);
    const outcome = await corePromise;
    const published = await serviceA.getReportStatus(ctxA, started.run_id);
    check("admin approval wakes the run and it publishes",
      approved.approval_sent && outcome.status === "published" &&
        published.status === "published" && published.finished &&
        published.approved_by === "u-maryam" &&
        published.workflow_status === "complete");
    check("the durable steps ran by name, in order",
      runner.names.join(" > ") ===
        "verify starter membership > read orders page 1 > compute totals > save report > wait for approval > publish report",
      runner.names.join(" > "));
    const approvedAgain = await serviceA.approveReport(ctxA, started.run_id);
    check("approving a published report changes nothing and sends no event",
      approvedAgain.already_published && !approvedAgain.approval_sent &&
        binding.eventCount(started.run_id) === 0);

    console.log("\n-- Idempotency: re-running the whole job creates no duplicate --");
    const rerun = await runCore(params as ReportParams, fakeRunner(binding, started.run_id));
    check("the same run executed again ends published, still one report row",
      rerun.status === "published" && (await reportCount(started.run_id)) === 1 &&
        rerun.summary?.total_revenue === 635090);

    console.log("\n-- Idempotency: a retried save step writes the same row --");
    const started2 = await serviceA.startReport(ctxA, 2026);
    const params2 = binding.instances.get(started2.run_id)?.params as ReportParams;
    const core2 = runCore(
      params2,
      fakeRunner(binding, started2.run_id, { repeatStep: "save report" })
    );
    const waiting2 = await waitForStatus(serviceA, ctxA, started2.run_id, "waiting_approval");
    check("save step run twice: still one row, summary intact",
      waiting2.summary?.total_revenue === 635090 &&
        (await reportCount(started2.run_id)) === 1);
    await serviceA.approveReport(ctxA, started2.run_id);
    const outcome2 = await core2;
    check("and the run still publishes normally after the retried save",
      outcome2.status === "published");

    console.log("\n-- Authority at publish: approver demoted after approving --");
    const started3 = await serviceA.startReport(ctxA, 2026);
    const params3 = binding.instances.get(started3.run_id)?.params as ReportParams;
    let releasePublish3: () => void = () => undefined;
    const gate3 = new Promise<void>((resolve) => {
      releasePublish3 = resolve;
    });
    const core3 = runCore(params3, fakeRunner(binding, started3.run_id, { publishGate: gate3 }));
    await waitForStatus(serviceA, ctxA, started3.run_id, "waiting_approval");
    await serviceA.approveReport(ctxApprover, started3.run_id);
    await sleep(100);
    members.set("u-approver", [
      { orgId: ORG_A, orgName: "Maryam's company", role: "member", createdAt: 3 },
    ]);
    releasePublish3();
    const outcome3 = await core3;
    const refused3 = await serviceA.getReportStatus(ctxA, started3.run_id);
    check("approver demoted between approval and publish: refused, not published",
      outcome3.status === "refused" && refused3.status === "refused" &&
        (refused3.refusal_reason ?? "").includes("no longer an admin") &&
        refused3.approved_by === null,
      refused3.refusal_reason ?? "");
    members.set("u-approver", [
      { orgId: ORG_A, orgName: "Maryam's company", role: "admin", createdAt: 3 },
    ]);

    console.log("\n-- Authority at publish: starter removed after approval --");
    const started4 = await serviceA.startReport(ctxMember, 2026);
    const params4 = binding.instances.get(started4.run_id)?.params as ReportParams;
    let releasePublish4: () => void = () => undefined;
    const gate4 = new Promise<void>((resolve) => {
      releasePublish4 = resolve;
    });
    const core4 = runCore(params4, fakeRunner(binding, started4.run_id, { publishGate: gate4 }));
    await waitForStatus(serviceA, ctxA, started4.run_id, "waiting_approval");
    await serviceA.approveReport(ctxA, started4.run_id);
    await sleep(100);
    members.set("u-member", []);
    releasePublish4();
    const outcome4 = await core4;
    const refused4 = await serviceA.getReportStatus(ctxA, started4.run_id);
    check("starter removed between approval and publish: refused, not published",
      outcome4.status === "refused" && refused4.status === "refused" &&
        (refused4.refusal_reason ?? "").includes("no longer a member"),
      refused4.refusal_reason ?? "");
    members.set("u-member", [
      { orgId: ORG_A, orgName: "Maryam's company", role: "member", createdAt: 2 },
    ]);

    console.log("\n-- Authority at start, timeout, and forged params --");
    const started5 = await serviceA.startReport(ctxMember, 2026);
    const params5 = binding.instances.get(started5.run_id)?.params as ReportParams;
    members.set("u-member", []);
    const outcome5 = await runCore(params5, fakeRunner(binding, started5.run_id));
    const refused5 = await serviceA.getReportStatus(ctxA, started5.run_id);
    check("starter removed before the Workflow runs: refused before reading sales",
      outcome5.status === "refused" && refused5.status === "refused" &&
        refused5.summary === null &&
        (refused5.refusal_reason ?? "").includes("no longer a member"));
    members.set("u-member", [
      { orgId: ORG_A, orgName: "Maryam's company", role: "member", createdAt: 2 },
    ]);

    const started6 = await serviceA.startReport(ctxA, 2026);
    const params6 = binding.instances.get(started6.run_id)?.params as ReportParams;
    const outcome6 = await runCore(
      params6,
      fakeRunner(binding, started6.run_id, { timeoutWait: true })
    );
    const refused6 = await serviceA.getReportStatus(ctxA, started6.run_id);
    check("no approval within the timeout: refused with the reason, summary kept",
      outcome6.status === "refused" && refused6.status === "refused" &&
        (refused6.refusal_reason ?? "").includes("7 days") &&
        refused6.summary?.total_revenue === 635090);

    const started7 = await serviceA.startReport(ctxA, 2026);
    const forged: ReportParams = {
      envelope: { orgId: ORG_C, userId: "u-maryam", requestId: "forged" },
      reportId: started7.report_id,
      runId: started7.run_id,
      year: 2026,
    };
    const forgedOutcome = await runGenerateSalesReport(
      { store, pools },
      forged,
      fakeRunner(binding, started7.run_id)
    );
    const untouched7 = await serviceA.getReportStatus(ctxA, started7.run_id);
    const rowsC = await dataC.run((tx) =>
      tx.query(`SELECT COUNT(*) AS n FROM reports WHERE org_id = $1`, [ORG_C])
    );
    check("a forged envelope naming another company is refused, nothing written there",
      forgedOutcome.status === "refused" && untouched7.status === "running" &&
        Number(rowsC[0]?.n) === 0);

    console.log("\n-- Failure: a step that keeps failing marks the run failed --");
    const started8 = await serviceA.startReport(ctxA, 2026);
    const params8 = binding.instances.get(started8.run_id)?.params as ReportParams;
    const core8 = runCore(params8, fakeRunner(binding, started8.run_id));
    await waitForStatus(serviceA, ctxA, started8.run_id, "waiting_approval");
    failMembershipFor = "u-approver";
    await serviceA.approveReport(ctxApprover, started8.run_id);
    let core8Threw = false;
    try {
      await core8;
    } catch {
      core8Threw = true;
    }
    failMembershipFor = null;
    const failed8 = await serviceA.getReportStatus(ctxA, started8.run_id);
    check("publish step failure ends the instance errored and the row failed with the error",
      core8Threw && failed8.status === "failed" && failed8.finished &&
        (failed8.error ?? "").includes("membership store unavailable") &&
        failed8.workflow_status === "errored");

    console.log("\n-- Through the real MCP server --");
    const deps = {
      data: dataA,
      db: undefined,
      store,
      settings: createSettingsService({ data: dataA, cache: memorySettingsCache() }),
      retrieval: createRetrievalService({ store: sqlRetrievalStore(dataA), embedder: testEmbedder() }),
      playbook: createPlaybookService({ data: dataA }),
      userState: memoryUserStateRegistry().forContext(ctxA),
      imports: createImportService({ data: dataA, queue: memoryImportQueue() }),
      reports: serviceA,
    } as unknown as ServerDeps;
    const server = buildServer(ctxA, deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new McpClient({ name: "workflows-suite", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const toolList = await client.listTools();
    const toolNames = toolList.tools.map((t) => t.name).sort();
    check("tools/list shows exactly the 26 tools including the three report tools",
      toolNames.length === 26 &&
        ["start_sales_report", "get_report_status", "approve_report"].every((n) =>
          toolNames.includes(n)
        ),
      toolNames.join(", "));
    const reportTools = toolList.tools.filter((t) =>
      ["start_sales_report", "get_report_status", "approve_report"].includes(t.name)
    );
    const badInputs = reportTools.filter((t) =>
      Object.keys((t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}).some(
        (k) => k === "org_id" || k === "user_id"
      )
    );
    check("no report tool accepts org_id or user_id as input", badInputs.length === 0);
    const annotations = new Map(
      reportTools.map((t) => [t.name, t.annotations as Record<string, unknown> | undefined])
    );
    check("annotations: status is read-only, start and approve are writes",
      annotations.get("get_report_status")?.readOnlyHint === true &&
        annotations.get("start_sales_report")?.readOnlyHint === false &&
        annotations.get("approve_report")?.readOnlyHint === false);

    const startRes = await client.callTool({
      name: "start_sales_report",
      arguments: { year: 2026 },
    });
    const scStart = startRes.structuredContent as { run_id: string; status: string };
    check("start_sales_report through MCP returns a run id straight away",
      startRes.isError !== true && scStart.run_id.startsWith("rep-") &&
        scStart.status === "running",
      scStart.run_id);
    const params9 = binding.instances.get(scStart.run_id)?.params as ReportParams;
    const core9 = runCore(params9, fakeRunner(binding, scStart.run_id));
    await waitForStatus(serviceA, ctxA, scStart.run_id, "waiting_approval");
    const statusRes = await client.callTool({
      name: "get_report_status",
      arguments: { run_id: scStart.run_id },
    });
    const scStatus = statusRes.structuredContent as {
      status: string;
      summary: { total_revenue: number } | null;
    };
    check("get_report_status through MCP shows waiting for approval with the summary",
      statusRes.isError !== true && scStatus.status === "waiting_approval" &&
        scStatus.summary?.total_revenue === 635090);
    const approveRes = await client.callTool({
      name: "approve_report",
      arguments: { run_id: scStart.run_id },
    });
    const outcome9 = await core9;
    const finalRes = await client.callTool({
      name: "get_report_status",
      arguments: { run_id: scStart.run_id },
    });
    const scFinal = finalRes.structuredContent as { status: string; finished: boolean };
    check("approve_report through MCP publishes the report",
      approveRes.isError !== true && outcome9.status === "published" &&
        scFinal.status === "published" && scFinal.finished === true);
  } finally {
    await pg.stop().catch(() => undefined);
  }

  console.log(`\n${passed + failed} checks, ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    console.log("Reports are NOT safe yet. Do not deploy until every check passes.");
    process.exit(1);
  }
  console.log("Reports build durably, wait for an admin, re-check authority, and stay inside the company.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
