// Step 14 tasks suite: MCP Tasks over the report Workflow, isolation.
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
import { createTaskResult, detailedTask, taskStatusOf } from "../../src/tasks";
import { z } from "zod";
const AnyResult = z.object({}).loose();
import { runMigrations } from "../../scripts/migrate";
import { COPY_STATEMENTS } from "../../scripts/seed-my-company";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MIGRATIONS_DIR = join(ROOT, "db", "migrations");
const ROLE_FILE = join(ROOT, "db", "connector-role.sql");

const DEMO = "00000000-0000-0000-0000-000000000001";
const ORG_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ORG_C = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const PORT = 5553;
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
      terminated: boolean;
    }
  >();

  async create(options: { id: string; params: ReportParams }): Promise<{ id: string }> {
    if (this.instances.has(options.id)) throw new Error(`instance ${options.id} already exists`);
    this.instances.set(options.id, {
      params: JSON.parse(JSON.stringify(options.params)) as ReportParams,
      events: [],
      waiters: [],
      workflowStatus: "running",
      terminated: false,
    });
    return { id: options.id };
  }

  async get(id: string): Promise<ReportWorkflowInstance> {
    const instance = this.instances.get(id);
    if (!instance) throw new Error(`instance ${id} not found`);
    return {
      id,
      status: async () => ({ status: instance.workflowStatus }),
      terminate: async () => {
        instance.terminated = true;
        instance.workflowStatus = "terminated";
      },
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
  console.log("== Tasks suite: task handles, input_required, cancel, isolation ==");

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
    databaseDir: mkdtempSync(join(tmpdir(), "step14-pg-")),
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
    const first4Dir = mkdtempSync(join(tmpdir(), "step14-mig-"));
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


    console.log("\n-- Task handle: start returns a handle, tasks/get maps status --");
    const started = await serviceA.startReport(ctxA, 2026);
    const createResult = createTaskResult(started);
    check("create task result carries handle, working status, poll interval and ttl",
      createResult.resultType === "task" && createResult.task.taskId === started.run_id &&
        createResult.task.status === "working" && createResult.task.pollIntervalMs > 0 &&
        createResult.task.ttlMs > 0);
    const queued = await serviceA.getReportStatus(ctxA, started.run_id);
    const queuedTask = detailedTask(queued);
    check("tasks/get while building: working with progress, no result yet",
      queuedTask.status === "working" && queuedTask.progress > 0 &&
        !("result" in queuedTask));
    const core = runCore(binding.instances.get(started.run_id)!.params,
      fakeRunner(binding, started.run_id));
    await waitForStatus(serviceA, ctxA, started.run_id, "waiting_approval");
    const waiting = await serviceA.getReportStatus(ctxA, started.run_id);
    const waitingTask = detailedTask(waiting);
    check("waiting for approval maps to input_required with an elicitation request",
      taskStatusOf(waiting) === "input_required" &&
        "inputRequests" in waitingTask &&
        JSON.stringify(waitingTask).includes("approve_report"));
    await serviceA.approveReport(ctxA, started.run_id);
    const outcome = await core;
    const done = await serviceA.getReportStatus(ctxA, started.run_id);
    const doneTask = detailedTask(done);
    check("published maps to completed with the report as the task result",
      outcome.status === "published" && doneTask.status === "completed" &&
        doneTask.progress === 100 &&
        JSON.stringify(doneTask).includes("635090"));

    console.log("\n-- Isolation: another company's handle reveals nothing --");
    let getThrew = false;
    try { await serviceC.getReportStatus(ctxC, started.run_id); }
    catch (e) { getThrew = e instanceof ReportValidationError; }
    check("tasks/get with another company's task id is refused not-found", getThrew);
    let cancelThrew = false;
    try { await serviceC.cancelReport(ctxC, started.run_id); }
    catch (e) { cancelThrew = e instanceof ReportValidationError; }
    check("tasks/cancel with another company's task id is refused not-found", cancelThrew);
    let confirmThrew = false;
    try { await serviceC.confirmReport(ctxC, started.run_id, true); }
    catch (e) { confirmThrew = e instanceof ReportValidationError; }
    check("tasks/update with another company's task id is refused not-found", confirmThrew);

    console.log("\n-- Large report: input_required confirmation --");
    const large = await serviceA.startReport(ctxA, 2026, 2);
    check("a two-year report starts in waiting_confirmation",
      large.status === "waiting_confirmation" && large.years === 2 &&
        createTaskResult(large).task.status === "input_required");
    const largeStatus = await serviceA.getReportStatus(ctxA, large.run_id);
    const largeTask = detailedTask(largeStatus);
    check("input_required carries the confirm elicitation stating the size",
      JSON.stringify(largeTask).includes("confirm_large_report") &&
        JSON.stringify(largeTask).includes("2 years"));
    let otherUserThrew = false;
    try { await serviceA.confirmReport(ctxMember, large.run_id, true); }
    catch (e) { otherUserThrew = e instanceof ReportValidationError; }
    check("only the starter can answer the confirmation", otherUserThrew);
    const largeCore = runCore(binding.instances.get(large.run_id)!.params,
      fakeRunner(binding, large.run_id));
    await sleep(100);
    await serviceA.confirmReport(ctxA, large.run_id, true);
    await waitForStatus(serviceA, ctxA, large.run_id, "waiting_approval");
    const largeWaiting = await serviceA.getReportStatus(ctxA, large.run_id);
    check("confirmed large report builds and waits for approval",
      largeWaiting.status === "waiting_approval" && largeWaiting.summary !== null);
    await serviceA.approveReport(ctxA, large.run_id);
    const largeOutcome = await largeCore;
    check("confirmed large report publishes", largeOutcome.status === "published");

    const declined = await serviceA.startReport(ctxA, 2026, 3);
    const declinedCore = runCore(binding.instances.get(declined.run_id)!.params,
      fakeRunner(binding, declined.run_id));
    await sleep(100);
    await serviceA.confirmReport(ctxA, declined.run_id, false);
    const declinedOutcome = await declinedCore;
    const declinedStatus = await serviceA.getReportStatus(ctxA, declined.run_id);
    check("declining the confirmation cancels before reading sales",
      declinedOutcome.status === "cancelled" && declinedStatus.status === "cancelled" &&
        declinedStatus.summary === null &&
        taskStatusOf(declinedStatus) === "cancelled");

    const removed = await serviceA.startReport(ctxMember, 2026, 2);
    const removedCore = runCore(binding.instances.get(removed.run_id)!.params,
      fakeRunner(binding, removed.run_id));
    await sleep(100);
    members.set("u-member", []);
    await serviceA.confirmReport(ctxMember, removed.run_id, true);
    const removedOutcome = await removedCore;
    const removedStatus = await serviceA.getReportStatus(ctxA, removed.run_id);
    check("starter removed while input_required: cancelled, never continues",
      removedOutcome.status === "cancelled" && removedStatus.status === "cancelled" &&
        (removedStatus.refusal_reason ?? "").includes("no longer a member"));
    members.set("u-member", [{ orgId: ORG_A, orgName: "Maryam's company", role: "member", createdAt: 2 }]);

    console.log("\n-- Cancellation terminates the Workflow run --");
    const toCancel = await serviceA.startReport(ctxA, 2026);
    const cancelled = await serviceA.cancelReport(ctxA, toCancel.run_id);
    check("cancel marks the task cancelled and terminates the instance",
      cancelled.status === "cancelled" &&
        binding.instances.get(toCancel.run_id)?.terminated === true &&
        taskStatusOf(cancelled) === "cancelled");
    const cancelAgain = await serviceA.cancelReport(ctxA, toCancel.run_id);
    check("cancelling a finished task changes nothing", cancelAgain.status === "cancelled");

    console.log("\n-- Through the real MCP server: tool face and task methods --");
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
    const client = new McpClient({ name: "tasks-suite", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const toolList = await client.listTools();
    const toolNames = toolList.tools.map((t) => t.name).sort();
    check("tools/list shows exactly the 29 tools including generate_sales_report",
      toolNames.length === 29 && toolNames.includes("generate_sales_report") &&
        toolNames.includes("start_sales_report") && toolNames.includes("get_report_status"),
      toolNames.join(", "));
    const genTool = toolList.tools.find((t) => t.name === "generate_sales_report") as any;
    check("generate_sales_report links the TaskStatus widget",
      genTool?._meta?.ui?.resourceUri === "ui://widgets/task-status.html");
    const genRes = await client.callTool({
      name: "generate_sales_report",
      arguments: { year: 2026, years: 2 },
    });
    const scGen = genRes.structuredContent as { run_id: string; task: { taskId: string; status: string } };
    check("generate_sales_report returns a task handle in input_required",
      genRes.isError !== true && scGen.task.taskId === scGen.run_id &&
        scGen.task.status === "input_required", scGen.run_id);
    const mcpCore = runCore(binding.instances.get(scGen.run_id)!.params,
      fakeRunner(binding, scGen.run_id));
    await sleep(100);
    // The live wire for tasks/*: the same handler index.ts mounts
    // at /mcp, spoken to in the 2026-07-28 protocol with the tasks
    // extension declared in client capabilities.
    const { createMcpHandler } = await import("agents/mcp/server");
    async function httpCall(method: string, params: Record<string, unknown>) {
      const handler = createMcpHandler(() => buildServer(ctxA, deps), {
        route: "/mcp",
        legacy: "reject",
      });
      const req = new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          ...(typeof params.taskId === "string" ? { "mcp-name": params.taskId } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {
                extensions: { "io.modelcontextprotocol/tasks": {} },
              },
              "io.modelcontextprotocol/clientInfo": { name: "tasks-suite", version: "1.0.0" },
            },
          },
        }),
      });
      const res = await handler(req, {}, {
        waitUntil() {},
        passThroughOnException() {},
      } as never);
      return { status: res.status, body: JSON.parse(await res.text()) as any };
    }
    const discover = await httpCall("server/discover", {});
    check("HTTP server/discover advertises the tasks extension",
      JSON.stringify(discover.body).includes("io.modelcontextprotocol/tasks"),
      JSON.stringify(discover.body).slice(0, 200));
    const getRes = await httpCall("tasks/get", { taskId: scGen.run_id });
    check("tasks/get over HTTP returns input_required with the elicitation",
      JSON.stringify(getRes.body).includes("input_required") &&
        JSON.stringify(getRes.body).includes("confirm_large_report"),
      JSON.stringify(getRes.body).slice(0, 200));
    const updateRes = await httpCall("tasks/update", {
      taskId: scGen.run_id,
      inputResponses: { confirm_large_report: { confirm: true } },
    });
    await waitForStatus(serviceA, ctxA, scGen.run_id, "waiting_approval");
    check("tasks/update confirmation lets the report build",
      updateRes.status === 200 &&
        (await serviceA.getReportStatus(ctxA, scGen.run_id)).status === "waiting_approval",
      JSON.stringify(updateRes.body).slice(0, 200));
    await serviceA.approveReport(ctxA, scGen.run_id);
    const mcpOutcome = await mcpCore;
    const getDone = await httpCall("tasks/get", { taskId: scGen.run_id });
    check("tasks/get after publish returns completed with the result",
      mcpOutcome.status === "published" &&
        JSON.stringify(getDone.body).includes("completed"),
      JSON.stringify(getDone.body).slice(0, 200));
    const cancelRes = await httpCall("tasks/cancel", { taskId: "rep-000000000000" });
    check("tasks/cancel with a made-up handle is refused",
      JSON.stringify(cancelRes.body).includes("error") ||
        JSON.stringify(cancelRes.body).includes("not found"),
      JSON.stringify(cancelRes.body).slice(0, 200));
  } finally {
    await pg.stop().catch(() => undefined);
  }

  console.log(`\n${passed + failed} checks, ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    console.log("Tasks are NOT safe yet. Do not deploy until every check passes.");
    process.exit(1);
  }
  console.log("Tasks expose the Workflow standardly, pause for input, cancel cleanly, and stay inside the company.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
