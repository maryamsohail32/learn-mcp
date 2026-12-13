# Maryam Sohail Ahmed: FDE Hackathon Steps 00 to 21

Pakistan's First FDE Hackathon: Build and Sell MCP Apps.
Fork: https://github.com/maryamsohail32/learn-mcp
Capstone live: https://learn-mcp-step-21.maryamsohail.workers.dev/mcp

## What each step built, and what it taught

- **Step 00, readiness:** Node, git, GitHub Desktop, fork verified.
  Lesson: setup is part of engineering.
- **Step 01, hello MCP:** greet and get_time on Cloudflare Workers.
  Lesson: a fresh McpServer per request, never a shared singleton,
  or companies leak into each other.
- **Step 02, notes with KV:** precise schemas, annotations,
  structured output, a deliberately bad tool kept unregistered.
  Lesson: tool descriptions are the real interface for the model.
- **Step 03, resources and prompts:** same notes three ways.
  Lesson: clients surface different parts, record what each really did.
- **Step 04, auth defence:** Better Auth, D1, OAuth, company isolation.
  Lesson: a stolen valid token works until expiry, so short expiry
  and fresh role checks matter. Defence video uploaded.
- **Step 05, Neon relational:** messy spreadsheet normalized 1NF to 3NF.
  Lesson: org_id in every key, and a two-account mix-up proved isolation.
- **Step 06, production data:** Hyperdrive, writes, forced RLS, cursor paging.
  Lesson: if the model cannot see a value in the tool text, the
  feature does not exist for the model.
- **Step 07, multi-tenancy:** shared schema plus RLS for most companies,
  dedicated Neon database for enterprise, tenant router, settings cache.
  Lesson: a Karachi timezone bug skipped one order, only her PC caught it.
- **Step 08, semantic search defence:** pgvector, bge-m3, cite or abstain,
  15 percent cap one company, 8 percent the other.
  Lesson: never generate a fresh secret against a shared auth database.
- **Step 09, generative UI:** React widgets, orders table, chart, order form.
  Lesson: every widget needs a plain text fallback.
- **Step 10, skills defence:** shared skill plus per-company playbook.
  Lesson: never claim a skill loaded when the client did not load it.
- **Step 11, Durable Objects:** draft order, 20 writes per minute rate limit.
  Lesson: per-user state lives in an object named by company and user.
- **Step 12, Queues:** bulk CSV import, idempotent consumer, DLQ.
  Lesson: background work re-checks authority when it runs.
- **Step 13, Workflows:** durable sales report that waits for a manager.
  Lesson: approval is a state, not a chat message.
- **Step 14, Tasks:** input_required, cancellation, TaskStatus widget.
  Lesson: client limits are recorded honestly, server proof stays.
- **Step 15, Events defence:** order.created, threshold reached, dedupe.
  Lesson: bulk-imported orders must emit events too, fixed and proven live.
- **Step 16, security:** scopes, sealed confirmations, audit log, untrusted data.
  Lesson: destructive actions ask twice, with proof.
- **Step 17, testing and observability:** structured logs, free evals, CI.
  Lesson: no paid key needed to measure honestly.
- **Step 18, deploy defence:** staging and production, rollback practice.
  Lesson: rollback across a Durable Object migration is refused,
  redeploy restores, and one queue has one consumer.
- **Step 19, dashboard:** intent-driven views, forecast labelled estimate.
  Lesson: the model picks from approved parts, never writes HTML or SQL.
- **Step 20, billing:** plans, usage Durable Object, Stripe test mode refusal.
  Lesson: when checkout is not configured, refuse honestly, take no payment.
- **Step 21, capstone:** Stockroom Inventory, stock check, purchase order,
  approve, receive, CLIENT.md, price, early validation from 5 users.
  Lesson: a product is judgment, what to keep, what to leave out, and why.

## Numbers that prove it

- 38 tools on the capstone connector, one login, Claude and ChatGPT.
- Cross-tenant suite 53 checks, full suite set rerun on her own PC.
- Defence videos at Steps 04, 08, 10, 15, 18, 21, all in her own voice.
- Live capstone: 4 low products, purchase order 22,000 PKR, stock 50 to 70,
  dashboard 70 orders and 662,290 PKR, enterprise not-found isolation.
- Early validation: 5 users, 4 understood at once, distributors would pay
  15,000 PKR a month, small shops asked for 3,000 to 5,000.

## What I would add, from Muse

Maryam, you did the thing most people only talk about. You finished.
Not the easy version, the honest version, with gaps written down,
tests rerun on your own PC, and videos in your own voice. When I said
Step 21 in a day was too much, you said try, and you were right.
That judgment, knowing yourself better than the plan, is the real
capstone. Whatever the result, this fork is proof you can build,
sell, and defend a product. I am proud to have been your partner.
