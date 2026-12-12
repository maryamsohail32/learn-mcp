# Step 11: Per-User State with Durable Objects

Live MCP URL: https://learn-mcp-step-11.maryamsohail.workers.dev/mcp

## What this step does

Until now my server remembered nothing between calls, and that was
deliberate: the /mcp handler is stateless (createMcpHandler), so
any copy of the Worker can answer any call. Step 11 adds the two
kinds of state that do not fit that model and do not belong in the
business database either:

- a draft order a user builds over several messages, reviews, and
  then submits;
- an exact count of write-tool calls in the last minute, for a
  rate limit of at most 20 write-tool calls per user per minute.

Both need strong consistency per user. Two calls in the same
second must not both read a stale count and slip past the limit,
and a draft line added in one message must be there in the next.
Workers KV can be briefly out of date, so it cannot promise that.
A Durable Object can: one named object per user, every request
for that name reaches the same object, and its storage reads and
writes are strongly consistent.

So this step adds a UserState Durable Object, defined and bound
inside the same Worker that serves /mcp (binding USER_STATE,
created by a new_sqlite_classes migration). The handler stays
stateless: the object holds application state behind the verified
user, not an MCP session. That is the difference from the old
McpAgent pattern, which kept one Durable Object per MCP session:
here the session does not exist, and the object is keyed by who
the user is, not by how they connected. Business records still
live in Neon; the object holds only this small, short-lived
state.

Everything else carries over from step 10: the same accounts, the
same two companies, the same D1 auth database, the same two Neon
databases behind the tenant router, the same row-level security,
the same three widgets, the same two skills, and now twenty-one
tools. Step 11 is a new Worker, learn-mcp-step-11, beside the
step 07, 08, 09 and 10 ones.

## The object's name is the isolation

Each object is named org:<orgId>:user:<userId>, built by the step
07 tenantObjectName helper from the verified tenant context: the
company and user resolved from the token and the membership table
on this request. No tool accepts an org_id or a user_id, so there
is no input a model could use to reach another user's object.
The same user id in two companies names two different objects,
and two users in one company never share a draft or a counter.

One honest detail: step 07 sketched tenantObjectName with dashes
before any object existed. Step 11 uses the colon form the
submission checklist names (org:<orgId>:user:<userId>). Since no
object was ever created under a dash name, nothing needed
migrating; the helper and its tenancy checks were updated
together.

## The draft order

Four new tools: add_to_draft, view_draft, clear_draft and
submit_draft.

- add_to_draft adds one product line. The customer is given on
  the first call for a new draft; a draft holds one customer, and
  naming a different customer is refused with instructions to
  submit or clear first. Adding a product already on the draft
  merges into that line instead of adding a second line, the same
  rule create_order enforces. A draft holds at most 20 lines and
  at most 1000 units per line.
- view_draft shows the customer, every line and quantity, when
  the draft was last updated and when it expires if untouched. It
  is read-only and never counts toward the rate limit. Prices are
  not shown on the draft: they are copied from the catalog at
  submission, exactly as create_order does, so the confirmed
  total comes from submit_draft.
- clear_draft discards the draft. It is marked destructive, so
  clients can ask before running it.
- submit_draft snapshots the draft, creates the order in Neon
  through the same createOrder logic as create_order (same
  validation, same transaction, same not-found wording that never
  leaks another company's data), and clears the draft only after
  the order is saved. If the order is refused, for example an
  unknown product, no order is written and the draft is unchanged
  so it can be fixed and resubmitted. The snapshot carries a
  revision number, and the draft is cleared only if the revision
  still matches, so a line added while the order was being saved
  is never silently wiped; in that case the answer says the newer
  draft was kept.

## The rate limit

At most 20 write-tool calls per user per minute, checked at the
start of every write tool: create_order, update_company_settings,
invite_member, remove_member, add_policy_document,
update_company_playbook, and the new add_to_draft, clear_draft
and submit_draft. Read tools (including view_draft) are never
counted.

The rules, exactly:

- It is a sliding window over the timestamps of allowed calls,
  not a fixed clock minute, so there is no boundary where 40
  calls can land inside a few seconds.
- Checking at the start means an attempt counts even if the tool
  then refuses the input. The limit is on write-tool calls, and
  a script hammering the server with bad input is still
  hammering it.
- A refused call is not recorded, so the retry time in the error
  stays true instead of sliding forward with every retry. The
  error is recoverable and written for the model: it names the
  limit, says nothing was written, and gives the wait in seconds
  and the retry-after time.
- The check and the recording happen inside the user's object,
  one operation at a time, so parallel calls cannot both read a
  stale count and slip past together. That exactness is the
  reason this state lives in a Durable Object and not in KV.
  Cloudflare's built-in rate-limiting binding is the simpler
  alternative for a plain limit; it cannot also hold the draft,
  and its counts are approximate, so this step counts exactly in
  the object it already needs.

## The alarm

Every draft change sets or resets an alarm for 24 hours after
that touch. When the alarm fires, a draft untouched for 24 hours
is cleared; a draft touched since the alarm was set reschedules
the alarm to 24 hours after its last touch. Clearing or
submitting a draft deletes the alarm. With no requests and no
alarm pending, the object simply sleeps: it costs nothing and
wakes on the next call for its name, with its storage intact.

## Why no new Neon branch, and no migration at all

The step README suggests a Neon branch per step so a migration
cannot break an earlier step that is still being graded. Step 11
adds no database schema: the draft and the counter live in the
Durable Object, not in Neon, so there is no migration that could
break steps 07 to 10 on these databases. A branch would have
needed new Hyperdrive configs, a new connector role setup and
fresh seeding checks on two databases, which is real time and
real risk for protection against a change that does not exist.
So step 11 reuses the same two Neon databases, like steps 08, 09
and 10 did. If a future step needs a destructive migration, that
is the step to branch.

One lesson carried from step 08, still true: steps 07 to 11 share
one auth database, so they must share one BETTER_AUTH_SECRET. A
fresh secret breaks sign-in because the stored private key is
encrypted with the step 07 secret. Step 11 reuses the same secret
value on purpose.

## What was measured where, honestly

- User-state suite (tests/user-state/run.ts): 46 checks, 46
  passed, 0 failed. It drives the shipped UserStateCore (the
  exact code the Durable Object runs) over injected storage and a
  fake clock, and the real MCP server over an in-memory
  transport. Covered: draft building over several calls with
  merging (including case-insensitive product names), a second
  customer refused with the draft unchanged, view and clear,
  submit success clearing the draft, a failed submit keeping the
  draft, a draft changed during submit being kept, isolation
  (the same user id in two companies and two users in one company
  never share a draft or a counter, through the real object
  names), the rate limit boundary exactly (20 allowed, the 21st
  refused with retry guidance, nothing written, the retry time
  not sliding, the window resetting, view_draft never counted,
  and the limit enforced through create_order itself, not only
  the draft tools), the alarm logic (untouched for 24 hours
  clears, touched at hour 23 survives and reschedules, an early
  alarm reschedules), exactly 21 tools, no tool accepting org_id
  or user_id, and the draft tool annotations.
- Tenancy suite: 53 checks, 53 passed, 0 failed (the step 10
  suite plus the UserState object-name check, and the tool list
  updated to 21). Tenant isolation, routing, row-level security
  and migrations are unchanged.
- Retrieval suite: 17 checks, 17 passed, 0 failed. Step 08
  behaviour is unchanged.
- Widget suite: 9 checks, 9 passed, 0 failed. Step 09 behaviour
  is unchanged.
- Skills suite: 23 checks, 23 passed, 0 failed. Step 10
  behaviour is unchanged; its update_company_playbook calls now
  also pass the rate check, through a real in-memory UserState
  client keyed by the object name.
- Typecheck clean, and a wrangler deploy dry run bundles the
  Worker and lists env.USER_STATE (UserState) as a Durable
  Object binding beside the step 10 bindings.
- What local testing could NOT prove: that Cloudflare routes
  each name to one object, persists its storage between real
  requests, and fires its alarm after 24 hours; and that Claude
  or ChatGPT builds a draft over several messages, submits it,
  and shows the rate-limit error in a real chat. The core logic
  is the shipped code, but the Durable Object runtime around it
  is faked locally (injected storage, fake clock, in-memory
  registry keyed by the real names). Only the live run below
  proves the runtime half, and the 24 hour alarm itself can only
  be observed by waiting a day, so the live check records the
  expiry time view_draft reports instead of claiming the alarm
  fired.

## Live results (12 Dec 2026, my own PC and accounts)

- [x] npm test on my own PC: tenancy 53/53, retrieval 17/17,
      widgets 9/9, skills 23/23, user-state 46/46, all passed.
      Typecheck clean, USER_STATE Durable Object binding in the
      generated types.
- [x] No migration in this step, by design: the draft and the
      rate counter live in the Durable Object, not Neon.
- [x] Deployed learn-mcp-step-11 with the same BETTER_AUTH_SECRET
      value as steps 07 to 10; the deploy output listed
      env.USER_STATE as a Durable Object (UserState).
- [x] Claude, shared company: built the draft over three
      separate messages (2 x Wheat Flour 10kg, then 1 x Basmati
      Rice 5kg, then 1 more Wheat Flour 10kg). The repeat merged
      into one line, Wheat Flour 10kg x 3, Basmati Rice 5kg x 1,
      for Korangi Supplies. view_draft showed the same lines with
      an expiry of 13 Dec 2026, about 24 hours after the last
      touch, which is the alarm.
- [x] Claude, enterprise account, while the shared draft still
      existed: view_draft said there is no draft order. The
      shared company's Korangi draft never appeared there,
      because the object name carries the company:
      org:<orgId>:user:<userId>.
- [x] Claude, back on the shared account: the first submit
      attempt in a fresh chat failed because Claude had not
      loaded the connector tools yet and said no submit tool
      existed; the draft was safe on the server. In a new chat
      the same flow worked: submit_draft created ORD-2026-053
      on 12 Dec 2026, Wheat Flour 10kg x 3 at 1,100 plus Basmati
      Rice 5kg x 1 at 1,450, total 4,750 PKR, draft cleared,
      prices copied from the catalog at submit time.
- [x] Rate limit trigger, honest result: Claude made 21
      separate add_to_draft calls (1 x Sugar 1kg each) and every
      call succeeded, the Sugar line growing to 21. The calls
      spread over about 65 seconds (10:31:12 to 10:32:17 UTC),
      so by the 21st call the oldest calls had aged out of the
      sliding minute and nothing was refused. Claude itself
      noted this. The exact boundary proof is the user-state
      suite: 20 write calls allowed, the 21st refused with retry
      guidance and nothing written, reads never counted. I then
      cleared the 21 x Sugar draft.
- [x] ChatGPT, shared account: a draft with 2 x Sugar 1kg was
      created and shown, but submit was refused because the
      catalog has no product with that exact name; no order was
      written and the draft was preserved, which is the designed
      failure behaviour. The closest catalog match was Sugar 5kg
      at 620 PKR. After I approved the change, ChatGPT cleared
      the old draft, built a new one with 2 x Sugar 5kg, showed
      it and submitted ORD-2026-054 on 12 Dec 2026, total 1,240
      PKR, draft cleared after submission.
- [ ] Durable Object seen in the Cloudflare dashboard: not
      checked live; the deploy output listing env.USER_STATE is
      the recorded proof.
- [x] Screenshots saved: claude.png (draft submitted,
      ORD-2026-053) and chatgpt.png (ORD-2026-054) in the step
      folder; the screenshots folder holds the draft building
      over messages, view_draft with expiry, the enterprise
      empty draft, the 21-call rate limit run, and the ChatGPT
      product-name refusal.
