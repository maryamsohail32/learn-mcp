// Step 12 queues suite: bulk import producer, consumer, isolation.
//
// What is real here: the shipped CSV parser, import service and
// consumer (src/imports.ts) against a real embedded PostgreSQL
// cluster with the shipped migrations (0009 included, 0007 skipped
// locally for pgvector as in the tenancy suite), the shipped
// connector role with forced row-level security, two companies in
// one shared database, and the real MCP server over an in-memory
// transport.
//
// What is faked, honestly: the Cloudflare Queue itself (an
// in-memory list stands in for sendBatch, and this suite calls the
// consumer function directly, including a deliberate redelivery),
// and the membership store (a mutable in-memory map behind the
// shipped MembershipStore interface, so removal mid-import is one
// line; the tenancy suite proves the real D1-backed store). Only
// the deployed Worker proves Cloudflare delivers, retries and
// dead-letters messages; NOTES.md says the same.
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
import type { Membership, MembershipStore, TenantContext } from "../../src/tenant-context";
import { createSettingsService, memorySettingsCache } from "../../src/settings";
import { createPlaybookService } from "../../src/skills";
import { testEmbedder } from "../../src/embed";
import { createRetrievalService, sqlRetrievalStore } from "../../src/retrieval";
import { memoryUserStateRegistry } from "../../src/user-state";
import {
  ImportValidationError,
  createImportService,
  memoryImportQueue,
  parseImportCsv,
  processImportMessage,
  type ImportMessage,
} from "../../src/imports";
import { createReportService, missingReportWorkflow } from "../../src/reports";
import { createEventService, memoryEventQueue } from "../../src/events";
import { buildServer, type ServerDeps } from "../../src/index";
import { runMigrations } from "../../scripts/migrate";
import { COPY_STATEMENTS } from "../../scripts/seed-my-company";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MIGRATIONS_DIR = join(ROOT, "db", "migrations");
const ROLE_FILE = join(ROOT, "db", "connector-role.sql");

const DEMO = "00000000-0000-0000-0000-000000000001";
const ORG_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ORG_C = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const PORT = 5551;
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

function ctxFor(orgId: string, userId: string): TenantContext {
  return {
    orgId,
    orgName: orgId === ORG_A ? "Maryam's company" : "Carol's company",
    userId,
    userName: userId,
    userEmail: `${userId}@example.com`,
    role: "admin",
    tier: "shared",
    bindingName: "HYPERDRIVE",
    requestId: "test-request",
  };
}

async function main(): Promise<void> {
  console.log("== Queues suite: bulk imports, consumer, isolation ==");

  // ---- CSV parsing, no database needed ----
  console.log("\n-- CSV parsing --");
  let headerThrew = false;
  try {
    parseImportCsv("customer,product,qty\nKorangi Supplies,Sugar 5kg,1");
  } catch (error) {
    headerThrew = error instanceof ImportValidationError;
  }
  check("a wrong CSV header is refused with guidance, nothing started", headerThrew);
  const quoted = parseImportCsv(
    'customer,product,quantity,order_date\n"Korangi, Supplies",Sugar 5kg,2,2026-12-01'
  );
  check("a quoted field containing a comma parses as one field",
    quoted.length === 1 && quoted[0].customer === "Korangi, Supplies" && quoted[0].quantity === "2");
  let emptyThrew = false;
  try {
    parseImportCsv("customer,product,quantity,order_date\n");
  } catch (error) {
    emptyThrew = error instanceof ImportValidationError;
  }
  check("a header with no rows is refused", emptyThrew);

  // ---- One real Postgres cluster, two companies, shipped schema ----
  const pg = new EmbeddedPostgres({
    databaseDir: mkdtempSync(join(tmpdir(), "step12-pg-")),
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
    const first4Dir = mkdtempSync(join(tmpdir(), "step12-mig-"));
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
    const ctxA = ctxFor(ORG_A, "u-maryam");
    const ctxC = ctxFor(ORG_C, "u-carol");
    const dataA = createTenantDataLayer(ctxA, pools);
    const dataC = createTenantDataLayer(ctxC, pools);

    // Mutable membership behind the shipped interface.
    const members = new Map<string, Membership[]>([
      ["u-maryam", [{ orgId: ORG_A, orgName: "Maryam's company", role: "admin", createdAt: 1 }]],
      ["u-carol", [{ orgId: ORG_C, orgName: "Carol's company", role: "admin", createdAt: 1 }]],
    ]);
    const store: MembershipStore = {
      listMemberships: async (userId) => members.get(userId) ?? [],
      findRoute: async () => null,
    };

    const orderCount = async (data: typeof dataA, orgId: string) => {
      const rows = await data.run((tx) =>
        tx.query(`SELECT COUNT(*) AS n FROM orders WHERE org_id = $1`, [orgId])
      );
      return Number(rows[0]?.n);
    };

    console.log("\n-- Producer: record, enqueue, answer straight away --");
    const queue = memoryImportQueue();
    const serviceA = createImportService({ data: dataA, queue });
    const csv = [
      "customer,product,quantity,order_date",
      "Korangi Supplies,Wheat Flour 10kg,2,2026-12-10",
      "Gulshan Grocery,Sugar 5kg,1,2026-12-10",
      "Korangi Supplies,Basmati Rice 5kg,1,",
      "Al-Noor Traders,Cooking Oil 1L,3,2026-12-11",
      "No Such Customer,Sugar 5kg,1,2026-12-10",
      "Korangi Supplies,Sugar 5kg,two,2026-12-10",
    ].join("\n");
    const started = await serviceA.startImport(ctxA, csv);
    check("bulk import records 6 rows and queues 1 batch message",
      started.total_rows === 6 && started.batches === 1 && queue.messages.length === 1,
      `${started.import_id}, ${started.total_rows} rows`);
    const msg = queue.messages[0];
    check("the message carries the tenant envelope and row numbers only",
      msg.envelope.orgId === ORG_A && msg.envelope.userId === "u-maryam" &&
        msg.importId === started.import_id && msg.rowNumbers.join(",") === "1,2,3,4,5,6");
    const before = await serviceA.getImportStatus(ctxA, started.import_id);
    check("status before the consumer runs: 6 pending, not finished",
      before.rows_pending === 6 && !before.finished && before.status === "running");

    console.log("\n-- Consumer: valid rows land, bad rows fail with reasons --");
    const eventQueue = memoryEventQueue();
    const registry = memoryUserStateRegistry();
    const eventsFor = (ctx: TenantContext, data: typeof dataA) =>
      createEventService({
        data,
        queue: eventQueue,
        userState: registry.forContext(ctx),
        settingsThreshold: async () => 100000,
      });
    const outcome = await processImportMessage({ store, pools, eventsFor }, msg);
    check("consumer writes 4 orders and fails 2 rows",
      outcome.kind === "processed" && outcome.done === 4 && outcome.failed === 2,
      JSON.stringify(outcome));
    const after = await serviceA.getImportStatus(ctxA, started.import_id);
    check("status after: finished, 4 done, 2 failed, reasons recorded",
      after.finished && after.status === "finished" && after.rows_done === 4 &&
        after.rows_failed === 2 && after.failures.length === 2 &&
        after.failures[0].error.includes("was not found in your company") &&
        after.failures[1].error.includes("not a whole number"),
      after.failures.map((f) => `row ${f.row_number}: ${f.error}`).join("; "));
    check("company A now has 54 orders, company C still has its own 50",
      (await orderCount(dataA, ORG_A)) === 54 && (await orderCount(dataC, ORG_C)) === 50);
    const importEvents = await dataA.run((tx) =>
      tx.query(
        `SELECT event_id, payload FROM sales_events
         WHERE org_id = $1 AND event_type = 'order.created' ORDER BY event_id`,
        [ORG_A]
      )
    );
    check("each imported order emitted order.created, failed rows emitted nothing",
      importEvents.length === 4 &&
        importEvents.every((r) => String(r.event_id).startsWith(`evt-import-${started.import_id}-`)) &&
        eventQueue.messages.length === 4,
      importEvents.map((r) => String(r.event_id)).join(", "));

    console.log("\n-- At-least-once delivery: redelivery creates no duplicates --");
    const again = await processImportMessage({ store, pools, eventsFor }, msg);
    check("the same message delivered again skips every row",
      again.kind === "processed" && again.skipped === 6 && again.done === 0,
      JSON.stringify(again));
    check("order count is unchanged after redelivery",
      (await orderCount(dataA, ORG_A)) === 54);
    const eventsAfterRedelivery = await dataA.run((tx) =>
      tx.query(
        `SELECT COUNT(*) AS n FROM sales_events WHERE org_id = $1 AND event_type = 'order.created'`,
        [ORG_A]
      )
    );
    check("redelivery emits no duplicate order.created events",
      Number(eventsAfterRedelivery[0]?.n) === 4 && eventQueue.messages.length === 4);

    console.log("\n-- Isolation: status and forged envelopes --");
    const serviceC = createImportService({ data: dataC, queue: memoryImportQueue() });
    let statusThrew = false;
    try {
      await serviceC.getImportStatus(ctxC, started.import_id);
    } catch (error) {
      statusThrew = error instanceof ImportValidationError;
    }
    check("company C asking for A's import id gets the same not-found answer", statusThrew);
    const forged: ImportMessage = {
      envelope: { orgId: ORG_C, userId: "u-maryam", requestId: "forged" },
      importId: started.import_id,
      rowNumbers: [1, 2, 3],
    };
    const forgedOutcome = await processImportMessage({ store, pools }, forged);
    check("a forged envelope naming another company is refused, nothing written there",
      forgedOutcome.kind === "refused" && (await orderCount(dataC, ORG_C)) === 50,
      forgedOutcome.kind);

    console.log("\n-- Authority at run time: removal mid-import stops the work --");
    const queue2 = memoryImportQueue();
    const serviceA2 = createImportService({ data: dataA, queue: queue2 });
    const started2 = await serviceA2.startImport(
      ctxA,
      [
        "customer,product,quantity,order_date",
        "Korangi Supplies,Sugar 5kg,1,2026-12-10",
        "Gulshan Grocery,Sugar 5kg,2,2026-12-10",
      ].join("\n")
    );
    members.set("u-maryam", []);
    const refusedOutcome = await processImportMessage({ store, pools }, queue2.messages[0]);
    const refusedStatus = await serviceA2.getImportStatus(ctxA, started2.import_id);
    check("starter removed before the consumer runs: import refused with a reason",
      refusedOutcome.kind === "refused" && refusedStatus.status === "refused" &&
        refusedStatus.rows_refused === 2 && refusedStatus.rows_done === 0 &&
        (refusedStatus.refusal_reason ?? "").includes("no longer a member"),
      refusedStatus.refusal_reason ?? "");
    check("no orders were written for the refused import",
      (await orderCount(dataA, ORG_A)) === 54);
    members.set("u-maryam", [
      { orgId: ORG_A, orgName: "Maryam's company", role: "admin", createdAt: 1 },
    ]);

    console.log("\n-- Failure handling: transient throws, malformed is ignored --");
    const brokenPools: TenantPools = {
      HYPERDRIVE: {
        query: async () => {
          throw new Error("database unreachable");
        },
        withClient: async () => {
          throw new Error("database unreachable");
        },
      },
    };
    let transientThrew = false;
    try {
      await processImportMessage({ store, pools: brokenPools }, msg);
    } catch {
      transientThrew = true;
    }
    check("a transient database failure throws, so the queue retries then dead-letters",
      transientThrew);
    const malformed = await processImportMessage(
      { store, pools },
      { envelope: undefined, importId: 42 } as unknown as ImportMessage
    );
    check("a malformed message is ignored and acked, never retried forever",
      malformed.kind === "ignored");

    console.log("\n-- Through the real MCP server --");
    const queue3 = memoryImportQueue();
    const deps = {
      data: dataA,
      db: undefined,
      store,
      settings: createSettingsService({ data: dataA, cache: memorySettingsCache() }),
      retrieval: createRetrievalService({ store: sqlRetrievalStore(dataA), embedder: testEmbedder() }),
      playbook: createPlaybookService({ data: dataA }),
      userState: memoryUserStateRegistry().forContext(ctxA),
      imports: createImportService({ data: dataA, queue: queue3 }),
      reports: createReportService({ data: dataA, workflow: missingReportWorkflow() }),
    } as unknown as ServerDeps;
    const server = buildServer(ctxA, deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new McpClient({ name: "queues-suite", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const toolNames = (await client.listTools()).tools.map((t) => t.name).sort();
    check("tools/list shows exactly the 33 tools including the two import tools",
      toolNames.length === 33 &&
        toolNames.includes("bulk_import_orders") && toolNames.includes("get_import_status"),
      toolNames.join(", "));
    const bulk = await client.callTool({
      name: "bulk_import_orders",
      arguments: {
        csv: "customer,product,quantity,order_date\nKorangi Supplies,Sugar 5kg,1,2026-12-12",
      },
    });
    const scBulk = bulk.structuredContent as { import_id: string; total_rows: number };
    check("bulk_import_orders through MCP returns an import id and queues the batch",
      bulk.isError !== true && scBulk.total_rows === 1 && queue3.messages.length === 1,
      scBulk.import_id);
    await processImportMessage({ store, pools }, queue3.messages[0]);
    const statusRes = await client.callTool({
      name: "get_import_status",
      arguments: { import_id: scBulk.import_id },
    });
    const scStatus = statusRes.structuredContent as { rows_done: number; finished: boolean };
    check("get_import_status through MCP shows the row done and the import finished",
      statusRes.isError !== true && scStatus.rows_done === 1 && scStatus.finished === true);
  } finally {
    await pg.stop().catch(() => undefined);
  }

  console.log(`\n${passed + failed} checks, ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    console.log("Imports are NOT safe yet. Do not deploy until every check passes.");
    process.exit(1);
  }
  console.log("Imports queue, land once, fail honestly, and stay inside the company.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
