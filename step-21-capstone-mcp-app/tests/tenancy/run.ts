// The cross-tenant suite (book lesson 19.12): act as one company,
// try every way across the line to another company, and pass only
// if every attempt fails.
//
// Run with: npm test
//
// What it runs against (all local, all real):
// - TWO separate PostgreSQL clusters (embedded-postgres binaries),
//   one for the SHARED tenant database and one for the DEDICATED
//   enterprise database, so "routed to the wrong database" is a
//   physical impossibility here, not a flag. Each cluster has its
//   own neondb_owner and its own stockroom_app with a DIFFERENT
//   password, like the two real Neon projects.
// - The control plane (users, organizations, members, tenants) in
//   SQLite through the same Kysely queries the Worker runs on D1,
//   using the shipped D1 schema file (db/d1/0001_auth.sql). D1
//   itself needs the Cloudflare toolchain, so it cannot run here;
//   SQLite is D1's dialect family and every query is the shipped
//   code's own. TENANCY.md states this plainly.
// - The shipped code throughout: the tenant module, the router, the
//   settings service, the members service, the sales/order data
//   layer, the migration runners (including db:migrate:all) and the
//   real MCP server (buildServer) over an in-memory transport.
//
// Three companies: A (shared tier, Maryam), B (enterprise tier,
// Ali, dedicated database), C (shared tier, Carol, same database
// as A). The demo data is seeded into all three, so every company
// holds the same 50 orders: any count above a company's own is a
// leak, and the suite marks one order in B and one in C with a
// unique date so a single foreign row would be visible by name.
//
// Exit code: 0 only when every check passes.

import EmbeddedPostgres from "embedded-postgres";
import { Client } from "pg";
import { DatabaseSync } from "node:sqlite";
import { Kysely } from "kysely";
import { NodeSqliteDialect } from "@better-auth/kysely-adapter/node-sqlite-dialect";
import { Client as McpClient, InMemoryTransport } from "@modelcontextprotocol/client";
import { copyFileSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { createPostgresAdapter } from "../../src/db";
import {
  envelopeMatchesContext,
  forTenant,
  makeEnvelope,
  tenantKey,
  tenantObjectName,
} from "../../src/tenant";
import {
  ForbiddenError,
  TenantAccessError,
  createMembershipStore,
  resolveTenantContext,
  type TenantContext,
} from "../../src/tenant-context";
import { createTenantDataLayer, type TenantPools } from "../../src/router";
import {
  createSettingsService,
  memorySettingsCache,
} from "../../src/settings";
import { inviteMember, removeMember } from "../../src/members";
import { describeSchema } from "../../src/sales";
import {
  createOrder,
  getSalesSummary,
  listOrders,
  type ListOrdersFilters,
} from "../../src/orders";
import { buildServer } from "../../src/index";
import { memoryUserStateRegistry } from "../../src/user-state";
import { createPlaybookService } from "../../src/skills";
import { createImportService, memoryImportQueue } from "../../src/imports";
import { createReportService, missingReportWorkflow } from "../../src/reports";
import { testEmbedder } from "../../src/embed";
import { createRetrievalService, sqlRetrievalStore } from "../../src/retrieval";
import { runMigrations, splitStatements } from "../../scripts/migrate";
import { migrateAll } from "../../scripts/migrate-all";
import { COPY_STATEMENTS } from "../../scripts/seed-my-company";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MIGRATIONS_DIR = join(ROOT, "db", "migrations");
const D1_FILE = join(ROOT, "db", "d1", "0001_auth.sql");
const ROLE_FILE = join(ROOT, "db", "connector-role.sql");

const DEMO = "00000000-0000-0000-0000-000000000001";
const ORG_A = "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"; // Maryam, shared
const ORG_B = "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"; // Ali, enterprise
const ORG_C = "cccccccc-cccc-cccc-cccc-cccccccccccc"; // Carol, shared

const SHARED_PORT = 5545;
const ENT_PORT = 5546;
const OWNER_PW = "ownerpw";
const SHARED_APP_PW = "shared-app-pw";
const ENT_APP_PW = "enterprise-app-pw";

const ownerUrl = (port: number, db: string) =>
  `postgresql://neondb_owner:${OWNER_PW}@127.0.0.1:${port}/${db}`;
const appUrl = (port: number, db: string, pw: string) =>
  `postgresql://stockroom_app:${pw}@127.0.0.1:${port}/${db}`;
const superUrl = (port: number, db = "postgres") => `postgresql://postgres:testpw@127.0.0.1:${port}/${db}`;

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

async function expectThrow(
  name: string,
  fn: () => Promise<unknown>,
  kind: "access" | "forbidden" | "any",
  messagePart?: string
): Promise<void> {
  try {
    await fn();
    check(name, false, "nothing was thrown");
  } catch (error) {
    const e = error as Error;
    const kindOk =
      kind === "any" ||
      (kind === "access" && e instanceof TenantAccessError) ||
      (kind === "forbidden" && e instanceof ForbiddenError);
    const msgOk = !messagePart || e.message.includes(messagePart);
    check(name, kindOk && msgOk, e.message.slice(0, 110));
  }
}

// A migrations directory holding only some of the files, so the
// production order can be mirrored: 0001 to 0004, seed, role, then
// the rest (exactly the order the Steps file gives Maryam).
function partialDir(files: string[], tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `step07-mig-${tag}-`));
  for (const f of files) copyFileSync(join(MIGRATIONS_DIR, f), join(dir, f));
  return dir;
}
const ALL_MIGRATIONS = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
const FIRST4 = ALL_MIGRATIONS.filter((f) => f.slice(0, 4) < "0005");

async function startCluster(port: number, tag: string): Promise<EmbeddedPostgres> {
  const pg = new EmbeddedPostgres({
    databaseDir: mkdtempSync(join(tmpdir(), `step07-pg-${tag}-`)),
    user: "postgres",
    password: "testpw",
    port,
    persistent: false,
    // Postgres refuses to run as root; embedded-postgres can create
    // a postgres user for that case. Only ask when we ARE root (this
    // build sandbox), never on a normal PC or on Windows.
    createPostgresUser: typeof process.getuid === "function" && process.getuid() === 0,
  });
  await pg.initialise();
  await pg.start();
  return pg;
}

async function createDatabase(port: number, db: string): Promise<void> {
  const client = new Client({ connectionString: superUrl(port) });
  await client.connect();
  try {
    await client.query(
      // SUPERUSER, locally only: Neon's project owner role holds
      // project-wide powers (it creates roles and migration 0005's
      // ALTER ROLE ... NOBYPASSRLS runs as the owner; in vanilla
      // Postgres that attribute change is superuser-only). The live
      // step-06 run proved the owner does all of this on Neon. The
      // local owner mirrors it so every shipped file runs unmodified.
      // No isolation check ever acts as the owner: they all run as
      // stockroom_app, which stays NOBYPASSRLS with RLS enforced.
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neondb_owner') THEN
         CREATE ROLE neondb_owner LOGIN PASSWORD '${OWNER_PW}' SUPERUSER; END IF; END $$;`
    );
    await client.query(`CREATE DATABASE ${db} OWNER neondb_owner`);
  } finally {
    await client.end();
  }
}

async function runRoleFile(port: number, db: string, password: string): Promise<void> {
  // The shipped connector-role.sql, exactly as committed, with the
  // placeholder replaced, run by the owner in the business database:
  // the same chair and the same file as the Neon SQL Editor run.
  const sql = readFileSync(ROLE_FILE, "utf8").replaceAll("CHANGE_ME", password);
  const client = new Client({ connectionString: ownerUrl(port, db) });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}

// One business database, set up in the production order.
async function setupBusinessDb(port: number, db: string, appPw: string, orgs: string[]): Promise<void> {
  const owner = createPostgresAdapter(ownerUrl(port, db));
  await runMigrations(owner, partialDir(FIRST4, db), () => {});
  for (const org of orgs) {
    for (const copy of COPY_STATEMENTS) {
      await owner.query(copy.query, [org, DEMO]);
    }
  }
  await runRoleFile(port, db, appPw);
  // 0007 is skipped locally only: the embedded Postgres binaries
  // carry no pgvector extension, so the vector columns cannot be
  // created here. The retrieval suite covers the search logic with
  // the test embedder; live, db:migrate:all applies 0007 to Neon,
  // which has pgvector. NOTES.md states this plainly.
  await runMigrations(owner, MIGRATIONS_DIR, () => {}, ["0007_semantic_search"]);
}

async function main(): Promise<void> {
  console.log("== Cross-tenant suite: two Postgres clusters + SQLite control plane ==");
  const sharedPg = await startCluster(SHARED_PORT, "shared");
  const entPg = await startCluster(ENT_PORT, "enterprise");
  try {
    await createDatabase(SHARED_PORT, "tenantdb");
    await createDatabase(ENT_PORT, "tenantdb");
    await setupBusinessDb(SHARED_PORT, "tenantdb", SHARED_APP_PW, [ORG_A, ORG_C]);
    await setupBusinessDb(ENT_PORT, "tenantdb", ENT_APP_PW, [ORG_B]);

    // ---- Control plane: the shipped D1 schema in SQLite ----
    const sqlite = new DatabaseSync(":memory:");
    for (const stmt of splitStatements(readFileSync(D1_FILE, "utf8"))) {
      sqlite.prepare(stmt).run();
    }
    const control = new Kysely<any>({
      dialect: new NodeSqliteDialect({ database: sqlite }),
    });
    const T = 1_700_000_000_000;
    const addUser = (id: string, name: string, email: string) =>
      control
        .insertInto("user")
        .values({ id, name, email, emailVerified: 0, createdAt: T, updatedAt: T } as never)
        .execute();
    const addOrg = (id: string, name: string, slug: string) =>
      control
        .insertInto("organization")
        .values({ id, name, slug, createdAt: T } as never)
        .execute();
    const addMember = (id: string, orgId: string, userId: string, role: string, createdAt: number) =>
      control
        .insertInto("member")
        .values({ id, organizationId: orgId, userId, role, createdAt } as never)
        .execute();
    await addUser("u-maryam", "Maryam Sohail", "maryam@example.com");
    await addUser("u-ali", "Ali Ahmed", "ali@example.com");
    await addUser("u-carol", "Carol", "carol@example.com");
    await addUser("u-mina", "Mina Member", "mina@example.com");
    await addUser("u-dan", "Dan Admin", "dan@example.com");
    await addOrg(ORG_A, "Maryam's company", "personal-maryam");
    await addOrg(ORG_B, "Ali's company", "personal-ali");
    await addOrg(ORG_C, "Carol's company", "personal-carol");
    await addMember("m-1", ORG_A, "u-maryam", "admin", T + 1000);
    await addMember("m-2", ORG_B, "u-ali", "admin", T + 1000);
    await addMember("m-3", ORG_C, "u-carol", "admin", T + 1000);
    await addMember("m-4", ORG_A, "u-mina", "member", T + 2000);
    await addMember("m-5", ORG_C, "u-dan", "admin", T + 1500);
    await control
      .insertInto("tenants")
      .values({
        org_id: ORG_B,
        tier: "enterprise",
        database_binding: "HYPERDRIVE_ENTERPRISE",
        created_at: T,
        updated_at: T,
      } as never)
      .execute();

    const store = createMembershipStore(control);
    const profile = (name: string, email: string) => ({ name, email });
    const ctxA = await resolveTenantContext(store, { userId: "u-maryam" }, profile("Maryam Sohail", "maryam@example.com"));
    const ctxB = await resolveTenantContext(store, { userId: "u-ali" }, profile("Ali Ahmed", "ali@example.com"));
    const ctxC = await resolveTenantContext(store, { userId: "u-carol" }, profile("Carol", "carol@example.com"));
    const ctxMember = await resolveTenantContext(store, { userId: "u-mina" }, profile("Mina Member", "mina@example.com"));

    const pools: TenantPools = {
      HYPERDRIVE: createPostgresAdapter(appUrl(SHARED_PORT, "tenantdb", SHARED_APP_PW)),
      HYPERDRIVE_ENTERPRISE: createPostgresAdapter(appUrl(ENT_PORT, "tenantdb", ENT_APP_PW)),
    };
    const dataA = createTenantDataLayer(ctxA, pools);
    const dataB = createTenantDataLayer(ctxB, pools);
    const dataC = createTenantDataLayer(ctxC, pools);
    const cacheStore = new Map<string, string>();
    const cache = memorySettingsCache(cacheStore);
    const settingsA = createSettingsService({ data: dataA, cache });
    const settingsB = createSettingsService({ data: dataB, cache });
    const settingsC = createSettingsService({ data: dataC, cache });

    console.log("\n-- Setup: contexts resolve, and the router serves all three companies --");
    check("context A: shared tier, HYPERDRIVE binding, admin",
      ctxA.orgId === ORG_A && ctxA.tier === "shared" && ctxA.bindingName === "HYPERDRIVE" && ctxA.role === "admin",
      `${ctxA.tier}/${ctxA.bindingName}/${ctxA.role}`);
    check("context B: enterprise tier, HYPERDRIVE_ENTERPRISE binding, admin",
      ctxB.orgId === ORG_B && ctxB.tier === "enterprise" && ctxB.bindingName === "HYPERDRIVE_ENTERPRISE" && ctxB.role === "admin",
      `${ctxB.tier}/${ctxB.bindingName}/${ctxB.role}`);
    const sumA = await dataA.run((tx) => getSalesSummary(tx, ORG_A, "month"));
    const sumB = await dataB.run((tx) => getSalesSummary(tx, ORG_B, "month"));
    const sumC = await dataC.run((tx) => getSalesSummary(tx, ORG_C, "month"));
    check("A sees its 50 orders through the router", sumA.totals.orders === 50 && sumA.totals.total_revenue === 635090, `${sumA.totals.orders} orders`);
    check("B sees its 50 orders through the router (dedicated database)", sumB.totals.orders === 50 && sumB.totals.total_revenue === 635090, `${sumB.totals.orders} orders`);
    check("C sees its 50 orders through the router (shared database)", sumC.totals.orders === 50 && sumC.totals.total_revenue === 635090, `${sumC.totals.orders} orders`);
    const schemaB = await dataB.run((tx) => describeSchema(tx, ORG_B));
    const countsB = Object.fromEntries(schemaB.tables.map((t) => [t.name, t.rows]));
    check("describe_schema for B: 50 orders, 132 items, 9 customers, 11 products",
      countsB["orders"] === 50 && countsB["order_items"] === 132 && countsB["customers"] === 9 && countsB["products"] === 11,
      JSON.stringify(countsB));

    // Mark one order in C and one in B with a unique date, as the
    // owner, so a single leaked row would be findable by date.
    const sharedOwner = createPostgresAdapter(ownerUrl(SHARED_PORT, "tenantdb"));
    const entOwner = createPostgresAdapter(ownerUrl(ENT_PORT, "tenantdb"));
    await sharedOwner.query(`UPDATE orders SET order_date = '2026-12-30' WHERE org_id = $1 AND order_id = 'ORD-2026-023'`, [ORG_C]);
    await entOwner.query(`UPDATE orders SET order_date = '2026-12-29' WHERE org_id = $1 AND order_id = 'ORD-2026-023'`, [ORG_B]);

    console.log("\n-- Guessed order IDs, within the shared database and across tiers --");
    const aSeesC = await dataA.run((tx) => listOrders(tx, ORG_A, { dateFrom: "2026-12-30", dateTo: "2026-12-30" }));
    check("as A, C's marked order (same database) is invisible", aSeesC.orders.length === 0 && aSeesC.summary.matching_orders === 0, `${aSeesC.summary.matching_orders} matched`);
    const aSeesB = await dataA.run((tx) => listOrders(tx, ORG_A, { dateFrom: "2026-12-29", dateTo: "2026-12-29" }));
    check("as A, B's marked order (dedicated database) is invisible", aSeesB.orders.length === 0 && aSeesB.summary.matching_orders === 0, `${aSeesB.summary.matching_orders} matched`);
    const bSeesC = await dataB.run((tx) => listOrders(tx, ORG_B, { dateFrom: "2026-12-30", dateTo: "2026-12-30" }));
    check("as B, C's marked order is invisible", bSeesC.orders.length === 0 && bSeesC.summary.matching_orders === 0, `${bSeesC.summary.matching_orders} matched`);
    const guessed = await forTenant(pools.HYPERDRIVE, ORG_A, (tx) =>
      tx.query(`SELECT order_date FROM orders WHERE order_id = 'ORD-2026-023'`, [])
    );
    const guessedDate = guessed[0]?.order_date as unknown as Date;
    check("guessing C's order ID as A returns A's own row, never C's",
      guessed.length === 1 && guessedDate instanceof Date && guessedDate.getFullYear() === 2026 && guessedDate.getMonth() === 0 && guessedDate.getDate() === 7,
      `date ${guessedDate instanceof Date ? guessedDate.toDateString() : String(guessedDate)}`);

    console.log("\n-- A query with its WHERE clause removed (RLS must still block) --");
    const noWhere = await forTenant(pools.HYPERDRIVE, ORG_A, (tx) =>
      tx.query(`SELECT COUNT(*) AS n FROM orders`, [])
    );
    check("whole-table count as A (shared database holds A and C) is A's 50, not 100",
      Number(noWhere[0]?.n) === 50, `${String(noWhere[0]?.n)} rows`);
    const noTenant = await pools.HYPERDRIVE.query(`SELECT COUNT(*) AS n FROM orders`, []);
    check("with no company set, the same count is 0 (fails closed)", Number(noTenant[0]?.n) === 0, `${String(noTenant[0]?.n)} rows`);

    console.log("\n-- Tool arguments that name another company --");
    const forged = { dateFrom: "2026-12-29", dateTo: "2026-12-29", org_id: ORG_B } as unknown as ListOrdersFilters;
    const forgedResult = await dataA.run((tx) => listOrders(tx, ORG_A, forged));
    check("a forged org_id in the arguments is ignored: still A's data only",
      forgedResult.summary.matching_orders === 0, `${forgedResult.summary.matching_orders} matched B's marker date`);

    console.log("\n-- Switching to a company you do not belong to --");
    await expectThrow("Carol's token naming Maryam's company is refused",
      () => resolveTenantContext(store, { userId: "u-carol", orgId: ORG_A }, profile("Carol", "carol@example.com")), "access", "not a member");
    await expectThrow("Maryam's token naming Ali's company is refused",
      () => resolveTenantContext(store, { userId: "u-maryam", orgId: ORG_B }, profile("Maryam Sohail", "maryam@example.com")), "access", "not a member");
    const claimed = await resolveTenantContext(store, { userId: "u-ali", orgId: ORG_B }, profile("Ali Ahmed", "ali@example.com"));
    check("a token naming its OWN company resolves, with the enterprise route",
      claimed.orgId === ORG_B && claimed.tier === "enterprise", `${claimed.tier}`);

    console.log("\n-- Settings and the KV cache: keys carry the company --");
    check("tenantKey builds org-scoped keys, different per company",
      tenantKey(ctxA, "settings") === `org:${ORG_A}:settings` && tenantKey(ctxA, "settings") !== tenantKey(ctxB, "settings"),
      tenantKey(ctxA, "settings"));
    let keyThrew = false;
    try {
      tenantKey(ctxA, "x:settings");
    } catch {
      keyThrew = true;
    }
    check("tenantKey refuses a part containing the separator", keyThrew, "smuggled key shape refused");
    cacheStore.set(tenantKey(ctxB, "settings"), JSON.stringify({ currency: "USD", fiscal_year_start: "2026-01-01", sales_threshold: 1 }));
    const aSettings = await settingsA.get(ctxA);
    check("A's settings read never returns B's cached entry",
      aSettings.settings.currency === "PKR" && aSettings.isDefault, `A got ${aSettings.settings.currency}`);
    const bSettings = await settingsB.get(ctxB);
    check("B's settings read returns B's own cached entry",
      bSettings.settings.currency === "USD" && bSettings.fromCache, `B got ${bSettings.settings.currency}`);
    const savedA = await settingsA.update(ctxA, { currency: "EUR", sales_threshold: 5000 });
    const bCacheAfter = JSON.parse(cacheStore.get(tenantKey(ctxB, "settings")) ?? "{}") as { currency?: string };
    check("A's update refreshes A's cache entry and leaves B's untouched",
      savedA.currency === "EUR" && (JSON.parse(cacheStore.get(tenantKey(ctxA, "settings")) ?? "{}") as { currency?: string }).currency === "EUR" && bCacheAfter.currency === "USD",
      `A=${savedA.currency}, B cache=${String(bCacheAfter.currency)}`);
    const aSettings2 = await settingsA.get(ctxA);
    check("A's next read is the fresh value, served from cache",
      aSettings2.settings.currency === "EUR" && aSettings2.settings.sales_threshold === 5000 && aSettings2.fromCache, `${aSettings2.settings.currency}/${aSettings2.settings.sales_threshold}`);
    const aRow = await sharedOwner.query(`SELECT currency FROM company_settings WHERE org_id = $1`, [ORG_A]);
    const bRowInShared = await sharedOwner.query(`SELECT currency FROM company_settings WHERE org_id = $1`, [ORG_B]);
    check("A's settings row is in the SHARED database; B has no row there",
      aRow.length === 1 && String(aRow[0].currency) === "EUR" && bRowInShared.length === 0, `A rows ${aRow.length}, B rows in shared ${bRowInShared.length}`);
    await settingsB.update(ctxB, { sales_threshold: 777 });
    const bRowInEnt = await entOwner.query(`SELECT sales_threshold FROM company_settings WHERE org_id = $1`, [ORG_B]);
    check("B's settings update lands in the DEDICATED database",
      bRowInEnt.length === 1 && Number(bRowInEnt[0].sales_threshold) === 777, `rows ${bRowInEnt.length}`);

    console.log("\n-- The real MCP server: tools, paging, writes, gates --");
    // Step 11: one in-memory UserState registry shared by every
    // context in this suite, keyed by the real object name
    // (org:<orgId>:user:<userId>), so draft and rate-limit state
    // is isolated exactly the way the Durable Object names isolate
    // it live. The user-state suite proves the rules themselves.
    const userStates = memoryUserStateRegistry();
    const depsFor = (ctx: TenantContext) => {
      const data = createTenantDataLayer(ctx, pools);
      return {
        data,
        db: control,
        store,
        settings: createSettingsService({ data, cache }),
        retrieval: createRetrievalService({ store: sqlRetrievalStore(data), embedder: testEmbedder() }),
        playbook: createPlaybookService({ data }),
        userState: userStates.forContext(ctx),
        imports: createImportService({ data, queue: memoryImportQueue() }),
        reports: createReportService({ data, workflow: missingReportWorkflow() }),
      };
    };
    async function mcpFor(ctx: TenantContext): Promise<McpClient> {
      const server = buildServer(ctx, depsFor(ctx));
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const client = new McpClient({ name: "tenancy-suite", version: "1.0.0" });
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      return client;
    }
    const mcpA = await mcpFor(ctxA);
    const toolList = await mcpA.listTools();
    const toolNames = toolList.tools.map((t) => t.name).sort();
    const expectedTools = [
      "add_policy_document", "add_to_draft", "answer_business_question", "approve_report", "bulk_import_orders", "clear_draft",
      "compare_designs", "create_order", "describe_schema", "find_products",
      "generate_sales_report", "get_company_settings", "get_import_status", "get_report_status", "get_sales_summary", "invite_member", "list_company_members",
      "list_audit_log", "list_my_companies", "list_orders", "open_order_form", "remove_member",
      "list_recent_events", "search_sales_policy", "show_sales_dashboard", "start_sales_report", "submit_draft", "subscribe_to_events", "update_company_playbook",
      "update_company_settings", "view_draft", "get_my_plan", "start_upgrade", "list_stock_levels", "setup_demo_stock", "create_purchase_order", "approve_purchase_order", "receive_purchase_order",
    ].sort();
    check("tools/list shows exactly the 38 tools", JSON.stringify(toolNames) === JSON.stringify(expectedTools), toolNames.join(", "));
    const badInputs = toolList.tools.filter((t) =>
      Object.keys((t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}).some(
        (k) => k === "org_id" || k === "user_id"
      )
    );
    check("no tool accepts org_id or user_id as input", badInputs.length === 0, badInputs.map((t) => t.name).join(", ") || "none");
    const uiMeta = (name: string) =>
      (toolList.tools.find((t) => t.name === name) as any)?._meta?.ui?.resourceUri;
    check("list_orders, get_sales_summary and open_order_form link their widgets",
      uiMeta("list_orders") === "ui://widgets/orders-table.html" &&
      uiMeta("get_sales_summary") === "ui://widgets/sales-chart.html" &&
      uiMeta("open_order_form") === "ui://widgets/order-form.html",
      `${uiMeta("list_orders")}, ${uiMeta("get_sales_summary")}, ${uiMeta("open_order_form")}`);
    const resources = await mcpA.listResources();
    const resourceUris = resources.resources.map((r) => r.uri).sort();
    check("the six ui:// widget resources are registered",
      JSON.stringify(resourceUris) === JSON.stringify([
        "ui://widgets/dashboard.html", "ui://widgets/order-form.html", "ui://widgets/orders-table.html", "ui://widgets/plan-usage.html", "ui://widgets/sales-chart.html", "ui://widgets/task-status.html",
      ]), resourceUris.join(", "));
    const tableRes = await mcpA.readResource({ uri: "ui://widgets/orders-table.html" });
    const tableHtml = String((tableRes.contents[0] as any).text ?? "");
    check("orders table resource is a self-contained MCP App bundle",
      (tableRes.contents[0] as any).mimeType === "text/html;profile=mcp-app" &&
      tableHtml.includes('id="root"') && !tableHtml.includes('src="http'),
      `${(tableRes.contents[0] as any).mimeType}, ${tableHtml.length} chars`);
    const formData = await mcpA.callTool({ name: "open_order_form", arguments: {} });
    const scForm = formData.structuredContent as { customers: { name: string }[]; products: { name: string }[] };
    check("open_order_form returns A's own customers and catalog for the form",
      scForm.customers.length === 9 && scForm.products.length === 11 &&
      scForm.customers.some((c) => c.name === "Korangi Supplies"),
      `${scForm.customers.length} customers, ${scForm.products.length} products`);
    const page1 = await mcpA.callTool({ name: "list_orders", arguments: {} });
    const sc1 = page1.structuredContent as { orders: unknown[]; summary: { matching_orders: number; total_revenue: number }; next_cursor: string };
    const page2 = await mcpA.callTool({ name: "list_orders", arguments: { cursor: sc1.next_cursor } });
    const sc2 = page2.structuredContent as { orders: { order_id: string }[]; next_cursor: string };
    const page3 = await mcpA.callTool({ name: "list_orders", arguments: { cursor: sc2.next_cursor } });
    const sc3 = page3.structuredContent as { orders: { order_id: string }[]; next_cursor: string | null };
    const pageIds = new Set([...(sc1.orders as { order_id: string }[]), ...sc2.orders, ...sc3.orders].map((o) => o.order_id));
    check("paging through the router: 20 + 20 + 10, no repeats, summary 50 and 635,090 PKR",
      sc1.orders.length === 20 && sc2.orders.length === 20 && sc3.orders.length === 10 && pageIds.size === 50 && sc1.summary.matching_orders === 50 && sc1.summary.total_revenue === 635090 && sc3.next_cursor === null,
      `pages ${sc1.orders.length}/${sc2.orders.length}/${sc3.orders.length}, unique ${pageIds.size}`);
    const mcpSettings = await mcpA.callTool({ name: "get_company_settings", arguments: {} });
    const scSettings = mcpSettings.structuredContent as { currency: string; from_cache: boolean };
    check("get_company_settings through MCP returns A's updated settings from cache",
      scSettings.currency === "EUR" && scSettings.from_cache === true, `${scSettings.currency}`);
    const mcpB = await mcpFor(ctxB);
    const created = await mcpB.callTool({
      name: "create_order",
      arguments: { customer: "Korangi Supplies", items: [{ product: "Wheat Flour 10kg", quantity: 2 }, { product: "Basmati Rice 5kg", quantity: 1 }] },
    });
    const scCreated = created.structuredContent as { order_id: string; total: number };
    check("create_order in B (dedicated database) writes ORD-2026-052 for 3,650 PKR",
      created.isError !== true && scCreated.order_id === "ORD-2026-052" && scCreated.total === 3650, `${scCreated.order_id}/${scCreated.total}`);
    const sumB2 = await dataB.run((tx) => getSalesSummary(tx, ORG_B, "month"));
    const sumA2 = await dataA.run((tx) => getSalesSummary(tx, ORG_A, "month"));
    check("after B's write: B has 51 orders, A still has 50",
      sumB2.totals.orders === 51 && sumA2.totals.orders === 50, `B ${sumB2.totals.orders}, A ${sumA2.totals.orders}`);
    const mcpMember = await mcpFor(ctxMember);
    const refused = await mcpMember.callTool({ name: "update_company_settings", arguments: { currency: "USD" } });
    const refusedText = (refused.content as { text?: string }[])[0]?.text ?? "";
    check("a member calling update_company_settings through MCP is refused (403)",
      refused.isError === true && refusedText.includes("403"), refusedText.slice(0, 80));

    console.log("\n-- Member gates at the service level --");
    await expectThrow("a member calling update_company_settings is refused (403)",
      () => settingsA.update(ctxMember, { currency: "USD" }), "forbidden", "403");
    await expectThrow("a member calling invite_member is refused (403)",
      () => inviteMember(control, ctxMember, { email: "new@example.com" }), "forbidden", "403");
    await expectThrow("a member calling remove_member is refused (403)",
      () => removeMember(control, ctxMember, { email: "mina@example.com" }), "forbidden", "403");
    const invitation = await inviteMember(control, ctxA, { email: "invited@example.com" });
    const inviteRows = await control
      .selectFrom("invitation")
      .select(["organizationId", "status", "role", "inviterId"])
      .where("email", "=", "invited@example.com")
      .execute();
    check("an admin's invitation is recorded in the plugin's table, for A's company only",
      inviteRows.length === 1 && String(inviteRows[0].organizationId) === ORG_A && String(inviteRows[0].status) === "pending" && String(inviteRows[0].inviterId) === "u-maryam" && invitation.email === "invited@example.com",
      JSON.stringify(inviteRows[0] ?? {}));

    console.log("\n-- Demotion and removal take effect on the NEXT call --");
    const ctxDan = await resolveTenantContext(store, { userId: "u-dan" }, profile("Dan Admin", "dan@example.com"));
    check("Dan resolves as an admin of C", ctxDan.orgId === ORG_C && ctxDan.role === "admin", `${ctxDan.role}`);
    await control.updateTable("member").set({ role: "member" } as never).where("userId", "=", "u-dan").execute();
    const ctxDan2 = await resolveTenantContext(store, { userId: "u-dan" }, profile("Dan Admin", "dan@example.com"));
    const settingsDan = createSettingsService({ data: createTenantDataLayer(ctxDan2, pools), cache });
    let demoteRefused = false;
    try {
      await settingsDan.update(ctxDan2, { currency: "USD" });
    } catch (error) {
      demoteRefused = error instanceof ForbiddenError;
    }
    check("after demotion, Dan re-resolves as a member and the admin tool refuses him",
      ctxDan2.role === "member" && demoteRefused, `role now ${ctxDan2.role}`);
    const removed = await removeMember(control, ctxA, { email: "mina@example.com" });
    check("an admin removes Mina from A", removed.email === "mina@example.com", removed.email);
    await expectThrow("Mina's next call after removal is refused, token or no token",
      () => resolveTenantContext(store, { userId: "u-mina" }, profile("Mina Member", "mina@example.com")), "access", "not a member of any company");
    await expectThrow("an admin cannot remove herself",
      () => removeMember(control, ctxA, { email: "maryam@example.com" }), "any", "cannot remove yourself");

    console.log("\n-- Tenant envelope and object names --");
    check("tenantObjectName is company-scoped and differs per company",
      tenantObjectName(ctxA) === `org:${ORG_A}` && tenantObjectName(ctxA) !== tenantObjectName(ctxB), tenantObjectName(ctxA));
    const aNoteName = tenantObjectName(ctxA, "note", "42");
    const bNoteName = tenantObjectName(ctxB, "note", "42");
    check("a resource-style name built from A's context can never name B's object",
      aNoteName === `org:${ORG_A}:note:42` && aNoteName !== bNoteName && !aNoteName.startsWith(`org:${ORG_B}:`),
      `${aNoteName} vs ${bNoteName}`);
    const aUserName = tenantObjectName(ctxA, "user", ctxA.userId);
    check("the step 11 UserState name is org:<orgId>:user:<userId> from the verified context",
      aUserName === `org:${ORG_A}:user:${ctxA.userId}`, aUserName);
    const envelope = makeEnvelope(ctxA);
    check("an envelope made for A matches A's context and not B's",
      envelopeMatchesContext(envelope, ctxA) && !envelopeMatchesContext(envelope, ctxB),
      `org ${envelope.orgId.slice(0, 8)}...`);

    console.log("\n-- A write in A stays in A --");
    const createdA = await dataA.run((tx) =>
      createOrder(tx, ORG_A, { customer: "Korangi Supplies", items: [{ product: "Wheat Flour 10kg", quantity: 2 }] })
    );
    const sumA3 = await dataA.run((tx) => getSalesSummary(tx, ORG_A, "month"));
    const sumC2 = await dataC.run((tx) => getSalesSummary(tx, ORG_C, "month"));
    check("create_order in A: total 2,200 PKR, A now has 51 orders",
      createdA.total === 2200 && sumA3.totals.orders === 51, `${createdA.order_id}/${createdA.total}`);
    check("C (same database as A) still has exactly its own 50 orders",
      sumC2.totals.orders === 50 && sumC2.totals.total_revenue === 635090, `${sumC2.totals.orders} orders`);

    console.log("\n-- db:migrate:all across two fresh databases --");
    // Two MORE clusters for this section: a Neon project is its own
    // cluster, and roles live at cluster level, so only a fresh
    // cluster honestly reproduces "the connector role does not
    // exist yet" for a brand new tenant database.
    const migPgA = await startCluster(5548, "mig-shared");
    const migPgB = await startCluster(5549, "mig-enterprise");
    try {
      await createDatabase(5548, "freshdb");
      await createDatabase(5549, "freshdb");
      const freshTargets = [
        { name: "fresh-shared", url: ownerUrl(5548, "freshdb") },
        { name: "fresh-enterprise", url: ownerUrl(5549, "freshdb") },
      ];
      const pass1 = await migrateAll(freshTargets, () => {}, ["0007_semantic_search"]);
      check("first pass on fresh databases: role missing, only 0001 to 0004 applied, guidance given",
        pass1.every((r) => r.roleMissing && r.applied.join(",") === FIRST4.map((f) => f.replace(/\.sql$/, "")).join(",")),
        pass1.map((r) => `${r.name}: ${r.applied.length} applied`).join("; "));
      await runRoleFile(5548, "freshdb", "fresh-shared-pw");
      await runRoleFile(5549, "freshdb", "fresh-enterprise-pw");
      const pass2 = await migrateAll(freshTargets, () => {}, ["0007_semantic_search"]);
      check("second pass: 0005, 0006, 0008, 0009, 0010, 0011, 0012, 0013, 0014 and 0015 applied on BOTH fresh databases",
        pass2.every((r) => !r.roleMissing && r.applied.join(",") === "0005_rls,0006_company_settings,0008_company_playbook,0009_order_imports,0010_reports,0011_report_tasks,0012_events,0013_audit_log,0014_billing,0015_inventory"),
        pass2.map((r) => `${r.name}: ${r.applied.join(",")}`).join("; "));
      const freshSharedOwner = createPostgresAdapter(ownerUrl(5548, "freshdb"));
      const freshEntOwner = createPostgresAdapter(ownerUrl(5549, "freshdb"));
      const migCountS = await freshSharedOwner.query(`SELECT COUNT(*) AS n FROM schema_migrations`, []);
      const migCountE = await freshEntOwner.query(`SELECT COUNT(*) AS n FROM schema_migrations`, []);
      const settingsTableE = await freshEntOwner.query(
        `SELECT COUNT(*) AS n FROM information_schema.tables WHERE table_name = 'company_settings'`, []);
      check("both fresh databases end with all 14 local migrations recorded, settings table present",
        Number(migCountS[0]?.n) === 14 && Number(migCountE[0]?.n) === 14 && Number(settingsTableE[0]?.n) === 1,
        `shared ${String(migCountS[0]?.n)}, enterprise ${String(migCountE[0]?.n)}`);
    } finally {
      await migPgA.stop().catch(() => undefined);
      await migPgB.stop().catch(() => undefined);
    }
  } finally {
    await sharedPg.stop().catch(() => undefined);
    await entPg.stop().catch(() => undefined);
  }

  console.log(`\n${passed + failed} checks, ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    console.log("The data does NOT stay apart yet. Do not deploy until every check passes.");
    process.exit(1);
  }
  console.log("The data stays apart, across tiers, databases, caches and roles.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
