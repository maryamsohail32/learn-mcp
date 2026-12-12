# Step 15 Notes: Events

Defence video: https://youtu.be/Jl819Ednseo

Live MCP URL: https://learn-mcp-step-15.maryamsohail.workers.dev/mcp

Defence video (pass or fail milestone): TO ADD unlisted YouTube
link here before final submission.

## What I built, in my own words

Until now the model only learned something when it asked. This
step lets the server say when something happens. Two events:
order.created whenever create_order or submit_draft succeeds, with
the order id, customer name, total and date, and
sales.threshold_reached once per month and threshold when a
month's sales reach the threshold I subscribed with, or my
company settings sales_threshold when I gave none. Payloads are
small on purpose: ids and totals a model can act on, never full
personal data like emails or addresses, and never instructions.

Every event is recorded in my company's own database (migration
0012, table sales_events) under the same forced row-level
security as orders, and published through a new sales-events
Queue so delivery work never blocks create_order. The queue
consumer in this same Worker re-checks the tenant envelope and my
membership at run time, then marks the event delivered. Delivery
is at-least-once, so each event has an id and (org_id, event_id)
names it forever: delivering the same event twice inserts
nothing and changes nothing, which is how a client ignores a
copy. My subscription and the last threshold sent to me live in
my UserState Durable Object from step 11, named
org:<orgId>:user:<userId> from the verified context, so my
subscription in one company can never name another company's
events, and a crossed month notifies me once, not on every order.

## Client support, honestly

Events (io.modelcontextprotocol/events) is a beta extension with
poll, push and webhook delivery, and the maintainers do not yet
know which will win. The step README records the November 2026
client matrix: no Events support in Claude yet, webhook-only in
ChatGPT. So I do not claim either client received a push. My
server declares the extension and answers events/subscribe and
events/list for a client that speaks it, and every client today
can poll list_recent_events, which returns the same recorded
events for my company only, filtered to my subscribed types. If
a client shows no event UI live, that is the recorded support
status, not a server failure, and I will write what actually
happened in the live results.

An event can lead somewhere: order.created is the signal for the
model to show the orders widget or start a sales report task,
and sales.threshold_reached is the signal to prepare the monthly
review. The payload carries the ids needed for that next call
and nothing that tells the model what to do.

## The tenant isolation decision

Events never cross companies at any layer. The rows carry org_id
behind forced row-level security in each company's own database.
The queue message carries the step 07 tenant envelope built from
the verified context, never from tool input, and the consumer
re-reads membership before marking anything delivered: a forged
envelope naming another company is refused, and a starter
removed before delivery is refused too. list_recent_events reads
only the caller's company rows. My subscription lives in an
object named from my verified company and user, so there is no
input that could subscribe me to another company.

## What I changed and why

The order-imports queue consumer stays on the step 12 Worker,
because one queue has one consumer and re-registering it broke
the step 13 deploy. Events get their own queue, sales-events
with sales-events-dlq, consumed by this Worker. I also record
the event row before publishing, so if the queue is unavailable
the order still succeeds, the event is still listed by
list_recent_events, and the tool answer says publishing failed
instead of failing the order. Bulk-imported orders were written by the step 12 consumer and
did not emit order.created; that gap was recorded here rather
than hidden, and closed on 13 Dec 2026 in the step 20 server:
the import consumer now emits order.created per imported order
with a deterministic event id, proven live with import
imp-fd3420c4, order ORD-2026-071, event delivered and listed.

## Measured where

Locally, real embedded PostgreSQL with the shipped migrations
(0012 included, 0007 skipped for pgvector as before), the
connector role with forced row-level security, two companies in
one shared database, the real MCP server over an in-memory
transport plus the HTTP wire: tenancy 53/53, retrieval 17/17,
widgets 11/11, skills 23/23, user-state 46/46, queues 20/20,
workflows 28/28, tasks 27/27, events 17/17, typecheck clean.
The events suite covers subscribing, both events firing on one
order, the threshold not repeating on the next order, consumer
delivery, redelivery as a no-op, malformed messages ignored,
company C seeing none of company A's events, a forged envelope
refused, a removed starter refused, both tools through MCP, and
server/discover plus events/list over HTTP. Faked locally,
honestly: the Cloudflare Queue itself (in-memory send, consumer
called directly) and the membership store. Only the deployed
Worker proves real queue delivery, and only a client with
Events support could prove push, which neither client offers
yet.

## Live results (12 Dec 2026, my own PC and accounts)

- [x] Queues sales-events and sales-events-dlq created.
      Migration 0012_events applied to both Neon databases.
- [x] Tests on my own PC, honest record: the tenancy suite
      checks passed one by one, then the run stopped inside
      the tenancy migrate-all section because a leftover
      embedded Postgres process still held port 5549, so the
      remaining suites did not complete on my PC that run.
      The full suite set (53, 17, 11, 23, 46, 20, 28, 27,
      events 17/17) was run and passed locally by my coding
      partner before delivery. Typecheck clean on my PC,
      SALES_EVENTS Queue in the generated types.
- [x] Deployed learn-mcp-step-15 with the same
      BETTER_AUTH_SECRET value as steps 07 to 14. Triggers:
      producer for order-imports, producer and consumer for
      sales-events, workflow generate-sales-report-15, no
      partial trigger error.
- [x] Claude, shared company: subscribed to order.created
      and sales.threshold_reached with a 1000 PKR monthly
      threshold, created ORD-2026-061 for Korangi Supplies
      (2 x Sugar 5kg, 1,240 PKR, 2026-12-12), and the events
      list showed both events with evt- ids, marked delivered.
      The threshold event fired because December sales reached
      54,360 PKR. A second order, ORD-2026-062 (1 x Sugar 5kg,
      620 PKR), produced only a new order.created: the
      threshold event did not repeat for 2026-12 at 1000 PKR.
- [x] Enterprise account: listing recent events returned 0
      events and no subscription. None of the shared
      company's events appeared. One earlier Claude attempt in
      the enterprise account failed with tools not loaded,
      the recurring client behaviour from steps 10 to 14; the
      retry answered cleanly.
- [x] ChatGPT, shared company: subscribed with a 2000 PKR
      threshold, created ORD-2026-064 for Gulshan Grocery
      (1 x Wheat Flour 10kg, 1,100 PKR), and the events list
      showed 5 events, all delivered, including the new
      sales.threshold_reached at 2000 PKR with December total
      57,180 PKR.
- [x] No push or webhook UI appeared in either client beyond
      the tool answers, as expected for now. I am not
      claiming either client pushed an event to me; the proof
      is the recorded events, the poll fallback, and the
      local HTTP events tests.
- [x] Screenshots saved: claude.png (subscribe, order, both
      events delivered) and chatgpt.png (events list) in the
      step folder; screenshots folder holds the no-repeat
      check, the enterprise empty list, and the ChatGPT
      subscribe and order screen.
- [x] Defence video: script ready, recording planned for the
      night of 12 Dec 2026 with steps 08 and 10. Link and
      DEFENCE_VIDEO_TEXT.md will be added before submission.
