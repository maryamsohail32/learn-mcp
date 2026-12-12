// The production data tools: list orders, summarize sales, create
// an order.
//
// These sit beside the step 05 read tools in src/sales.ts, but they
// are the ones real clients use every day, so they follow the
// production rules:
// - list_orders pages: a model must never get thousands of rows at
//   once. Filters narrow the list, a cursor fetches the next page,
//   and every page is small enough for the model's context.
// - get_sales_summary answers in totals, not rows: one row per month,
//   product or customer, plus the totals for the whole company.
// - create_order validates everything first, then writes the order
//   and its items in one transaction. A bad item anywhere means no
//   order at all, never a half-written one.
//
// Every function here takes a QueryClient that already runs inside
// forTenant (src/tenant.ts), so the company is set for the whole
// transaction and the row-level security policies filter every query.
// The org_id = $1 filters stay in the SQL too: two guards, in case
// one of them ever has a bug. No function here ever builds SQL from a
// tool argument: filters are always parameters, and the only values
// interpolated into SQL are fixed column names from this file.

import { num, rowsAsNumbers, type QueryClient } from "./db";
import { runQuestion, type QuestionKey } from "./sales";

// ---- list_orders ----

export interface ListOrdersFilters {
  dateFrom?: string;
  dateTo?: string;
  customer?: string;
  product?: string;
  cursor?: string;
  pageSize?: number;
}

export interface OrderRow {
  order_id: string;
  order_date: string;
  customer: string;
  total: number;
  items: number;
}

export interface ListOrdersResult {
  orders: OrderRow[];
  page_size: number;
  summary: { matching_orders: number; total_revenue: number };
  next_cursor: string | null;
}

interface Cursor {
  d: string;
  id: string;
}

function encodeCursor(cursor: Cursor): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function decodeCursor(raw: string): Cursor {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new Error(
      "That page cursor is not valid. Start again without a cursor to see the first page."
    );
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as Cursor).d !== "string" ||
    typeof (parsed as Cursor).id !== "string"
  ) {
    throw new Error(
      "That page cursor is not valid. Start again without a cursor to see the first page."
    );
  }
  return parsed as Cursor;
}

// Dates come back from Postgres as Date objects (the pg driver
// parses DATE columns into a Date at LOCAL midnight), or as strings
// from other drivers. Either way, the model sees "YYYY-MM-DD".
// Format from the local parts, never with toISOString: that
// converts to UTC first, so in a UTC+ timezone (Karachi is UTC+5)
// local midnight is still yesterday in UTC and every date shifts a
// day early. That once made paging skip an order at a page
// boundary, because the cursor carried the shifted date. The
// cross-tenant suite caught it on a Karachi-timezone machine; a UTC
// machine cannot see it.
function dateString(value: unknown): string {
  if (value instanceof Date) {
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
  return String(value ?? "").slice(0, 10);
}

export async function listOrders(
  tx: QueryClient,
  orgId: string,
  filters: ListOrdersFilters
): Promise<ListOrdersResult> {
  const pageSize = Math.min(Math.max(filters.pageSize ?? 20, 1), 50);
  // One extra row: if it comes back, there is another page.
  const limit = pageSize + 1;

  // Every filter is a parameter, never pasted into the SQL string.
  // The cursor compares (order_date, order_id) with the last row of
  // the previous page, so paging never skips or repeats a row, even
  // when two orders share a date.
  const conditions: string[] = ["o.org_id = $1"];
  const params: unknown[] = [orgId];
  const add = (sql: string, value: unknown): void => {
    params.push(value);
    conditions.push(sql.replace("$?", `$${params.length}`));
  };

  if (filters.dateFrom) add("o.order_date >= $?", filters.dateFrom);
  if (filters.dateTo) add("o.order_date <= $?", filters.dateTo);
  if (filters.customer) {
    // A customer filter matches a name (part of it is enough) or the
    // exact customer id: both identify customers in this company.
    params.push(`%${filters.customer}%`, filters.customer);
    conditions.push(`(c.name ILIKE $${params.length - 1} OR c.customer_id = $${params.length})`);
  }
  if (filters.product) {
    // A plain IN subquery, not a correlated EXISTS: it only needs the
    // company ($1, already a parameter) and the product name, so it
    // runs the same in every Postgres engine.
    add(
      `o.order_id IN (SELECT oi2.order_id FROM order_items oi2 JOIN products p2 ON p2.org_id = oi2.org_id AND p2.product_id = oi2.product_id WHERE oi2.org_id = $1 AND (p2.name ILIKE $? OR p2.product_id = $PRODUCT_ID))`,
      `%${filters.product}%`
    );
    // $PRODUCT_ID is the same value as a second parameter: the exact
    // product id, for when the caller filters by id instead of name.
    params.push(filters.product);
    conditions[conditions.length - 1] = conditions[conditions.length - 1].replace(
      "$PRODUCT_ID",
      `$${params.length}`
    );
  }
  if (filters.cursor) {
    const cursor = decodeCursor(filters.cursor);
    // The next page is every order older than the last row of the
    // previous page: an earlier date, or the same date with a smaller
    // order id. Written out longhand so the condition is easy to read.
    const dateParam = params.length + 1;
    const idParam = params.length + 2;
    params.push(cursor.d, cursor.id);
    conditions.push(`(o.order_date < $${dateParam}::date OR (o.order_date = $${dateParam}::date AND o.order_id < $${idParam}))`);
  }

  params.push(limit);
  const limitParam = `$${params.length}`;
  const rows = await tx.query(
    `SELECT o.order_id, o.order_date, c.name AS customer, SUM(oi.quantity * oi.unit_price) AS total, COUNT(oi.product_id) AS items
FROM orders o
JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
WHERE ${conditions.join(" AND ")}
GROUP BY o.order_id, o.order_date, c.name
ORDER BY o.order_date DESC, o.order_id DESC
LIMIT ${limitParam}`,
    params
  );

  // The summary covers every order the filters match, not just this
  // page: how many orders there are in total, and what they are worth.
  // It reuses the same conditions, minus the cursor and the limit.
  const summaryConditions = conditions.filter((c) => !c.startsWith("(o.order_date <"));
  // Count ORDERS, not order lines: the inner query groups by order
  // first (one row per matching order, with its total), and the outer
  // query counts those rows and adds their totals up.
  const summaryRows = await tx.query(
    `SELECT COUNT(*) AS matching_orders, COALESCE(SUM(per_order.total), 0) AS total_revenue
FROM (
  SELECT o.order_id, SUM(oi.quantity * oi.unit_price) AS total
  FROM orders o
  JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
  JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
  WHERE ${summaryConditions.join(" AND ")}
  GROUP BY o.org_id, o.order_id
) per_order`,
    params.slice(0, params.length - 1 - (filters.cursor ? 2 : 0))
  );
  const summary = {
    matching_orders: num(summaryRows[0]?.matching_orders),
    total_revenue: num(summaryRows[0]?.total_revenue),
  };

  const hasMore = rows.length > pageSize;
  const page = hasMore ? rows.slice(0, pageSize) : rows;
  const normalized = rowsAsNumbers(page, ["total", "items"]) as unknown as OrderRow[];
  // Dates come back as strings; keep them as "YYYY-MM-DD".
  const orders = normalized.map((r) => ({
    order_id: String(r.order_id),
    order_date: dateString(r.order_date),
    customer: String(r.customer),
    total: num(r.total),
    items: num(r.items),
  }));

  let nextCursor: string | null = null;
  if (hasMore && orders.length > 0) {
    const last = orders[orders.length - 1];
    nextCursor = encodeCursor({ d: last.order_date, id: last.order_id });
  }
  return { orders, page_size: pageSize, summary, next_cursor: nextCursor };
}

// ---- get_sales_summary ----

export type SummaryGroup = "month" | "product" | "customer";

const GROUP_QUESTION: Record<SummaryGroup, QuestionKey> = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
};

export interface SalesSummary {
  group_by: SummaryGroup;
  totals: { orders: number; total_revenue: number; average_order_value: number };
  rows: Record<string, unknown>[];
}

export async function getSalesSummary(
  tx: QueryClient,
  orgId: string,
  groupBy: SummaryGroup
): Promise<SalesSummary> {
  const rows = await runQuestion(tx, orgId, GROUP_QUESTION[groupBy]);
  const totalsRows = await runQuestion(tx, orgId, "average_order_value");
  const totals = totalsRows[0] ?? {};
  return {
    group_by: groupBy,
    totals: {
      orders: num(totals.orders),
      total_revenue: num(totals.total_revenue),
      average_order_value: num(totals.average_order_value),
    },
    rows,
  };
}

// ---- create_order ----

export interface CreateOrderItemInput {
  product: string;
  quantity: number;
}

export interface CreateOrderInput {
  customer: string;
  order_date?: string;
  items: CreateOrderItemInput[];
}

export interface CreatedOrderItem {
  product_id: string;
  product: string;
  quantity: number;
  unit_price: number;
  line_total: number;
}

export interface CreatedOrder {
  order_id: string;
  customer_id: string;
  customer: string;
  order_date: string;
  items: CreatedOrderItem[];
  total: number;
}

// A validation failure is not a crash: the tool returns it as a
// clear, recoverable error, so the model can fix the input and try
// again. All problems are listed at once, not one at a time.
export class ValidationError extends Error {}

function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validateCreateOrder(input: CreateOrderInput): { orderDate: string } {
  const problems: string[] = [];

  if (!input.customer || typeof input.customer !== "string") {
    problems.push("customer is required: the name of the customer who placed the order, for example Korangi Supplies.");
  }
  // "Today" in local time, for the same reason dateString avoids
  // toISOString: near midnight in Karachi the UTC date is still
  // yesterday, and a same-day order must not look like the future.
  const today = dateString(new Date());
  const orderDate = input.order_date ?? today;
  if (!isValidDate(orderDate)) {
    problems.push(`order_date "${orderDate}" is not a real date. Use YYYY-MM-DD, for example 2026-12-05.`);
  } else if (orderDate > today) {
    problems.push(`order_date "${orderDate}" is in the future. An order cannot be dated ahead of today.`);
  }
  if (!Array.isArray(input.items) || input.items.length === 0) {
    problems.push("items is required: at least one product, with a quantity.");
  } else {
    if (input.items.length > 20) {
      problems.push("An order holds at most 20 items. Split a bigger order into two.");
    }
    const seen = new Set<string>();
    for (const item of input.items) {
      if (!item || typeof item.product !== "string" || !item.product) {
        problems.push("Every item needs a product name.");
        continue;
      }
      if (seen.has(item.product)) {
        problems.push(`Product ${item.product} appears twice. Combine it into one line with the total quantity.`);
      }
      seen.add(item.product);
      if (!Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 1000) {
        problems.push(`Quantity for ${item.product} must be a whole number from 1 to 1000.`);
      }
    }
  }

  if (problems.length > 0) {
    throw new ValidationError(
      "This order cannot be created yet:\n- " +
        problems.join("\n- ") +
        "\nFix these and try again. Nothing was written."
    );
  }
  return { orderDate };
}

export async function createOrder(
  tx: QueryClient,
  orgId: string,
  input: CreateOrderInput
): Promise<CreatedOrder> {
  const { orderDate } = validateCreateOrder(input);

  // The customer must exist in this company. The name is unique per
  // company, so it identifies the customer exactly. The error is the
  // same whether the customer does not exist at all or belongs to
  // another company: the difference would leak information (lesson
  // 19.10).
  const customerRows = await tx.query(
    `SELECT customer_id, name FROM customers WHERE org_id = $1 AND (name = $2 OR customer_id = $2)`,
    [orgId, input.customer]
  );
  if (customerRows.length === 0) {
    throw new ValidationError(
      `Customer "${input.customer}" was not found in your company. Check the name with list_orders, or pick a customer from your own company. Nothing was written.`
    );
  }
  const customerId = String(customerRows[0].customer_id);
  const customerName = String(customerRows[0].name);

  // The price is copied from the catalog at the time of sale, as
  // designed in step 05: if the catalog price changes later, this
  // order keeps the price it was sold at. A product that is not in
  // this company's catalog gives the same "not found" as a missing
  // one, for the same reason as the customer above.
  const pricedItems: { product_id: string; product: string; quantity: number; unit_price: number }[] = [];
  for (const item of input.items) {
    const productRows = await tx.query(
      `SELECT product_id, name, unit_price FROM products WHERE org_id = $1 AND (name = $2 OR product_id = $2)`,
      [orgId, item.product]
    );
    if (productRows.length === 0) {
      throw new ValidationError(
        `Product "${item.product}" was not found in your catalog. Check the name with describe_schema, or pick a product from your own company. Nothing was written.`
      );
    }
    pricedItems.push({
      product_id: String(productRows[0].product_id),
      product: String(productRows[0].name),
      quantity: item.quantity,
      unit_price: num(productRows[0].unit_price),
    });
  }

  // The next order number follows the demo data (ORD-2026-051, and
  // so on). Two orders created at the exact same moment could pick
  // the same number; a sequence would fix that for a real shop, and
  // the primary key would refuse the second one rather than silently
  // merging it.
  const year = orderDate.slice(0, 4);
  const maxRows = await tx.query(
    `SELECT MAX(order_id) AS m FROM orders WHERE org_id = $1 AND order_id LIKE $2`,
    [orgId, `ORD-${year}-%`]
  );
  const maxId = String(maxRows[0]?.m ?? "");
  const match = /(\d+)$/.exec(maxId);
  const nextNumber = (match ? parseInt(match[1], 10) : 0) + 1;
  const orderId = `ORD-${year}-${String(nextNumber).padStart(3, "0")}`;

  // One transaction, one order: the order row and every item row are
  // written together, or none of them is. forTenant commits at the
  // end; any error above rolls everything back.
  await tx.query(
    `INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, $4)`,
    [orgId, orderId, customerId, orderDate]
  );
  for (const item of pricedItems) {
    await tx.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4, $5)`,
      [orgId, orderId, item.product_id, item.quantity, item.unit_price]
    );
  }

  const items: CreatedOrderItem[] = pricedItems.map((item) => ({
    ...item,
    line_total: item.quantity * item.unit_price,
  }));
  const total = items.reduce((sum, item) => sum + item.line_total, 0);
  return {
    order_id: orderId,
    customer_id: customerId,
    customer: customerName,
    order_date: orderDate,
    items,
    total,
  };
}

// ---- open_order_form (step 09) ----

export interface OrderFormData {
  customers: { customer_id: string; name: string }[];
  products: { product_id: string; name: string; unit_price: number }[];
}

// The order form widget needs this company's customers and catalog
// to fill its dropdowns. Same rules as every other read: runs inside
// forTenant, org_id filter in the SQL, row-level security underneath.
export async function getOrderFormData(
  tx: QueryClient,
  orgId: string
): Promise<OrderFormData> {
  const customers = await tx.query(
    `SELECT customer_id, name FROM customers WHERE org_id = $1 ORDER BY name`,
    [orgId]
  );
  const products = await tx.query(
    `SELECT product_id, name, unit_price FROM products WHERE org_id = $1 ORDER BY name`,
    [orgId]
  );
  return {
    customers: customers.map((r: any) => ({
      customer_id: String(r.customer_id),
      name: String(r.name),
    })),
    products: products.map((r: any) => ({
      product_id: String(r.product_id),
      name: String(r.name),
      unit_price: num(r.unit_price),
    })),
  };
}
