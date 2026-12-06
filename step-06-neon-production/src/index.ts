// NOTE: zod must be the first import. The MCP SDK defines a lazy
// schema (JSONValueSchema) at module top level, and zod v4's classic
// schemas only assign their classes (ZodLazy, ...) when that module
// initializes. If the MCP SDK's module evaluates first, the worker
// crashes at startup with "ZodLazy is not a constructor". Importing
// zod first forces its module to initialize before the SDK's.
import { z } from "zod";
import { createMcpHandler } from "agents/mcp/server";
import { McpServer } from "@modelcontextprotocol/server";
import { requireMcpAuth } from "@better-auth/mcp";
import { createAuthFromEnv, type AuthEnv } from "./auth";
import { resolveIdentity, type Identity } from "./org";
import { CONSENT_PAGE, SIGN_IN_PAGE } from "./pages";
import { createHyperdriveAdapter, createPostgresAdapter, type DbPool } from "./db";
import { forTenant } from "./tenant";
import {
  QUESTION_KEYS,
  compareDesigns,
  describeSchema,
  getQuestion,
  runQuestion,
  type QuestionKey,
} from "./sales";
import {
  ValidationError,
  createOrder,
  getSalesSummary,
  listOrders,
  type CreateOrderInput,
  type SummaryGroup,
} from "./orders";
import type { Kysely } from "kysely";

// Step 06: Production data tools on Neon: Hyperdrive, writes and
// row-level security.
//
// The auth layer is unchanged from step 05: nobody reaches /mcp
// without signing in, the token proves who is calling, and the company
// and role come from D1 on every request. What changed is how the
// server reaches the data and how the database guards it:
// - The Worker reaches Neon through Cloudflare Hyperdrive (the pg
//   driver, one client per request), not the Neon HTTP driver. The
//   connection string comes from env.HYPERDRIVE.connectionString
//   when the Hyperdrive binding is present, and falls back to the
//   DATABASE_URL secret for local dev, where there is no Hyperdrive.
//   With neither set, the server refuses a tool call and says so
//   plainly.
// - Every tool runs inside forTenant (src/tenant.ts): one transaction
//   per call, with the company set for that transaction only, from
//   the verified token. The row-level security policies
//   (db/migrations/0005_rls.sql) read the same setting, so the
//   database itself filters every query to this company's rows.
// - Three new tools: list_orders (filters and cursor pagination),
//   get_sales_summary (totals by month, product or customer) and
//   create_order (validated, one transaction, prices copied from the
//   catalog at the time of sale).
//
// The factory still builds a fresh McpServer for every request, and
// the only shared things are the Hyperdrive connection and the D1
// database, both designed to be shared.

function textResult(text: string, structured: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: structured,
  };
}

// Errors are written for the model, not just for humans: each one says
// what went wrong and what to do next, so the model can recover instead
// of giving up or guessing. A validation error is recoverable by
// design: the input was wrong, nothing was written, and the message
// lists exactly what to fix.
function errorResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    isError: true,
  };
}

const QUESTION_ENUM = z.enum(QUESTION_KEYS);
const SUMMARY_GROUP_ENUM = z.enum(["month", "product", "customer"] as const);

function buildServer(pool: DbPool, db: Kysely<any>, identity: Identity): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "1.0.0",
  });

  // Every Neon tool below runs inside forTenant: the company is set
  // for one transaction only, and the transaction commits when the
  // tool finishes, or rolls back when it throws.

  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales schema",
      description:
        "Explain the sales database design: the tables, their columns and keys, what each table is for, and how many rows your company has in each one. " +
        "Use this first when the user asks how the data is organized, what the tables are, or what the database can answer. " +
        "It only ever describes your own company's data.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        company: z.string(),
        tables: z.array(
          z.object({
            name: z.string(),
            purpose: z.string(),
            rows: z.number(),
            columns: z.array(
              z.object({
                name: z.string(),
                type: z.string(),
                key: z.string().optional(),
              })
            ),
          })
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      try {
        const schema = await forTenant(pool, identity.orgId, (tx) =>
          describeSchema(tx, identity.orgId)
        );
        const lines = schema.tables.map(
          (t) =>
            `${t.name} (${t.rows} row${t.rows === 1 ? "" : "s"}): ${t.purpose} Columns: ` +
            t.columns.map((c) => `${c.name} (${c.type}${c.key ? `, ${c.key}` : ""})`).join(", ") +
            "."
        );
        return textResult(
          `The sales database for ${identity.orgName} has ${schema.tables.length} tables:\n\n` +
            lines.join("\n\n"),
          { company: identity.orgId, tables: schema.tables }
        );
      } catch (error) {
        return errorResult(
          `Could not read the sales database: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that the migrations ran (npm run db:migrate) and that Hyperdrive points at the step-06 branch."
        );
      }
    }
  );

  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a business question",
      description:
        "Answer one named business question about your company's sales, from the normalized tables. " +
        "The ten questions are: monthly_revenue, top_products, best_customers, revenue_by_category, orders_by_city, " +
        "top_customers_by_orders, average_order_value, products_never_ordered, monthly_orders, revenue_by_month_and_category. " +
        "Use this when the user asks about sales, revenue, customers, products or orders. " +
        "Every answer comes from fixed SQL scoped to your company only, and all money is in PKR.",
      inputSchema: z.object({
        question: QUESTION_ENUM.describe("Which of the ten named questions to answer."),
      }),
      outputSchema: z.object({
        question: z.string(),
        title: z.string(),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ question }) => {
      const key = question as QuestionKey;
      const q = getQuestion(key);
      try {
        const rows = await forTenant(pool, identity.orgId, (tx) =>
          runQuestion(tx, identity.orgId, key)
        );
        const text =
          rows.length === 0
            ? `${q.title}: no rows. Your company has no sales data yet. Run the seed script (npm run db:seed) to copy the demo data into your company.`
            : `${q.title}:\n` +
              rows.map((r) => JSON.stringify(r)).join("\n");
        return textResult(text, { question: key, title: q.title, rows });
      } catch (error) {
        return errorResult(
          `Could not answer "${key}": ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that the migrations ran (npm run db:migrate) and that Hyperdrive points at the step-06 branch."
        );
      }
    }
  );

  server.registerTool(
    "compare_designs",
    {
      title: "Compare the flat and normalized designs",
      description:
        "Run one of the ten business questions against BOTH the messy flat spreadsheet (staging.flat_sales) and the normalized tables, and report the differences and the anomalies the flat design causes. " +
        "Use this when the user asks why the old spreadsheet gave a wrong answer, why a customer has two cities, or what normalization fixed. " +
        "It reports the update, insert and delete anomalies it finds in the flat data, with live counts.",
      inputSchema: z.object({
        question: QUESTION_ENUM.describe("Which of the ten named questions to run against both designs."),
      }),
      outputSchema: z.object({
        question: z.string(),
        title: z.string(),
        normalizedRows: z.array(z.record(z.string(), z.unknown())),
        flatRows: z.array(z.record(z.string(), z.unknown())).nullable(),
        differences: z.array(z.string()),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ question }) => {
      const key = question as QuestionKey;
      try {
        const result = await forTenant(pool, identity.orgId, (tx) =>
          compareDesigns(tx, identity.orgId, key)
        );
        const text =
          `${result.title}: flat design vs normalized design.\n\n` +
          "Differences:\n" +
          result.differences.map((d) => `- ${d}`).join("\n") +
          `\n\nNormalized rows (${result.normalizedRows.length}):\n` +
          result.normalizedRows.map((r) => JSON.stringify(r)).join("\n") +
          (result.flatRows === null
            ? "\n\nFlat rows: the flat table cannot answer this question."
            : `\n\nFlat rows (${result.flatRows.length}):\n` +
              result.flatRows.map((r) => JSON.stringify(r)).join("\n"));
        return textResult(text, {
          question: key,
          title: result.title,
          normalizedRows: result.normalizedRows,
          flatRows: result.flatRows,
          differences: result.differences,
        });
      } catch (error) {
        return errorResult(
          `Could not compare the designs for "${key}": ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that the migrations ran (npm run db:migrate) and that Hyperdrive points at the step-06 branch."
        );
      }
    }
  );

  // ---- The three production tools ----

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List your company's orders, newest first, one page at a time. " +
        "Filter by date range (date_from and date_to, YYYY-MM-DD), by customer name, or by product name. " +
        "Each page holds at most 50 orders (default 20); pass next_cursor from the previous answer to fetch the next page, and every answer includes a summary of all matching orders. " +
        "Use this when the user asks to see, browse or page through their orders. Every order shows its total in PKR and how many items it holds.",
      inputSchema: z.object({
        date_from: z.string().optional().describe("First order date, YYYY-MM-DD."),
        date_to: z.string().optional().describe("Last order date, YYYY-MM-DD."),
        customer: z.string().optional().describe("A customer name (part of it is enough, for example Korangi) or an exact customer id."),
        product: z.string().optional().describe("A product name (part of it is enough, for example Wheat Flour) or an exact product id."),
        cursor: z.string().optional().describe("The next_cursor from the previous page, to fetch the next page."),
        page_size: z.number().int().min(1).max(50).optional().describe("Orders per page, 1 to 50. Default 20."),
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            order_id: z.string(),
            order_date: z.string(),
            customer: z.string(),
            total: z.number(),
            items: z.number(),
          })
        ),
        page_size: z.number(),
        summary: z.object({
          matching_orders: z.number(),
          total_revenue: z.number(),
        }),
        next_cursor: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (input) => {
      try {
        const result = await forTenant(pool, identity.orgId, (tx) =>
          listOrders(tx, identity.orgId, {
            dateFrom: input.date_from,
            dateTo: input.date_to,
            customer: input.customer,
            product: input.product,
            cursor: input.cursor,
            pageSize: input.page_size,
          })
        );
        const text =
          result.orders.length === 0
            ? "No orders match these filters. Try a wider date range, or no filters at all."
            : `Orders (page of ${result.orders.length}; ${result.summary.matching_orders} orders match in total, worth ${result.summary.total_revenue} PKR):\n` +
              result.orders
                .map((o) => `${o.order_id} | ${o.order_date} | ${o.customer} | ${o.total} PKR | ${o.items} item${o.items === 1 ? "" : "s"}`)
                .join("\n") +
              (result.next_cursor
                ? `\n\nThere is another page. To fetch it, call list_orders again with the cursor parameter set to this exact value: ${result.next_cursor}`
                : "\n\nThat was the last page.");
        return textResult(text, result as unknown as Record<string, unknown>);
      } catch (error) {
        return errorResult(
          `Could not list orders: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that the migrations ran (npm run db:migrate) and that Hyperdrive points at the step-06 branch."
        );
      }
    }
  );

  server.registerTool(
    "get_sales_summary",
    {
      title: "Get a sales summary",
      description:
        "Summarize your company's sales in totals, grouped by month, by product or by customer. " +
        "The answer always includes the totals for the whole company (orders, total revenue, average order value) and one row per group. " +
        "Use this when the user asks for an overview, a total, or a breakdown, instead of listing every order.",
      inputSchema: z.object({
        group_by: SUMMARY_GROUP_ENUM.describe("Group the totals by month, product or customer."),
      }),
      outputSchema: z.object({
        group_by: z.string(),
        totals: z.object({
          orders: z.number(),
          total_revenue: z.number(),
          average_order_value: z.number(),
        }),
        rows: z.array(z.record(z.string(), z.unknown())),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ group_by }) => {
      try {
        const summary = await forTenant(pool, identity.orgId, (tx) =>
          getSalesSummary(tx, identity.orgId, group_by as SummaryGroup)
        );
        const text =
          `Sales summary by ${summary.group_by}: ${summary.totals.orders} orders, ` +
          `${summary.totals.total_revenue} PKR total, average order ${summary.totals.average_order_value} PKR.\n` +
          summary.rows.map((r) => JSON.stringify(r)).join("\n");
        return textResult(text, summary as unknown as Record<string, unknown>);
      } catch (error) {
        return errorResult(
          `Could not summarize sales: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that the migrations ran (npm run db:migrate) and that Hyperdrive points at the step-06 branch."
        );
      }
    }
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new order for one of your company's customers. " +
        "Give the customer name, the items (product name and quantity for each), and optionally the order date (YYYY-MM-DD, default today). " +
        "The order and all its items are written in one transaction, and each item's price is copied from your catalog at the time of sale. " +
        "If anything is wrong (unknown customer or product, bad quantity, bad date), nothing is written and the answer explains exactly what to fix.",
      inputSchema: z.object({
        customer: z.string().min(1).describe("The customer name or customer id, for example Korangi Supplies. The customer must exist in your own company."),
        order_date: z.string().optional().describe("The order date, YYYY-MM-DD. Default is today."),
        items: z
          .array(
            z.object({
              product: z.string().min(1).describe("The product name or product id, for example Wheat Flour 10kg. The product must exist in your own company's catalog."),
              quantity: z.number().int().positive().max(1000).describe("How many units, a positive whole number from 1 to 1000."),
            })
          )
          .min(1)
          .describe("The products on this order, at least one."),
      }),
      outputSchema: z.object({
        order_id: z.string(),
        customer_id: z.string(),
        customer: z.string(),
        order_date: z.string(),
        items: z.array(
          z.object({
            product_id: z.string(),
            product: z.string(),
            quantity: z.number(),
            unit_price: z.number(),
            line_total: z.number(),
          })
        ),
        total: z.number(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => {
      try {
        const order = await forTenant(pool, identity.orgId, (tx) =>
          createOrder(tx, identity.orgId, input as CreateOrderInput)
        );
        const text =
          `Order ${order.order_id} created for ${order.customer} on ${order.order_date}:\n` +
          order.items
            .map((i) => `- ${i.product}: ${i.quantity} x ${i.unit_price} PKR = ${i.line_total} PKR`)
            .join("\n") +
          `\nTotal: ${order.total} PKR.`;
        return textResult(text, order as unknown as Record<string, unknown>);
      } catch (error) {
        if (error instanceof ValidationError) {
          return errorResult(error.message);
        }
        return errorResult(
          `Could not create the order: ${error instanceof Error ? error.message : String(error)}. ` +
            "Nothing was written. Check that the migrations ran (npm run db:migrate) and that Hyperdrive points at the step-06 branch."
        );
      }
    }
  );

  // ---- The admin-only tool, unchanged from step 04 ----
  //
  // A member who calls this gets a plain 403-style error, not a silent
  // empty list: pretending there are no members would be a lie, and a
  // lie is worse than a refusal. Only an admin of the caller's own
  // company is ever listed, and only that company's members.
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the members of the signed-in user's own company, with their name, email and role. " +
        "Admin only: a member (not an admin) gets a clear refusal instead. Use it when an admin asks who is in their company.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        company: z.string(),
        count: z.number(),
        members: z.array(
          z.object({
            name: z.string(),
            email: z.string(),
            role: z.string(),
          })
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      if (identity.role !== "admin") {
        return errorResult(
          `Only an admin of your company can list its members. You are a member, not an admin, so this request is refused (403). Ask an admin of ${identity.orgName} if you need the list.`
        );
      }
      const rows = await db
        .selectFrom("member as m")
        .innerJoin("user as u", "u.id", "m.userId")
        .select(["u.name as name", "u.email as email", "m.role as role"])
        .where("m.organizationId", "=", identity.orgId)
        .orderBy("m.createdAt", "asc")
        .execute();
      const members = rows.map((r) => ({
        name: String(r.name ?? ""),
        email: String(r.email ?? ""),
        role: String(r.role ?? ""),
      }));
      const text =
        members.length === 0
          ? `${identity.orgName} has no members listed.`
          : `${identity.orgName} has ${members.length} member${members.length === 1 ? "" : "s"}: ` +
            members.map((m) => `${m.name} (${m.email}, ${m.role})`).join("; ") +
            ".";
      return textResult(text, { company: identity.orgName, count: members.length, members });
    }
  );

  return server;
}

// The Worker routes, in order:
// - /sign-in and /consent: the HTML pages the OAuth flow redirects to.
// - /api/auth/* and /.well-known/*: Better Auth's own handler, which
//   serves sign-in, sign-up, the OAuth authorize/token/userinfo
//   endpoints, and the discovery metadata documents.
// - /mcp: the sales server, behind requireMcpAuth. The verified token's
//   subject is the user id; the company and role are looked up in D1 on
//   every request, never trusted from the client. The sales queries run
//   against Neon through Hyperdrive, with the company id from D1 set
//   inside each tool call's transaction, never from a tool argument.
// - anything else: 404.
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const url = new URL(request.url);

    if (url.pathname === "/sign-in") {
      return new Response(SIGN_IN_PAGE, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (url.pathname === "/consent") {
      return new Response(CONSENT_PAGE, {
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    // wrangler types only knows bindings and vars; the secrets arrive
    // from .dev.vars locally and `wrangler secret put` in production,
    // so they are not in the generated Env type. The cast is honest
    // about that: the values must exist at runtime or auth creation
    // throws.
    const authEnv = env as unknown as AuthEnv;
    if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
      const { auth } = createAuthFromEnv(authEnv);
      return auth.handler(request);
    }

    if (url.pathname === "/mcp") {
      const { auth, db } = createAuthFromEnv(authEnv);
      const resource = `${env.BETTER_AUTH_URL.replace(/\/$/, "")}/mcp`;
      const protectedFetch = requireMcpAuth(
        auth,
        async (req, claims) => {
          const userId = String(claims.sub ?? "");
          if (!userId) {
            return new Response(JSON.stringify({ error: "invalid_token" }), {
              status: 401,
              headers: { "content-type": "application/json" },
            });
          }
          // Where the database connection string comes from:
          // Hyperdrive first (production), and the DATABASE_URL
          // secret as the local-dev fallback, because wrangler dev
          // has no real Hyperdrive behind the binding. If neither
          // exists, say so plainly instead of failing later inside a
          // tool call: the fix is to create the Hyperdrive config
          // and put its id in wrangler.jsonc (see
          // Maryam_Step06_Steps.md, section 6).
          const hyperdrive = (env as unknown as { HYPERDRIVE?: Hyperdrive }).HYPERDRIVE;
          const databaseUrl = (env as unknown as { DATABASE_URL?: string }).DATABASE_URL;
          const connectionString = hyperdrive?.connectionString ?? databaseUrl;
          if (!connectionString) {
            return new Response(
              JSON.stringify({
                error: "server_error",
                error_description: "No database connection: HYPERDRIVE is not bound and DATABASE_URL is not set.",
              }),
              { status: 500, headers: { "content-type": "application/json" } }
            );
          }
          // The token proves who is calling. The name and email come
          // from D1, not from the token, so a stale claim can never
          // invent a person.
          const userRow = await db
            .selectFrom("user")
            .select(["name", "email"])
            .where("id", "=", userId)
            .executeTakeFirst();
          const identity = await resolveIdentity(
            db,
            userId,
            String(userRow?.name ?? ""),
            String(userRow?.email ?? "")
          );
          const pool = hyperdrive
            ? createHyperdriveAdapter(connectionString)
            : createPostgresAdapter(connectionString);
          const handler = createMcpHandler(() => buildServer(pool, db, identity), {
            route: "/mcp",
            legacy: "reject",
            authContext: { props: { userId, orgId: identity.orgId, role: identity.role } },
          });
          return handler(req, env, ctx);
        },
        { resource }
      );
      return protectedFetch(request);
    }

    return new Response("Not found", { status: 404 });
  },
};

// Exported for the local test harness only (the MCP server over an
// in-memory database). The live Worker never imports this name.
export { buildServer };
