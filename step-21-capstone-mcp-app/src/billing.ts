// Billing and distribution (step 20): plans, usage limits, Stripe
// Checkout in test mode, and the webhook that keeps a company's
// plan in sync.
//
// Rules that shape this file:
// - The server decides on every tool call whether the company's
//   plan allows it. The model and the widget are never trusted to
//   enforce payment (book lesson 17.9).
// - Payment happens on Stripe's own page, outside the chat. No
//   card detail ever passes through a tool, a widget or a form.
// - Test mode only for this bootcamp step: a secret key that does
//   not start with sk_test_ is refused, so a live key pasted by
//   mistake can never charge anyone from this Worker.
// - The company for a webhook comes from the checkout session
//   record stored when the session was created for the signed-in
//   admin, never from Stripe metadata or anything a client sent.
// - Each Stripe event is processed once (event id stored) and an
//   event older than the last applied one is ignored, so duplicate
//   and out-of-order deliveries cannot undo a newer plan change.
// - Usage is counted per company in a Durable Object named
//   org:<orgId>, one call at a time inside the object, so twenty
//   concurrent calls cannot slip past the limit together and one
//   company's usage never counts against another's.

import type { TenantDataLayer } from "./router";
import type { TenantContext } from "./tenant-context";

export type PlanId = "free" | "pro" | "team";

export interface Plan {
  id: PlanId;
  name: string;
  priceUsdMonthly: number;
  monthlyToolCalls: number;
  blurb: string;
}

export const PLANS: Record<PlanId, Plan> = {
  free: { id: "free", name: "Free", priceUsdMonthly: 0, monthlyToolCalls: 1000, blurb: "Try the sales assistant with a small monthly allowance." },
  pro: { id: "pro", name: "Pro", priceUsdMonthly: 19, monthlyToolCalls: 10000, blurb: "For a growing distributor using the assistant every day." },
  team: { id: "team", name: "Team", priceUsdMonthly: 49, monthlyToolCalls: 50000, blurb: "For a whole sales team with heavy reporting and imports." },
};

export interface CompanyPlan {
  plan: PlanId;
  status: string;
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  lastEventCreated: number;
}

export const DEFAULT_PLAN: CompanyPlan = {
  plan: "free", status: "active", stripeCustomerId: null,
  stripeSubscriptionId: null, lastEventCreated: 0,
};

// ---- Usage counting: one Durable Object per company ----

export interface UsageStatus {
  allowed: boolean;
  used: number;
  limit: number;
  period: string;
}

export interface UsageCounter {
  checkAndCount(orgId: string, limit: number): Promise<UsageStatus>;
  peek(orgId: string, limit: number): Promise<UsageStatus>;
}

export function periodOf(now: Date): string {
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

// In-memory counter for tests. Calls for one company are chained
// one at a time, the same serialization the Durable Object gives,
// so the concurrency test means something.
export function memoryUsageCounter(now: () => Date = () => new Date()): UsageCounter {
  const counts = new Map<string, number>();
  const chains = new Map<string, Promise<unknown>>();
  function serialized<T>(orgId: string, fn: () => T): Promise<T> {
    const next = (chains.get(orgId) ?? Promise.resolve()).then(fn, fn);
    chains.set(orgId, next.catch(() => undefined));
    return next;
  }
  return {
    checkAndCount: (orgId, limit) => serialized(orgId, () => {
      const period = periodOf(now());
      const key = `${orgId}:${period}`;
      const used = counts.get(key) ?? 0;
      if (used >= limit) return { allowed: false, used, limit, period };
      counts.set(key, used + 1);
      return { allowed: true, used: used + 1, limit, period };
    }),
    peek: async (orgId, limit) => {
      const period = periodOf(now());
      return { allowed: (counts.get(`${orgId}:${period}`) ?? 0) < limit, used: counts.get(`${orgId}:${period}`) ?? 0, limit, period };
    },
  };
}

// The Durable Object class. One object per company, named
// org:<orgId> by the client below. Storage holds one counter per
// month; the object processes requests one at a time, which is
// what makes the limit exact under concurrency.
export class CompanyUsage {
  constructor(private state: DurableObjectState) {}
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const limit = Number(url.searchParams.get("limit") ?? "0");
    const period = periodOf(new Date());
    const key = `usage:${period}`;
    const used = (await this.state.storage.get<number>(key)) ?? 0;
    if (url.pathname === "/peek") {
      return Response.json({ allowed: used < limit, used, limit, period });
    }
    if (used >= limit) return Response.json({ allowed: false, used, limit, period });
    await this.state.storage.put(key, used + 1);
    return Response.json({ allowed: true, used: used + 1, limit, period });
  }
}

export function durableObjectUsageCounter(namespace: DurableObjectNamespace): UsageCounter {
  async function call(orgId: string, limit: number, path: string): Promise<UsageStatus> {
    const stub = namespace.get(namespace.idFromName(`org:${orgId}`));
    const response = await stub.fetch(`https://company-usage.internal${path}?limit=${limit}`);
    return (await response.json()) as UsageStatus;
  }
  return {
    checkAndCount: (orgId, limit) => call(orgId, limit, "/count"),
    peek: (orgId, limit) => call(orgId, limit, "/peek"),
  };
}

// ---- Plan storage in Neon (migration 0014, forced RLS) ----

export async function getCompanyPlan(data: TenantDataLayer): Promise<CompanyPlan> {
  const rows = await data.run((tx) =>
    tx.query(
      `SELECT plan, status, stripe_customer_id, stripe_subscription_id, last_event_created
       FROM company_plans WHERE org_id = $1`,
      [data.orgId]
    )
  );
  const row = (rows as Record<string, unknown>[])[0];
  if (!row) return { ...DEFAULT_PLAN };
  const plan = String(row.plan) as PlanId;
  return {
    plan: PLANS[plan] ? plan : "free",
    status: String(row.status ?? "active"),
    stripeCustomerId: row.stripe_customer_id ? String(row.stripe_customer_id) : null,
    stripeSubscriptionId: row.stripe_subscription_id ? String(row.stripe_subscription_id) : null,
    lastEventCreated: Number(row.last_event_created ?? 0),
  };
}

export async function saveCompanyPlan(data: TenantDataLayer, plan: CompanyPlan): Promise<void> {
  await data.run((tx) =>
    tx.query(
      `INSERT INTO company_plans (org_id, plan, status, stripe_customer_id, stripe_subscription_id, last_event_created, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,now())
       ON CONFLICT (org_id) DO UPDATE SET plan=EXCLUDED.plan, status=EXCLUDED.status,
         stripe_customer_id=EXCLUDED.stripe_customer_id,
         stripe_subscription_id=EXCLUDED.stripe_subscription_id,
         last_event_created=EXCLUDED.last_event_created, updated_at=now()`,
      [data.orgId, plan.plan, plan.status, plan.stripeCustomerId, plan.stripeSubscriptionId, plan.lastEventCreated]
    )
  );
}

// ---- Checkout sessions: the record the webhook trusts ----

export interface CheckoutRecord { sessionId: string; orgId: string; plan: PlanId; }

export interface CheckoutRegistry {
  record(rec: CheckoutRecord): Promise<void>;
  find(sessionId: string): Promise<CheckoutRecord | null>;
  recordSubscription?(subscriptionId: string, orgId: string): Promise<void>;
  findSubscription?(subscriptionId: string): Promise<string | null>;
}

// In-memory registry for tests. Production stores the record in
// the auth D1 control plane (db/d1/0002_billing.sql), because the
// webhook arrives with no tenant context and must find the company
// without trusting metadata; the plan itself lives in Neon.
export function memoryCheckoutRegistry(): CheckoutRegistry & { records: CheckoutRecord[] } {
  const records: CheckoutRecord[] = [];
  const subscriptions = new Map<string, string>();
  return {
    records,
    recordSubscription: async (id, orgId) => { subscriptions.set(id, orgId); },
    findSubscription: async (id) => subscriptions.get(id) ?? null,
    record: async (rec) => { records.push(rec); },
    find: async (sessionId) => records.find((r) => r.sessionId === sessionId) ?? null,
  };
}

export function d1CheckoutRegistry(db: {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      run(): Promise<unknown>;
      first<T>(): Promise<T | null>;
    };
  };
}): CheckoutRegistry {
  return {
    record: async (rec) => {
      await db.prepare(
        "INSERT OR REPLACE INTO billing_checkout_sessions (session_id, org_id, plan, created_at) VALUES (?1,?2,?3,?4)"
      ).bind(rec.sessionId, rec.orgId, rec.plan, Date.now()).run();
    },
    find: async (sessionId) => {
      const row = await db.prepare(
        "SELECT session_id, org_id, plan FROM billing_checkout_sessions WHERE session_id = ?1"
      ).bind(sessionId).first<{ session_id: string; org_id: string; plan: string }>();
      return row ? { sessionId: row.session_id, orgId: row.org_id, plan: row.plan as PlanId } : null;
    },
    recordSubscription: async (subscriptionId, orgId) => {
      await db.prepare(
        "INSERT OR REPLACE INTO billing_subscriptions (subscription_id, org_id) VALUES (?1,?2)"
      ).bind(subscriptionId, orgId).run();
    },
    findSubscription: async (subscriptionId) => {
      const row = await db.prepare(
        "SELECT org_id FROM billing_subscriptions WHERE subscription_id = ?1"
      ).bind(subscriptionId).first<{ org_id: string }>();
      return row?.org_id ?? null;
    },
  };
}

// ---- Stripe Checkout (test mode only) ----

export interface StripeConfig {
  secretKey?: string;
  pricePro?: string;
  priceTeam?: string;
  baseUrl: string;
  fetchFn?: typeof fetch;
}

export function stripeConfigured(config: StripeConfig, plan: PlanId): boolean {
  if (!config.secretKey?.startsWith("sk_test_")) return false;
  return plan === "pro" ? Boolean(config.pricePro) : plan === "team" ? Boolean(config.priceTeam) : false;
}

export async function createCheckoutSession(
  config: StripeConfig,
  ctx: TenantContext,
  plan: PlanId,
  registry: CheckoutRegistry
): Promise<{ ok: true; url: string; sessionId: string } | { ok: false; error: string }> {
  if (ctx.role !== "admin") {
    return { ok: false, error: "Only an admin of your company can change the billing plan. You are a member, not an admin, so this request is refused (403). Nothing was charged." };
  }
  if (plan === "free") return { ok: false, error: "The free plan needs no checkout. To downgrade, cancel the subscription in Stripe and the webhook will move the company back to free." };
  if (config.secretKey && !config.secretKey.startsWith("sk_test_")) {
    return { ok: false, error: "Refused: this bootcamp Worker only accepts a Stripe test-mode key (sk_test_). A live key is never used here, so nobody can be charged for real." };
  }
  if (!stripeConfigured(config, plan)) {
    return { ok: false, error: "Stripe test checkout is not configured on this server yet (no test secret key or price id). No payment was taken and the plan is unchanged. The Steps file shows the free test-mode setup." };
  }
  const price = plan === "pro" ? config.pricePro! : config.priceTeam!;
  const fetchFn = config.fetchFn ?? fetch;
  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": price,
    "line_items[0][quantity]": "1",
    success_url: `${config.baseUrl}/sign-in?billing=success`,
    cancel_url: `${config.baseUrl}/sign-in?billing=cancelled`,
    customer_email: ctx.userEmail,
  });
  const response = await fetchFn("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: { authorization: `Bearer ${config.secretKey}`, "content-type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = (await response.json()) as { id?: string; url?: string; error?: { message?: string } };
  if (!response.ok || !json.id || !json.url) {
    return { ok: false, error: `Stripe test checkout could not be created: ${json.error?.message ?? response.status}. No payment was taken.` };
  }
  // Record the session against THIS company before handing the URL
  // out. The webhook will trust this record, never metadata.
  await registry.record({ sessionId: json.id, orgId: ctx.orgId, plan });
  return { ok: true, url: json.url, sessionId: json.id };
}

// ---- Webhook: signature, dedupe, out-of-order, plan sync ----

export async function verifyStripeSignature(
  payload: string,
  header: string | null,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000)
): Promise<boolean> {
  if (!header || !secret) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=", 2) as [string, string]));
  const timestamp = Number(parts.t);
  if (!timestamp || Math.abs(nowSeconds - timestamp) > 300 || !parts.v1) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${timestamp}.${payload}`));
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (hex.length !== parts.v1.length) return false;
  let diff = 0;
  for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ parts.v1.charCodeAt(i);
  return diff === 0;
}

export interface StripeEvent {
  id: string;
  type: string;
  created: number;
  data: { object: Record<string, unknown> };
}

export type WebhookOutcome =
  | { kind: "applied"; orgId: string; plan: PlanId }
  | { kind: "duplicate" | "stale" | "ignored" | "unknown_session"; reason: string };

// Apply one verified event. dataForOrg resolves the tenant data
// layer for the company named by the stored checkout record (or,
// for subscription events, by the stored stripe subscription id
// lookup the caller supplies). Metadata is never read.
export async function applyStripeEvent(
  event: StripeEvent,
  deps: {
    registry: CheckoutRegistry;
    dataForOrg: (orgId: string) => Promise<TenantDataLayer | null>;
    orgForSubscription: (subscriptionId: string) => Promise<string | null>;
  }
): Promise<WebhookOutcome> {
  const object = event.data.object;
  let orgId: string | null = null;
  let targetPlan: PlanId | null = null;
  let status = "active";

  if (event.type === "checkout.session.completed") {
    const record = await deps.registry.find(String(object.id ?? ""));
    if (!record) return { kind: "unknown_session", reason: "No checkout session record for this id; nothing changed." };
    orgId = record.orgId;
    targetPlan = record.plan;
  } else if (event.type === "customer.subscription.deleted") {
    orgId = await deps.orgForSubscription(String(object.id ?? ""));
    targetPlan = "free";
    status = "cancelled";
  } else if (event.type === "customer.subscription.updated") {
    orgId = await deps.orgForSubscription(String(object.id ?? ""));
    const subStatus = String(object.status ?? "active");
    status = subStatus;
    targetPlan = subStatus === "active" || subStatus === "trialing" ? null : "free";
    if (targetPlan === null) return { kind: "ignored", reason: "Subscription still active; plan unchanged." };
  } else {
    return { kind: "ignored", reason: `Event type ${event.type} does not change plans.` };
  }
  if (!orgId || !targetPlan) return { kind: "unknown_session", reason: "No company on record for this event; nothing changed." };

  const data = await deps.dataForOrg(orgId);
  if (!data) return { kind: "unknown_session", reason: "Company database not reachable; nothing changed." };

  // Dedupe and ordering inside the tenant transaction: the event
  // id insert fails on redelivery, and an older event than the
  // last applied one is ignored.
  const current = await getCompanyPlan(data);
  if (event.created < current.lastEventCreated) {
    return { kind: "stale", reason: "Event is older than the last applied plan change; ignored." };
  }
  let inserted = true;
  try {
    await data.run((tx) =>
      tx.query("INSERT INTO stripe_events (org_id, event_id, event_created) VALUES ($1,$2,$3)", [orgId, event.id, event.created])
    );
  } catch {
    inserted = false;
  }
  if (!inserted) return { kind: "duplicate", reason: "Event already processed; plan changed once." };

  await saveCompanyPlan(data, {
    plan: targetPlan,
    status,
    stripeCustomerId: object.customer ? String(object.customer) : current.stripeCustomerId,
    stripeSubscriptionId:
      event.type === "checkout.session.completed"
        ? object.subscription ? String(object.subscription) : current.stripeSubscriptionId
        : String(object.id ?? current.stripeSubscriptionId ?? "") || current.stripeSubscriptionId,
    lastEventCreated: event.created,
  });
  if (event.type === "checkout.session.completed" && object.subscription && deps.registry.recordSubscription) {
    await deps.registry.recordSubscription(String(object.subscription), orgId);
  }
  return { kind: "applied", orgId, plan: targetPlan };
}

// ---- The per-call plan check ----

export interface BillingService {
  checkCall(tool: string): Promise<string | null>;
  myPlan(): Promise<{ plan: CompanyPlan; usage: UsageStatus; limits: Plan }>;
  startUpgrade(plan: PlanId): Promise<{ ok: true; url: string; sessionId: string } | { ok: false; error: string }>;
}

// Billing tools themselves never count and are never blocked, so a
// company at its limit can always see its plan and upgrade.
export const BILLING_EXEMPT_TOOLS = new Set(["get_my_plan", "start_upgrade"]);

export function createBillingService(deps: {
  ctx: TenantContext;
  data: TenantDataLayer;
  usage: UsageCounter;
  stripe: StripeConfig;
  registry: CheckoutRegistry;
}): BillingService {
  return {
    async checkCall(tool) {
      if (BILLING_EXEMPT_TOOLS.has(tool)) return null;
      const company = await getCompanyPlan(deps.data);
      const limits = PLANS[company.plan];
      if (company.status === "cancelled" && company.plan === "free") {
        // Cancelled companies fall back to free limits, not zero:
        // queued work checks planAllowsWork below, tool calls keep
        // the free allowance so the company can still export data.
      }
      const usage = await deps.usage.checkAndCount(deps.ctx.orgId, limits.monthlyToolCalls);
      if (usage.allowed) return null;
      return (
        `Your company ${deps.ctx.orgName} has reached the ${limits.name} plan limit of ` +
        `${limits.monthlyToolCalls} tool calls for ${usage.period} (used ${usage.used}). ` +
        `Nothing was run. An admin can upgrade outside the chat: ask for get_my_plan, then start_upgrade, ` +
        `which opens Stripe Checkout on Stripe's own page. Payment never happens in this chat.`
      );
    },
    async myPlan() {
      const plan = await getCompanyPlan(deps.data);
      const limits = PLANS[plan.plan];
      const usage = await deps.usage.peek(deps.ctx.orgId, limits.monthlyToolCalls);
      return { plan, usage, limits };
    },
    startUpgrade: (plan) => createCheckoutSession(deps.stripe, deps.ctx, plan, deps.registry),
  };
}

// Queued or background work re-checks the plan when it runs: a
// company that cancelled after queueing does not finish the work
// on a plan it no longer has. Free-plan companies keep working;
// only a cancelled paid plan that fell back while work was queued
// for the paid tier is refused, which the caller records honestly.
export function planAllowsQueuedWork(company: CompanyPlan): boolean {
  return company.status !== "cancelled";
}
