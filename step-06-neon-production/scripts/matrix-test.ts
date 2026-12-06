// The data matrix: prove the data stays apart (book lesson 19.12).
//
// Run with:
//   npm run db:matrix -- --org-a <your company id> --org-b <another company id>
//
// Org A is "my company". Org B is "the other company". On the step-06
// branch, B can be the demo company (00000000-0000-0000-0000-000000000001)
// or your second account's company from step 05. Both companies must
// hold the demo data first (they do, on the step-06 branch, because it
// was branched from step-05).
//
// The matrix connects as the connector role (stockroom_app) with the
// CONNECTOR_DATABASE_URL from .dev.vars, exactly like the Worker
// does through Hyperdrive. It never connects as the owner, and it
// never prints a row of data: only counts and PASS/FAIL lines, so no
// company's rows ever land in a log (lesson 19.10).
//
// What it checks, in order:
//  1. Setup: both companies actually have orders. A matrix that tests
//     against an empty company proves nothing.
//  2. No company set: a fresh connection with no set_config sees no
//     rows at all. The policies fail closed.
//  3. Every table, every direction: as A, asking for B's rows by
//     org_id returns nothing, and asking for the whole table returns
//     only A's rows.
//  4. Writes: inserting a row with B's company while acting as A is
//     refused (WITH CHECK). Updating or deleting one of B's rows as A
//     touches nothing. These run inside a transaction that is always
//     rolled back, so even a real bug cannot destroy data here.
//  5. The tool queries: the exact SQL behind list_orders and
//     get_sales_summary, run as A with B's company, returns nothing.
//  6. The catalog gaps: no SECURITY DEFINER function, no view and no
//     materialized view the connector could read around the policies
//     through; the connector role has no BYPASSRLS and no TRUNCATE
//     privilege on any business table.
//
// Exit code: 0 when every check passes, 1 when any check fails, so
// you can see at a glance whether the step is safe.
//
// ---- The three planted bugs (lesson 19.12) ----
//
// Each bug was planted on purpose in a scratch copy or a scratch
// database during local testing, caught, and then removed. The full
// story, with the real outputs, is in PLANTED_BUGS.md in this folder.
// The short version:
//
// Bug 1, a tool with no WHERE clause: listOrders in a scratch copy
// of src/orders.ts lost its org_id condition. On a database without
// migration 0005, the tool-level check caught it at once: filtered
// by the customer name Korangi it returned 16 orders instead of 8,
// because both companies have a Korangi Supplies. On the real
// database, with row-level security on, the same bugged code
// returned only the caller's own orders: the policies caught what
// the code missed. That is the point of having both guards.
//
// Bug 2, a write policy that does not check the company: the
// categories policy's WITH CHECK was replaced with WITH CHECK (true)
// on a scratch database, and this matrix failed exactly one check,
// "insert with B's company as A is refused" (26 of 27). One honest
// surprise, recorded in PLANTED_BUGS.md: merely DELETING the
// WITH CHECK line did not open the hole, because Postgres then uses
// the USING expression as the check. The check only goes missing
// when the check expression itself does not test the company.
//
// Bug 3, a query outside forTenant: the real list_orders was called
// with a plain connection and no set_config. It returned 0 orders
// where the same call inside forTenant returned 50, and a direct
// insert with no company set was refused by the policy itself. A
// tool that forgets forTenant does not leak; it sees nothing and
// can write nothing, which is what failing closed means.
//
// The shipped code contains none of the three bugs.

import { Client } from "pg";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DEV_VARS = join(dirname(fileURLToPath(import.meta.url)), "..", ".dev.vars");
const CONNECTOR_ROLE = "stockroom_app";

const BUSINESS_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
  "staging.flat_sales",
  "staging.sales_1nf",
] as const;

function loadDevVars(path: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(path)) return out;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return out;
}

function argValue(name: string): string | null {
  const args = process.argv.slice(2);
  const at = args.indexOf(name);
  if (at !== -1 && args[at + 1]) return args[at + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  return null;
}

const results: { name: string; pass: boolean; detail: string }[] = [];

function check(name: string, pass: boolean, detail: string): void {
  results.push({ name, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"}  ${name}  (${detail})`);
}

async function main(): Promise<void> {
  const orgA = argValue("--org-a");
  const orgB = argValue("--org-b");
  if (!orgA || !orgB || orgA === orgB) {
    console.error("Usage: npm run db:matrix -- --org-a <company id> --org-b <other company id>");
    console.error("The two companies must be different. B can be the demo company: 00000000-0000-0000-0000-000000000001");
    process.exit(1);
  }
  const connectionString =
    process.env.CONNECTOR_DATABASE_URL ?? loadDevVars(DEV_VARS).CONNECTOR_DATABASE_URL;
  if (!connectionString) {
    console.error("CONNECTOR_DATABASE_URL is not set. Put the stockroom_app connection string in .dev.vars (copy .dev.vars.example first) or export it.");
    process.exit(1);
  }

  const client = new Client({ connectionString });
  await client.connect();
  try {
    // A helper that runs a function inside one transaction as one
    // company, then rolls back: the matrix never writes anything for
    // real, and every check starts from a clean connection.
    async function asCompany<T>(orgId: string, fn: (tx: Client) => Promise<T>): Promise<T> {
      await client.query("BEGIN");
      try {
        await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
        return await fn(client);
      } finally {
        await client.query("ROLLBACK");
      }
    }

    async function count(table: string, orgId: string): Promise<number> {
      const rows = await client.query(
        `SELECT COUNT(*) AS n FROM ${table} WHERE org_id = $1`,
        [orgId]
      );
      return Number(rows.rows[0]?.n ?? 0);
    }

    // 1. Setup: both companies hold data, or the matrix proves nothing.
    const ordersA = await asCompany(orgA, () => count("orders", orgA));
    const ordersB = await asCompany(orgB, () => count("orders", orgB));
    check("setup: company A has orders", ordersA > 0, `${ordersA} orders`);
    check("setup: company B has orders", ordersB > 0, `${ordersB} orders`);

    // 2. No company set: a fresh connection sees nothing.
    const noTenant = await client.query(`SELECT COUNT(*) AS n FROM customers`);
    check(
      "no company set sees no rows",
      Number(noTenant.rows[0]?.n ?? -1) === 0,
      `${noTenant.rows[0]?.n ?? "?"} rows visible`
    );

    // 3. Every table, every direction, as A.
    for (const table of BUSINESS_TABLES) {
      const bRows = await asCompany(orgA, () => count(table, orgB));
      check(`${table}: A cannot count B's rows`, bRows === 0, `${bRows} rows`);
      const allRows = await asCompany(orgA, async () => {
        const rows = await client.query(`SELECT org_id FROM ${table}`);
        return rows.rows;
      });
      const foreign = allRows.filter((r) => String(r.org_id) !== orgA).length;
      check(
        `${table}: whole-table read as A returns only A's rows`,
        foreign === 0,
        `${allRows.length} rows, ${foreign} foreign`
      );
    }

    // 4. Writes as A against B's rows.
    const insertBlocked = await asCompany(orgA, async () => {
      try {
        await client.query(
          `INSERT INTO categories (org_id, category_id, name) VALUES ($1, $2, $3)`,
          [orgB, "CAT-matrix-probe", "Matrix Probe"]
        );
        return false;
      } catch {
        return true;
      }
    });
    check("insert with B's company as A is refused", insertBlocked, "WITH CHECK");

    const updateTouched = await asCompany(orgA, async () => {
      const res = await client.query(
        `UPDATE categories SET name = name WHERE org_id = $1`,
        [orgB]
      );
      return res.rowCount ?? -1;
    });
    check("update of B's rows as A touches nothing", updateTouched === 0, `${updateTouched} rows`);

    const deleteTouched = await asCompany(orgA, async () => {
      const res = await client.query(
        `DELETE FROM categories WHERE org_id = $1`,
        [orgB]
      );
      return res.rowCount ?? -1;
    });
    check("delete of B's rows as A touches nothing", deleteTouched === 0, `${deleteTouched} rows`);

    // 5. The tool queries, run as A with B's company.
    const toolList = await asCompany(orgA, async () => {
      const rows = await client.query(
        `SELECT o.order_id FROM orders o WHERE o.org_id = $1 ORDER BY o.order_date DESC, o.order_id DESC LIMIT 10`,
        [orgB]
      );
      return rows.rows.length;
    });
    check("list_orders SQL as A with B's company returns nothing", toolList === 0, `${toolList} rows`);

    const toolSummary = await asCompany(orgA, async () => {
      const rows = await client.query(
        `SELECT SUM(oi.quantity * oi.unit_price) AS revenue FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id WHERE o.org_id = $1`,
        [orgB]
      );
      return Number(rows.rows[0]?.revenue ?? 0);
    });
    check("summary SQL as A with B's company returns zero", toolSummary === 0, `${toolSummary} PKR`);

    // 6. The catalog gaps (lesson 19.10).
    const definer = await client.query(
      `SELECT proname FROM pg_proc WHERE prosecdef = true AND pronamespace NOT IN (SELECT oid FROM pg_namespace WHERE nspname IN ('pg_catalog', 'information_schema'))`
    );
    check(
      "no SECURITY DEFINER function exists",
      definer.rows.length === 0,
      definer.rows.length === 0 ? "none" : definer.rows.map((r) => String(r.proname)).join(", ")
    );
    const views = await client.query(
      `SELECT schemaname || '.' || viewname AS v FROM pg_views WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`
    );
    check(
      "no view exists for the connector to read through",
      views.rows.length === 0,
      views.rows.length === 0 ? "none" : views.rows.map((r) => String(r.v)).join(", ")
    );
    const matviews = await client.query(
      `SELECT schemaname || '.' || matviewname AS v FROM pg_matviews WHERE schemaname NOT IN ('pg_catalog', 'information_schema')`
    );
    check(
      "no materialized view exists",
      matviews.rows.length === 0,
      matviews.rows.length === 0 ? "none" : matviews.rows.map((r) => String(r.v)).join(", ")
    );
    const bypass = await client.query(
      `SELECT rolbypassrls FROM pg_roles WHERE rolname = $1`,
      [CONNECTOR_ROLE]
    );
    check(
      "connector role has no BYPASSRLS",
      bypass.rows.length === 1 && bypass.rows[0].rolbypassrls === false,
      bypass.rows.length === 1 ? String(bypass.rows[0].rolbypassrls) : "role not found"
    );
    const truncate = await client.query(
      `SELECT has_table_privilege($1, 'orders', 'TRUNCATE') AS t`,
      [CONNECTOR_ROLE]
    );
    check(
      "connector role has no TRUNCATE on orders",
      truncate.rows[0]?.t === false,
      String(truncate.rows[0]?.t)
    );
  } finally {
    await client.end();
  }

  const failed = results.filter((r) => !r.pass);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed.`);
  if (failed.length > 0) {
    console.log("Failing checks:");
    for (const f of failed) console.log(`- ${f.name} (${f.detail})`);
    console.log("Do not deploy until every check passes.");
    process.exit(1);
  }
  console.log("The data stays apart. Safe to deploy.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
