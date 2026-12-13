// Background bulk imports with Cloudflare Queues (step 12).
//
// Some work is too big for one tool call but splits into many small
// independent pieces. A CSV of orders is exactly that. So the tool
// does only the fast part: validate the header, record the import
// and its rows in Neon (migration 0009), put batches of row numbers
// on the order-imports queue, and answer straight away with an
// import id. The same Worker's queue() handler consumes the
// messages in the background and writes each row as a real order
// through the tenant router, so row-level security applies exactly
// as it does to a tool call.
//
// Three rules keep background work safe in a multi-tenant server:
//
// - Every message carries the step 07 tenant envelope
//   { orgId, userId, requestId }, built from the verified context,
//   never from tool input. The consumer rebuilds the context from
//   the envelope and re-checks it before touching data.
// - Authority is re-checked at run time, not captured at enqueue
//   time. Background work can run after the person who started it
//   was removed from the company, so the consumer re-reads
//   membership in D1 right before writing. If the starter is no
//   longer a member, the import is marked refused with a reason
//   and nothing is written. Any current member may import, admin
//   or member, the same rule the tool applies.
// - Delivery is at-least-once, so every write is idempotent. A row
//   is named by (org_id, import_id, row_number); the consumer
//   skips rows already done, failed or refused, writes the order
//   and the row's done state in one transaction, and a unique
//   index on orders (org_id, import_id, import_row_number) refuses
//   a duplicate even if two deliveries race.
//
// Which errors retry and which do not: a bad row (unknown customer
// or product, bad quantity, bad or future date) is permanent, so it
// is recorded as failed with a reason and the message is acked;
// retrying it would fail forever. A database or network error is
// transient, so it is thrown, the message is retried by the queue,
// and after the configured retries it lands in the dead-letter
// queue (order-imports-dlq) for inspection instead of being lost.
// Rows already written are skipped on the retry, so a retried
// message only redoes the rows that never landed.

import { num, type QueryClient } from "./db";
import { createTenantDataLayer, type TenantDataLayer, type TenantPools } from "./router";
import { makeEnvelope, type TenantEnvelope } from "./tenant";
import type { MembershipStore, TenantContext } from "./tenant-context";
import type { EventService, OrderCreatedInput } from "./events";

export const IMPORT_QUEUE_NAME = "order-imports";
export const IMPORT_DLQ_NAME = "order-imports-dlq";
export const IMPORT_BATCH_ROWS = 50;
export const IMPORT_MAX_ROWS = 500;
export const IMPORT_MAX_CSV_CHARS = 60000;
export const IMPORT_HEADER = "customer,product,quantity,order_date";

export class ImportValidationError extends Error {}

// ---- The queue seam ----
//
// The producer side is one method, sendBatch, so the same service
// runs against the real Cloudflare Queue binding in production and
// an in-memory list in the local suite. The message body is plain
// JSON: the envelope, the import id, and the row numbers in this
// batch. The CSV text itself never travels on the queue; the rows
// already live in Neon, so a message stays small however big the
// import is.

export interface ImportMessage {
  envelope: TenantEnvelope;
  importId: string;
  rowNumbers: number[];
}

export interface ImportQueue {
  sendBatch(messages: { body: ImportMessage }[]): Promise<void>;
}

/** A queue that only remembers, for the local suite. */
export function memoryImportQueue(): ImportQueue & { messages: ImportMessage[] } {
  const messages: ImportMessage[] = [];
  return {
    messages,
    async sendBatch(batch) {
      for (const m of batch) messages.push(JSON.parse(JSON.stringify(m.body)) as ImportMessage);
    },
  };
}

/** Used when the ORDER_IMPORTS binding is missing: refuse loudly. */
export function missingImportQueue(): ImportQueue {
  return {
    async sendBatch() {
      throw new ImportValidationError(
        "The order-imports queue is not bound to this Worker, so no import was started. " +
          "Create the queues (npx wrangler queues create order-imports and " +
          "npx wrangler queues create order-imports-dlq), check the queues section of " +
          "wrangler.jsonc, deploy again, and retry. Nothing was written."
      );
    },
  };
}

// ---- CSV parsing ----
//
// One row is one order with one item: customer, product, quantity,
// order_date. The header must match exactly (order_date may be left
// blank per row, meaning today). Quoted fields are supported so a
// customer name containing a comma still parses. Size limits keep
// the CSV small enough to travel through the model's context; the
// step README notes how a pre-signed upload would replace this
// once clients support the File Uploads extension.

export interface CsvRow {
  rowNumber: number;
  customer: string;
  product: string;
  quantity: string;
  orderDate: string;
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      fields.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current);
  return fields.map((f) => f.trim());
}

export function parseImportCsv(csv: string): CsvRow[] {
  if (typeof csv !== "string" || csv.trim().length === 0) {
    throw new ImportValidationError(
      `The CSV is empty. Send CSV text with the header ${IMPORT_HEADER} and one order per row. Nothing was started.`
    );
  }
  if (csv.length > IMPORT_MAX_CSV_CHARS) {
    throw new ImportValidationError(
      `The CSV is ${csv.length} characters; the limit is ${IMPORT_MAX_CSV_CHARS}, because the text travels through the chat. ` +
        "Split it into smaller imports and send them one at a time. Nothing was started."
    );
  }
  const lines = csv.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  const header = (lines[0] ?? "").trim().toLowerCase().replace(/\s+/g, "");
  if (header !== IMPORT_HEADER) {
    throw new ImportValidationError(
      `The CSV header must be exactly: ${IMPORT_HEADER}. The first line received was: ${(lines[0] ?? "").trim() || "(empty)"}. ` +
        "Fix the header and retry. Nothing was started."
    );
  }
  const rows: CsvRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim().length === 0) continue;
    const fields = parseCsvLine(lines[i]);
    if (fields.length !== 4) {
      throw new ImportValidationError(
        `Row ${rows.length + 1} has ${fields.length} fields; every row needs exactly 4: ${IMPORT_HEADER}. ` +
          "Quote a field that contains a comma. Nothing was started."
      );
    }
    rows.push({
      rowNumber: rows.length + 1,
      customer: fields[0],
      product: fields[1],
      quantity: fields[2],
      orderDate: fields[3],
    });
  }
  if (rows.length === 0) {
    throw new ImportValidationError(
      `The CSV has a header but no order rows. Add at least one row under ${IMPORT_HEADER}. Nothing was started.`
    );
  }
  if (rows.length > IMPORT_MAX_ROWS) {
    throw new ImportValidationError(
      `The CSV has ${rows.length} rows; one import holds at most ${IMPORT_MAX_ROWS}. Split it and send the parts one at a time. Nothing was started.`
    );
  }
  return rows;
}

// ---- The service the tools call ----

export interface StartedImport {
  import_id: string;
  company: string;
  total_rows: number;
  batches: number;
  status: string;
}

export interface ImportStatus {
  import_id: string;
  company: string;
  status: string;
  total_rows: number;
  rows_done: number;
  rows_failed: number;
  rows_refused: number;
  rows_pending: number;
  finished: boolean;
  refusal_reason: string | null;
  failures: { row_number: number; customer: string; product: string; error: string }[];
  orders_created: string[];
}

export interface ImportService {
  startImport(ctx: TenantContext, csv: string): Promise<StartedImport>;
  getImportStatus(ctx: TenantContext, importId: string): Promise<ImportStatus>;
}

export function createImportService(deps: {
  data: TenantDataLayer;
  queue: ImportQueue;
}): ImportService {
  const { data, queue } = deps;
  return {
    async startImport(ctx, csv) {
      const rows = parseImportCsv(csv);
      const importId = `imp-${crypto.randomUUID().slice(0, 8)}`;
      // Record first, enqueue second: the consumer may run the
      // moment a message lands, and it must find its rows in Neon.
      await data.run(async (tx) => {
        await tx.query(
          `INSERT INTO imports (org_id, import_id, started_by, status, total_rows)
           VALUES ($1, $2, $3, 'running', $4)`,
          [ctx.orgId, importId, ctx.userId, rows.length]
        );
        for (const row of rows) {
          await tx.query(
            `INSERT INTO import_rows (org_id, import_id, row_number, customer, product, quantity, order_date)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [ctx.orgId, importId, row.rowNumber, row.customer, row.product, row.quantity, row.orderDate]
          );
        }
      });
      const batches: { body: ImportMessage }[] = [];
      for (let i = 0; i < rows.length; i += IMPORT_BATCH_ROWS) {
        batches.push({
          body: {
            envelope: makeEnvelope(ctx),
            importId,
            rowNumbers: rows.slice(i, i + IMPORT_BATCH_ROWS).map((r) => r.rowNumber),
          },
        });
      }
      try {
        await queue.sendBatch(batches);
      } catch (error) {
        // The import is recorded but no work was queued. Mark it
        // refused with the reason instead of leaving it running
        // forever, then say so plainly.
        const reason = error instanceof Error ? error.message : String(error);
        await data
          .run((tx) =>
            tx.query(
              `UPDATE imports SET status = 'refused', refusal_reason = $3, updated_at = now()
               WHERE org_id = $1 AND import_id = $2`,
              [ctx.orgId, importId, `Could not enqueue the import: ${reason}`]
            )
          )
          .catch(() => undefined);
        if (error instanceof ImportValidationError) throw error;
        throw new ImportValidationError(
          `Import ${importId} was recorded but could not be queued: ${reason}. ` +
            "It is marked refused. Check the queue binding and start the import again."
        );
      }
      return {
        import_id: importId,
        company: ctx.orgId,
        total_rows: rows.length,
        batches: batches.length,
        status: "running",
      };
    },

    async getImportStatus(ctx, importId) {
      return data.run(async (tx) => {
        const head = await tx.query(
          `SELECT status, total_rows, refusal_reason FROM imports
           WHERE org_id = $1 AND import_id = $2`,
          [ctx.orgId, importId]
        );
        if (head.length === 0) {
          // Identical answer whether the import does not exist or
          // belongs to another company: the difference would leak.
          throw new ImportValidationError(
            `Import "${importId}" was not found in your company. Check the import id from bulk_import_orders and try again.`
          );
        }
        const counts = await tx.query(
          `SELECT status, COUNT(*) AS n FROM import_rows
           WHERE org_id = $1 AND import_id = $2 GROUP BY status`,
          [ctx.orgId, importId]
        );
        const byStatus = new Map(counts.map((r) => [String(r.status), num(r.n)]));
        const failures = await tx.query(
          `SELECT row_number, customer, product, error FROM import_rows
           WHERE org_id = $1 AND import_id = $2 AND status IN ('failed', 'refused')
           ORDER BY row_number LIMIT 20`,
          [ctx.orgId, importId]
        );
        const orders = await tx.query(
          `SELECT order_id FROM import_rows
           WHERE org_id = $1 AND import_id = $2 AND status = 'done' AND order_id IS NOT NULL
           ORDER BY row_number LIMIT 50`,
          [ctx.orgId, importId]
        );
        const pending = byStatus.get("pending") ?? 0;
        return {
          import_id: importId,
          company: ctx.orgId,
          status: String(head[0].status),
          total_rows: num(head[0].total_rows),
          rows_done: byStatus.get("done") ?? 0,
          rows_failed: byStatus.get("failed") ?? 0,
          rows_refused: byStatus.get("refused") ?? 0,
          rows_pending: pending,
          finished: pending === 0,
          refusal_reason: head[0].refusal_reason ? String(head[0].refusal_reason) : null,
          failures: failures.map((r) => ({
            row_number: num(r.row_number),
            customer: String(r.customer),
            product: String(r.product),
            error: String(r.error ?? ""),
          })),
          orders_created: orders.map((r) => String(r.order_id)),
        };
      });
    },
  };
}

// ---- The consumer ----

export type ImportMessageOutcome =
  | { kind: "processed"; done: number; failed: number; skipped: number }
  | { kind: "refused"; reason: string }
  | { kind: "ignored"; reason: string };

function isValidDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function todayLocal(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

// One row, one transaction: the order, its item and the row's done
// state land together or not at all. A validation problem returns
// the reason (permanent, recorded as failed); a database error
// throws (transient, the queue retries the message).
type RowOutcome =
  | { kind: "done"; order: OrderCreatedInput }
  | { kind: "failed" | "skipped" };

async function processRow(
  tx: QueryClient,
  orgId: string,
  importId: string,
  row: Record<string, unknown>
): Promise<RowOutcome> {
  const rowNumber = num(row.row_number);
  if (String(row.status) !== "pending") return { kind: "skipped" };

  const fail = async (reason: string): Promise<RowOutcome> => {
    await tx.query(
      `UPDATE import_rows SET status = 'failed', error = $4, processed_at = now()
       WHERE org_id = $1 AND import_id = $2 AND row_number = $3 AND status = 'pending'`,
      [orgId, importId, rowNumber, reason]
    );
    return { kind: "failed" };
  };

  const customerName = String(row.customer ?? "").trim();
  const productName = String(row.product ?? "").trim();
  const quantityText = String(row.quantity ?? "").trim();
  const quantity = Number(quantityText);
  const orderDate = String(row.order_date ?? "").trim() || todayLocal();

  if (!customerName) return fail("Customer is empty. Every row needs a customer name from your company.");
  if (!productName) return fail("Product is empty. Every row needs a product name from your catalog.");
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 1000) {
    return fail(`Quantity "${quantityText}" is not a whole number from 1 to 1000.`);
  }
  if (!isValidDate(orderDate)) {
    return fail(`Order date "${orderDate}" is not a real date. Use YYYY-MM-DD, or leave it blank for today.`);
  }
  if (orderDate > todayLocal()) {
    return fail(`Order date "${orderDate}" is in the future. An order cannot be dated ahead of today.`);
  }

  const customers = await tx.query(
    `SELECT customer_id, name FROM customers WHERE org_id = $1 AND (name = $2 OR customer_id = $2)`,
    [orgId, customerName]
  );
  if (customers.length === 0) {
    return fail(`Customer "${customerName}" was not found in your company.`);
  }
  const products = await tx.query(
    `SELECT product_id, name, unit_price FROM products WHERE org_id = $1 AND (name = $2 OR product_id = $2)`,
    [orgId, productName]
  );
  if (products.length === 0) {
    return fail(`Product "${productName}" was not found in your catalog.`);
  }

  const year = orderDate.slice(0, 4);
  const maxRows = await tx.query(
    `SELECT MAX(order_id) AS m FROM orders WHERE org_id = $1 AND order_id LIKE $2`,
    [orgId, `ORD-${year}-%`]
  );
  const match = /(\d+)$/.exec(String(maxRows[0]?.m ?? ""));
  const orderId = `ORD-${year}-${String((match ? parseInt(match[1], 10) : 0) + 1).padStart(3, "0")}`;

  await tx.query(
    `INSERT INTO orders (org_id, order_id, customer_id, order_date, import_id, import_row_number)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [orgId, orderId, String(customers[0].customer_id), orderDate, importId, rowNumber]
  );
  await tx.query(
    `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
     VALUES ($1, $2, $3, $4, $5)`,
    [orgId, orderId, String(products[0].product_id), quantity, num(products[0].unit_price)]
  );
  await tx.query(
    `UPDATE import_rows SET status = 'done', order_id = $4, error = NULL, processed_at = now()
     WHERE org_id = $1 AND import_id = $2 AND row_number = $3 AND status = 'pending'`,
    [orgId, importId, rowNumber, orderId]
  );
  return {
    kind: "done",
    order: {
      // Deterministic per import row: a retried emit dedupes on
      // (org_id, event_id) in sales_events instead of duplicating.
      event_id: `evt-import-${importId}-${rowNumber}`,
      order_id: orderId,
      customer: String(customers[0].name),
      total: quantity * num(products[0].unit_price),
      order_date: orderDate,
    },
  };
}

async function refreshImportStatus(
  data: TenantDataLayer,
  orgId: string,
  importId: string
): Promise<void> {
  await data.run(async (tx) => {
    const pending = await tx.query(
      `SELECT COUNT(*) AS n FROM import_rows
       WHERE org_id = $1 AND import_id = $2 AND status = 'pending'`,
      [orgId, importId]
    );
    if (num(pending[0]?.n) === 0) {
      await tx.query(
        `UPDATE imports SET status = 'finished', updated_at = now()
         WHERE org_id = $1 AND import_id = $2 AND status = 'running'`,
        [orgId, importId]
      );
    } else {
      await tx.query(
        `UPDATE imports SET updated_at = now() WHERE org_id = $1 AND import_id = $2`,
        [orgId, importId]
      );
    }
  });
}

/**
 * Handle one queue message. Returns an outcome for ack-worthy
 * results (processed, refused, ignored); throws only for transient
 * failures, so the caller retries the message and the queue's
 * dead-letter queue catches it if it keeps failing.
 */
export async function processImportMessage(
  deps: {
    store: MembershipStore;
    pools: TenantPools;
    /** Builds the events service for the rebuilt tenant context, so imported orders emit order.created like create_order does. */
    eventsFor?: (ctx: TenantContext, data: TenantDataLayer) => EventService;
  },
  message: ImportMessage
): Promise<ImportMessageOutcome> {
  const { envelope, importId, rowNumbers } = message ?? ({} as ImportMessage);
  if (
    !envelope ||
    typeof envelope.orgId !== "string" ||
    typeof envelope.userId !== "string" ||
    typeof importId !== "string" ||
    !Array.isArray(rowNumbers)
  ) {
    // A malformed message can never succeed. Ack it (ignored)
    // rather than retrying it into the dead-letter queue forever.
    return { kind: "ignored", reason: "Malformed import message: envelope, import id or row numbers missing." };
  }

  // Authority at run time: re-read membership now, not from when
  // the import was queued.
  const memberships = await deps.store.listMemberships(envelope.userId);
  const membership = memberships.find((m) => m.orgId === envelope.orgId);
  const route = (await deps.store.findRoute(envelope.orgId)) ?? {
    tier: "shared" as const,
    bindingName: "HYPERDRIVE",
  };
  const ctx: TenantContext = {
    orgId: envelope.orgId,
    orgName: membership?.orgName ?? envelope.orgId,
    userId: envelope.userId,
    userName: "",
    userEmail: "",
    role: membership?.role === "admin" ? "admin" : "member",
    tier: route.tier,
    bindingName: route.bindingName,
    requestId: envelope.requestId || crypto.randomUUID(),
  };
  const data = createTenantDataLayer(ctx, deps.pools);

  if (!membership) {
    const reason =
      "The person who started this import is no longer a member of the company, " +
      "so the remaining rows were refused instead of written. Authority is re-checked " +
      "when background work runs, not only when it is queued.";
    await data.run(async (tx) => {
      await tx.query(
        `UPDATE import_rows SET status = 'refused', error = $4, processed_at = now()
         WHERE org_id = $1 AND import_id = $2 AND row_number = ANY($3::int[]) AND status = 'pending'`,
        [ctx.orgId, importId, rowNumbers, reason]
      );
      await tx.query(
        `UPDATE imports SET status = 'refused', refusal_reason = $3, updated_at = now()
         WHERE org_id = $1 AND import_id = $2`,
        [ctx.orgId, importId, reason]
      );
    });
    return { kind: "refused", reason };
  }

  const head = await data.run((tx) =>
    tx.query(`SELECT status, started_by FROM imports WHERE org_id = $1 AND import_id = $2`, [
      ctx.orgId,
      importId,
    ])
  );
  if (head.length === 0) {
    // The envelope names a company the starter belongs to, but no
    // such import exists there. Forged or stale: ack, write
    // nothing, and never look in another company.
    return {
      kind: "ignored",
      reason: `Import ${importId} does not exist in the envelope's company. Nothing was written.`,
    };
  }
  if (String(head[0].started_by) !== envelope.userId) {
    return {
      kind: "ignored",
      reason: `Import ${importId} was started by a different user than the envelope names. Nothing was written.`,
    };
  }

  let done = 0;
  let failed = 0;
  let skipped = 0;
  for (const rowNumber of rowNumbers) {
    const outcome = await data.run(async (tx) => {
      const rows = await tx.query(
        `SELECT row_number, customer, product, quantity, order_date, status
         FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = $3`,
        [ctx.orgId, importId, rowNumber]
      );
      if (rows.length === 0) return { kind: "skipped" } as RowOutcome;
      return processRow(tx, ctx.orgId, importId, rows[0]);
    });
    if (outcome.kind === "done") {
      done++;
      // Same event create_order emits, from the consumer's rebuilt
      // tenant context. Never throws into the import path: the
      // order row is already committed, and a skipped row on
      // redelivery never reaches here, so no duplicate event.
      try {
        await deps.eventsFor?.(ctx, data).onOrderCreated(ctx, outcome.order);
      } catch {
        // Event publish failed; the imported order stands.
      }
    } else if (outcome.kind === "failed") failed++;
    else skipped++;
  }
  await refreshImportStatus(data, ctx.orgId, importId);
  return { kind: "processed", done, failed, skipped };
}
