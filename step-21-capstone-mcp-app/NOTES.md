# Step 21: Capstone, Stockroom Inventory

Live MCP URL: https://learn-mcp-step-21.maryamsohail.workers.dev/mcp
Sign-in: https://learn-mcp-step-21.maryamsohail.workers.dev/sign-in
Defence video (up to 10 minutes): https://youtu.be/rMH5vS2AfRE
Demo video (up to 3 minutes): https://youtu.be/QHe5g2zCYaI

## The product in my words

Stockroom's sales assistant already answers "what did we sell".
Its customers, small distributors and retailers in Karachi, kept
asking the next question: "what do we still have, and what must
we reorder before we run out". Stockroom Inventory is that next
product. Staff run the stockroom by asking Claude or ChatGPT:
show stock levels, which products are low, create a purchase
order, a manager approves it, and when the delivery arrives the
stock goes up and a movement is recorded. The sales tools from
the earlier steps stay in the same connector, because a real
client wants one connector for the business, not two logins.

## Architecture

```mermaid
flowchart LR
  Claude[Claude / ChatGPT] -->|OAuth, Streamable HTTP /mcp| Worker[Cloudflare Worker learn-mcp-step-21]
  Worker --> Auth[Better Auth + D1: companies, members, roles]
  Worker --> Router[Tenant router]
  Router --> Shared[Neon shared DB + RLS]
  Router --> Ent[Neon enterprise DB + RLS]
  Worker --> DO[Durable Objects: draft, rate limit, usage]
  Worker --> Q[Queues: imports, events]
  Worker --> WF[Workflow: sales report]
  Worker --> AI[Workers AI bge-m3: policy search]
  Worker --> KV[KV: settings cache]
```

## Core rows, and how each is met

- Remote server, good tools: 38 tools with annotations and
  recoverable errors, including 5 inventory tools
  (list_stock_levels, setup_demo_stock, create_purchase_order,
  approve_purchase_order, receive_purchase_order).
- Sign-in, many companies: Better Auth organization plugin on
  D1, admin and member roles, role re-read every request.
- Tenant isolation everywhere: shared tables with forced RLS,
  enterprise dedicated database behind the router, tenant-scoped
  KV keys, Durable Object names, queue envelopes, workflow runs
  and events. Cross-tenant suite 53/53.
- Business data: products, customers, orders normalized to 3NF,
  plus suppliers, stock_levels, stock_movements and
  purchase_orders (migration 0015), org_id in every key.
- Screens in the chat: orders table, sales chart, order form,
  dashboard, task status and plan widgets, chosen from intent,
  text fallback always present.
- Safe against attack: SECURITY.md threat model, token audience
  checks, scopes on all 38 tools, sealed confirmations before
  destructive actions, untrusted policy passages, audit log.
- Proven and observable: 15 suites, free deterministic evals
  (38 tool prompts, retrieval, dashboard intent), structured
  JSON logs with no arguments or result text.
- Production: staging and production Workers, CI test gate,
  RELEASE.md checklist with practice rollback.
- A price: Free, Pro 19 USD, Team 49 USD monthly in the product,
  with usage limits checked on every call. My client price and
  cost reasoning are in CLIENT.md.

## Extras chosen (more than two, each justified)

1. Search by meaning (step 8): staff ask policy questions in
   plain words; answers cite document and line or abstain.
   Simpler keyword search fails on Urdu and paraphrase.
2. Skills and per-company playbook (step 10): the weekly review
   know-how and each company's own targets, served only to that
   company, with plain-tool fallback when a client does not load
   skills yet.
3. Durable Objects (step 11): draft orders across messages and
   an exact per-user rate limit; a database row cannot serialize
   the counter the same way.
4. Queues (step 12) and Events (step 15): bulk imports and
   order/threshold events run in the background with dedupe;
   poll fallback when a client has no push.
5. Workflows and Tasks (steps 13, 14): month-end report waits
   for a manager, authority re-checked at publish; task handle
   with input_required for large reports, fallback tools kept.
6. Self-serve billing (step 20): plans and Stripe test-mode
   checkout outside the chat, webhook is the only plan changer.
7. Enterprise tier (step 7): one customer on a dedicated Neon
   database behind the same router.

Extras left out, one line each: company SSO, no customer has
asked for their own identity provider yet, and it adds support
cost. Directory listing pack exists from step 20 but submission
waits until a real client is live. A separate fresh database for
the capstone was not created: with the deadline, reusing the
proven auth and tenant databases keeps every earlier step
working beside it; the trade-off is recorded honestly below.

## Evaluation

Free deterministic evals in CI: tool selection 38/38, retrieval
10/10 with 2/2 abstentions, dashboard intent 20/20. These measure
description coverage, not a real model. The manual pass in
Claude and ChatGPT is recorded in evals/manual-results.md and in
the live results below. No paid API is used anywhere.

## Setup for a new client

1. Admin signs in, company is created, invite staff by email.
2. Load the catalog and customers (bulk import tool for orders,
   seed script for the demo catalog).
3. Admin runs setup_demo_stock once, or links real suppliers.
4. Staff ask for a weekly stock check; low products come with a
   suggested reorder quantity; manager approves purchase orders.

## Known limits and fallbacks

- Skills, Tasks and Events are beta in clients. Every one has a
  plain-tool fallback, and I record what each client actually
  did instead of claiming support.
- Staging shares databases and auth with production (same-secret
  JWKS rule from step 8). It proves code and config deploy, not
  data separation.
- Bulk-imported orders do not emit order.created yet.
- A stolen valid token works until expiry; short expiry, scope
  and fresh role reads limit the damage.

## Three-minute demo script

1. "Weekly stock check, what is low?" Stock table with low
   flags and suggested quantities.
2. "Reorder 20 Wheat Flour 10kg." Draft purchase order with
   supplier and total.
3. Manager approves, delivery received, stock goes up.
4. Switch to the enterprise account: the same purchase order id
   is not found. Isolation in one move.
5. "Show my plan and usage." Price and limits on screen.

## The service I would sell first

Reading "Sell the work, not the software" changed my framing:
clients do not buy an MCP server, they buy fewer stock-outs and
a weekly reorder list they trust. I would sell a done-for-you
weekly stock check to small Karachi distributors first: I set up
their catalog and suppliers in Stockroom Inventory, their staff
ask Claude or ChatGPT, and every Monday they get low-stock and
reorder suggestions with purchase orders ready for approval.
Price per result: 15,000 PKR per company per month for the
weekly reorder cycle, because one avoided stock-out of a fast
product is worth more than that, and my running cost on free
tiers is near zero until usage grows.

## Live results, 13 Dec 2026

- [x] Migration 0015_inventory applied to both Neon databases,
      19 statements each.
- [x] Tests on my own PC: tenancy 53, retrieval 17, widgets 15,
      skills 23, user-state 47, queues 20, workflows 28, tasks
      27, events 17, security 31, observability 15, release
      19/20 (only the local .dev.vars check, expected, never
      committed), dashboard 20, billing 16, capstone 12, all
      passed. Evals: retrieval 10/10, abstentions 2/2, tool
      selection 38/38, dashboard intents 20/20. Typecheck clean.
- [x] Deployed staging first, then production
      learn-mcp-step-21, same BETTER_AUTH_SECRET value as steps
      07 to 20. Sales-events partial trigger error as before,
      one queue one consumer, Worker served.
- [x] Claude shared: demo stock set up for 11 products,
      supplier Karachi Wholesale Co. Weekly stock check: 4
      products low at 4 units against reorder point 10,
      suggested order 16 each. Purchase order PO-MXL06IZE,
      20 x Wheat Flour 10kg, 22,000 PKR, approved, delivery
      received, stock 50 to 70. Dashboard overview: 70 orders,
      662,290 PKR, average 9,461 PKR.
- [x] Claude enterprise: approve PO-MXL06IZE returned not
      found in your company, isolation proven live.
- [x] ChatGPT shared: weekly stock check matched, purchase
      order PO-MXL0T5TC, 10 x Sugar 5kg, 6,200 PKR, approved,
      received, Sugar stock 58 units.
- [x] Bulk-imported orders emit order.created on this server
      too: import imp-ac8b9838 wrote ORD-2026-072, event
      evt-import-imp-ac8b9838-1 delivered and listed.
- [x] CLIENT.md try-out done, feedback recorded there.
- [ ] Defence and demo videos: links at the top after upload.
- [ ] Form updated: last step 21, live URL above.


## How to read this fork

This repository is my completed fork of the CCDV-F bootcamp (Part I), not the
upstream course material. The root README and each step's README are the
bootcamp's instructions; my work lives inside the step folders, and this
capstone folder is the finished product: Stockroom Inventory, a multi-tenant
remote MCP app for Claude and ChatGPT on Cloudflare Workers, Neon, and
Better Auth.

- To see the product, start with the live MCP URL at the top of this file,
  then CLIENT.md for the client story and CROSS_CLIENT_TEST_PLAN.md for how
  it was checked in both clients.
- To see the engineering, read the architecture above, then SECURITY.md,
  TENANCY.md, TESTING.md, and OBSERVABILITY.md in this folder.
- Earlier step folders (step-01 to step-20) show the same server growing one
  capability at a time, from a first remote tool to billing and distribution.
