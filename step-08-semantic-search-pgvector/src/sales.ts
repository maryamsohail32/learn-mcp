// The sales database: fixed SQL for the three read-only tools.
//
// The rule of this step: the model never writes SQL. Every question
// below is a query I wrote and reviewed, with exactly one parameter,
// the signed-in user's company id ($1). The model only picks WHICH
// question to ask, from an enum. A tool argument can never change the
// shape of a query, only which fixed query runs.
//
// All money is in PKR. All queries are scoped with org_id = $1, so a
// company only ever sees its own rows. The demo data lives under the
// demo company id; the seed script copies it into a real company.

import { num, rowsAsNumbers, type QueryClient } from "./db";

export const DEMO_ORG_ID = "00000000-0000-0000-0000-000000000001";

export const QUESTION_KEYS = [
  "monthly_revenue",
  "top_products",
  "best_customers",
  "revenue_by_category",
  "orders_by_city",
  "top_customers_by_orders",
  "average_order_value",
  "products_never_ordered",
  "monthly_orders",
  "revenue_by_month_and_category",
] as const;

export type QuestionKey = (typeof QUESTION_KEYS)[number];

interface Question {
  title: string;
  description: string;
  // The columns that hold money or counts, normalized to JSON numbers.
  numericKeys: string[];
  // The fixed query against the normalized tables. $1 is the org id.
  sql: string;
  // The same question against staging.flat_sales, or null when the flat
  // table cannot answer it at all (products_never_ordered).
  flatSql: string | null;
  flatCannotAnswer?: string;
}

const QUESTIONS: Record<QuestionKey, Question> = {
  monthly_revenue: {
    title: "Monthly revenue",
    description: "Total revenue for each month of the year, in PKR.",
    numericKeys: ["year", "month", "revenue"],
    sql: `SELECT EXTRACT(YEAR FROM o.order_date) AS year, EXTRACT(MONTH FROM o.order_date) AS month, SUM(oi.quantity * oi.unit_price) AS revenue
FROM orders o
JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE o.org_id = $1
GROUP BY year, month
ORDER BY 1, 2`,
    flatSql: `SELECT EXTRACT(YEAR FROM order_date) AS year, EXTRACT(MONTH FROM order_date) AS month, SUM(line_total) AS revenue
FROM staging.flat_sales
WHERE org_id = $1
GROUP BY year, month
ORDER BY 1, 2`,
  },
  top_products: {
    title: "Top products",
    description: "The 10 products that earned the most revenue, with units sold.",
    numericKeys: ["revenue", "units"],
    sql: `SELECT p.name AS product, SUM(oi.quantity * oi.unit_price) AS revenue, SUM(oi.quantity) AS units
FROM order_items oi
JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
WHERE oi.org_id = $1
GROUP BY p.name
ORDER BY revenue DESC
LIMIT 10`,
    flatSql: `SELECT product_name AS product, SUM(line_total) AS revenue, SUM(quantity) AS units
FROM staging.flat_sales
WHERE org_id = $1
GROUP BY product_name
ORDER BY revenue DESC
LIMIT 10`,
  },
  best_customers: {
    title: "Best customers",
    description: "The 10 customers who spent the most, with their city and order count.",
    numericKeys: ["total_spent", "orders"],
    sql: `SELECT c.name AS customer, c.email AS email, c.city AS city, SUM(oi.quantity * oi.unit_price) AS total_spent, COUNT(DISTINCT o.order_id) AS orders
FROM orders o
JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE o.org_id = $1
GROUP BY c.name, c.email, c.city
ORDER BY total_spent DESC
LIMIT 10`,
    flatSql: `SELECT customer_name AS customer, customer_email AS email, customer_city AS city, SUM(line_total) AS total_spent, COUNT(DISTINCT order_id) AS orders
FROM staging.flat_sales
WHERE org_id = $1
GROUP BY customer, email, city
ORDER BY total_spent DESC
LIMIT 10`,
  },
  revenue_by_category: {
    title: "Revenue by category",
    description: "Total revenue for each product category.",
    numericKeys: ["revenue"],
    sql: `SELECT cat.name AS category, SUM(oi.quantity * oi.unit_price) AS revenue
FROM order_items oi
JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
WHERE oi.org_id = $1
GROUP BY cat.name
ORDER BY revenue DESC`,
    flatSql: `SELECT product_category AS category, SUM(line_total) AS revenue
FROM staging.flat_sales
WHERE org_id = $1
GROUP BY category
ORDER BY revenue DESC`,
  },
  orders_by_city: {
    title: "Orders by city",
    description: "How many orders came from each customer city.",
    numericKeys: ["orders"],
    sql: `SELECT c.city AS city, COUNT(DISTINCT o.order_id) AS orders
FROM orders o
JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
WHERE o.org_id = $1
GROUP BY c.city
ORDER BY orders DESC`,
    flatSql: `SELECT customer_city AS city, COUNT(DISTINCT order_id) AS orders
FROM staging.flat_sales
WHERE org_id = $1
GROUP BY city
ORDER BY orders DESC`,
  },
  top_customers_by_orders: {
    title: "Top customers by orders",
    description: "The 10 customers with the most orders, with what they spent.",
    numericKeys: ["orders", "total_spent"],
    sql: `SELECT c.name AS customer, c.email AS email, COUNT(DISTINCT o.order_id) AS orders, SUM(oi.quantity * oi.unit_price) AS total_spent
FROM orders o
JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE o.org_id = $1
GROUP BY c.name, c.email
ORDER BY orders DESC, total_spent DESC
LIMIT 10`,
    flatSql: `SELECT customer_name AS customer, customer_email AS email, COUNT(DISTINCT order_id) AS orders, SUM(line_total) AS total_spent
FROM staging.flat_sales
WHERE org_id = $1
GROUP BY customer, email
ORDER BY orders DESC, total_spent DESC
LIMIT 10`,
  },
  average_order_value: {
    title: "Average order value",
    description: "How many orders there are, total revenue, and the average order value in PKR.",
    numericKeys: ["orders", "total_revenue", "average_order_value"],
    sql: `SELECT COUNT(DISTINCT o.order_id) AS orders, SUM(oi.quantity * oi.unit_price) AS total_revenue, SUM(oi.quantity * oi.unit_price) / COUNT(DISTINCT o.order_id) AS average_order_value
FROM orders o
JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE o.org_id = $1`,
    flatSql: `SELECT COUNT(DISTINCT order_id) AS orders, SUM(line_total) AS total_revenue, SUM(line_total) / COUNT(DISTINCT order_id) AS average_order_value
FROM staging.flat_sales
WHERE org_id = $1`,
  },
  products_never_ordered: {
    title: "Products never ordered",
    description: "Products in the catalog that no order ever included.",
    numericKeys: ["unit_price"],
    sql: `SELECT p.name AS product, cat.name AS category, p.unit_price AS unit_price
FROM products p
JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
LEFT JOIN order_items oi ON oi.org_id = p.org_id AND oi.product_id = p.product_id
WHERE p.org_id = $1 AND oi.product_id IS NULL
ORDER BY p.name`,
    flatSql: null,
    flatCannotAnswer:
      "The flat table cannot answer this question at all: a product only exists on an order line there, so a product with no orders has nowhere to live. That is the insert anomaly. The normalized design keeps products in their own table, so it can hold a product nobody ordered yet.",
  },
  monthly_orders: {
    title: "Monthly orders",
    description: "How many orders were placed in each month.",
    numericKeys: ["year", "month", "orders"],
    sql: `SELECT EXTRACT(YEAR FROM o.order_date) AS year, EXTRACT(MONTH FROM o.order_date) AS month, COUNT(DISTINCT o.order_id) AS orders
FROM orders o
WHERE o.org_id = $1
GROUP BY year, month
ORDER BY 1, 2`,
    flatSql: `SELECT EXTRACT(YEAR FROM order_date) AS year, EXTRACT(MONTH FROM order_date) AS month, COUNT(DISTINCT order_id) AS orders
FROM staging.flat_sales
WHERE org_id = $1
GROUP BY year, month
ORDER BY 1, 2`,
  },
  revenue_by_month_and_category: {
    title: "Revenue by month and category",
    description: "Revenue for each month, broken down by product category.",
    numericKeys: ["year", "month", "revenue"],
    sql: `SELECT EXTRACT(YEAR FROM o.order_date) AS year, EXTRACT(MONTH FROM o.order_date) AS month, cat.name AS category, SUM(oi.quantity * oi.unit_price) AS revenue
FROM orders o
JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
WHERE o.org_id = $1
GROUP BY year, month, category
ORDER BY 1, 2, 3`,
    flatSql: `SELECT EXTRACT(YEAR FROM order_date) AS year, EXTRACT(MONTH FROM order_date) AS month, product_category AS category, SUM(line_total) AS revenue
FROM staging.flat_sales
WHERE org_id = $1
GROUP BY year, month, category
ORDER BY 1, 2, 3`,
  },
};

export function getQuestion(key: QuestionKey): Question {
  return QUESTIONS[key];
}

// A month label from the year and month numbers, so the model sees
// "2026-03" instead of two separate numbers.
function withMonthLabel(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map((row) => {
    if (typeof row.year === "number" && typeof row.month === "number") {
      const { year, month, ...rest } = row;
      return {
        month: `${year}-${String(month).padStart(2, "0")}`,
        ...rest,
      };
    }
    return row;
  });
}

export async function runQuestion(
  sql: QueryClient,
  orgId: string,
  key: QuestionKey
): Promise<Record<string, unknown>[]> {
  const q = QUESTIONS[key];
  const rows = await sql.query(q.sql, [orgId]);
  return withMonthLabel(rowsAsNumbers(rows, q.numericKeys));
}

export async function runFlatQuestion(
  sql: QueryClient,
  orgId: string,
  key: QuestionKey
): Promise<Record<string, unknown>[] | null> {
  const q = QUESTIONS[key];
  if (!q.flatSql) return null;
  const rows = await sql.query(q.flatSql, [orgId]);
  return withMonthLabel(rowsAsNumbers(rows, q.numericKeys));
}

// ---- The anomalies, read live from the flat table ----
//
// These are the same three anomalies the README asks for, measured on
// the real data instead of asserted from memory. compare_designs runs
// them on every call so the numbers are always current.

export interface AnomalyReport {
  multiProductCells: number;
  customersWithTwoCities: { customer: string; email: string; cities: number }[];
  productsWithTwoPrices: { product: string; prices: number }[];
  phantomProductsInTopList: number;
}

export async function findAnomalies(sql: QueryClient, orgId: string): Promise<AnomalyReport> {
  const multi = await sql.query(
    `SELECT COUNT(*) AS n FROM staging.flat_sales WHERE org_id = $1 AND product_name LIKE '%;%'`,
    [orgId]
  );
  const cityRows = await sql.query(
    `SELECT customer_name AS customer, customer_email AS email, COUNT(DISTINCT customer_city) AS cities
FROM staging.flat_sales
WHERE org_id = $1
GROUP BY customer, email`,
    [orgId]
  );
  const priceRows = await sql.query(
    `SELECT product_name AS product, COUNT(DISTINCT unit_price) AS prices
FROM staging.flat_sales
WHERE org_id = $1 AND product_name NOT LIKE '%;%'
GROUP BY product`,
    [orgId]
  );
  return {
    multiProductCells: num(multi[0]?.n),
    customersWithTwoCities: cityRows
      .filter((r) => num(r.cities) > 1)
      .map((r) => ({
        customer: String(r.customer ?? ""),
        email: String(r.email ?? ""),
        cities: num(r.cities),
      })),
    productsWithTwoPrices: priceRows
      .filter((r) => num(r.prices) > 1)
      .map((r) => ({
        product: String(r.product ?? ""),
        prices: num(r.prices),
      })),
    phantomProductsInTopList: num(multi[0]?.n),
  };
}

export interface CompareResult {
  question: QuestionKey;
  title: string;
  normalizedRows: Record<string, unknown>[];
  flatRows: Record<string, unknown>[] | null;
  flatCannotAnswer?: string;
  anomalies: AnomalyReport;
  differences: string[];
}

function rowsEqual(a: Record<string, unknown>[], b: Record<string, unknown>[]): boolean {
  // Order-insensitive: the answers are equal when they hold the same
  // rows, whatever order the database returned them in.
  const sorted = (rows: Record<string, unknown>[]) =>
    rows.map((r) => JSON.stringify(r)).sort();
  return JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));
}

export async function compareDesigns(
  sql: QueryClient,
  orgId: string,
  key: QuestionKey
): Promise<CompareResult> {
  const q = QUESTIONS[key];
  const normalized = await runQuestion(sql, orgId, key);
  const flat = await runFlatQuestion(sql, orgId, key);
  const anomalies = await findAnomalies(sql, orgId);
  const differences: string[] = [];

  if (flat === null) {
    differences.push(
      q.flatCannotAnswer ?? "The flat table cannot answer this question."
    );
  } else if (rowsEqual(normalized, flat)) {
    differences.push(
      "The two designs give the same answer for this question. The totals agree, which is expected: normalization moves facts, it does not change them."
    );
  } else {
    differences.push(
      `The answers differ: ${normalized.length} row(s) from the normalized tables, ${flat.length} row(s) from the flat table.`
    );
    // Every claim below is grounded in the two answers just returned,
    // not in the anomaly counts alone: a claim about "this answer"
    // must be true of this answer.
    if (key === "best_customers") {
      for (const c of anomalies.customersWithTwoCities) {
        const flatCount = flat.filter((r) => r.customer === c.customer).length;
        if (flatCount > 1) {
          differences.push(
            `${c.customer} appears ${flatCount} times in the flat answer, once per city, because the flat table repeats the city on every order line. The normalized answer lists the customer once, with the one city kept in the customers table.`
          );
        } else {
          differences.push(
            `${c.customer} has two cities in the flat table (the update anomaly), so its orders split across two rows there. The normalized answer lists the customer once.`
          );
        }
      }
    }
    if (key === "orders_by_city" && anomalies.customersWithTwoCities.length > 0) {
      if (flat.length > normalized.length) {
        differences.push(
          "The flat answer counts the same customer's orders under two cities. The normalized answer counts each order once, under the customer's single city."
        );
      } else {
        differences.push(
          "The flat table stores two cities for one customer, so its orders can split across cities. The normalized answer counts each order once, under the customer's single city."
        );
      }
    }
    if (key === "top_products") {
      const phantoms = flat.filter((r) => String(r.product ?? "").includes(";"));
      if (phantoms.length > 0) {
        differences.push(
          `The flat answer invents ${phantoms.length} product(s) that do not exist: ${phantoms
            .map((r) => `"${String(r.product)}"`)
            .join(", ")}. They are multi-product cells, not products. The normalized answer lists only real products.`
        );
      } else if (anomalies.multiProductCells > 0) {
        differences.push(
          `The flat table holds ${anomalies.multiProductCells} multi-product cell(s), but none of the invented products made this top-10 list.`
        );
      }
    }
    if (
      key === "monthly_revenue" ||
      key === "revenue_by_category" ||
      key === "average_order_value"
    ) {
      differences.push(
        "The totals here should agree: normalization preserves every sale. If they do not, check that the migrations moved every row."
      );
    }
  }

  if (anomalies.multiProductCells > 0) {
    differences.push(
      `${anomalies.multiProductCells} flat row(s) put several products in one cell (1NF violation).`
    );
  }
  for (const p of anomalies.productsWithTwoPrices) {
    differences.push(
      `${p.product} has ${p.prices} different prices in the flat table (update anomaly: changing the price in one place leaves the old price in the others). The normalized design keeps one price per product.`
    );
  }

  return {
    question: key,
    title: q.title,
    normalizedRows: normalized,
    flatRows: flat,
    flatCannotAnswer: q.flatCannotAnswer,
    anomalies,
    differences,
  };
}

// ---- describe_schema ----
//
// The design, as the migrations create it, with a live row count per
// table so the answer is grounded in the real database. The table and
// column names are fixed in this file (they are constants, never model
// input), and the counts come from the live tables. That is why this
// tool does not build SQL from the model's words: the schema it
// describes is the schema the migrations wrote.

interface SchemaTable {
  name: string;
  purpose: string;
  columns: { name: string; type: string; key?: string }[];
}

const SCHEMA_TABLES: SchemaTable[] = [
  {
    name: "staging.flat_sales",
    purpose: "The messy spreadsheet as it arrived: one row per order line, with the customer and product details repeated on every row. Kept only so compare_designs can show what is wrong with it.",
    columns: [
      { name: "org_id", type: "text", key: "part of the key" },
      { name: "order_id", type: "text", key: "part of the key" },
      { name: "order_date", type: "date" },
      { name: "customer_name", type: "text" },
      { name: "customer_email", type: "text" },
      { name: "customer_city", type: "text" },
      { name: "product_name", type: "text" },
      { name: "product_category", type: "text" },
      { name: "unit_price", type: "numeric(10,2)" },
      { name: "quantity", type: "integer" },
      { name: "line_total", type: "numeric(10,2)" },
    ],
  },
  {
    name: "staging.sales_1nf",
    purpose: "The flat table after first normal form: one value per cell, so the multi-product cells are split into one row per product.",
    columns: [
      { name: "org_id", type: "text", key: "part of the primary key" },
      { name: "order_id", type: "text", key: "part of the primary key" },
      { name: "product_name", type: "text", key: "part of the primary key" },
      { name: "order_date", type: "date" },
      { name: "customer_name", type: "text" },
      { name: "customer_email", type: "text" },
      { name: "customer_city", type: "text" },
      { name: "product_category", type: "text" },
      { name: "unit_price", type: "numeric(10,2)" },
      { name: "quantity", type: "integer" },
      { name: "line_total", type: "numeric(10,2)" },
    ],
  },
  {
    name: "customers",
    purpose: "One row per customer. The customer's city lives here exactly once, so it can never disagree with itself.",
    columns: [
      { name: "org_id", type: "text", key: "part of the primary key" },
      { name: "customer_id", type: "text", key: "part of the primary key" },
      { name: "name", type: "text" },
      { name: "email", type: "text", key: "unique per company" },
      { name: "city", type: "text" },
    ],
  },
  {
    name: "categories",
    purpose: "One row per product category, so a category name is stored once.",
    columns: [
      { name: "org_id", type: "text", key: "part of the primary key" },
      { name: "category_id", type: "text", key: "part of the primary key" },
      { name: "name", type: "text", key: "unique per company" },
    ],
  },
  {
    name: "products",
    purpose: "One row per product in the catalog, with its current price. A product can exist here before anyone orders it.",
    columns: [
      { name: "org_id", type: "text", key: "part of the primary key" },
      { name: "product_id", type: "text", key: "part of the primary key" },
      { name: "name", type: "text", key: "unique per company" },
      { name: "category_id", type: "text", key: "foreign key to categories (org_id, category_id)" },
      { name: "unit_price", type: "numeric(10,2)" },
    ],
  },
  {
    name: "orders",
    purpose: "One row per order: which customer placed it, and when.",
    columns: [
      { name: "org_id", type: "text", key: "part of the primary key" },
      { name: "order_id", type: "text", key: "part of the primary key" },
      { name: "customer_id", type: "text", key: "foreign key to customers (org_id, customer_id)" },
      { name: "order_date", type: "date" },
    ],
  },
  {
    name: "order_items",
    purpose: "One row per product on an order. unit_price here is a copy on purpose: the price at the time of sale, which must not change when the catalog price changes.",
    columns: [
      { name: "org_id", type: "text", key: "part of the primary key" },
      { name: "order_id", type: "text", key: "part of the primary key, foreign key to orders (org_id, order_id)" },
      { name: "product_id", type: "text", key: "part of the primary key, foreign key to products (org_id, product_id)" },
      { name: "quantity", type: "integer" },
      { name: "unit_price", type: "numeric(10,2)", key: "copy on purpose (see NOTES.md)" },
    ],
  },
];

export async function describeSchema(
  sql: QueryClient,
  orgId: string
): Promise<{ tables: (SchemaTable & { rows: number })[]; company: string }> {
  const tables: (SchemaTable & { rows: number })[] = [];
  for (const table of SCHEMA_TABLES) {
    // The table names are constants from this file, never model input,
    // so interpolating them is safe.
    const count = await sql.query(`SELECT COUNT(*) AS n FROM ${table.name} WHERE org_id = $1`, [orgId]);
    tables.push({ ...table, rows: num(count[0]?.n) });
  }
  return { tables, company: orgId };
}
