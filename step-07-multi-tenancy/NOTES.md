# Step 07: Multi-Tenant MCP Servers and Databases

Live MCP URL: https://learn-mcp-step-07.maryamsohail.workers.dev/mcp

Defence video: (this step has no defence video; the next one is step 8)

## What this step does

Until now my server had one database and the companies inside it
were kept apart by row-level security. Step 07 asks the grown-up
question: what happens when there is more than one database, and
when different customers deserve different kinds of separation?
Three things changed. The server now works out, on every single
request, who you are, which company you belong to, what your role
is right now, and which database your company lives in. A tenant
router sends each company to its database, and the tools never
learn which one they are talking to. And companies got their own
settings and member management: list_my_companies,
get_company_settings, update_company_settings, invite_member and
remove_member join the seven step 06 tools, twelve tools in total.

The full design record, with the comparison table and the map of
every place the server touches company data, is in TENANCY.md in
this folder. These notes are the short version in my own words.

## The three isolation models, and my choice

There are three standard ways to keep tenants (customer companies)
apart:

1. Shared schema with row-level security. One database, one set of
   tables, every row carries the company id, and database policies
   only ever show a connection its own company's rows. Cheapest to
   run, migrations run once, but the companies share one engine, so
   one very busy company can slow the others (noisy neighbours),
   and one backup holds everybody.
2. Schema per tenant. One database, a separate schema per company.
   A stronger boundary than shared tables, but the application has
   to pick the right schema on every query, and migrations run once
   per schema.
3. Database per tenant. A whole database per company. The strongest
   boundary: separate credentials, separate backups, the database
   can even be handed to the customer. Also the most expensive, and
   migrations have to run on every database.

My choice: shared schema with row-level security is the default,
exactly the step 06 design, because it is cheap and the database
itself enforces it. Companies on the enterprise tier get a
dedicated Neon database instead. The enterprise database is a
separate Neon project, not a branch of the shared project, because
a branch is only a snapshot inside the same project: it shares the
project's roles and compute. A separate project has its own
credentials, its own roles and its own backups, and it could be
transferred to the customer's own Neon account one day. Inside the
dedicated database the company still uses org_id and row-level
security with its own connector role, so there are two walls, not
one: even if a request were routed to the wrong place, the policies
in that database would still only show that company's own rows.

## Tenant context: from the token only

On every request the server builds one tenant context: my company
id, my user id, my role, my tier and the name of the database
binding for my tier. It is built in src/tenant-context.ts from the
verified sign-in token, and from nothing else.

No tool accepts an org_id or a user_id as an argument. The model
cannot ask to be another company, because there is no input that
would let it. If a token claims a company, the claim is only
honoured after my membership in that company is verified, and the
refusal is worded identically whether the company does not exist
or I am simply not a member, so the error cannot be used to probe
which companies exist.

One deliberate change from step 06: resolving the context never
creates a company. Step 06 quietly made a personal company for a
signed-in user who had none. That convenience would be a bug here:
it would resurrect a person who was removed from their only
company. Company creation now happens only in the sign-up flow,
never in the request path. A user with no membership gets a clear
403 refusal.

## Membership and role are re-read on every request

The context is not cached from sign-in time. On every request the
server reads my membership row and my current role from the D1
member table again. Two consequences, both tested:

- If an admin removes me from my company, my very next call is
  refused, even with a token that was issued while I was still a
  member. The token proves who I am; the table decides what I may
  do, and the table is read fresh.
- If an admin demotes another admin to member, the demoted person's
  next call already runs with the member role, and the admin-only
  tools refuse them.

Nothing about roles is trusted from the token or from a cache. The
database row is the truth, and it is read on the way in, every
time.

## The tenant router

A small table called tenants lives in the D1 auth database, with
the sign-in tables. It holds one row per company that is NOT on
the default: the company id, its tier, and the name of its database
binding. No row means shared tier on the HYPERDRIVE binding. A row
saying enterprise points at the HYPERDRIVE_ENTERPRISE binding,
which is a second Hyperdrive configuration aimed at the dedicated
Neon project.

The router lives in src/router.ts. Right after the membership
check, it turns the context's binding name into a connection pool
and hands the tools a single data layer with one method, run. The
tool code calls data.run and passes its company id; it cannot tell
whether the rows live in the shared database or in a dedicated
one. Routing is a property of the company, decided in one place,
not a choice scattered through the tools.

Migrations follow the same rule. `npm run db:migrate:all` applies
the same numbered migrations to every tenant database (the shared
one and each dedicated one), so the schemas can never drift apart.
It knows about one ordering trap: migration 0005, the row-level
security one, must run after the connector role exists, because
its policies are written to that role. If a database does not have
the role yet, migrate:all applies only the earlier migrations,
prints exactly what to do (run db/connector-role.sql in that
database's SQL Editor), and exits with a failure code so the step
cannot be forgotten.

## Company settings, cached in KV

Each company has settings: a currency (default PKR), a fiscal year
start (default 2026-07-01, the start of Pakistan's fiscal year) and
a sales threshold (default 100,000). They live in a real table,
company_settings, added by migration 0006, with the same row-level
security as every other table, so an enterprise company's settings
physically live in its own database.

get_company_settings reads them; update_company_settings changes
them and is admin-only. A member who calls it gets a clear 403
refusal that names the role they have and the role the action
needs.

Settings are read often and changed rarely, so they are cached in
Workers KV under a key built by tenantKey from the context:
org:<company id>:settings. The company is inside the key, so one
company's cached settings can never be served to another. A read
checks the cache first, then the database, and a company that never
changed anything gets the defaults (a read never writes a row). An
update writes the database first, then deletes the company's cache
key and stores the fresh value, so the next read is the new value,
served from cache. Only the updated company's key is touched.

## Members: invite and remove

invite_member and remove_member are admin-only and work on Better
Auth's own organization tables (member and invitation) in D1.
invite_member writes a pending invitation row for an email, which
is exactly the row the plugin's accept-invitation flow consumes
when that person signs in and accepts. remove_member deletes the
member row for an email in my company; because membership is
re-read on every request, the removal bites on that person's next
call. Both tools take an email, never a company id: the company
always comes from my context. Two safety rails: you cannot remove
yourself, and the answers are worded so that "no such member" and
"that person is in another company" look identical from outside.

list_my_companies shows the signed-in user the companies they
belong to. It never switches the current request's company: working
in another company means reconnecting and signing in as that
company, so a token always speaks for exactly one company at a
time.

## What did not change

Sign-in is still Better Auth with D1, the token check is the same,
and the seven step 06 tools work exactly as before, now through the
router: describe_schema, answer_business_question, compare_designs,
list_orders (with the cursor printed in the answer text, the fix
from step 06), get_sales_summary, create_order and
list_company_members. The bad run_sql tool is still not registered.
Hyperdrive query caching is still off on both configurations, for
the step 06 reason: a cache that cannot see the company setting
could hand one company another company's rows.

SSO is the optional part of this step, and I skipped it on purpose
to keep the graded core (the tenancy architecture and its tests)
solid. It is recorded here as skipped-optional, not forgotten.

## The cross-tenant suite

`npm test` runs tests/tenancy/run.ts. It starts four real
PostgreSQL clusters locally (a shared one, a dedicated one, and two
fresh ones for the migration test), builds the sign-in control
plane in SQLite from the shipped D1 schema, seeds three companies
with the same 50 orders each (A shared, B enterprise, C shared),
and then tries to break every wall:

- guessed order ids across tiers and inside the shared database
  (one order in B and one in C are marked with a unique date first,
  so a single leaked row would be visible);
- a query with its WHERE clause removed, which row-level security
  must still block, and the same query with no company set, which
  must return nothing;
- a forged org_id inside tool arguments;
- KV cache keys and resource-style object names that try to name
  the other company (this server exposes no MCP resources, so the
  object-name helper is the surface, and it is tested);
- switching to a company the user does not belong to;
- a removed member's next call, and a demoted admin's next call;
- a member (not admin) calling update_company_settings,
  invite_member and remove_member;
- the real MCP server itself: the tool list (exactly 12 tools,
  none accepting org_id or user_id), paging 20, 20, 10 through the
  router, creating orders in both tiers, and the settings tools;
- and db:migrate:all against the two fresh databases, in both
  passes (before and after the connector role exists).

Local result during the build: 48 checks, 48 passed, 0 failed, and
the suite exits non-zero if any check fails. The full story is in
TENANCY.md.

What the suite does not prove, honestly: the control plane runs on
SQLite, not on live D1, because D1 needs the Cloudflare toolchain;
the queries are the shipped code's own and SQLite is D1's dialect
family. Hyperdrive itself and the live OAuth sign-in are not
exercised locally; they are covered by the deployed tests in the
live results below. One local stand-in to know about: in the local
clusters the owner role is a superuser, because Neon's project
owner holds those powers implicitly (creating roles, and migration
0005's ALTER ROLE), while plain PostgreSQL reserves some of them
for superusers. Every isolation check runs as the stockroom_app
connector role, never as the owner, so this does not weaken the
results.

## Live results

Deployed at https://learn-mcp-step-07.maryamsohail.workers.dev/mcp
and tested live on 7 and 11 December 2026.

- [x] Migrations across both databases: db:migrate:all applied
      only 0006 on the shared step-07 database, because 0001 to
      0005 came with the branch, and 0001 to 0006 on the empty
      enterprise database. After the tables existed, I ran
      db/connector-role.sql again in the enterprise project and
      all 17 statements passed with no ERROR, so stockroom_app
      has its grants there too.
- [x] npm test on my own PC: the first run was 47 out of 48.
      The paging check failed only on my Karachi timezone
      machine, because order dates were being shifted a day
      back. After fixing that in src/orders.ts, the suite passed
      48 checks, 48 passed, 0 failed: "The data stays apart,
      across tiers, databases, caches and roles." Typecheck was
      clean, and the deploy showed all four bindings:
      SETTINGS_CACHE, AUTH_DB, HYPERDRIVE and
      HYPERDRIVE_ENTERPRISE.
- [x] Two companies, two databases: my shared company was
      seeded in the shared database and the enterprise company
      in its own Neon project, each with 50 orders, 132 items,
      9 customers, 11 products and 635,090 PKR. One seed first
      landed in the wrong database because I swapped
      DATABASE_URL after seeding instead of before. I seeded
      again into the enterprise database, restored DATABASE_URL,
      deleted the stray copy from the shared database, and
      verified the counts directly: enterprise orders in the
      shared database 0, my shared company orders 50.
- [x] Claude, my company (shared tier, admin): schema counts
      matched the seed (orders 50, order_items 132, customers 9,
      products 11). Paging at 20 per page ran 20, 20, 10 with
      no repeats. list_my_companies showed my company with role
      admin and tier shared. Settings read PKR, fiscal year
      start 1 July 2026, sales threshold 100,000, and as admin
      I changed the threshold to 250,000. I created order
      ORD-2026-052 for Korangi Supplies (2 x Wheat Flour 10kg
      at 1,100, 1 x Basmati Rice 5kg at 1,450, total 3,650 PKR),
      taking my company to 51 orders.
- [x] Claude, the second account (enterprise tier): schema
      counts from the dedicated database matched the seed
      (orders 50, order_items 132, customers 9, products 11).
      I created order ORD-2026-052 there too, for Gulshan
      Grocery (3 x Cooking Oil 1L at 850, total 2,550 PKR).
      The same order id in both companies is expected: the two
      databases number their orders separately. Reconnecting as
      myself and asking for ORD-2026-052 showed MY Korangi
      Supplies order at 3,650 PKR, never the Gulshan Grocery
      order. Same id, two companies, each account only ever
      sees its own.
- [ ] Claude, the member test live: attempted on 13 Dec 2026.
      The invitation to the second account was accepted live and
      list_my_companies showed that account as a member of my
      company and admin of its own enterprise company. The live
      admin-tool refusal could not be shown, because sign-in
      makes the first company active and neither client offers a
      way to switch the active company to the one where the
      account is only a member; set-active was refused for the
      member. That is a real limit of this build, recorded here
      instead of claimed. The member gates themselves are
      covered by the cross-tenant suite: a member is refused
      (403) on update_company_settings, invite_member and
      remove_member, a demoted admin loses admin rights on the
      next call, and a removed member is refused completely on
      the next call.
- [x] ChatGPT: paging showed 51 total orders and 638,740 PKR
      total revenue for my company, settings showed the changed
      sales threshold of 250,000 PKR served from cache, and
      reconnecting as the enterprise account, ORD-2026-052
      showed the Gulshan Grocery order at 2,550 PKR, the mirror
      image of the Claude test. The answers matched Claude.
- [x] Hyperdrive metrics screenshot recorded on 13 Dec 2026
      (screenshots/hyperdrive-metrics.png): 1.06k queries,
      0 errors, about 29 ms latency, 0 bytes cached because
      caching is disabled on purpose, so a cached answer can
      never cross companies. The router using two databases is
      also proven by the same order id resolving to different
      orders per company, and by the direct count check showing
      0 enterprise orders in the shared database while the
      enterprise account sees its 50.
- [x] Screenshots saved: claude.png and chatgpt.png in the step
      folder, with the selected proof screenshots named in the
      screenshots folder.
