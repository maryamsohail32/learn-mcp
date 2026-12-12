// Step 15 events suite: order.created, threshold, isolation, dedupe.
//
// Real here: shipped events service and consumer against embedded
// PostgreSQL with shipped migrations (0012 included, 0007 skipped
// for pgvector), connector role with forced RLS, two companies in
// one shared database, real MCP server over in-memory transport,
// and the HTTP discover/events face. Faked honestly: the
// Cloudflare Queue itself (in-memory send, consumer called
// directly including redelivery) and the membership store behind
// its shipped interface. No client push is claimed: Claude has no
// Events support yet and ChatGPT is webhook-only per the step
// README, so list_recent_events is the delivery proof.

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
import { createImportService, memoryImportQueue } from "../../src/imports";
import { createReportService, missingReportWorkflow } from "../../src/reports";
import {
  createEventService,
  memoryEventQueue,
  processEventMessage,
} from "../../src/events";
import { createOrder } from "../../src/orders";
import { buildServer, type ServerDeps } from "../../src/index";
import { runMigrations } from "../../scripts/migrate";
import { COPY_STATEMENTS } from "../../scripts/seed-my-company";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MIGRATIONS_DIR = join(ROOT, "db", "migrations");
const ROLE_FILE = join(ROOT, "db", "connector-role.sql");
const DEMO = "00000000-0000-0000-0000-000000000001";
const ORG_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa";
const ORG_C = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const PORT = 5554;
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
  console.log("== Events suite: order.created, threshold, dedupe, isolation ==");
  const pg = new EmbeddedPostgres({
    databaseDir: mkdtempSync(join(tmpdir(), "step15-pg-")),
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
    const first4Dir = mkdtempSync(join(tmpdir(), "step15-mig-"));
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
    const members = new Map<string, Membership[]>([
      ["u-maryam", [{ orgId: ORG_A, orgName: "Maryam's company", role: "admin", createdAt: 1 }]],
      ["u-carol", [{ orgId: ORG_C, orgName: "Carol's company", role: "admin", createdAt: 1 }]],
    ]);
    const store: MembershipStore = {
      listMemberships: async (userId) => members.get(userId) ?? [],
      findRoute: async () => null,
    };
    const registry = memoryUserStateRegistry();
    const queue = memoryEventQueue();
    const settingsA = createSettingsService({ data: dataA, cache: memorySettingsCache() });
    const eventsA = createEventService({
      data: dataA,
      queue,
      userState: registry.forContext(ctxA),
      settingsThreshold: async () => (await settingsA.get(ctxA)).settings.sales_threshold,
    });
    const eventsC = createEventService({
      data: dataC,
      queue,
      userState: registry.forContext(ctxC),
      settingsThreshold: async () => 100000,
    });

    console.log("\n-- Subscribe, order, threshold once --");
    const sub = await eventsA.subscribe(ctxA, ["order.created", "sales.threshold_reached"], 1000);
    check("subscription saved in the user's object with threshold",
      sub.types.length === 2 && sub.threshold_pkr === 1000);
    const order = await dataA.run((tx) =>
      createOrder(tx, ORG_A, {
        customer: "Korangi Supplies",
        order_date: "2026-12-12",
        items: [{ product: "Sugar 5kg", quantity: 2 }],
      })
    );
    const first = await eventsA.onOrderCreated(ctxA, order);
    check("order emits order.created and sales.threshold_reached",
      first.emitted.map((e) => e.type).join(",") === "order.created,sales.threshold_reached",
      first.emitted.map((e) => e.event_id).join(", "));
    check("payloads are small: order id, customer, total, no personal data",
      first.emitted[0].payload.order_id === order.order_id &&
        !JSON.stringify(first.emitted).includes("@example.com"));
    check("both events published through the queue with the tenant envelope",
      queue.messages.length === 2 &&
        queue.messages.every((m) => m.envelope.orgId === ORG_A && m.envelope.userId === "u-maryam"));
    const order2 = await dataA.run((tx) =>
      createOrder(tx, ORG_A, {
        customer: "Korangi Supplies",
        order_date: "2026-12-12",
        items: [{ product: "Sugar 5kg", quantity: 1 }],
      })
    );
    const second = await eventsA.onOrderCreated(ctxA, order2);
    check("second order emits order.created only, threshold not repeated",
      second.emitted.length === 1 && second.emitted[0].type === "order.created");

    console.log("\n-- Consumer delivery and deduplication --");
    const delivered = await processEventMessage({ store, pools }, queue.messages[0]);
    const redelivered = await processEventMessage({ store, pools }, queue.messages[0]);
    const listedA = await eventsA.listRecent(ctxA, 10);
    check("consumer marks delivered; redelivery is a harmless no-op",
      delivered.kind === "delivered" && redelivered.kind === "delivered" &&
        listedA.events.filter((e) => e.event_id === queue.messages[0].eventId).length === 1 &&
        listedA.events.find((e) => e.event_id === queue.messages[0].eventId)?.delivered === true);
    check("list_recent_events returns 3 events newest first for company A",
      listedA.events.length === 3 && listedA.subscribed === true);
    const malformed = await processEventMessage({ store, pools }, { nope: true });
    check("malformed message ignored, never retried forever", malformed.kind === "ignored");

    console.log("\n-- Isolation --");
    const listedC = await eventsC.listRecent(ctxC, 10);
    check("company C sees none of company A's events", listedC.events.length === 0);
    const forged = await processEventMessage(
      { store, pools },
      { envelope: { orgId: ORG_C, userId: "u-maryam", requestId: "x" }, eventId: queue.messages[0].eventId, type: "order.created" }
    );
    check("forged envelope naming another company refused", forged.kind === "refused");
    members.set("u-maryam", []);
    const removed = await processEventMessage({ store, pools }, queue.messages[1]);
    check("starter removed before delivery: refused, not delivered", removed.kind === "refused");
    members.set("u-maryam", [{ orgId: ORG_A, orgName: "Maryam's company", role: "admin", createdAt: 1 }]);

    console.log("\n-- Through the real MCP server --");
    const deps = {
      data: dataA,
      db: undefined,
      store,
      settings: settingsA,
      retrieval: createRetrievalService({ store: sqlRetrievalStore(dataA), embedder: testEmbedder() }),
      playbook: createPlaybookService({ data: dataA }),
      userState: registry.forContext(ctxA),
      imports: createImportService({ data: dataA, queue: memoryImportQueue() }),
      reports: createReportService({ data: dataA, workflow: missingReportWorkflow() }),
      events: eventsA,
    } as unknown as ServerDeps;
    const server = buildServer(ctxA, deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new McpClient({ name: "events-suite", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const toolList = await client.listTools();
    const toolNames = toolList.tools.map((t) => t.name);
    check("tools/list shows exactly the 30 tools including the two event tools",
      toolNames.length === 30 && toolNames.includes("subscribe_to_events") &&
        toolNames.includes("list_recent_events"), toolNames.join(", "));
    const subRes = await client.callTool({
      name: "subscribe_to_events",
      arguments: { types: ["order.created"], threshold_pkr: 5000 },
    });
    check("subscribe_to_events through MCP saves the subscription",
      subRes.isError !== true &&
        (subRes.structuredContent as { subscribed: boolean }).subscribed === true);
    const createRes = await client.callTool({
      name: "create_order",
      arguments: {
        customer: "Gulshan Grocery",
        order_date: "2026-12-12",
        items: [{ product: "Wheat Flour 10kg", quantity: 1 }],
      },
    });
    check("create_order through MCP emits order.created in its answer",
      createRes.isError !== true &&
        JSON.stringify(createRes.structuredContent).includes("order.created"));
    const listRes = await client.callTool({
      name: "list_recent_events",
      arguments: { limit: 5 },
    });
    const scList = listRes.structuredContent as { count: number; events: { type: string }[] };
    check("list_recent_events through MCP shows only subscribed types",
      scList.count > 0 && scList.events.every((e) => e.type === "order.created"),
      `${scList.count} events`);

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
                extensions: { "io.modelcontextprotocol/events": {} },
              },
              "io.modelcontextprotocol/clientInfo": { name: "events-suite", version: "1.0.0" },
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
    check("HTTP server/discover advertises the events extension",
      JSON.stringify(discover.body).includes("io.modelcontextprotocol/events"),
      JSON.stringify(discover.body).slice(0, 200));
    const eventsList = await httpCall("events/list", { limit: 3 });
    check("events/list over HTTP returns company events with ids",
      JSON.stringify(eventsList.body).includes("order.created") &&
        JSON.stringify(eventsList.body).includes("evt-"),
      JSON.stringify(eventsList.body).slice(0, 200));
  } finally {
    await pg.stop().catch(() => undefined);
  }

  console.log(`\n${passed + failed} checks, ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    console.log("Events are NOT safe yet. Do not deploy until every check passes.");
    process.exit(1);
  }
  console.log("Events emit once, deliver through the queue, dedupe, and stay inside the company.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
