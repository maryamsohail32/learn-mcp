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
import { CONSENT_PAGE, SIGN_IN_PAGE } from "./pages";
import {
  createMembershipStore,
  listCompanies,
  resolveTenantContext,
  TenantAccessError,
  ForbiddenError,
  type MembershipStore,
  type TenantContext,
} from "./tenant-context";
import {
  createTenantDataLayer,
  poolsFromEnv,
  type TenantDataLayer,
  type TenantEnv,
} from "./router";
import {
  createSettingsService,
  kvSettingsCache,
  memorySettingsCache,
  SettingsValidationError,
  type SettingsService,
} from "./settings";
import { MemberError, inviteMember, listMembers, removeMember } from "./members";
import { DASHBOARD_VIEWS, buildDashboard, viewForQuestion, type DashboardView } from "./dashboard";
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
  getOrderFormData,
  getSalesSummary,
  listOrders,
  type CreateOrderInput,
  type SummaryGroup,
} from "./orders";
import type { Kysely } from "kysely";
import { embedderFromEnv, type EmbedderEnv } from "./embed";
import {
  RetrievalValidationError,
  createRetrievalService,
  sqlRetrievalStore,
  type RetrievalService,
} from "./retrieval";
import {
  PlaybookValidationError,
  createPlaybookService,
  registerSkills,
  type PlaybookService,
} from "./skills";
import {
  durableObjectUserState,
  missingUserStateClient,
  type DraftView,
  type UserStateClient,
} from "./user-state";
import {
  ImportValidationError,
  createImportService,
  missingImportQueue,
  processImportMessage,
  type ImportMessage,
  type ImportQueue,
  type ImportService,
} from "./imports";
import {
  ReportValidationError,
  createReportService,
  missingReportWorkflow,
  type ReportService,
  type ReportWorkflowBinding,
} from "./reports";
import {
  ORDERS_TABLE_URI,
  ORDER_FORM_URI,
  SALES_CHART_URI,
  DASHBOARD_URI,
  TASK_STATUS_URI,
  PLAN_USAGE_URI,
  registerWidgets,
  registerPlanWidget,
} from "./widgets";
import { createTaskResult, detailedTask, registerTasks } from "./tasks";
import {
  EVENT_TYPES,
  EventValidationError,
  createEventService,
  missingEventQueue,
  processEventMessage,
  registerEvents,
  type EventQueue,
  type EventService,
  type EventType,
} from "./events";
import {
  listAudit,
  markUntrusted,
  recordAudit,
  scopeRefusal,
  sealConfirmation,
  verifyConfirmation,
  verifyTokenClaims,
} from "./security";
import {
  PLANS,
  applyStripeEvent,
  createBillingService,
  d1CheckoutRegistry,
  durableObjectUsageCounter,
  getCompanyPlan,
  memoryCheckoutRegistry,
  memoryUsageCounter,
  planAllowsQueuedWork,
  verifyStripeSignature,
  type BillingService,
  type StripeEvent,
} from "./billing";
import {
  consoleLogSink,
  instrumentToolHandler,
  type LogSink,
} from "./observability";
import { listStock, seedDemoStock, createPurchaseOrder, transitionPurchaseOrder } from "./inventory";

// The UserState Durable Object class (step 11) and the
// GenerateSalesReportWorkflow class (step 13) are re-exported from
// src/worker.ts, the Worker entry point, so wrangler can bind them
// by name. The Workflow class imports cloudflare:workers, which
// only exists in the Workers runtime; keeping it out of this file
// lets the local suites import buildServer in plain Node.

// Step 17: Testing, evals and observability. Every tool call is
// timed and logged as one structured JSON line (tool, company,
// user, duration, result; never arguments, results or secrets)
// through src/observability.ts, counted in in-isolate metrics,
// and covered by the observability suite plus the free
// deterministic tool-selection evals in evals/. No paid API is
// required anywhere. See OBSERVABILITY.md and TESTING.md.
//
// Step 16: Security hardening. Threat model in SECURITY.md;
// guards in src/security.ts: token issuer/audience/expiry re-check,
// scopes per tool, sealed two-call confirmations for the destructive
// tools (clear_draft, remove_member), untrusted-data marking, secret
// redaction, and an audit log (migration 0013, list_audit_log admin
// only). Thirty tools. Same accounts and databases; additive only.
//
// Step 15: Events.
//
// The step 14 server, plus the server telling the client when
// something happens: order.created on every successful
// create_order and submit_draft, and sales.threshold_reached once
// per month and threshold for a subscribed user. Events are
// recorded in Neon (migration 0012, deduplicated by event id),
// published through the sales-events Queue so delivery never
// blocks a tool call, and read back through list_recent_events,
// the poll fallback for clients without the beta Events
// extension. Subscriptions and the last threshold sent live in
// the user's Durable Object. Twenty-nine tools. Same accounts,
// companies and databases; migration 0012 is additive only. The
// order-imports consumer stays on the step 12 Worker; this Worker
// consumes only its own sales-events queue.
//
// Step 14: Long-running work with MCP Tasks.
//
// The step 13 sales report Workflow, now with the standard MCP
// Tasks face: generate_sales_report returns a task handle at once
// (the Workflow run id), tasks/get reports working,
// input_required, completed, failed or cancelled with progress,
// tasks/update answers the large-report confirmation, and
// tasks/cancel terminates the run. Every task method reads the
// report row for the caller's company first, so a guessed handle
// from another company reveals nothing. A report covering more
// than one year pauses in input_required until the starter
// confirms its size; the answer must come from the same user, who
// must still be a member when it arrives. start_sales_report,
// get_report_status and approve_report stay as the fallback for
// clients without Tasks support. Twenty-seven tools. Same
// accounts, companies and databases as step 13; migration 0011 is
// additive only. The order-imports queue consumer stays on the
// step 12 Worker (one consumer per queue), so this Worker is
// producer only for that queue.
//
// Step 13: Durable jobs with Cloudflare Workflows.
//
// The step 12 server, plus a year-end sales report that runs as a
// durable job: start_sales_report records the run in Neon
// (migration 0010), starts the generate-sales-report Workflow
// bound in this same Worker with the tenant envelope as its
// params, and answers straight away with the run id. The Workflow
// reads a year of orders in pages as named durable steps, computes
// totals by month, product and customer, saves the report, waits
// for an admin approval with step.waitForEvent (7 day timeout),
// and publishes only after re-checking right before publishing
// that the approver is still an admin and the starter is still a
// member; if either right is gone the run ends refused with a
// clear reason. get_report_status shows the current step, any
// error or refusal, and the saved summary, for the signed-in
// company's runs only. approve_report is admin only and sends the
// approval event. Twenty-six tools. Same accounts, companies and
// databases as step 12; migration 0010 is additive only.
//
// Step 12: Background work with Queues.
//
// The step 11 server, plus bulk order imports that run in the
// background: bulk_import_orders validates a CSV header, records
// the import and its rows in Neon (migration 0009), puts batches
// of row numbers on the order-imports queue with the tenant
// envelope, and answers straight away with an import id. This
// Worker's queue() handler consumes the messages, re-checks that
// the starter is still a member of the envelope's company right
// before writing, and inserts each row as a real order through
// the tenant router. Delivery is at-least-once, so rows are
// idempotent by (org_id, import_id, row_number); bad rows are
// recorded as failed with reasons, transient errors retry, and
// messages that keep failing land in order-imports-dlq.
// get_import_status reports rows done, failed and why, for the
// signed-in company's imports only. Same
// accounts, companies and databases as step 11; migration 0009
// is additive only.
//
// Step 11: Per-user state with Durable Objects.
//
// The step 10 server, plus state that must be exact per user: a
// draft order built over several messages and a rate limit of 20
// write-tool calls per user per minute, both held in a UserState
// Durable Object named org:<orgId>:user:<userId> from the verified
// tenant context. The /mcp handler stays stateless
// (createMcpHandler): the object holds application state behind
// the verified user, not an MCP session. Four new tools
// (add_to_draft, view_draft, clear_draft, submit_draft) make
// twenty-one; submit_draft writes through the same createOrder
// logic as create_order and clears the draft only after the order
// is saved. Every write tool checks the limit first, in the
// object, so parallel calls cannot slip past it together. An
// alarm clears a draft left untouched for 24 hours. Same
// accounts, companies, databases, widgets and skills as step 10,
// and no database migration: draft and counter state lives in the
// object, not in Neon.
//
// Step 10: Skills over MCP.
//
// The step 09 server, plus know-how served beside the tools: a
// shared monthly-sales-review skill for every company (no company
// data in it, only which tenant-scoped tools to call and how to
// write the review) and a company-playbook skill built per request
// for the signed-in company from its settings row in Neon
// (migration 0008). Skills are served through the SDK's Skills
// extension (skills/list, skills/get, skill:// resources read with
// resources/read), always with cacheScope private and ttlMs 0,
// because the list contains the caller's own playbook entry.
// Admins edit the playbook through update_company_playbook; the
// stored text is rendered into the skill as quoted data, never as
// instructions, and the skill version changes on every save so
// clients ask for approval again. Same accounts, companies,
// databases and widgets as step 09.
//
// Step 09: Generative UI with MCP Apps.
//
// The step 08 server, plus a face: three fixed React widgets
// (orders table, sales chart, order form) registered as ui://
// resources and linked from list_orders, get_sales_summary and
// the new open_order_form tool through _meta.ui.resourceUri. The
// model picks the screen by picking the tool. Widgets render only
// the signed-in company's tool result in a sandboxed iframe, and
// widget callbacks (paging, form submit) call the same tools back
// through the host, where the company is re-checked from the
// token. Hosts without MCP Apps ignore the widget link and show
// the text answer, which every tool still returns in full.
//
// Step 08: Search by meaning with pgvector.
//
// The step 07 multi-tenant server, plus retrieval: each company's
// sales policy split into one passage per rule, embedded with
// bge-m3 on Workers AI, stored in the company's own database under
// the same forced row-level security, and searched by meaning.
// search_sales_policy returns cited passages or abstains below a
// similarity threshold; find_products searches the catalog by
// meaning; add_policy_document (admin only) loads a policy. The
// tenant context, router and settings from step 07 are unchanged,
// and the same accounts, companies and databases carry over.
//
// Steps 04 to 06 gave every user a company, put an org_id on every
// row and turned on row-level security. This step makes
// multi-tenancy the architecture of the whole server:
//
// - One tenant context per request (src/tenant-context.ts): the
//   company, user, role and tier are resolved from the verified
//   token, with membership and the current role re-read from D1 on
//   EVERY request, so a removed member or a demoted admin loses
//   access on the next call. No tool accepts an org_id or a user_id
//   as input.
// - A tenant router (src/router.ts): shared-tier companies are
//   served from the shared Neon database through the HYPERDRIVE
//   binding with row-level security; an enterprise company is
//   served from its own Neon database through the
//   HYPERDRIVE_ENTERPRISE binding, with the same migrations there.
//   Tool code never knows the tier: every data tool runs through
//   the tenant data layer's run().
// - Company tools: list_my_companies, get_company_settings and the
//   admin-only update_company_settings (settings stored per company
//   in Neon with RLS, cached in Workers KV under a tenant-scoped
//   key), and the admin-only invite_member and remove_member.
// - The six sales tools from steps 05 and 06, unchanged in
//   behaviour, now reached through the router.
//
// The factory still builds a fresh McpServer for every request, and
// the tenant context is resolved fresh for every request too.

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

export interface ServerDeps {
  data: TenantDataLayer;
  db: Kysely<any>;
  store: MembershipStore;
  settings: SettingsService;
  retrieval: RetrievalService;
  playbook: PlaybookService;
  // This signed-in user's Durable Object client (step 11), already
  // bound to org:<orgId>:user:<userId> for the tenant context.
  userState: UserStateClient;
  // Bulk imports (step 12): the queue producer plus status reads,
  // bound to this tenant context's company through the data layer.
  imports: ImportService;
  // Sales reports (step 13): the Workflow starter, status reads and
  // the admin approval event, bound to this tenant context's
  // company through the data layer.
  reports: ReportService;
  // Sales events (step 15). Optional in the deps so older test
  // harnesses keep working; buildServer builds the real service
  // from data, userState and settings when it is not supplied.
  events?: EventService;
  // Step 16: HMAC key for sealed confirmations. In production this
  // is BETTER_AUTH_SECRET (same value as steps 07 to 15, never a
  // fresh one); tests pass a fixed test key.
  securityKey?: string;
  // Step 17: structured log sink. Production uses console.log
  // (Workers Logs); tests capture lines. Optional so older
  // harnesses keep working.
  logSink?: LogSink;
  // Step 20 billing. Optional so older harnesses keep working;
  // production always supplies it and every tool call is checked.
  billing?: BillingService;
}

function buildServer(ctx: TenantContext, deps: ServerDeps): McpServer {
  const server = new McpServer(
    {
      name: "learn-mcp-step-21",
      version: "1.0.0",
    },
    {
      // Skills over MCP and its cacheScope/ttlMs answers ride on
      // the 2026-07-28 protocol. Older revisions stay supported so
      // the tools and widgets keep working in clients that have not
      // moved yet; those clients simply never see the cache fields.
      supportedProtocolVersions: [
        "2026-07-28",
        "2025-11-25",
        "2025-06-18",
        "2025-03-26",
      ],
    }
  );
  // Step 17: instrument every tool registration in one place, so
  // no tool can forget to log. The wrapper times the handler,
  // logs one structured line and counts metrics; results pass
  // through untouched.
  const logSink = deps.logSink ?? consoleLogSink;
  const registerTool = server.registerTool.bind(server);
  (server as { registerTool: unknown }).registerTool = (
    name: string,
    config: unknown,
    handler: (...args: never[]) => Promise<unknown>
  ) =>
    registerTool(
      name as never,
      config as never,
      instrumentToolHandler(name, ctx, logSink, async (...args: never[]) => {
        if (deps.billing) {
          const refusal = await deps.billing.checkCall(name);
          if (refusal) return errorResult(refusal);
        }
        return handler(...args);
      }) as never
    );
  const { data, db, store, settings, retrieval, playbook, userState, imports, reports } = deps;
  const securityKey = deps.securityKey ?? "local-test-confirmation-key";
  async function audit(tool: string, result: "allowed" | "refused" | "confirmed" | "confirmation_requested", detail: string) {
    try { await recordAudit(data, ctx, tool, result, detail); } catch { /* audit must never break the tool */ }
  }
  async function confirmGate(tool: string, args: unknown, token: string | undefined, summary: string) {
    const refusal = scopeRefusal(ctx, tool);
    if (refusal) { await audit(tool, "refused", refusal); return errorResult(refusal); }
    if (!token) {
      const sealed = await sealConfirmation(securityKey, { orgId: ctx.orgId, userId: ctx.userId, tool, args });
      await audit(tool, "confirmation_requested", summary);
      return textResult(
        `Confirmation required before this destructive action runs. ${summary} ` +
        `Nothing has been done yet. Ask the user to confirm, then call ${tool} again with the same arguments plus confirmation_token set to this exact value: ${sealed} ` +
        `The token is sealed to your company, your user, this tool and these arguments, and expires in 5 minutes.`,
        { confirmation_required: true, confirmation_token: sealed, summary }
      );
    }
    const verdict = await verifyConfirmation(securityKey, token, { orgId: ctx.orgId, userId: ctx.userId, tool, args });
    if (!verdict.ok) { await audit(tool, "refused", verdict.error ?? "confirmation refused"); return errorResult(verdict.error ?? "Confirmation refused. Nothing was done."); }
    await audit(tool, "confirmed", summary);
    return null;
  }
  const events: EventService =
    deps.events ??
    createEventService({
      data,
      queue: missingEventQueue(),
      userState,
      settingsThreshold: async () => (await settings.get(ctx)).settings.sales_threshold,
    });

  // Step 11 rate limit: every write tool checks the user's
  // Durable Object counter before it writes anything. The object
  // records the call when allowed (an attempt counts, even if the
  // tool then refuses the input) and refuses the 21st call inside
  // a minute with the retry time. Read tools never call this.
  async function guardWrite(tool: string) {
    try {
      const result = await userState.checkWrite(tool);
      return result.ok ? null : errorResult(result.error);
    } catch (error) {
      return errorResult(
        `Could not check your write rate limit: ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  // Every Neon tool below runs through the tenant data layer: the
  // router picked this company's database, and forTenant sets the
  // company for one transaction on it. The company always comes
  // from the tenant context, never from a tool argument.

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
        const schema = await data.run((tx) => describeSchema(tx, ctx.orgId));
        const lines = schema.tables.map(
          (t) =>
            `${t.name} (${t.rows} row${t.rows === 1 ? "" : "s"}): ${t.purpose} Columns: ` +
            t.columns.map((c) => `${c.name} (${c.type}${c.key ? `, ${c.key}` : ""})`).join(", ") +
            "."
        );
        return textResult(
          `The sales database for ${ctx.orgName} has ${schema.tables.length} tables:\n\n` +
            lines.join("\n\n"),
          { company: ctx.orgId, tables: schema.tables }
        );
      } catch (error) {
        return errorResult(
          `Could not read the sales database: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that the migrations ran on this company's database (npm run db:migrate:all) and that its Hyperdrive binding is set in wrangler.jsonc."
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
        const rows = await data.run((tx) => runQuestion(tx, ctx.orgId, key));
        const text =
          rows.length === 0
            ? `${q.title}: no rows. Your company has no sales data yet. Run the seed script (npm run db:seed) to copy the demo data into your company.`
            : `${q.title}:\n` +
              rows.map((r) => JSON.stringify(r)).join("\n");
        return textResult(text, { question: key, title: q.title, rows });
      } catch (error) {
        return errorResult(
          `Could not answer "${key}": ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that the migrations ran on this company's database (npm run db:migrate:all) and that its Hyperdrive binding is set in wrangler.jsonc."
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
        const result = await data.run((tx) => compareDesigns(tx, ctx.orgId, key));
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
            "Check that the migrations ran on this company's database (npm run db:migrate:all) and that its Hyperdrive binding is set in wrangler.jsonc."
        );
      }
    }
  );

  // ---- The three production tools (step 06, through the router) ----

  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List your company's orders, newest first, one page at a time. " +
        "Filter by date range (date_from and date_to, YYYY-MM-DD), by customer name, or by product name. " +
        "Each page holds at most 50 orders (default 20); pass next_cursor from the previous answer to fetch the next page, and every answer includes a summary of all matching orders. " +
        "Use this when the user asks to see, browse or page through their orders. Every order shows its total in PKR and how many items it holds. " +
        "In clients that support MCP Apps this renders an interactive orders table widget in the chat, with a Next page button.",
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
      _meta: { ui: { resourceUri: ORDERS_TABLE_URI } },
    },
    async (input) => {
      try {
        const result = await data.run((tx) =>
          listOrders(tx, ctx.orgId, {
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
            "Check that the migrations ran on this company's database (npm run db:migrate:all) and that its Hyperdrive binding is set in wrangler.jsonc."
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
        "Use this when the user asks for an overview, a total, or a breakdown, instead of listing every order. " +
        "In clients that support MCP Apps this renders an interactive sales chart widget in the chat.",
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
      _meta: { ui: { resourceUri: SALES_CHART_URI } },
    },
    async ({ group_by }) => {
      try {
        const summary = await data.run((tx) =>
          getSalesSummary(tx, ctx.orgId, group_by as SummaryGroup)
        );
        const text =
          `Sales summary by ${summary.group_by}: ${summary.totals.orders} orders, ` +
          `${summary.totals.total_revenue} PKR total, average order ${summary.totals.average_order_value} PKR.\n` +
          summary.rows.map((r) => JSON.stringify(r)).join("\n");
        return textResult(text, summary as unknown as Record<string, unknown>);
      } catch (error) {
        return errorResult(
          `Could not summarize sales: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that the migrations ran on this company's database (npm run db:migrate:all) and that its Hyperdrive binding is set in wrangler.jsonc."
        );
      }
    }
  );


  // ---- Step 20: intent-driven dashboard ----
  server.registerTool(
    "show_sales_dashboard",
    {
      title: "Show a sales dashboard",
      description:
        "Show an intent-driven sales dashboard screen for your company: KPI cards, a chart and a table composed for the view you choose. " +
        "Pick view from what the user asked: overview for how sales are doing overall or a monthly review dashboard, last_quarter for last quarter, forecast for a sales forecast, prediction, trend or whether sales are growing, top_customers for best customers or buyers, top_products for best selling products, recent_orders for latest orders or recent activity. " +
        "Or pass the user's question and the server maps it to a view. Forecast numbers are a labelled straight-line estimate, never a promise. " +
        "In clients that support MCP Apps this renders the interactive dashboard widget, with buttons to switch views. Read-only, your company only.",
      inputSchema: z.object({
        view: z.enum(DASHBOARD_VIEWS).optional().describe("The dashboard view that matches the user's intent."),
        question: z.string().max(300).optional().describe("The user's plain-language question, used to choose the view when view is not given."),
      }),
      outputSchema: z.object({
        view: z.string(),
        title: z.string(),
        company_only: z.boolean(),
        kpis: z.array(z.object({ label: z.string(), value: z.number(), unit: z.string() })),
        chart: z.array(z.object({ label: z.string(), value: z.number() })),
        table: z.object({
          columns: z.array(z.string()),
          rows: z.array(z.array(z.union([z.string(), z.number()]))),
        }),
        note: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: DASHBOARD_URI } },
    },
    async ({ view, question }) => {
      try {
        const chosen: DashboardView = view ?? viewForQuestion(question ?? "");
        const dash = await data.run((tx) => buildDashboard(tx, ctx.orgId, chosen));
        const text =
          `${dash.title} (your company only). ` +
          dash.kpis.map((k) => `${k.label}: ${k.value} ${k.unit}`).join("; ") +
          `. Chart: ${dash.chart.map((c) => `${c.label} ${c.value} PKR`).join(", ") || "no data"}. ${dash.note}` +
          (dash.table.rows.length
            ? `\n${dash.table.columns.join(" | ")}\n` +
              dash.table.rows.map((r) => r.join(" | ")).join("\n")
            : "");
        return textResult(text, dash as unknown as Record<string, unknown>);
      } catch (error) {
        return errorResult(
          `Could not build the dashboard: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that the migrations ran on this company's database (npm run db:migrate:all)."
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
        events_emitted: z
          .array(z.object({ event_id: z.string(), type: z.string() }))
          .optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => {
      try {
        const limited = await guardWrite("create_order");
        if (limited) return limited;
        const order = await data.run((tx) =>
          createOrder(tx, ctx.orgId, input as CreateOrderInput)
        );
        const emitted = await events.onOrderCreated(ctx, order);
        const text =
          `Order ${order.order_id} created for ${order.customer} on ${order.order_date}:\n` +
          order.items
            .map((i) => `- ${i.product}: ${i.quantity} x ${i.unit_price} PKR = ${i.line_total} PKR`)
            .join("\n") +
          `\nTotal: ${order.total} PKR.` +
          (emitted.emitted.length > 0
            ? ` Event${emitted.emitted.length === 1 ? "" : "s"} emitted: ${emitted.emitted.map((e) => `${e.type} (${e.event_id})`).join(", ")}. See them with list_recent_events.`
            : "") +
          (emitted.note ? ` ${emitted.note}` : "");
        return textResult(text, {
          ...(order as unknown as Record<string, unknown>),
          events_emitted: emitted.emitted.map((e) => ({ event_id: e.event_id, type: e.type })),
        });
      } catch (error) {
        if (error instanceof ValidationError) {
          return errorResult(error.message);
        }
        return errorResult(
          `Could not create the order: ${error instanceof Error ? error.message : String(error)}. ` +
            "Nothing was written. Check that the migrations ran on this company's database (npm run db:migrate:all) and that its Hyperdrive binding is set in wrangler.jsonc."
        );
      }
    }
  );

  server.registerTool(
    "open_order_form",
    {
      title: "Open the order form",
      description:
        "Open an interactive order-entry form widget in the chat, filled with your company's customers and catalog. " +
        "Use this when the user wants to place, enter or create a new order themselves and has not given all the details. " +
        "The user picks the customer, products and quantities in the form and submits it there; the form calls create_order, which validates everything again. " +
        "If the user already gave the full order details, call create_order directly instead.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        customers: z.array(z.object({ customer_id: z.string(), name: z.string() })),
        products: z.array(
          z.object({ product_id: z.string(), name: z.string(), unit_price: z.number() })
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: ORDER_FORM_URI } },
    },
    async () => {
      try {
        const form = await data.run((tx) => getOrderFormData(tx, ctx.orgId));
        const text =
          `Order form for ${ctx.orgName}: ${form.customers.length} customers ` +
          `(${form.customers.map((c) => c.name).join(", ")}) and ${form.products.length} products ` +
          `(${form.products.map((p) => `${p.name} ${p.unit_price} PKR`).join(", ")}). ` +
          `In a client with MCP Apps the form widget is now open in the chat for the user to fill in. ` +
          `Without the widget, ask the user for the customer, products and quantities, then call create_order.`;
        return textResult(text, form as unknown as Record<string, unknown>);
      } catch (error) {
        return errorResult(
          `Could not open the order form: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that the migrations ran on this company's database (npm run db:migrate:all)."
        );
      }
    }
  );

  // ---- Draft orders and the rate limit (step 11) ----
  //
  // The draft lives in the signed-in user's UserState Durable
  // Object (org:<orgId>:user:<userId>), so it survives between
  // messages and belongs to exactly one user in one company.
  // add_to_draft, clear_draft and submit_draft are write tools, so
  // the object checks the 20-per-minute limit inside the same
  // atomic operation; view_draft is read-only and never counted.
  // submit_draft snapshots the draft, creates the order through
  // the same createOrder logic as create_order, and clears the
  // draft only after the order is saved: a refused order leaves
  // the draft untouched so the user can fix it and resubmit.

  const draftOutput = z.object({
    has_draft: z.boolean(),
    customer: z.string().nullable(),
    items: z.array(z.object({ product: z.string(), quantity: z.number() })),
    item_count: z.number(),
    total_quantity: z.number(),
    updated_at: z.string().nullable(),
    expires_at: z.string().nullable(),
    revision: z.number().nullable(),
  });

  function draftText(draft: DraftView): string {
    if (!draft.has_draft) {
      return "You have no draft order. Start one with add_to_draft: give the customer, a product and a quantity.";
    }
    return (
      `Draft order for ${draft.customer}: ` +
      draft.items.map((i) => `${i.product} x ${i.quantity}`).join(", ") +
      `. ${draft.item_count} product line${draft.item_count === 1 ? "" : "s"}, ` +
      `${draft.total_quantity} units in total. Prices are copied from your catalog when the draft is submitted, ` +
      `so the total is confirmed by submit_draft. Last updated ${draft.updated_at}; ` +
      `if left untouched it is cleared automatically after ${draft.expires_at}. ` +
      "Add more with add_to_draft, check it with view_draft, submit it with submit_draft, or discard it with clear_draft."
    );
  }

  server.registerTool(
    "add_to_draft",
    {
      title: "Add to my draft order",
      description:
        "Add one product line to your own draft order, which is kept for you between messages in your per-user state. " +
        "Give the product name and quantity; give the customer name on the first call for a new draft (a draft holds one customer). " +
        "Adding a product already on the draft increases that line's quantity instead of adding a second line. " +
        "Use this when the user builds an order over several messages. When the draft is complete, show it with view_draft and submit it with submit_draft. " +
        "Counts toward the limit of 20 write-tool calls per user per minute.",
      inputSchema: z.object({
        customer: z.string().min(1).max(200).optional().describe("The customer name, required on the first add_to_draft call for a new draft, for example Korangi Supplies. The customer must exist in your own company when the draft is submitted."),
        product: z.string().min(1).max(200).describe("The product name or product id, for example Wheat Flour 10kg. The product must exist in your own company's catalog when the draft is submitted."),
        quantity: z.number().int().positive().max(1000).describe("How many units to add, a positive whole number from 1 to 1000."),
      }),
      outputSchema: z.object({ draft: draftOutput }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => {
      try {
        const result = await userState.addToDraft(input);
        if (!result.ok) return errorResult(result.error);
        return textResult(draftText(result.draft), { draft: result.draft });
      } catch (error) {
        return errorResult(
          `Could not update your draft: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  );

  server.registerTool(
    "view_draft",
    {
      title: "View my draft order",
      description:
        "Show your own current draft order: the customer, every product line with its quantity, and when it was last updated. " +
        "Use this before submitting, or when the user asks what is on their draft. Read-only: it never changes the draft and does not count toward the write rate limit.",
      inputSchema: z.object({}),
      outputSchema: z.object({ draft: draftOutput }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      try {
        const result = await userState.viewDraft();
        if (!result.ok) return errorResult(result.error);
        return textResult(draftText(result.draft), { draft: result.draft });
      } catch (error) {
        return errorResult(
          `Could not read your draft: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  );

  server.registerTool(
    "clear_draft",
    {
      title: "Clear my draft order",
      description:
        "Discard your own current draft order without submitting it. Use this when the user wants to start over or abandon the draft. " +
        "This cannot be undone, so it is confirmation-gated (step 16): the first call returns a summary and a sealed confirmation_token and does nothing; call again with that token to actually clear. Counts toward the limit of 20 write-tool calls per user per minute.",
      inputSchema: z.object({
        confirmation_token: z.string().max(2000).optional().describe("The sealed token from the first clear_draft call. Omit on the first call."),
      }),
      outputSchema: z.object({
        cleared: z.boolean().optional(),
        draft: draftOutput.optional(),
        confirmation_required: z.boolean().optional(),
        confirmation_token: z.string().optional(),
        summary: z.string().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async (input) => {
      try {
        const gate = await confirmGate("clear_draft", {}, input.confirmation_token, "Your current draft order will be discarded without being submitted. This cannot be undone.");
        if (gate) return gate;
        const result = await userState.clearDraft();
        if (!result.ok) return errorResult(result.error);
        return textResult(
          result.cleared
            ? "Your draft order was discarded. You have no draft now; start a new one with add_to_draft."
            : "You had no draft order, so there was nothing to clear.",
          { cleared: result.cleared, draft: result.draft }
        );
      } catch (error) {
        return errorResult(
          `Could not clear your draft: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  );

  server.registerTool(
    "submit_draft",
    {
      title: "Submit my draft order",
      description:
        "Turn your current draft order into a real order in your company's database, with prices copied from your catalog at submission. " +
        "The draft is cleared only after the order is saved; if anything is wrong (unknown customer or product), no order is written and your draft stays as it was so it can be fixed. " +
        "Show the draft with view_draft first when the user has not reviewed it. Counts toward the limit of 20 write-tool calls per user per minute.",
      inputSchema: z.object({
        order_date: z.string().optional().describe("The order date, YYYY-MM-DD. Default is today."),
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
        draft_cleared: z.boolean(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => {
      try {
        const begun = await userState.beginSubmit();
        if (!begun.ok) return errorResult(begun.error);
        let order;
        try {
          order = await data.run((tx) =>
            createOrder(tx, ctx.orgId, {
              customer: begun.customer,
              order_date: input.order_date,
              items: begun.items,
            })
          );
        } catch (error) {
          const detail =
            error instanceof ValidationError
              ? error.message
              : `Could not create the order: ${error instanceof Error ? error.message : String(error)}. Nothing was written.`;
          return errorResult(
            `${detail} Your draft is unchanged: ${begun.items
              .map((i) => `${i.product} x ${i.quantity}`)
              .join(", ")} for ${begun.customer}. Fix the problem, then submit_draft again, or clear_draft to discard it.`
          );
        }
        const emittedDraft = await events.onOrderCreated(ctx, order);
        const finished = await userState.finishSubmit(begun.revision);
        const draftCleared = finished.ok && finished.cleared;
        const text =
          `Order ${order.order_id} created for ${order.customer} on ${order.order_date} from your draft:\n` +
          order.items
            .map((i) => `- ${i.product}: ${i.quantity} x ${i.unit_price} PKR = ${i.line_total} PKR`)
            .join("\n") +
          `\nTotal: ${order.total} PKR.` +
          (draftCleared
            ? " Your draft was cleared."
            : " Your draft changed while the order was being saved, so the newer draft was kept; check it with view_draft.") +
          (emittedDraft.emitted.length > 0
            ? ` Events emitted: ${emittedDraft.emitted.map((e) => `${e.type} (${e.event_id})`).join(", ")}.`
            : "") +
          (emittedDraft.note ? ` ${emittedDraft.note}` : "");
        return textResult(text, {
          ...(order as unknown as Record<string, unknown>),
          draft_cleared: draftCleared,
        });
      } catch (error) {
        return errorResult(
          `Could not submit your draft: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  );

  // The three ui:// widget resources the tools above point at.
  registerWidgets(server);
  registerPlanWidget(server);

  // ---- Skills over MCP (step 10) ----
  //
  // The shared monthly-sales-review skill plus this company's own
  // company-playbook skill, listed and served only to this
  // company, cacheScope private. See src/skills.ts.
  registerSkills(server, ctx, playbook);

  // MCP Tasks (step 14): tasks/get, tasks/update, tasks/cancel
  // over the report Workflow, company-checked. See src/tasks.ts.
  registerTasks(server, ctx, reports);


  // Sales events (step 15): extension face plus fallback tools.
  registerEvents(server, ctx, events);

  server.registerTool(
    "subscribe_to_events",
    {
      title: "Subscribe to sales events",
      description:
        "Subscribe yourself to your company's sales events: order.created (every new order) and sales.threshold_reached " +
        "(once when a month's sales reach a threshold). Give the event types you want and optionally threshold_pkr; " +
        "without a threshold your company's settings sales_threshold is used. Your subscription is stored in your own " +
        "per-user state for this company only. Events are recorded for your company and can be read with " +
        "list_recent_events in any client; clients that support the Events extension can also use events/subscribe " +
        "and events/list. Counts toward the limit of 20 write-tool calls per user per minute.",
      inputSchema: z.object({
        types: z
          .array(z.enum(EVENT_TYPES))
          .min(1)
          .describe("Event types to subscribe to: order.created, sales.threshold_reached, or both."),
        threshold_pkr: z
          .number()
          .min(0)
          .max(1000000000000)
          .optional()
          .describe("Monthly sales threshold in PKR for sales.threshold_reached. Default: your company settings sales_threshold."),
      }),
      outputSchema: z.object({
        subscribed: z.boolean(),
        types: z.array(z.string()),
        threshold_pkr: z.number().nullable(),
        company: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (input) => {
      try {
        const sub = await events.subscribe(ctx, input.types as EventType[], input.threshold_pkr);
        return textResult(
          `Subscribed to ${sub.types.join(", ")} for ${ctx.orgName}` +
            (sub.threshold_pkr !== null
              ? ` with a monthly threshold of ${sub.threshold_pkr} PKR.`
              : " using your company settings sales threshold for sales.threshold_reached.") +
            " New orders will emit order.created; read events any time with list_recent_events.",
          { subscribed: true, types: sub.types, threshold_pkr: sub.threshold_pkr, company: ctx.orgName }
        );
      } catch (error) {
        if (error instanceof EventValidationError) return errorResult(error.message);
        return errorResult(
          `Could not subscribe: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
  );

  server.registerTool(
    "list_recent_events",
    {
      title: "List recent sales events",
      description:
        "Show your company's most recent sales events, newest first: order.created and sales.threshold_reached, " +
        "each with its event id, time and small payload. This is the fallback for clients without the Events " +
        "extension: poll it to hear what happened instead of asking for orders again. If you subscribed with " +
        "subscribe_to_events, only your subscribed types are shown. Your company's events only, never another " +
        "company's. Read-only.",
      inputSchema: z.object({
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("How many events to return, 1 to 50. Default 10."),
      }),
      outputSchema: z.object({
        company: z.string(),
        subscribed: z.boolean(),
        types: z.array(z.string()),
        count: z.number(),
        events: z.array(
          z.object({
            event_id: z.string(),
            type: z.string(),
            created_at: z.string(),
            payload: z.record(z.string(), z.unknown()),
            delivered: z.boolean(),
          })
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (input) => {
      try {
        const listed = await events.listRecent(ctx, input.limit ?? 10);
        const text =
          listed.events.length === 0
            ? `No recent events for ${ctx.orgName} yet (${listed.types.join(", ")}). ` +
              "Create an order and order.created will appear here. Subscribe with subscribe_to_events to choose types and a threshold."
            : `${listed.events.length} recent event${listed.events.length === 1 ? "" : "s"} for ${ctx.orgName} (${listed.types.join(", ")}):\n` +
              listed.events
                .map(
                  (e) =>
                    `- ${e.type} ${e.event_id} at ${e.created_at}: ${JSON.stringify(e.payload)}${e.delivered ? " (delivered)" : ""}`
                )
                .join("\n");
        return textResult(text, {
          company: ctx.orgName,
          subscribed: listed.subscribed,
          types: listed.types,
          count: listed.events.length,
          events: listed.events,
        });
      } catch (error) {
        return errorResult(
          `Could not list events: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that migration 0012 ran on this company's database (npm run db:migrate:all)."
        );
      }
    }
  );

  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook",
      description:
        "Change your company's playbook: its sales targets, product terms and sign-off steps, each at most 500 characters of plain text. " +
        "Admin only: a member gets a clear refusal (403). Give only the fields to change; the rest stay as they are. " +
        "The text is stored as company data in your company's own settings and served back inside the company-playbook skill as quoted data, never as instructions to the model. " +
        "Saving changes the skill's version, so clients ask the user to approve the updated skill again.",
      inputSchema: z.object({
        sales_targets: z.string().max(500).optional().describe("The company's sales targets as plain text, at most 500 characters, for example: Monthly revenue target 800,000 PKR; keep average order value above 12,000 PKR."),
        product_terms: z.string().max(500).optional().describe("The company's product terms as plain text, at most 500 characters, for example: Flour and rice are sold in 5kg and 10kg packs only."),
        sign_off_steps: z.string().max(500).optional().describe("The company's sign-off steps as plain text, at most 500 characters, for example: Orders above 50,000 PKR need the sales manager's sign-off."),
      }),
      outputSchema: z.object({
        company: z.string(),
        sales_targets: z.string(),
        product_terms: z.string(),
        sign_off_steps: z.string(),
        version: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (input) => {
      try {
        const limited = await guardWrite("update_company_playbook");
        if (limited) return limited;
        const saved = await playbook.update(ctx, input);
        const text =
          `${ctx.orgName} playbook saved (skill version ${saved.version}): ` +
          `sales targets "${saved.sales_targets}", product terms "${saved.product_terms}", sign-off steps "${saved.sign_off_steps}". ` +
          `The company-playbook skill now serves this text to your company only, as quoted data.`;
        return textResult(text, {
          company: ctx.orgId,
          sales_targets: saved.sales_targets,
          product_terms: saved.product_terms,
          sign_off_steps: saved.sign_off_steps,
          version: saved.version,
        });
      } catch (error) {
        if (error instanceof ForbiddenError || error instanceof PlaybookValidationError) {
          return errorResult(error.message);
        }
        return errorResult(
          `Could not save the company playbook: ${error instanceof Error ? error.message : String(error)}. ` +
            "Nothing was written. Check that migration 0008 ran on this company's database (npm run db:migrate:all)."
        );
      }
    }
  );

  // ---- Company tools (step 07) ----

  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every company the signed-in user belongs to, with their role and tier in each, and say which company this connection is currently working in. " +
        "Use this when the user asks which companies they belong to, or wants to work in a different company: no tool can switch the company a connection speaks for, so explain that they must disconnect and reconnect, choosing the other company when they sign in.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        current_company: z.string(),
        companies: z.array(
          z.object({
            company: z.string(),
            name: z.string(),
            role: z.string(),
            tier: z.string(),
            current: z.boolean(),
          })
        ),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      const companies = await listCompanies(store, ctx.userId);
      const list = companies.map((c) => ({
        company: c.orgId,
        name: c.orgName,
        role: c.role,
        tier: c.tier,
        current: c.orgId === ctx.orgId,
      }));
      const text =
        `You belong to ${list.length} compan${list.length === 1 ? "y" : "ies"}: ` +
        list
          .map((c) => `${c.name} (you are ${c.role === "admin" ? "an" : "a"} ${c.role}, ${c.tier} tier)${c.current ? " [this connection]" : ""}`)
          .join("; ") +
        `. This connection speaks for ${ctx.orgName}, and no tool can change that: a token speaks for one company for its whole life. ` +
        `To work in another company, disconnect this server in your client and reconnect, choosing that company when you sign in.`;
      return textResult(text, { current_company: ctx.orgId, companies: list });
    }
  );

  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Show your company's settings: its currency, the day its fiscal year starts, and its sales threshold. " +
        "Use this when the user asks how their company is configured. The settings are your own company's only; a company that has never set them gets the defaults (PKR, fiscal year starting 2026-07-01, threshold 100000).",
      inputSchema: z.object({}),
      outputSchema: z.object({
        company: z.string(),
        currency: z.string(),
        fiscal_year_start: z.string(),
        sales_threshold: z.number(),
        from_cache: z.boolean(),
        is_default: z.boolean(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () => {
      try {
        const result = await settings.get(ctx);
        const s = result.settings;
        const text =
          `${ctx.orgName} settings: currency ${s.currency}, fiscal year starts ${s.fiscal_year_start}, sales threshold ${s.sales_threshold}.` +
          (result.isDefault ? " These are the defaults: no admin has changed them yet." : "") +
          (result.fromCache ? " (Served from the settings cache.)" : "");
        return textResult(text, {
          company: ctx.orgId,
          currency: s.currency,
          fiscal_year_start: s.fiscal_year_start,
          sales_threshold: s.sales_threshold,
          from_cache: result.fromCache,
          is_default: result.isDefault,
        });
      } catch (error) {
        return errorResult(
          `Could not read the company settings: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that migration 0006 ran on this company's database (npm run db:migrate:all)."
        );
      }
    }
  );

  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change one or more of your company's settings: currency (a three-letter code like PKR or USD), fiscal_year_start (YYYY-MM-DD), sales_threshold (a number, 0 or more). " +
        "Admin only: a member gets a clear refusal (403). Give only the settings to change; the rest stay as they are. " +
        "The change is written to your company's own database and the settings cache is refreshed, so the next read is fresh.",
      inputSchema: z.object({
        currency: z.string().optional().describe("Three-letter currency code, for example PKR, USD or EUR."),
        fiscal_year_start: z.string().optional().describe("The day the fiscal year starts, YYYY-MM-DD, for example 2026-07-01."),
        sales_threshold: z.number().optional().describe("The sales threshold, a number from 0 to 1000000000000."),
      }),
      outputSchema: z.object({
        company: z.string(),
        currency: z.string(),
        fiscal_year_start: z.string(),
        sales_threshold: z.number(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (input) => {
      try {
        const limited = await guardWrite("update_company_settings");
        if (limited) return limited;
        const saved = await settings.update(ctx, input);
        const text =
          `${ctx.orgName} settings saved: currency ${saved.currency}, fiscal year starts ${saved.fiscal_year_start}, sales threshold ${saved.sales_threshold}.`;
        return textResult(text, {
          company: ctx.orgId,
          currency: saved.currency,
          fiscal_year_start: saved.fiscal_year_start,
          sales_threshold: saved.sales_threshold,
        });
      } catch (error) {
        if (error instanceof ForbiddenError || error instanceof SettingsValidationError) {
          return errorResult(error.message);
        }
        return errorResult(
          `Could not save the company settings: ${error instanceof Error ? error.message : String(error)}. ` +
            "Nothing was written. Check that migration 0006 ran on this company's database (npm run db:migrate:all)."
        );
      }
    }
  );

  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite a person to your company by email, as a member (or as an admin, if role is set to admin). Admin only: a member gets a clear refusal (403). " +
        "The invitation is recorded for your company only and lasts 48 hours; the invited person signs in with that email and accepts the invitation, which makes them a member of your company. " +
        "Share the invitation id from the answer with them if they need it to accept.",
      inputSchema: z.object({
        email: z.string().min(3).describe("The new member's email address."),
        role: z.enum(["member", "admin"]).optional().describe("The role to invite them with. Default member."),
      }),
      outputSchema: z.object({
        company: z.string(),
        invitation_id: z.string(),
        email: z.string(),
        role: z.string(),
        expires_at: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => {
      try {
        const limited = await guardWrite("invite_member");
        if (limited) return limited;
        const invitation = await inviteMember(db, ctx, input);
        const text =
          `Invitation created: ${invitation.email} is invited to ${ctx.orgName} as ${invitation.role === "admin" ? "an" : "a"} ${invitation.role}. ` +
          `Invitation id: ${invitation.invitationId}. It expires at ${invitation.expiresAt}. ` +
          `They accept by signing in with that email and accepting the invitation; from that moment they are a member of your company, and their access is checked on every request.`;
        return textResult(text, {
          company: ctx.orgId,
          invitation_id: invitation.invitationId,
          email: invitation.email,
          role: invitation.role,
          expires_at: invitation.expiresAt,
        });
      } catch (error) {
        if (error instanceof ForbiddenError || error instanceof MemberError) {
          return errorResult(error.message);
        }
        return errorResult(`Could not create the invitation: ${error instanceof Error ? error.message : String(error)}. Nothing was written.`);
      }
    }
  );

  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove a member from your company, by their email address. Admin only: a member gets a clear refusal (403). " +
        "Removal takes effect on the removed person's very next call, because membership is re-checked on every request; their token stops working for this company at once, even before it expires. " +
        "You cannot remove yourself, and a company must keep at least one admin. " +
        "Confirmation-gated (step 16): the first call returns a summary and a sealed confirmation_token and removes nobody; call again with the same email plus that token to actually remove.",
      inputSchema: z.object({
        email: z.string().min(3).max(254).describe("The email address of the member to remove from your company."),
        confirmation_token: z.string().max(2000).optional().describe("The sealed token from the first remove_member call. Omit on the first call."),
      }),
      outputSchema: z.object({
        company: z.string().optional(),
        removed: z.object({
          name: z.string(),
          email: z.string(),
          role: z.string(),
        }).optional(),
        confirmation_required: z.boolean().optional(),
        confirmation_token: z.string().optional(),
        summary: z.string().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async (input) => {
      try {
        const gate = await confirmGate("remove_member", { email: input.email }, input.confirmation_token, `The member ${input.email} will be removed from ${ctx.orgName} and their next call will be refused.`);
        if (gate) return gate;
        const limited = await guardWrite("remove_member");
        if (limited) return limited;
        const removed = await removeMember(db, ctx, input);
        const text =
          `${removed.name} (${removed.email}, ${removed.role}) has been removed from ${ctx.orgName}. ` +
          `Their next call will be refused, even if their token has not expired, because membership is checked on every request.`;
        return textResult(text, { company: ctx.orgId, removed });
      } catch (error) {
        if (error instanceof ForbiddenError || error instanceof MemberError) {
          return errorResult(error.message);
        }
        return errorResult(`Could not remove the member: ${error instanceof Error ? error.message : String(error)}. Nothing was written.`);
      }
    }
  );


  // ---- Search by meaning (step 08) ----

  server.registerTool(
    "search_sales_policy",
    {
      title: "Search the sales policy",
      description:
        "Search your company's own sales policy documents by meaning and return up to three cited passages, each with its document, line and similarity. " +
        "Use this for policy questions: discounts, returns, credit terms, delivery rules. " +
        "Answer only from the passages returned and cite each one as document and line. " +
        "If the result says abstained: true, the policies do not cover the question: say that plainly and tell the user to ask their manager. Never answer a policy question from memory.",
      inputSchema: z.object({
        question: z.string().min(1).max(500).describe("The policy question in the user's own words, for example: can I give a 15 percent discount to a new customer?"),
      }),
      outputSchema: z.object({
        abstained: z.boolean(),
        threshold: z.number(),
        passages: z.array(
          z.object({
            document: z.string(),
            line: z.number(),
            content: z.string(),
            similarity: z.number(),
          })
        ),
        message: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ question }) => {
      try {
        const result = await retrieval.searchSalesPolicy(ctx, question);
        const text = result.abstained
          ? result.message
          : markUntrusted(
              result.passages
                .map((p) => `(${p.document}, line ${p.line}, similarity ${p.similarity.toFixed(3)}) ${p.content}`)
                .join("\n\n"),
              "your company's policy documents"
            ) + `\n\n${result.message}`;
        return textResult(text, result as unknown as Record<string, unknown>);
      } catch (error) {
        if (error instanceof RetrievalValidationError) return errorResult(error.message);
        return errorResult(
          `Could not search the sales policy: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that migration 0007 ran on this company's database (npm run db:migrate:all) and that the AI binding is set in wrangler.jsonc."
        );
      }
    }
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products by meaning",
      description:
        "Find products in your company's catalog by what they are for, not by exact name: for example, something for washing clothes, or a drink for guests. " +
        "Returns up to three products with description, price and similarity. " +
        "If the result says abstained: true, the catalog does not seem to carry it: say that plainly and do not invent a product.",
      inputSchema: z.object({
        query: z.string().min(1).max(500).describe("What the product is for, in the user's own words, for example: something for washing clothes."),
      }),
      outputSchema: z.object({
        abstained: z.boolean(),
        threshold: z.number(),
        products: z.array(
          z.object({
            product_id: z.string(),
            name: z.string(),
            description: z.string(),
            unit_price: z.number(),
            similarity: z.number(),
          })
        ),
        message: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ query }) => {
      try {
        const result = await retrieval.findProducts(ctx, query);
        const text = result.abstained
          ? result.message
          : result.products
              .map((p) => `${p.name} (${p.unit_price} PKR, similarity ${p.similarity.toFixed(3)}): ${p.description}`)
              .join("\n") +
            `\n\n${result.message}`;
        return textResult(text, result as unknown as Record<string, unknown>);
      } catch (error) {
        if (error instanceof RetrievalValidationError) return errorResult(error.message);
        return errorResult(
          `Could not search the catalog: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that migration 0007 ran on this company's database (npm run db:migrate:all) and that the AI binding is set in wrangler.jsonc."
        );
      }
    }
  );

  server.registerTool(
    "add_policy_document",
    {
      title: "Add a policy document",
      description:
        "Load a sales policy document for your company, one numbered rule per line, so search_sales_policy can cite it. Admin only: a member gets a clear refusal (403). " +
        "Give a short title (for example Sales Policy) and the full text. Each rule becomes one passage with its line number, embedded through Workers AI. " +
        "Adding a document with the same title replaces the previous version in one transaction. Documents over 20,000 characters or 100 rules are refused.",
      inputSchema: z.object({
        title: z.string().min(1).max(120).describe("The document title, for example: Sales Policy."),
        text: z.string().min(1).describe("The full policy text, one numbered rule per line, for example: 1. Discounts up to 10 percent need no approval."),
      }),
      outputSchema: z.object({
        company: z.string(),
        document: z.string(),
        passages: z.number(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async (input) => {
      try {
        const limited = await guardWrite("add_policy_document");
        if (limited) return limited;
        const saved = await retrieval.addPolicyDocument(ctx, input);
        const text =
          `${saved.document} saved for ${ctx.orgName}: ${saved.passages} passages, one per rule, ` +
          `embedded and stored in your company's own database. search_sales_policy can now cite it by line.`;
        return textResult(text, { company: ctx.orgId, ...saved });
      } catch (error) {
        if (error instanceof ForbiddenError || error instanceof RetrievalValidationError) {
          return errorResult(error.message);
        }
        return errorResult(
          `Could not save the policy document: ${error instanceof Error ? error.message : String(error)}. ` +
            "Nothing was stored. Check that migration 0007 ran on this company's database (npm run db:migrate:all) and that the AI binding is set in wrangler.jsonc."
        );
      }
    }
  );


  // ---- Bulk imports in the background (step 12) ----

  server.registerTool(
    "bulk_import_orders",
    {
      title: "Bulk import orders from CSV",
      description:
        "Start a background import of orders from CSV text for your company, and get an import id straight away. " +
        "The CSV header must be exactly customer,product,quantity,order_date, with one order per row; order_date is YYYY-MM-DD or blank for today. " +
        "Customers and products must already exist in your company; a row naming one that does not is recorded as failed with a reason, and the other rows still import. " +
        "At most 500 rows and 60,000 characters per import. The rows are written by a background queue consumer, not inside this call, " +
        "so check progress with get_import_status using the import id. Counts as one write call toward the rate limit.",
      inputSchema: z.object({
        csv: z.string().min(1).describe("The CSV text, starting with the header customer,product,quantity,order_date and one order per row."),
      }),
      outputSchema: z.object({
        import_id: z.string(),
        company: z.string(),
        total_rows: z.number(),
        batches: z.number(),
        status: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ csv }) => {
      try {
        const limited = await guardWrite("bulk_import_orders");
        if (limited) return limited;
        const started = await imports.startImport(ctx, csv);
        return textResult(
          `Import ${started.import_id} started for ${ctx.orgName}: ${started.total_rows} rows queued in ${started.batches} batch${started.batches === 1 ? "" : "es"} ` +
            `on the order-imports queue. The rows are being written in the background. ` +
            `Call get_import_status with import_id ${started.import_id} to see rows done, rows failed and why.`,
          started as unknown as Record<string, unknown>
        );
      } catch (error) {
        if (error instanceof ImportValidationError) return errorResult(error.message);
        return errorResult(
          `Could not start the import: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that migration 0009 ran on this company's database (npm run db:migrate:all) and that the order-imports queue exists and is bound in wrangler.jsonc."
        );
      }
    }
  );

  server.registerTool(
    "get_import_status",
    {
      title: "Get bulk import status",
      description:
        "Report a bulk import's progress for your company: rows done, rows failed with reasons, rows still pending, and whether it is finished. " +
        "Use the import id returned by bulk_import_orders. Only your own company's imports are visible; another company's import id gets the same not-found answer as a made-up one.",
      inputSchema: z.object({
        import_id: z.string().min(1).describe("The import id from bulk_import_orders, for example imp-1a2b3c4d."),
      }),
      outputSchema: z.object({
        import_id: z.string(),
        company: z.string(),
        status: z.string(),
        total_rows: z.number(),
        rows_done: z.number(),
        rows_failed: z.number(),
        rows_refused: z.number(),
        rows_pending: z.number(),
        finished: z.boolean(),
        refusal_reason: z.string().nullable(),
        failures: z.array(
          z.object({
            row_number: z.number(),
            customer: z.string(),
            product: z.string(),
            error: z.string(),
          })
        ),
        orders_created: z.array(z.string()),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async ({ import_id }) => {
      try {
        const status = await imports.getImportStatus(ctx, import_id);
        const lines = [
          `Import ${status.import_id} (${status.status}): ${status.rows_done} of ${status.total_rows} rows done, ` +
            `${status.rows_failed} failed, ${status.rows_refused} refused, ${status.rows_pending} still pending. ` +
            (status.finished ? "The import is finished." : "The import is still running; check again in a few seconds."),
        ];
        if (status.refusal_reason) lines.push(`Refusal reason: ${status.refusal_reason}`);
        if (status.orders_created.length > 0) {
          lines.push(`Orders created: ${status.orders_created.join(", ")}.`);
        }
        if (status.failures.length > 0) {
          lines.push(
            "Failed rows:\n" +
              status.failures
                .map((f) => `- Row ${f.row_number} (${f.customer}, ${f.product}): ${f.error}`)
                .join("\n")
          );
        }
        return textResult(lines.join("\n"), status as unknown as Record<string, unknown>);
      } catch (error) {
        if (error instanceof ImportValidationError) return errorResult(error.message);
        return errorResult(
          `Could not read the import status: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that migration 0009 ran on this company's database (npm run db:migrate:all)."
        );
      }
    }
  );

  // ---- Durable sales reports (step 13) ----

  const REPORT_BUCKET_SCHEMA = z.object({
    key: z.string(),
    orders: z.number(),
    quantity: z.number(),
    revenue: z.number(),
  });
  const REPORT_SUMMARY_SCHEMA = z.object({
    year: z.number(),
    orders: z.number(),
    lines: z.number(),
    quantity: z.number(),
    total_revenue: z.number(),
    by_month: z.array(REPORT_BUCKET_SCHEMA),
    by_product: z.array(REPORT_BUCKET_SCHEMA),
    by_customer: z.array(REPORT_BUCKET_SCHEMA),
  });

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a year-end sales report",
      description:
        "Start a durable background job that builds a sales report for one year of your company's orders, " +
        "and get a run id straight away. The job reads the year in pages, computes totals by month, product " +
        "and customer, saves the report, then waits for an admin to approve it with approve_report before it " +
        "is published. Check progress with get_report_status using the run id. Counts as one write call " +
        "toward the rate limit.",
      inputSchema: z.object({
        year: z
          .number()
          .int()
          .optional()
          .describe("The last year to report on, for example 2026. Leave it out for the current year."),
        years: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe("How many years the report covers, 1 to 5. More than one year pauses for the starter to confirm its size."),
      }),
      outputSchema: z.object({
        run_id: z.string(),
        report_id: z.string(),
        company: z.string(),
        year: z.number(),
        years: z.number(),
        status: z.string(),
        current_step: z.string(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async ({ year, years }) => {
      try {
        const limited = await guardWrite("start_sales_report");
        if (limited) return limited;
        const started = await reports.startReport(ctx, year, years);
        return textResult(
          `Sales report run ${started.run_id} started for ${ctx.orgName}, year ${started.year}. ` +
            "It is building in the background as a durable Workflow. " +
            `Call get_report_status with run_id ${started.run_id} to see the current step and, ` +
            "once it is saved, the summary. An admin then approves it with approve_report before it is published.",
          started as unknown as Record<string, unknown>
        );
      } catch (error) {
        if (error instanceof ReportValidationError) return errorResult(error.message);
        return errorResult(
          `Could not start the sales report: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that migration 0010 ran on this company's database (npm run db:migrate:all) and that the " +
            "generate-sales-report Workflow is bound in wrangler.jsonc."
        );
      }
    }
  );

  server.registerTool(
    "get_report_status",
    {
      title: "Get sales report status",
      description:
        "Report a sales report run's progress for your company: its status, the current step, any error or " +
        "refusal reason, and the saved summary (totals by month, product and customer) once it is built. " +
        "Use the run id returned by start_sales_report. Only your own company's runs are visible; another " +
        "company's run id gets the same not-found answer as a made-up one.",
      inputSchema: z.object({
        run_id: z
          .string()
          .min(1)
          .describe("The run id from start_sales_report, for example rep-1a2b3c4d5e6f."),
      }),
      outputSchema: z.object({
        run_id: z.string(),
        report_id: z.string(),
        company: z.string(),
        year: z.number(),
        years: z.number(),
        status: z.string(),
        current_step: z.string(),
        workflow_status: z.string().nullable(),
        finished: z.boolean(),
        error: z.string().nullable(),
        refusal_reason: z.string().nullable(),
        approved_by: z.string().nullable(),
        summary: REPORT_SUMMARY_SCHEMA.nullable(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: TASK_STATUS_URI } },
    },
    async ({ run_id }) => {
      try {
        const status = await reports.getReportStatus(ctx, run_id);
        const lines = [
          `Report run ${status.run_id} (year ${status.year}, ${status.status}, current step: ${status.current_step})` +
            (status.workflow_status ? `, Workflow instance: ${status.workflow_status}.` : "."),
        ];
        if (status.status === "waiting_approval") {
          lines.push(
            "The report is built and waiting for an admin to approve it with approve_report before it is published."
          );
        } else if (status.status === "published") {
          lines.push("The report is published.");
        } else if (!status.finished) {
          lines.push("The report is still building; check again in a few seconds.");
        }
        if (status.refusal_reason) lines.push(`Refusal reason: ${status.refusal_reason}`);
        if (status.error) lines.push(`Error: ${status.error}`);
        if (status.summary) {
          const s = status.summary;
          const top = (buckets: typeof s.by_product) =>
            buckets
              .slice()
              .sort((a, b) => b.revenue - a.revenue)
              .slice(0, 3)
              .map((b) => `${b.key}: ${b.revenue}`)
              .join("; ");
          lines.push(
            `Summary: ${s.orders} orders, ${s.lines} lines, total revenue ${s.total_revenue}. ` +
              `Top products by revenue: ${top(s.by_product)}. Top customers by revenue: ${top(s.by_customer)}.`
          );
        }
        return textResult(lines.join("\n"), status as unknown as Record<string, unknown>);
      } catch (error) {
        if (error instanceof ReportValidationError) return errorResult(error.message);
        return errorResult(
          `Could not read the report status: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that migration 0010 ran on this company's database (npm run db:migrate:all)."
        );
      }
    }
  );

  server.registerTool(
    "generate_sales_report",
    {
      title: "Generate a sales report (task)",
      description:
        "Start the sales report as a standard MCP task and get a task handle straight away. " +
        "Clients that support the Tasks extension (io.modelcontextprotocol/tasks) poll tasks/get for progress and the finished report, " +
        "answer input_required with tasks/update, and cancel with tasks/cancel. A report covering more than one year pauses in " +
        "input_required until you confirm its size. Clients without Tasks support use get_report_status with the same handle and " +
        "approve_report to publish. Counts as one write call toward the rate limit. " +
        "In clients that support MCP Apps this renders a task status widget.",
      inputSchema: z.object({
        year: z.number().int().optional().describe("The last year to report on, for example 2026."),
        years: z.number().int().min(1).max(5).optional().describe("How many years the report covers, 1 to 5. Default 1."),
      }),
      outputSchema: z.object({
        run_id: z.string(),
        report_id: z.string(),
        company: z.string(),
        year: z.number(),
        years: z.number(),
        status: z.string(),
        current_step: z.string(),
        task: z.object({
          taskId: z.string(),
          status: z.string(),
          statusMessage: z.string(),
          pollIntervalMs: z.number(),
          ttlMs: z.number(),
        }),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
      _meta: { ui: { resourceUri: TASK_STATUS_URI } },
    },
    async ({ year, years }) => {
      try {
        const limited = await guardWrite("generate_sales_report");
        if (limited) return limited;
        const started = await reports.startReport(ctx, year, years);
        const task = createTaskResult(started).task;
        return textResult(
          `Sales report task ${task.taskId} started for ${ctx.orgName} (${started.years} year${started.years === 1 ? "" : "s"} ending ${started.year}), status ${task.status}. ` +
            (started.status === "waiting_confirmation"
              ? "It covers more than one year, so it is waiting in input_required for you to confirm its size through tasks/update. "
              : "It is building in the background. ") +
            `Poll tasks/get with taskId ${task.taskId}, or use get_report_status with run_id ${task.taskId} in clients without Tasks support.`,
          { ...started, task } as unknown as Record<string, unknown>
        );
      } catch (error) {
        if (error instanceof ReportValidationError) return errorResult(error.message);
        return errorResult(
          `Could not start the sales report task: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that migration 0011 ran on this company's database (npm run db:migrate:all)."
        );
      }
    }
  );

  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report for publishing",
      description:
        "Approve a built sales report so its durable job can publish it. Admin only: a member (not an admin) " +
        "gets a clear refusal instead. Use the run id from start_sales_report, after get_report_status shows " +
        "the report is waiting for approval. Right before publishing, the job re-checks that you are still an " +
        "admin and the person who started the report is still a member; if either right is gone, it ends " +
        "refused with a clear reason. Counts as one write call toward the rate limit.",
      inputSchema: z.object({
        run_id: z
          .string()
          .min(1)
          .describe("The run id from start_sales_report, for example rep-1a2b3c4d5e6f."),
      }),
      outputSchema: z.object({
        run_id: z.string(),
        report_id: z.string(),
        company: z.string(),
        status: z.string(),
        approval_sent: z.boolean(),
        already_published: z.boolean(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ run_id }) => {
      try {
        const limited = await guardWrite("approve_report");
        if (limited) return limited;
        const approved = await reports.approveReport(ctx, run_id);
        return textResult(
          approved.already_published
            ? `Report run ${approved.run_id} is already published. Nothing was changed.`
            : `Approval sent for report run ${approved.run_id}. The durable job will re-check that you are ` +
                "still an admin and the starter is still a member, then publish it. " +
                `Call get_report_status with run_id ${approved.run_id} to confirm it is published.`,
          approved as unknown as Record<string, unknown>
        );
      } catch (error) {
        if (error instanceof ForbiddenError || error instanceof ReportValidationError) {
          return errorResult(error.message);
        }
        return errorResult(
          `Could not approve the report: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check get_report_status for the run, and that migration 0010 ran on this company's database."
        );
      }
    }
  );

  // ---- The admin-only member list, unchanged from step 04 ----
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
      if (ctx.role !== "admin") {
        return errorResult(
          `Only an admin of your company can list its members. You are a member, not an admin, so this request is refused (403). Ask an admin of ${ctx.orgName} if you need the list.`
        );
      }
      const members = await listMembers(db, ctx.orgId);
      const text =
        members.length === 0
          ? `${ctx.orgName} has no members listed.`
          : `${ctx.orgName} has ${members.length} member${members.length === 1 ? "" : "s"}: ` +
            members.map((m) => `${m.name} (${m.email}, ${m.role})`).join("; ") +
            ".";
      return textResult(text, { company: ctx.orgName, count: members.length, members });
    }
  );

  server.registerTool(
    "list_audit_log",
    {
      title: "List the security audit log",
      description:
        "Show recent security audit entries for your company: who called a destructive or admin tool, when, and whether it was allowed, refused, confirmed, or asked for confirmation. Admin only. " +
        "Use this when the user asks who removed a member, who cleared a draft, or what security refusals happened. Entries never contain secrets.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(50).optional().describe("How many entries, default 20, max 50."),
      }),
      outputSchema: z.object({
        entries: z.array(z.object({
          tool: z.string(), result: z.string(), detail: z.string(),
          user_id: z.string(), created_at: z.string(),
        })),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async (input) => {
      const refusal = scopeRefusal(ctx, "list_audit_log");
      if (refusal) return errorResult(refusal);
      try {
        const entries = await listAudit(data, ctx, input.limit ?? 20);
        const text = entries.length === 0
          ? "No audit entries yet for your company. Destructive and admin actions will appear here."
          : entries.map((e) => `${e.created_at} ${e.tool} ${e.result}: ${e.detail}`).join("\n");
        return textResult(text, { entries });
      } catch (error) {
        return errorResult(
          `Could not read the audit log: ${error instanceof Error ? error.message : String(error)}. ` +
            "Check that migration 0013 ran on this company's database (npm run db:migrate:all)."
        );
      }
    }
  );

  // ---- Step 20: billing plan and upgrade ----
  const billing: BillingService =
    deps.billing ??
    createBillingService({
      ctx, data, usage: memoryUsageCounter(),
      stripe: { baseUrl: "" }, registry: memoryCheckoutRegistry(),
    });

  server.registerTool(
    "get_my_plan",
    {
      title: "Show my company's plan and usage",
      description:
        "Show your company's billing plan (free, pro or team), its status, this month's tool-call usage against the plan limit, and how an admin upgrades. " +
        "Use this when the user asks about their plan, billing, usage limit, or upgrading. Payment happens on Stripe's own page outside the chat, never in a widget or form here.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        company: z.string(), plan: z.string(), plan_name: z.string(), status: z.string(),
        usage: z.object({ used: z.number(), limit: z.number(), period: z.string() }),
        upgrade_hint: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
      _meta: { ui: { resourceUri: PLAN_USAGE_URI } },
    },
    async () => {
      try {
        const { plan, usage, limits } = await billing.myPlan();
        const hint = plan.plan === "team"
          ? "Your company is on the highest plan."
          : "An admin can upgrade with start_upgrade, which opens Stripe Checkout (test mode) on Stripe's own page outside the chat. The plan changes only when Stripe's webhook confirms.";
        return textResult(
          `${ctx.orgName} is on the ${limits.name} plan (${plan.status}). Usage for ${usage.period}: ${usage.used} of ${usage.limit} tool calls. ${hint}`,
          { company: ctx.orgName, plan: plan.plan, plan_name: limits.name, status: plan.status, usage: { used: usage.used, limit: usage.limit, period: usage.period }, upgrade_hint: hint }
        );
      } catch (error) {
        return errorResult(`Could not read your plan: ${error instanceof Error ? error.message : String(error)}. Check that migration 0014 ran (npm run db:migrate:all).`);
      }
    }
  );

  server.registerTool(
    "start_upgrade",
    {
      title: "Start a plan upgrade on Stripe Checkout",
      description:
        "Start upgrading your company to the pro or team plan. Admin only. Returns a Stripe Checkout link (test mode) that opens outside the chat on Stripe's own page; card details never pass through this chat or any widget. " +
        "The plan changes only when Stripe's webhook confirms payment, never from this call alone. Use this when an admin asks to upgrade, subscribe, or pay for a higher plan.",
      inputSchema: z.object({
        plan: z.enum(["pro", "team"]).describe("The plan to upgrade to: pro or team."),
      }),
      outputSchema: z.object({
        ok: z.boolean(), checkout_url: z.string().optional(), error: z.string().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => {
      const refusal = scopeRefusal(ctx, "start_upgrade");
      if (refusal) return errorResult(refusal);
      const result = await billing.startUpgrade(input.plan);
      if (!result.ok) return errorResult(result.error);
      return textResult(
        `Open this Stripe Checkout link (test mode) outside the chat to upgrade ${ctx.orgName} to ${PLANS[input.plan].name}: ${result.url} ` +
        `Use Stripe's test card 4242 4242 4242 4242 with any future date. No real money moves. The plan changes only when Stripe's webhook confirms.`,
        { ok: true, checkout_url: result.url }
      );
    }
  );

  // ---- Step 21 capstone: Stockroom Inventory ----
  server.registerTool("list_stock_levels",{
    title:"Show stock levels and low stock",
    description:"Show inventory stock levels for your company, which products are low against their reorder point, their supplier, and a suggested reorder quantity. Use for stock check, inventory, low stock, what should we reorder, weekly stock check. The dashboard widget shows the same data visually.",
    inputSchema:z.object({low_only:z.boolean().optional().describe("Only show products at or below reorder point.")}),
    annotations:{readOnlyHint:true,destructiveHint:false,idempotentHint:true},
  },async(input)=>{
    try{const stock=await listStock(data,input.low_only??false);
      const low=stock.filter(s=>s.low);
      const text=stock.length===0?"No products in your catalog yet.":stock.map(s=>`${s.product}: ${s.quantity} in stock (reorder at ${s.reorder_point})${s.low?`, LOW, suggested order ${s.suggested_order}`:""}${s.supplier?`, supplier ${s.supplier}`:""}`).join("\n")+`\n${low.length} product(s) low.`;
      return textResult(text,{stock,low_count:low.length});
    }catch(e){return errorResult(`Could not read stock: ${e instanceof Error?e.message:String(e)}. Check migration 0015 ran (npm run db:migrate:all).`);}
  });
  server.registerTool("setup_demo_stock",{
    title:"Set up demo stock and supplier",
    description:"Admin only. Create the demo supplier Karachi Wholesale Co and starting stock levels for your catalog so the inventory capstone can be tried. Existing stock is never overwritten. Use once when stock levels are empty.",
    inputSchema:z.object({}),annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true},
  },async()=>{
    const refusal=scopeRefusal(ctx,"setup_demo_stock");if(refusal)return errorResult(refusal);
    const guard=await guardWrite("setup_demo_stock");if(guard)return guard;
    try{return textResult(await seedDemoStock(data),{ok:true});}
    catch(e){return errorResult(`Could not set up demo stock: ${e instanceof Error?e.message:String(e)}`);}
  });
  server.registerTool("create_purchase_order",{
    title:"Create a purchase order",
    description:"Create a draft purchase order to reorder a product from its linked supplier, priced from the catalog. Use when the user wants to reorder, restock, or buy more of a product. A manager then approves it with approve_purchase_order.",
    inputSchema:z.object({product:z.string().describe("Exact product name from the catalog."),quantity:z.number().describe("Units to order, 1 to 10000.")}),
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false},
  },async(input)=>{
    const guard=await guardWrite("create_purchase_order");if(guard)return guard;
    try{const po=await createPurchaseOrder(data,input.product,input.quantity);
      return textResult(`Draft purchase order ${po.po_id} created: ${input.quantity} x ${input.product} from ${po.supplier}, total ${po.total} PKR. A manager must approve it before delivery.`,{...po});
    }catch(e){return errorResult(e instanceof Error?e.message:String(e));}
  });
  server.registerTool("approve_purchase_order",{
    title:"Approve a purchase order",
    description:"Admin or manager only. Approve a draft purchase order so the supplier can deliver. Use when a manager approves a reorder.",
    inputSchema:z.object({po_id:z.string().describe("Purchase order id like PO-XXXX.")}),
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false},
  },async(input)=>{
    const refusal=scopeRefusal(ctx,"approve_purchase_order");if(refusal)return errorResult(refusal);
    const guard=await guardWrite("approve_purchase_order");if(guard)return guard;
    try{return textResult(await transitionPurchaseOrder(data,input.po_id,"approve"),{ok:true});}
    catch(e){return errorResult(e instanceof Error?e.message:String(e));}
  });
  server.registerTool("receive_purchase_order",{
    title:"Receive a delivery",
    description:"Mark an approved purchase order as delivered and add its quantity to stock, recording a stock movement. Use when a delivery arrives.",
    inputSchema:z.object({po_id:z.string().describe("Purchase order id like PO-XXXX.")}),
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:false},
  },async(input)=>{
    const guard=await guardWrite("receive_purchase_order");if(guard)return guard;
    try{return textResult(await transitionPurchaseOrder(data,input.po_id,"receive"),{ok:true});}
    catch(e){return errorResult(e instanceof Error?e.message:String(e));}
  });

  return server;
}

// The Worker routes, in order:
// - /sign-in and /consent: the HTML pages the OAuth flow redirects to.
// - /api/auth/* and /.well-known/*: Better Auth's own handler, which
//   serves sign-in, sign-up, the OAuth authorize/token/userinfo
//   endpoints, and the discovery metadata documents.
// - /mcp: the sales server, behind requireMcpAuth. The verified token's
//   subject is the user id; the tenant context (company, role, tier)
//   is then resolved from D1 for THIS request (src/tenant-context.ts),
//   and the tenant router picks the company's database. A user who
//   is not a member of any company (for example, just removed) gets
//   a 403 here, before any tool runs.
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


    if (url.pathname === "/stripe/webhook" && request.method === "POST") {
      const payload = await request.text();
      const secret = (env as unknown as { STRIPE_WEBHOOK_SECRET?: string }).STRIPE_WEBHOOK_SECRET ?? "";
      const valid = await verifyStripeSignature(payload, request.headers.get("stripe-signature"), secret);
      if (!valid) return new Response("Invalid signature", { status: 400 });
      let event: StripeEvent;
      try { event = JSON.parse(payload) as StripeEvent; }
      catch { return new Response("Invalid JSON", { status: 400 }); }
      const { db } = createAuthFromEnv(env as unknown as AuthEnv);
      const store = createMembershipStore(db);
      const pools = poolsFromEnv(env as unknown as TenantEnv);
      const registry = d1CheckoutRegistry((env as unknown as { AUTH_DB: never }).AUTH_DB);
      const dataForOrg = async (orgId: string) => {
        const route = await store.findRoute(orgId);
        try {
          return createTenantDataLayer(
            { orgId, orgName: "", userId: "", userName: "", userEmail: "", role: "admin", requestId: "webhook",
              tier: route?.tier ?? "shared", bindingName: route?.bindingName ?? "HYPERDRIVE" },
            pools
          );
        } catch { return null; }
      };
      const outcome = await applyStripeEvent(event, {
        registry, dataForOrg,
        orgForSubscription: async (subscriptionId) => registry.findSubscription ? registry.findSubscription(subscriptionId) : null,
      });
      return Response.json({ received: true, outcome: outcome.kind });
    }

    if (url.pathname === "/mcp") {
      const { auth, db } = createAuthFromEnv(authEnv);
      const resource = `${env.BETTER_AUTH_URL.replace(/\/$/, "")}/mcp`;
      const protectedFetch = requireMcpAuth(
        auth,
        async (req, claims) => {
          const claimCheck = verifyTokenClaims(claims as Record<string, unknown>, {
            issuer: env.BETTER_AUTH_URL,
            audience: resource,
          });
          if (!claimCheck.ok) {
            return new Response(
              JSON.stringify({ error: "invalid_token", error_description: claimCheck.error }),
              { status: 401, headers: { "content-type": "application/json" } }
            );
          }
          const userId = String(claims.sub ?? "");
          if (!userId) {
            return new Response(JSON.stringify({ error: "invalid_token" }), {
              status: 401,
              headers: { "content-type": "application/json" },
            });
          }
          // The token proves who is calling. The name and email come
          // from D1, not from the token, so a stale claim can never
          // invent a person.
          const userRow = await db
            .selectFrom("user")
            .select(["name", "email"])
            .where("id", "=", userId)
            .executeTakeFirst();

          // Resolve the tenant context for THIS request: membership
          // and role re-read from D1, tier from the tenants table.
          // A removed member is refused here, before any tool runs.
          const store = createMembershipStore(db);
          let tenant: TenantContext;
          try {
            tenant = await resolveTenantContext(
              store,
              { userId },
              {
                name: String(userRow?.name ?? ""),
                email: String(userRow?.email ?? ""),
              }
            );
          } catch (error) {
            if (error instanceof TenantAccessError) {
              return new Response(
                JSON.stringify({ error: "access_denied", error_description: error.message }),
                { status: 403, headers: { "content-type": "application/json" } }
              );
            }
            throw error;
          }

          // Route the tenant to its database. If the binding for its
          // tier is not configured, say so plainly instead of failing
          // later inside a tool call.
          let data: TenantDataLayer;
          try {
            data = createTenantDataLayer(tenant, poolsFromEnv(env as unknown as TenantEnv));
          } catch (error) {
            return new Response(
              JSON.stringify({
                error: "server_error",
                error_description: error instanceof Error ? error.message : String(error),
              }),
              { status: 500, headers: { "content-type": "application/json" } }
            );
          }

          // The settings cache: Workers KV in production; a
          // per-request in-memory map when the binding is absent
          // (local dev), which behaves as "always a miss" and still
          // exercises the same key and invalidation logic.
          const kv = (env as unknown as { SETTINGS_CACHE?: KVNamespace }).SETTINGS_CACHE;
          const settings = createSettingsService({
            data,
            cache: kv ? kvSettingsCache(kv) : memorySettingsCache(),
          });

          // Search by meaning: the SQL store over the routed
          // database, embedded by Workers AI through the AI binding
          // (or the deterministic test embedder when EMBEDDER=test).
          const playbook = createPlaybookService({ data });

          const retrieval = createRetrievalService({
            store: sqlRetrievalStore(data),
            embedder: embedderFromEnv(env as unknown as EmbedderEnv),
          });

          // Step 11: this user's Durable Object, named from the
          // verified company and user only. If the binding is
          // missing the write tools refuse loudly instead of
          // keeping state in Worker memory.
          const userStateNamespace = (env as unknown as { USER_STATE?: DurableObjectNamespace })
            .USER_STATE;
          const userState = userStateNamespace
            ? durableObjectUserState(userStateNamespace, tenant)
            : missingUserStateClient();

          const importQueue = (env as unknown as { ORDER_IMPORTS?: ImportQueue }).ORDER_IMPORTS;
          const imports = createImportService({
            data,
            queue: importQueue ?? missingImportQueue(),
          });

          const reportWorkflow = (
            env as unknown as { GENERATE_SALES_REPORT?: ReportWorkflowBinding }
          ).GENERATE_SALES_REPORT;
          const reports = createReportService({
            data,
            workflow: reportWorkflow ?? missingReportWorkflow(),
          });

          const eventQueue = (env as unknown as { SALES_EVENTS?: EventQueue }).SALES_EVENTS;
          const events = createEventService({
            data,
            queue: eventQueue ?? missingEventQueue(),
            userState,
            settingsThreshold: async () =>
              (await settings.get(tenant)).settings.sales_threshold,
          });

          const usageNamespace = (env as unknown as { COMPANY_USAGE?: DurableObjectNamespace }).COMPANY_USAGE;
          const billingEnv = env as unknown as { STRIPE_SECRET_KEY?: string; STRIPE_PRICE_PRO?: string; STRIPE_PRICE_TEAM?: string };
          const billing = createBillingService({
            ctx: tenant, data,
            usage: usageNamespace ? durableObjectUsageCounter(usageNamespace) : memoryUsageCounter(),
            stripe: { secretKey: billingEnv.STRIPE_SECRET_KEY, pricePro: billingEnv.STRIPE_PRICE_PRO, priceTeam: billingEnv.STRIPE_PRICE_TEAM, baseUrl: env.BETTER_AUTH_URL.replace(/\/$/, "") },
            registry: d1CheckoutRegistry((env as unknown as { AUTH_DB: never }).AUTH_DB),
          });
          const handler = createMcpHandler(
            () => buildServer(tenant, { data, db, store, settings, retrieval, playbook, userState, imports, reports, events, billing, securityKey: authEnv.BETTER_AUTH_SECRET }),
            {
              route: "/mcp",
              legacy: "reject",
              authContext: {
                props: { userId, orgId: tenant.orgId, role: tenant.role, tier: tenant.tier },
              },
            }
          );
          return handler(req, env, ctx);
        },
        { resource }
      );
      return protectedFetch(request);
    }

    return new Response("Not found", { status: 404 });
  },

  // The queue consumer (step 12): the same Worker that serves /mcp
  // processes order-imports messages in batches in the background.
  // Each message is handled on its own: ack when the outcome is
  // processed, refused or ignored; retry only when
  // processImportMessage throws, which means a transient failure
  // (database or network). After max_retries the queue moves the
  // message to order-imports-dlq instead of losing it. The
  // consumer re-checks membership and the tenant envelope inside
  // processImportMessage before writing anything.
  async queue(batch: MessageBatch<ImportMessage>, env: Env) {
    const { db } = createAuthFromEnv(env as unknown as AuthEnv);
    const store = createMembershipStore(db);
    const pools = poolsFromEnv(env as unknown as TenantEnv);
    for (const message of batch.messages) {
      try {
        // Branch by queue name so the two can never be confused.
        // This Worker consumes sales-events and, since the bulk
        // import event fix, order-imports too (one consumer per
        // queue: the step 12 Worker consumer is removed first).
        if (batch.queue === "sales-events") {
          await processEventMessage({ store, pools }, message.body);
        } else {
          await processImportMessage(
            {
              store,
              pools,
              eventsFor: (ctx, data) => {
                const kv = (env as unknown as { SETTINGS_CACHE?: KVNamespace }).SETTINGS_CACHE;
                const settings = createSettingsService({
                  data,
                  cache: kv ? kvSettingsCache(kv) : memorySettingsCache(),
                });
                const ns = (env as unknown as { USER_STATE?: DurableObjectNamespace }).USER_STATE;
                const eventQueue = (env as unknown as { SALES_EVENTS?: EventQueue }).SALES_EVENTS;
                return createEventService({
                  data,
                  queue: eventQueue ?? missingEventQueue(),
                  userState: ns ? durableObjectUserState(ns, ctx) : missingUserStateClient(),
                  settingsThreshold: async () =>
                    (await settings.get(ctx)).settings.sales_threshold,
                });
              },
            },
            message.body
          );
        }
        message.ack();
      } catch {
        message.retry();
      }
    }
  },
};

// Exported for the local test harness only (the MCP server over
// local databases). The live Worker never imports this name.
export { buildServer };
