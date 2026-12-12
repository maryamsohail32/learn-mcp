// Seed script: copy the demo company's sales into your own company.
//
// Run with: npm run db:seed -- --org-id <your company id>
//
// The migrations load one year of sales under a demo company, so the
// design can be tested without any real customer data. This script
// copies every demo row into the company you signed in with, so your
// account sees the data in Claude and ChatGPT. It copies in foreign
// key order (categories, customers, products, orders, order items) and
// skips rows that are already there, so running it twice is safe. It
// also copies the two staging tables (the flat spreadsheet and its
// first-normal-form version), so compare_designs can show the old
// design's faults inside your own company, not only in the demo one.
//
// How to find your company id: in Claude or ChatGPT, ask the server
// "What is my company id?" (describe_schema returns it), or read it
// from list_company_members in step 04. It is the long id like
// 550e8400-e29b-41d4-a716-446655440000, not the company name.
//
// The connection string comes from DATABASE_URL in .dev.vars (local
// runs) or from the environment. It is never printed.
//
// Step 06 note (row-level security): this script copies rows from
// the demo company into your company, so one statement reads one
// company's rows and writes another company's rows. That still works
// after migration 0005, and the reason matters: the policies in 0005
// are written TO the connector role (stockroom_app) only, and this
// script connects as the OWNER role, which those policies do not
// bind. The same copy attempted as the connector role would be
// refused, which is exactly the protection the Worker lives under.
// So the order is free: seed a new company before or after 0005.
// (This was verified in local testing: as the owner, the copy moved
// all 466 demo rows into a fresh company with 0005 already applied.)
// If the script below copies zero rows while the demo company has
// rows, it says so plainly instead of pretending it worked.

import { neon } from "@neondatabase/serverless";
import { readFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const DEV_VARS = join(dirname(fileURLToPath(import.meta.url)), "..", ".dev.vars");
const DEMO_ORG_ID = "00000000-0000-0000-0000-000000000001";

// Each copy is INSERT ... SELECT ... ON CONFLICT DO NOTHING, in
// foreign key order, so a second run copies zero rows. $1 is the
// target company, $2 is the demo company. Exported so the test
// harness can run the exact same statements.
export const COPY_STATEMENTS: { table: string; query: string }[] = [
  {
    table: "categories",
    query: `INSERT INTO categories (org_id, category_id, name)
SELECT $1, category_id, name FROM categories WHERE org_id = $2
ON CONFLICT (org_id, category_id) DO NOTHING`,
  },
  {
    table: "customers",
    query: `INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = $2
ON CONFLICT (org_id, customer_id) DO NOTHING`,
  },
  {
    table: "products",
    query: `INSERT INTO products (org_id, product_id, name, category_id, unit_price)
SELECT $1, product_id, name, category_id, unit_price FROM products WHERE org_id = $2
ON CONFLICT (org_id, product_id) DO NOTHING`,
  },
  {
    table: "orders",
    query: `INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT $1, order_id, customer_id, order_date FROM orders WHERE org_id = $2
ON CONFLICT (org_id, order_id) DO NOTHING`,
  },
  {
    table: "order_items",
    query: `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT $1, order_id, product_id, quantity, unit_price FROM order_items WHERE org_id = $2
ON CONFLICT (org_id, order_id, product_id) DO NOTHING`,
  },
  {
    table: "staging.flat_sales",
    query: `INSERT INTO staging.flat_sales (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity, line_total)
SELECT $1, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity, line_total FROM staging.flat_sales WHERE org_id = $2
AND NOT EXISTS (SELECT 1 FROM staging.flat_sales WHERE org_id = $1)`,
  },
  {
    table: "staging.sales_1nf",
    query: `INSERT INTO staging.sales_1nf (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity, line_total)
SELECT $1, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity, line_total FROM staging.sales_1nf WHERE org_id = $2
ON CONFLICT (org_id, order_id, product_name) DO NOTHING`,
  },
];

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

function orgIdFromArgs(): string | null {
  const args = process.argv.slice(2);
  const at = args.indexOf("--org-id");
  if (at !== -1 && args[at + 1]) return args[at + 1];
  const eq = args.find((a) => a.startsWith("--org-id="));
  if (eq) return eq.slice("--org-id=".length);
  return null;
}

async function main() {
  const orgId = orgIdFromArgs();
  if (!orgId) {
    console.error("Usage: npm run db:seed -- --org-id <your company id>");
    console.error("Ask the server 'What is my company id?' in Claude or ChatGPT to find it.");
    process.exit(1);
  }
  if (orgId === DEMO_ORG_ID) {
    console.error("That is the demo company id. Pass your own company id, not the demo one.");
    process.exit(1);
  }
  const databaseUrl = process.env.DATABASE_URL ?? loadDevVars(DEV_VARS).DATABASE_URL;
  if (!databaseUrl) {
    console.error("DATABASE_URL is not set. Put it in .dev.vars (copy .dev.vars.example first) or export it.");
    process.exit(1);
  }
  const sql = neon(databaseUrl);

  // How many demo rows exist, so a zero-copy is honest: if the demo
  // company has rows and this company got none, row-level security
  // (migration 0005) is blocking the copy. See the header note.
  const demoCounts = (await sql.query(
    `SELECT COUNT(*) AS n FROM categories WHERE org_id = $1`,
    [DEMO_ORG_ID]
  )) as { n: string }[];
  const demoHasRows = Number(demoCounts[0]?.n ?? 0) > 0;

  for (const copy of COPY_STATEMENTS) {
    // The Neon HTTP driver does not report how many rows an INSERT
    // copied, so count before and after instead.
    const before = (await sql.query(
      `SELECT COUNT(*) AS n FROM ${copy.table} WHERE org_id = $1`,
      [orgId]
    )) as { n: string }[];
    await sql.query(copy.query, [orgId, DEMO_ORG_ID]);
    const after = (await sql.query(
      `SELECT COUNT(*) AS n FROM ${copy.table} WHERE org_id = $1`,
      [orgId]
    )) as { n: string }[];
    console.log(`${copy.table}: ${before[0].n} -> ${after[0].n} rows in your company`);
    if (demoHasRows && after[0].n === before[0].n && before[0].n === "0") {
      console.log(
        `  WARNING: copied 0 rows into ${copy.table} although the demo company has rows. ` +
          "Check that DATABASE_URL points at the branch you mean, as the owner role: " +
          "this copy runs as the owner, so row-level security cannot be what stopped it."
      );
    }
  }

  const revenue = (await sql.query(
    `SELECT SUM(oi.quantity * oi.unit_price) AS total
FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE o.org_id = $1`,
    [orgId]
  )) as { total: string }[];
  console.log(`Your company now has ${revenue[0]?.total ?? 0} PKR of revenue in the demo data.`);
  console.log("Done. Ask Claude or ChatGPT to list your top products to see it.");
}

// Run only when executed directly (npm run db:seed). The test harness
// imports COPY_STATEMENTS from this file without running the copy.
const isMain =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
