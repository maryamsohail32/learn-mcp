# Step 12: Background Work with Queues

Live MCP URL: https://learn-mcp-step-12.maryamsohail.workers.dev/mcp

## What this step does

Some work is too big or too slow for one tool call but splits
into many small, independent pieces. A customer arriving with
years of orders in a CSV file is exactly that: a tool that tried
to insert every row inside one call could time out and leave a
half-finished import. Step 12 hands that work to Cloudflare
Queues. The tool answers in a second, and the background work
retries what fails and reports the bad rows, while the chat keeps
answering.

Two new tools, twenty-three in total:

- `bulk_import_orders` takes CSV text with the header
  `customer,product,quantity,order_date`, one order per row,
  validates the header and the size limits (at most 500 rows and
  60,000 characters, because the text travels through the model's
  context), records the import and its rows in Neon (migration
  0009), splits the rows into batches of 50, puts each batch on
  the `order-imports` queue, and returns an import id straight
  away.
- `get_import_status` reports rows done, rows failed with
  reasons, rows still pending, and whether the import is
  finished, for the signed-in company's imports only.

The same Worker that serves `/mcp` is the consumer: its `queue()`
handler receives messages in batches (at most 5 messages, 5
second batch timeout), writes each row as a real order through
the step 07 tenant router so row-level security applies exactly
as it does to a tool call, and records failed rows with a reason.
Messages that keep failing after 3 retries move to the
dead-letter queue `order-imports-dlq` for inspection instead of
being lost. Everything else carries over from step 11: the same
accounts, companies, D1 auth database, two Neon databases,
widgets, skills, draft orders and the 20-per-minute write rate
limit. `bulk_import_orders` counts as one write call toward that
limit, however many rows it queues; `get_import_status` is a
read and never counts.

## The message carries the company, and authority is re-checked

Every queue message is wrapped in the step 07 tenant envelope,
`{ orgId, userId, requestId }`, built from the verified tenant
context, never from tool input; no tool accepts an org_id or a
user_id. The message body is only the envelope, the import id and
the row numbers in the batch. The CSV text never travels on the
queue: the rows already live in Neon, so a message stays small
however big the import is.

Background work can run long after the request that started it,
and the person who started it may have been removed from the
company since. So the consumer does not trust the envelope
blindly: it re-reads membership in D1 right before writing. If
the starter is no longer a member of the envelope's company, the
remaining rows are marked refused, the import is marked refused
with the reason, and nothing is written. Any current member may
import, admin or member, the same rule the tool applies, so a
demotion from admin to member does not stop an import but a
removal does. The consumer also checks that the import exists in
the envelope's company and was started by the envelope's user; a
forged or stale message is acked and ignored, and it never looks
in another company. Another company's import id given to
`get_import_status` gets the identical not-found answer as a
made-up one.

## At-least-once delivery, so every write is idempotent

A queue message can arrive more than once, so a retried message
must never create a duplicate order. Three guards, in order:

- Each CSV row is named forever by
  `(org_id, import_id, row_number)` in `import_rows`, with its
  state: pending, done, failed or refused. The consumer skips
  rows that are not pending.
- The order, its item and the row's done state are written in one
  transaction, so they land together or not at all.
- `orders` gains `import_id` and `import_row_number` with a
  unique index on `(org_id, import_id, import_row_number)`, so
  even two deliveries racing each other cannot insert the same
  row's order twice; the loser retries and then skips the row.

Which errors retry and which do not is a design decision, not an
accident. A bad row (unknown customer or product, a quantity that
is not a whole number from 1 to 1000, a bad or future date) is
permanent: it is recorded as failed with a reason the model and
the user can act on, the other rows still import, and the
message is acked, because retrying it would fail forever. A
database or network error is transient: it is thrown, the queue
retries the message, rows already written are skipped on the
retry, and after 3 retries the message lands in
`order-imports-dlq` instead of being lost. A malformed message
with no envelope is acked and ignored, so it cannot loop into
the dead-letter queue forever.

## Queue or Workflow

Queues suit many independent pieces of work: 500 order rows that
do not depend on each other, each safe to repeat. A Workflow
(step 13) suits one job with ordered steps, waits and a status
to check, such as approve, then charge, then ship. This import
is the first shape, so it is a queue; the import id and
`get_import_status` give the model the status handle a Workflow
would have provided.

## The CSV travels through the chat, for now

In this step the CSV is text inside the tool call, so it passes
through the model's context and has to stay small; that is why
the limits are 500 rows and 60,000 characters. MCP's File
Uploads extension is an experimental draft in which the server
gives the client an upload target, typically a pre-signed URL,
and the client sends the file there directly over HTTPS, so the
bytes never pass through the model. Once clients support it,
`bulk_import_orders` would take an upload reference instead of
CSV text: the file would land in Cloudflare R2 under an
`org:<orgId>:` key, the tool would record the import from that
object, and everything after that point (batches, envelope,
consumer, idempotency, status) would stay exactly as it is.

## Reusing the same databases, honestly

The step README suggests a new Neon branch per step. Like steps
08 to 11, this step reuses the same shared and enterprise Neon
databases instead, and the reason is the same: migration 0009 is
additive only (two new tables, `imports` and `import_rows`, with
forced row-level security and grants to the connector role, plus
two nullable columns and one unique index on `orders`). Earlier
step servers never read any of it, so they keep working on these
databases while step 12 is graded beside them. A branch would
need new Hyperdrive configs, a new connector role and seeding
checks on two databases: real time and real risk, for protection
an additive migration does not need. The same argument covers
the shared D1 auth database, which is also why
`BETTER_AUTH_SECRET` must be the same value as steps 07 to 11:
its stored private key is encrypted with that secret, and a
fresh one breaks sign-in, which I learned live in step 08.

The two queues are new Cloudflare resources and must exist
before deploy: `npx wrangler queues create order-imports` and
`npx wrangler queues create order-imports-dlq`. The producer
binding is `ORDER_IMPORTS`; the consumer settings (batch size 5,
batch timeout 5 seconds, max retries 3, dead-letter queue) live
in wrangler.jsonc.

## What was tested locally, and what was not

Local suites, all passing before deploy:

- Cross-tenant suite 53/53, retrieval 17/17, widgets 9/9,
  skills 23/23, user-state 46/46: the step 07 to 11 behaviour is
  unchanged, now with 23 tools, and migrate-all applies 0009 on
  both fresh databases.
- New queues suite 20/20 against a real embedded PostgreSQL
  cluster with the shipped migrations and connector role: wrong
  header and empty CSV refused, quoted commas parse, the
  producer records 6 rows and queues 1 batch whose message
  carries the envelope and row numbers only, the consumer writes
  4 orders and fails 2 rows with reasons (unknown customer, bad
  quantity), redelivering the same message skips all 6 rows and
  creates no duplicates, company C asking for company A's import
  id gets not-found, a forged envelope naming another company is
  refused with nothing written there, removing the starter
  before the consumer runs refuses the import with a reason and
  writes no orders, a transient database failure throws so the
  queue would retry and then dead-letter, a malformed message is
  ignored, and both tools work through the real MCP server.

Honest limits of the local proof: the Cloudflare Queue itself is
faked locally (an in-memory list stands in for sendBatch, and
the suite calls the consumer function directly, including the
deliberate redelivery), and the membership store is a mutable
in-memory map behind the shipped interface so removal
mid-import is one line; the tenancy suite proves the real
D1-backed store. Only the deployed Worker proves Cloudflare
delivers, retries and dead-letters messages, and that the
consumer runs beside `/mcp` on the same Worker. The live
checklist below records what actually happened there.

## Live results (12 Dec 2026, my own PC and accounts)

- [x] Created both queues with wrangler: order-imports and
      order-imports-dlq.
- [x] Migration 0009_order_imports applied to both Neon
      databases with npm run db:migrate:all.
- [x] npm test on my own PC: tenancy 53/53, retrieval 17/17,
      widgets 9/9, skills 23/23, user-state 46/46, queues
      20/20, all passed. Typecheck clean, ORDER_IMPORTS Queue
      binding in the generated types.
- [x] Deployed learn-mcp-step-12 with the same BETTER_AUTH_SECRET
      value as steps 07 to 11; the deploy output listed
      env.ORDER_IMPORTS as a Queue and registered this Worker as
      both Producer and Consumer for order-imports.
- [x] Claude, shared company: the first import attempt failed
      because Claude had not loaded the connector tools in that
      chat and said no bulk import tool existed; it honestly
      refused to invent an import id. After re-adding the
      connector named learn-mcp-step-12 and using a new chat,
      bulk_import_orders accepted the 6-row CSV and answered
      straight away with import id imp-988112e1, 6 rows queued.
      The background consumer then finished it: 4 rows done,
      orders ORD-2026-055, ORD-2026-056, ORD-2026-057 and
      ORD-2026-058 created; 2 rows failed with reasons, row 5
      customer "No Such Customer" not found in my company, row 6
      quantity "two" not a whole number from 1 to 1000. The
      blank order_date row imported fine, dated today.
- [x] Claude, enterprise account: checking the shared company's
      import imp-988112e1 returned the same not-found answer as
      a made-up id, so the import's existence does not leak
      across companies.
- [x] ChatGPT, shared company: a 3-row CSV import returned
      import id imp-3f3f5c29; after a few seconds the status was
      finished with 2 rows done, orders ORD-2026-059 (Korangi
      Supplies, Sugar 5kg x 2) and ORD-2026-060 (Gulshan
      Grocery, Wheat Flour 10kg x 1), and 1 row failed because
      product "No Such Product" was not found in the catalog.
      No order was created for the failed row.
- [ ] Queues seen in the Cloudflare dashboard: not checked
      live; the deploy output showing Producer and Consumer for
      order-imports is the recorded proof.
- [x] Screenshots saved: claude.png (finished import status
      with failed rows) and chatgpt.png (import summary) in the
      step folder; the screenshots folder holds the import
      started answer and the enterprise not-found answer.
