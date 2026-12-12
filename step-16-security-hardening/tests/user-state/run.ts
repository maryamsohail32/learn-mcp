// Step 11 user-state suite: the draft order, the 20-per-minute
// write rate limit and the 24 hour alarm, plus tenant isolation
// of the per-user object.
//
// What is real here: the shipped UserStateCore rules (the exact
// code the Durable Object runs), the shipped object naming, and
// the real MCP server (buildServer) over an in-memory transport,
// with createOrder running against a fake query client that
// answers its four statements from an in-memory catalog. The
// tenancy suite proves createOrder itself against real Postgres.
//
// What is faked, honestly: Durable Object storage and alarms on
// Cloudflare. Locally the core runs over injected storage and a
// fake clock, so "the 21st call" and "24 hours later" are exact
// checks instead of sleeps. Only the deployed Worker proves that
// Cloudflare routes each name to one object, persists its storage
// and fires its alarm; NOTES.md says the same.
//
// Exit code: 0 only when every check passes.

import { Client as McpClient, InMemoryTransport } from "@modelcontextprotocol/client";

import { buildServer, type ServerDeps } from "../../src/index";
import type { TenantContext } from "../../src/tenant-context";
import type { TenantDataLayer } from "../../src/router";
import {
  DRAFT_TTL_MS,
  UserStateCore,
  memoryUserStateRegistry,
  userStateObjectName,
  type UserStateData,
  type UserStateStorage,
} from "../../src/user-state";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

// A core over recording fake storage and a movable clock.
function fakeCore(startMs: number) {
  let now = startMs;
  let stored: UserStateData | null = null;
  const alarms: (number | null)[] = [];
  const storage: UserStateStorage = {
    get: async () => stored,
    put: async (data) => {
      stored = JSON.parse(JSON.stringify(data)) as UserStateData;
    },
    setAlarm: async (atMs) => {
      alarms.push(atMs);
    },
    deleteAlarm: async () => {
      alarms.push(null);
    },
  };
  return {
    core: new UserStateCore(storage, () => now),
    advance: (ms: number) => {
      now += ms;
    },
    now: () => now,
    alarms,
    stored: () => stored,
  };
}

const T0 = Date.parse("2026-12-12T10:00:00.000Z");

async function coreChecks(): Promise<void> {
  console.log("\n-- Draft building, merging, view, clear --");
  const f = fakeCore(T0);
  const noCustomer = await f.core.addToDraft({ product: "Wheat Flour 10kg", quantity: 2 });
  check("first add without a customer is refused, nothing added",
    !noCustomer.ok && noCustomer.kind === "validation" && noCustomer.error.includes("no customer yet"));
  const a1 = await f.core.addToDraft({ customer: "Korangi Supplies", product: "Wheat Flour 10kg", quantity: 2 });
  check("first add creates the draft for the customer",
    a1.ok && a1.draft.has_draft && a1.draft.customer === "Korangi Supplies" &&
      a1.draft.item_count === 1 && a1.draft.total_quantity === 2);
  const a2 = await f.core.addToDraft({ product: "Basmati Rice 5kg", quantity: 1 });
  check("second call adds a second line without repeating the customer",
    a2.ok && a2.draft.item_count === 2 && a2.draft.total_quantity === 3);
  const a3 = await f.core.addToDraft({ product: "wheat flour 10kg", quantity: 3 });
  check("a repeat product merges into its line (case-insensitive), keeping the first name",
    a3.ok && a3.draft.item_count === 2 &&
      a3.draft.items[0].product === "Wheat Flour 10kg" && a3.draft.items[0].quantity === 5 &&
      a3.draft.total_quantity === 6,
    a3.ok ? JSON.stringify(a3.draft.items) : a3.error);
  const wrongCustomer = await f.core.addToDraft({ customer: "Gulshan Grocery", product: "Sugar 1kg", quantity: 1 });
  check("a different customer is refused and the draft is unchanged",
    !wrongCustomer.ok && wrongCustomer.error.includes("one customer"));
  const view = await f.core.viewDraft();
  check("view_draft shows customer, lines and expiry, unchanged after refusals",
    view.ok && view.draft.customer === "Korangi Supplies" && view.draft.item_count === 2 &&
      view.draft.expires_at === new Date(T0 + DRAFT_TTL_MS).toISOString());
  const tooMany = await f.core.addToDraft({ product: "Wheat Flour 10kg", quantity: 1000 });
  check("merging past 1000 on one line is refused, draft unchanged",
    !tooMany.ok && tooMany.error.includes("over the 1000 maximum"));
  check("every draft change set the alarm 24 hours after the touch",
    f.alarms.length > 0 && f.alarms.every((a) => a === T0 + DRAFT_TTL_MS),
    f.alarms.map(String).join(", "));
  const cleared = await f.core.clearDraft();
  check("clear_draft discards the draft and deletes the alarm",
    cleared.ok && cleared.cleared && !cleared.draft.has_draft &&
      f.alarms[f.alarms.length - 1] === null);
  const clearedAgain = await f.core.clearDraft();
  check("clearing an empty draft is a calm no-op, not an error",
    clearedAgain.ok && !clearedAgain.cleared);
  const emptySubmit = await f.core.beginSubmit();
  check("submitting with no draft is refused with build instructions",
    !emptySubmit.ok && emptySubmit.error.includes("no draft to submit"));

  console.log("\n-- Submit: success clears, failure and mid-submit changes keep --");
  const g = fakeCore(T0);
  await g.core.addToDraft({ customer: "Korangi Supplies", product: "Wheat Flour 10kg", quantity: 2 });
  const begun = await g.core.beginSubmit();
  check("beginSubmit snapshots customer, items and revision",
    begun.ok && begun.customer === "Korangi Supplies" && begun.items.length === 1 && begun.revision === 1);
  // The order write fails in the tool layer: finishSubmit is never
  // called, so the draft must still be there, identical.
  const afterFailure = await g.core.viewDraft();
  check("a failed order write leaves the draft untouched",
    afterFailure.ok && afterFailure.draft.has_draft && afterFailure.draft.total_quantity === 2);
  const finished = await g.core.finishSubmit(begun.ok ? begun.revision : -1);
  check("finishSubmit after a saved order clears the draft and the alarm",
    finished.ok && finished.cleared && !finished.draft.has_draft &&
      g.alarms[g.alarms.length - 1] === null);
  await g.core.addToDraft({ customer: "Korangi Supplies", product: "Sugar 1kg", quantity: 1 });
  const begun2 = await g.core.beginSubmit();
  await g.core.addToDraft({ product: "Basmati Rice 5kg", quantity: 1 });
  const finished2 = await g.core.finishSubmit(begun2.ok ? begun2.revision : -1);
  check("a draft changed during submit is kept, never wiped by the older snapshot",
    finished2.ok && !finished2.cleared && finished2.draft.item_count === 2);

  console.log("\n-- Rate limit: exact boundary, retry guidance, window reset --");
  const r = fakeCore(T0);
  let allowed = 0;
  for (let i = 0; i < 20; i++) {
    const res = await r.core.checkWrite("create_order");
    if (res.ok) allowed++;
  }
  check("20 write calls inside a minute are allowed", allowed === 20, `${allowed} allowed`);
  const refused = await r.core.checkWrite("create_order");
  check("the 21st write call is refused with retry guidance and nothing recorded",
    !refused.ok && refused.kind === "rate_limit" &&
      refused.error.includes("at most 20") && refused.error.includes("Nothing was written") &&
      refused.error.includes("60 seconds") &&
      refused.rate?.retryAfterSeconds === 60 &&
      (r.stored()?.writes.length ?? 0) === 20,
    refused.ok ? "" : refused.error.slice(0, 120));
  const draftRefused = await r.core.addToDraft({ customer: "Korangi Supplies", product: "Sugar 1kg", quantity: 1 });
  check("add_to_draft is refused by the same counter while limited",
    !draftRefused.ok && draftRefused.kind === "rate_limit");
  const viewWhileLimited = await r.core.viewDraft();
  check("view_draft still answers while write-limited (reads are not counted)",
    viewWhileLimited.ok && !viewWhileLimited.draft.has_draft);
  r.advance(30_000);
  const refusedLater = await r.core.checkWrite("clear_draft");
  check("halfway through the window the retry time has halved, not slid forward",
    !refusedLater.ok && refusedLater.rate?.retryAfterSeconds === 30,
    refusedLater.ok ? "" : String(refusedLater.rate?.retryAfterSeconds));
  r.advance(30_001);
  const afterWindow = await r.core.checkWrite("create_order");
  check("once the oldest calls age out of the minute, writes are allowed again",
    afterWindow.ok && afterWindow.rate.used === 1);
  const v = fakeCore(T0);
  for (let i = 0; i < 30; i++) await v.core.viewDraft();
  const writeAfterViews = await v.core.checkWrite("create_order");
  check("30 view_draft calls consume none of the write allowance",
    writeAfterViews.ok && writeAfterViews.rate.used === 1);

  console.log("\n-- Alarm: untouched draft expires, touched draft survives --");
  const al = fakeCore(T0);
  await al.core.addToDraft({ customer: "Korangi Supplies", product: "Sugar 1kg", quantity: 1 });
  al.advance(DRAFT_TTL_MS - 1000);
  const early = await al.core.handleAlarm();
  check("an alarm firing before 24 hours reschedules instead of clearing",
    !early.cleared && early.rescheduled);
  const stillThere = await al.core.viewDraft();
  check("the draft survives an early alarm", stillThere.ok && stillThere.draft.has_draft);
  al.advance(1000);
  const onTime = await al.core.handleAlarm();
  check("at 24 hours untouched the alarm clears the draft",
    onTime.cleared && !onTime.rescheduled);
  const gone = await al.core.viewDraft();
  check("the expired draft is gone", gone.ok && !gone.draft.has_draft);
  const touch = fakeCore(T0);
  await touch.core.addToDraft({ customer: "Korangi Supplies", product: "Sugar 1kg", quantity: 1 });
  touch.advance(23 * 60 * 60 * 1000);
  await touch.core.addToDraft({ product: "Sugar 1kg", quantity: 1 });
  touch.advance(2 * 60 * 60 * 1000);
  const touchedAlarm = await touch.core.handleAlarm();
  check("a draft touched at hour 23 survives the hour-24 alarm and reschedules",
    !touchedAlarm.cleared && touchedAlarm.rescheduled &&
      touch.alarms[touch.alarms.length - 1] === T0 + 23 * 60 * 60 * 1000 + DRAFT_TTL_MS);
  const noDraftAlarm = await fakeCore(T0).core.handleAlarm();
  check("an alarm with no draft does nothing", !noDraftAlarm.cleared && !noDraftAlarm.rescheduled);
}

// ---- The real MCP server over a fake catalog ----

const CUSTOMERS: Record<string, string> = {
  "Korangi Supplies": "CUST-001",
  "Gulshan Grocery": "CUST-002",
};
const PRODUCTS: Record<string, { id: string; price: number }> = {
  "Wheat Flour 10kg": { id: "PROD-001", price: 1100 },
  "Basmati Rice 5kg": { id: "PROD-002", price: 1450 },
  "Sugar 1kg": { id: "PROD-003", price: 180 },
};

function fakeDataLayer(state: { orders: number; maxId: number }): TenantDataLayer {
  return {
    orgId: "org-test",
    tier: "shared",
    bindingName: "HYPERDRIVE",
    async run(fn: Parameters<TenantDataLayer["run"]>[0]) {
      return fn({
        async query(text: string, params: unknown[] = []) {
          if (text.includes("FROM customers")) {
            const name = String(params[1]);
            return CUSTOMERS[name] ? [{ customer_id: CUSTOMERS[name], name }] : [];
          }
          if (text.includes("FROM products")) {
            const name = String(params[1]);
            const found = PRODUCTS[name];
            return found ? [{ product_id: found.id, name, unit_price: found.price }] : [];
          }
          if (text.includes("MAX(order_id)")) {
            return [{ m: `ORD-2026-${String(state.maxId).padStart(3, "0")}` }];
          }
          if (text.startsWith("INSERT INTO orders")) {
            state.orders++;
            state.maxId++;
            return [];
          }
          if (text.startsWith("INSERT INTO order_items")) return [];
          throw new Error(`Unexpected query in user-state suite: ${text.slice(0, 60)}`);
        },
      });
    },
  } as unknown as TenantDataLayer;
}

function ctxFor(orgId: string, userId: string): TenantContext {
  return {
    orgId,
    orgName: orgId,
    userId,
    userName: userId,
    userEmail: `${userId}@example.com`,
    role: "admin",
    tier: "shared",
    bindingName: "HYPERDRIVE",
    requestId: "test",
  };
}

async function mcpChecks(): Promise<void> {
  console.log("\n-- Through the real MCP server: tools, draft flow, isolation --");
  const registry = memoryUserStateRegistry();
  const dbState = { orders: 0, maxId: 51 };
  async function mcpFor(ctx: TenantContext): Promise<McpClient> {
    const deps = {
      data: fakeDataLayer(dbState),
      db: undefined,
      store: undefined,
      settings: undefined,
      retrieval: undefined,
      playbook: undefined,
      userState: registry.forContext(ctx),
    } as unknown as ServerDeps;
    const server = buildServer(ctx, deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new McpClient({ name: "user-state-suite", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  }
  const textOf = (res: unknown) =>
    ((res as { content?: { text?: string }[] }).content?.[0]?.text ?? "") as string;

  const ctxA = ctxFor("org-a", "u-maryam");
  const mcpA = await mcpFor(ctxA);
  const toolList = await mcpA.listTools();
  const toolNames = toolList.tools.map((t) => t.name).sort();
  check("tools/list shows exactly the 30 tools including the four draft tools",
    toolNames.length === 30 &&
      ["add_to_draft", "view_draft", "clear_draft", "submit_draft"].every((n) => toolNames.includes(n)),
    toolNames.join(", "));
  const badInputs = toolList.tools.filter((t) =>
    Object.keys((t.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}).some(
      (k) => k === "org_id" || k === "user_id"
    )
  );
  check("no tool accepts org_id or user_id as input", badInputs.length === 0,
    badInputs.map((t) => t.name).join(", ") || "none");
  const annotations = (name: string) =>
    toolList.tools.find((t) => t.name === name)?.annotations as
      | Record<string, boolean>
      | undefined;
  check("draft tool annotations: view read-only, clear destructive, add and submit writes",
    annotations("view_draft")?.readOnlyHint === true &&
      annotations("clear_draft")?.destructiveHint === true &&
      annotations("add_to_draft")?.readOnlyHint === false &&
      annotations("submit_draft")?.readOnlyHint === false);
  check("the object name is org:<orgId>:user:<userId> from the verified context",
    userStateObjectName(ctxA) === "org:org-a:user:u-maryam", userStateObjectName(ctxA));

  const add1 = await mcpA.callTool({
    name: "add_to_draft",
    arguments: { customer: "Korangi Supplies", product: "Wheat Flour 10kg", quantity: 2 },
  });
  check("add_to_draft through MCP starts the draft and the text carries every value",
    add1.isError !== true && textOf(add1).includes("Korangi Supplies") &&
      textOf(add1).includes("Wheat Flour 10kg x 2"));
  await mcpA.callTool({ name: "add_to_draft", arguments: { product: "Basmati Rice 5kg", quantity: 1 } });
  const add3 = await mcpA.callTool({
    name: "add_to_draft",
    arguments: { product: "Wheat Flour 10kg", quantity: 1 },
  });
  const scAdd3 = add3.structuredContent as { draft: { items: { product: string; quantity: number }[] } };
  check("the draft builds over separate calls and merges the repeat product",
    scAdd3.draft.items.length === 2 && scAdd3.draft.items[0].quantity === 3,
    JSON.stringify(scAdd3.draft.items));

  // Isolation: same user id in another company, and another user
  // in the same company, must see no draft.
  const mcpOtherCompany = await mcpFor(ctxFor("org-b", "u-maryam"));
  const viewOtherCompany = await mcpOtherCompany.callTool({ name: "view_draft", arguments: {} });
  check("the same user id in another company sees no draft (different object)",
    textOf(viewOtherCompany).includes("no draft order"));
  const mcpOtherUser = await mcpFor(ctxFor("org-a", "u-mina"));
  const viewOtherUser = await mcpOtherUser.callTool({ name: "view_draft", arguments: {} });
  check("another user in the same company sees no draft (their own object)",
    textOf(viewOtherUser).includes("no draft order"));
  check("the registry holds one object per company-and-user name",
    registry.names().sort().join(" ") ===
      "org:org-a:user:u-maryam org:org-a:user:u-mina org:org-b:user:u-maryam",
    registry.names().sort().join(" "));

  const submitted = await mcpA.callTool({ name: "submit_draft", arguments: {} });
  const scSubmitted = submitted.structuredContent as {
    order_id: string;
    total: number;
    draft_cleared: boolean;
  };
  check("submit_draft creates the order through createOrder: ORD-2026-052, 4,750 PKR, draft cleared",
    submitted.isError !== true && scSubmitted.order_id === "ORD-2026-052" &&
      scSubmitted.total === 4750 && scSubmitted.draft_cleared === true &&
      textOf(submitted).includes("Total: 4750 PKR") && textOf(submitted).includes("draft was cleared"),
    `${scSubmitted.order_id}/${scSubmitted.total}`);
  const viewAfterSubmit = await mcpA.callTool({ name: "view_draft", arguments: {} });
  check("after a successful submit the draft is empty",
    textOf(viewAfterSubmit).includes("no draft order"));

  // A submit that fails validation keeps the draft.
  await mcpA.callTool({
    name: "add_to_draft",
    arguments: { customer: "Korangi Supplies", product: "No Such Product", quantity: 1 },
  });
  const failedSubmit = await mcpA.callTool({ name: "submit_draft", arguments: {} });
  check("submit with an unknown product is refused and says the draft is unchanged",
    failedSubmit.isError === true && textOf(failedSubmit).includes("not found in your catalog") &&
      textOf(failedSubmit).includes("draft is unchanged") && dbState.orders === 1);
  const viewAfterFailure = await mcpA.callTool({ name: "view_draft", arguments: {} });
  check("the failed draft is still there to fix or clear",
    textOf(viewAfterFailure).includes("No Such Product x 1"));
  const clearAsk = await mcpA.callTool({ name: "clear_draft", arguments: {} });
  const clearToken = (clearAsk.structuredContent as any)?.confirmation_token as string;
  check("clear_draft first call asks for confirmation and clears nothing (step 16)",
    clearAsk.isError !== true && textOf(clearAsk).includes("Confirmation required") && !!clearToken);
  const clearedTool = await mcpA.callTool({ name: "clear_draft", arguments: { confirmation_token: clearToken } });
  check("clear_draft through MCP discards it after confirmation",
    clearedTool.isError !== true && textOf(clearedTool).includes("discarded"));

  console.log("\n-- Rate limit through an existing write tool --");
  const mcpLimited = await mcpFor(ctxFor("org-a", "u-script"));
  let created = 0;
  let lastText = "";
  for (let i = 0; i < 21; i++) {
    const res = await mcpLimited.callTool({
      name: "create_order",
      arguments: { customer: "Korangi Supplies", items: [{ product: "Sugar 1kg", quantity: 1 }] },
    });
    if (res.isError !== true) created++;
    lastText = textOf(res);
  }
  check("20 create_order calls succeed and the 21st is refused by the rate limit",
    created === 20 && lastText.includes("Rate limit reached") && lastText.includes("Nothing was written"),
    `${created} created, last: ${lastText.slice(0, 80)}`);
  check("the refused 21st call wrote no order", dbState.orders === 21,
    `${dbState.orders} orders in the fake catalog`);
  const viewLimited = await mcpLimited.callTool({ name: "view_draft", arguments: {} });
  check("read tools still answer for a write-limited user",
    viewLimited.isError !== true && textOf(viewLimited).includes("no draft order"));
  // The limit is per user: Maryam's counter is untouched by the script user.
  const maryamStillWrites = await mcpA.callTool({
    name: "add_to_draft",
    arguments: { customer: "Gulshan Grocery", product: "Sugar 1kg", quantity: 1 },
  });
  check("another user's rate limit never blocks this user",
    maryamStillWrites.isError !== true && textOf(maryamStillWrites).includes("Gulshan Grocery"));
}

async function main(): Promise<void> {
  console.log("== User-state suite: draft orders, rate limit, alarm, isolation ==");
  await coreChecks();
  await mcpChecks();
  console.log(`\n${passed + failed} checks, ${passed} passed, ${failed} failed.`);
  if (failed > 0) {
    console.log("Per-user state is NOT safe yet. Do not deploy until every check passes.");
    process.exit(1);
  }
  console.log("Drafts, the rate limit and the alarm behave, and users never share state.");
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : error);
  process.exit(1);
});
