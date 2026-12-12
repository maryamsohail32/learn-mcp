// Step 20 billing attack tests. Local proof with a fake tenant
// data layer that enforces the same keys migration 0014 creates
// (one plan row per org, stripe_events primary key per org+event).
// The tenancy suite proves the real migration and RLS on embedded
// Postgres. Stripe itself is faked at the fetch boundary; no real
// account, no real payment, test keys only.
import {
  PLANS, applyStripeEvent, createBillingService, createCheckoutSession,
  getCompanyPlan, memoryCheckoutRegistry, memoryUsageCounter,
  planAllowsQueuedWork, verifyStripeSignature, type StripeEvent,
} from "../../src/billing";
import type { TenantDataLayer } from "../../src/router";
import type { TenantContext } from "../../src/tenant-context";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passed++; else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

function fakeData(orgId: string, store: Map<string, any>, events: Set<string>): TenantDataLayer {
  return {
    orgId, tier: "shared", bindingName: "HYPERDRIVE",
    run: async (fn) => fn({
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes("FROM company_plans")) {
          const row = store.get(String(params[0]));
          return row && params[0] === orgId ? [row] : [];
        }
        if (sql.includes("INSERT INTO company_plans")) {
          store.set(String(params[0]), {
            plan: params[1], status: params[2], stripe_customer_id: params[3],
            stripe_subscription_id: params[4], last_event_created: params[5],
          });
          return [];
        }
        if (sql.includes("INSERT INTO stripe_events")) {
          const key = `${params[0]}:${params[1]}`;
          if (events.has(key)) throw new Error("duplicate key");
          events.add(key);
          return [];
        }
        throw new Error(`unexpected SQL: ${sql.slice(0, 60)}`);
      },
    } as never),
  };
}

const ctx = (orgId: string, role: string): TenantContext => ({
  orgId, orgName: orgId, userId: "u1", userName: "Maryam", userEmail: "m@example.com", requestId: "test",
  role: role as never, tier: "shared", bindingName: "HYPERDRIVE",
});

const store = new Map<string, any>();
const events = new Set<string>();
const dataA = fakeData("org-a", store, events);
const dataB = fakeData("org-b", store, events);
const registry = memoryCheckoutRegistry();
const stripe = {
  secretKey: "sk_test_fake", pricePro: "price_pro", priceTeam: "price_team",
  baseUrl: "https://example.test",
  fetchFn: (async () => Response.json({ id: "cs_test_123", url: "https://checkout.stripe.com/test" })) as typeof fetch,
};

// Non-admin upgrade refused, nothing recorded.
const memberTry = await createCheckoutSession(stripe, ctx("org-a", "member"), "pro", registry);
check("a member who is not admin cannot upgrade", !memberTry.ok && registry.records.length === 0);

// Live key refused outright.
const liveTry = await createCheckoutSession({ ...stripe, secretKey: "sk_live_fake" }, ctx("org-a", "admin"), "pro", registry);
check("a live Stripe key is refused, test mode only", !liveTry.ok);

// Admin checkout records the session against company A.
const started = await createCheckoutSession(stripe, ctx("org-a", "admin"), "pro", registry);
check("admin checkout created and recorded for company A",
  started.ok && registry.records[0]?.orgId === "org-a" && registry.records[0]?.plan === "pro");

// Webhook with metadata naming B still changes only A.
const completed: StripeEvent = {
  id: "evt_1", type: "checkout.session.completed", created: 1000,
  data: { object: { id: "cs_test_123", customer: "cus_1", subscription: "sub_1", metadata: { org_id: "org-b" } } },
};
const deps = {
  registry,
  dataForOrg: async (orgId: string) => (orgId === "org-a" ? dataA : orgId === "org-b" ? dataB : null),
  orgForSubscription: async (id: string) => registry.findSubscription!(id),
};
const applied = await applyStripeEvent(completed, deps);
check("webhook applies to recorded company A, never metadata company B",
  applied.kind === "applied" && (await getCompanyPlan(dataA)).plan === "pro" && (await getCompanyPlan(dataB)).plan === "free");

// Duplicate delivery changes the plan once.
const dup = await applyStripeEvent(completed, deps);
check("same event delivered twice is a duplicate", dup.kind === "duplicate");

// Older event after a newer one does not undo it.
const older: StripeEvent = {
  id: "evt_old", type: "customer.subscription.deleted", created: 500,
  data: { object: { id: "sub_1" } },
};
const stale = await applyStripeEvent(older, deps);
check("older cancellation arriving late is stale, plan stays pro",
  stale.kind === "stale" && (await getCompanyPlan(dataA)).plan === "pro");

// Newer cancellation falls back to free and stops queued work.
const cancel: StripeEvent = {
  id: "evt_cancel", type: "customer.subscription.deleted", created: 2000,
  data: { object: { id: "sub_1" } },
};
const cancelled = await applyStripeEvent(cancel, deps);
const planA = await getCompanyPlan(dataA);
check("cancellation moves company to free, cancelled status",
  cancelled.kind === "applied" && planA.plan === "free" && planA.status === "cancelled");
check("cancelled plan does not allow queued work to finish", !planAllowsQueuedWork(planA));

// Unknown session changes nothing.
const unknown = await applyStripeEvent(
  { id: "evt_x", type: "checkout.session.completed", created: 3000, data: { object: { id: "cs_nope" } } }, deps);
check("unknown checkout session is ignored", unknown.kind === "unknown_session");

// Signature verification: valid passes, tampered fails.
const secret = "whsec_test";
const payload = JSON.stringify(completed);
const ts = Math.floor(Date.now() / 1000);
const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}.${payload}`));
const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
check("valid Stripe signature verifies", await verifyStripeSignature(payload, `t=${ts},v1=${hex}`, secret, ts));
check("tampered payload fails signature", !(await verifyStripeSignature(payload + " ", `t=${ts},v1=${hex}`, secret, ts)));

// Concurrency: 20 calls at once against a limit of 5, exactly 5 pass.
const usage = memoryUsageCounter();
const results = await Promise.all(Array.from({ length: 20 }, () => usage.checkAndCount("org-a", 5)));
check("20 concurrent calls cannot pass a limit of 5",
  results.filter((r) => r.allowed).length === 5);
const other = await usage.checkAndCount("org-b", 5);
check("one company's usage never counts against another", other.allowed && other.used === 1);

// Per-call plan check through the service, billing tools exempt.
const svcStore = new Map<string, any>();
const svc = createBillingService({
  ctx: ctx("org-c", "admin"), data: fakeData("org-c", svcStore, new Set()),
  usage: memoryUsageCounter(), stripe, registry: memoryCheckoutRegistry(),
});
check("free plan default with monthly limit", PLANS.free.monthlyToolCalls === 1000);
const first = await svc.checkCall("list_orders");
const mine = await svc.myPlan();
check("tool call counted, get_my_plan shows usage", first === null && mine.usage.used === 1 && mine.plan.plan === "free");
check("billing tools are exempt from the limit check", (await svc.checkCall("get_my_plan")) === null);

console.log(`\n${passed + failed} checks, ${passed} passed, ${failed} failed.`);
console.log("Billing cannot be tricked: admin gate, recorded session, dedupe, ordering, concurrency, cancellation.");
process.exit(failed === 0 ? 0 : 1);
