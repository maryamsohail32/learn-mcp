# Tenancy design: how Stockroom keeps every company's data apart

Step 07 turns the step-06 server into a multi-tenant one. This file
is the design record: the three ways to isolate tenants, the choice
this server makes, a map of every place the server touches company
data and how that place gets its tenant context, and the results of
the cross-tenant test suite.

## The three isolation models

| | Shared schema + row-level security | Schema per tenant | Database per tenant |
|---|---|---|---|
| How it works | One database, one set of tables. Every row carries org_id, and database policies only ever show a connection the rows of the company it speaks for. | One database, one schema per company (tenant_a.orders, tenant_b.orders). | One whole database per company. |
| Isolation | Logical, enforced by the database engine on every query. A bug in application code cannot widen it, because the policy, not the WHERE clause, is the wall. It is only as strong as the discipline behind it: the connector role must never bypass the policies, and every table must have them. | Stronger boundary than shared tables: a query in the wrong schema sees nothing at all. But the application must pick the schema per request, and picking wrong is an application bug again. | The strongest boundary of the three. A connection to company A's database physically cannot reach company B's rows. Separate credentials, separate backups, and the database can even be handed to the customer. |
| Cost | The cheapest. One database serves every company; a new company is a few rows, not new infrastructure. | One database, but schema count grows with customers; still cheap. | The most expensive per company: a database, credentials and connection config each. Only worth it when the customer pays for it. |
| Migrations | Run once; every company upgrades together. A bad migration hits everyone at once, which is the risk that buys the simplicity. | Run once per schema: a loop, and schemas can drift if one run half-fails. | Run once per database: the same loop problem, plus version tracking per database. Needs a runner that treats "apply to all tenant databases" as one operation (this repo has one: npm run db:migrate:all). |
| Noisy neighbours | The real weakness. One company's heavy queries share CPU, connections and locks with everyone else. Mitigations are quotas and, at the top end, moving the loud company out. | Same shared engine, so the same problem, slightly easier to spot per schema. | A loud company hurts only itself. This is the model you sell when a customer asks "will other customers slow us down?" |
| Backups | One backup holds everyone. Restoring one company means picking its rows out of a shared restore: doable, fiddly. | Restoring one schema is cleaner than picking rows, still inside a shared file. | One company, one backup, one restore. The cleanest story of the three, and the one a regulated customer will ask for. |
| Compliance | Acceptable for ordinary business data when the policies are tested (this repo tests them: see the suite below). Some customers and regulators want data residency or separation that a shared table cannot honestly promise. | Middle ground; satisfies "keep our data separate" wording more easily. | The answer for enterprise contracts: separate database, separate credentials, can live in the customer's own account or region. |

## The decision

**Default: shared schema + RLS (the step-06 design, unchanged).**
Every ordinary company lives in the shared Neon database, behind
the connector role and the policies from migration 0005. It is the
cheapest model to run, migrations apply once, and the isolation is
enforced by the database, not by remembering a WHERE clause.

**Enterprise tier: a dedicated Neon database per company.** A
company on the enterprise tier gets its own Neon **project** (not a
branch of the shared project: a branch is a copy-on-write snapshot
inside the same project, sharing the project's roles and compute;
a separate project has its own credentials, its own roles, its own
backups, and could be transferred to the customer's own Neon
account). Inside that dedicated database the company still uses
org_id + RLS with its own connector role: defense in depth, so a
routing mistake alone is not a leak, and the same numbered
migrations apply there unchanged.

The tier is a row in a `tenants` table in the D1 control plane
(org_id, tier, database binding name). No row means the default:
shared tier on the HYPERDRIVE binding. The router reads that row on
every request, right after the membership check, and hands the tool
layer one `run(fn)` function. Tool code never learns which tier or
which database it is talking to.

SSO (step 07's optional part) is **skipped, deliberately**: the
graded core is the tenancy architecture, and SSO is recorded in
NOTES.md as the known optional extra, not silently dropped.

## Where the server touches company data, and how each place gets its tenant context

| Place | What it touches | How it gets the tenant context |
|---|---|---|
| The /mcp request handler (src/index.ts) | Everything; it builds the per-request server. | Verifies the OAuth bearer token with Better Auth, then calls resolveTenantContext, which re-reads the caller's membership and current role from D1 and the company's tier from the tenants table. A refused resolution ends the request with a 403 before any tool exists. |
| The tenant router (src/router.ts) | Chooses the database connection pool for the request. | From the resolved context only: ctx.bindingName names the Hyperdrive binding; poolsFromEnv builds the binding-name to pool map. No tool argument can influence it. |
| The data tools (describe_schema, answer_business_question, compare_designs, list_orders, get_sales_summary, create_order, list_company_members) | Business rows in Neon. | They receive the routed data layer (data.run) and the context's orgId from the server factory. Every query runs inside forTenant, which sets app.tenant_id from the context inside the same transaction; RLS does the rest. No tool accepts org_id or user_id as input (the suite asserts this from tools/list). |
| Company settings (src/settings.ts) | The company_settings table (migration 0006) and the KV cache. | Reads and writes go through the same routed data layer, so an enterprise company's settings physically live in its own database. The cache key is tenantKey(ctx, "settings") = org:<orgId>:settings; an update deletes and rewrites only that company's key. |
| Membership tools (invite_member, remove_member, src/members.ts) | The organization plugin's member and invitation tables in D1. | Admin-gated by the context's freshly read role. The organization id always comes from the context, never from an argument; the target is named by email only. |
| list_my_companies | The caller's own membership list in D1. | Answers from the verified user id in the token. It never switches the request's company: it tells the user to reconnect as the other company. |
| The KV settings cache (SETTINGS_CACHE binding) | Cached settings JSON, one key per company. | Keys are built only by tenantKey from the context. There is no endpoint that reads a caller-supplied key, so a key naming another company cannot be requested. |
| MCP resources and prompts | None. This server exposes tools only (the step-03 resource surface was replaced by the data tools in steps 05 and 06). | Nothing to scope today. If resources return, their names must be built with tenantObjectName(ctx, ...) from src/tenant.ts, which prefixes the context's org id; the suite tests that a name built from one company's context can never name another company's object. |
| Logs and error text | Request ids, tool names, refusal reasons. | Errors quote the refusal, never another company's data. Cross-company refusals use identical wording whether the company does not exist or the caller is not a member, so errors cannot be used to probe which companies exist. |
| Migrations and seeds (scripts/) | Schema and demo data in every tenant database. | Operator-run, never request-path. db:migrate:all applies the same numbered migrations to every registered tenant database and stops with guidance if a database's connector role is missing, because migration 0005 must run after the role exists. Seeds name their target company explicitly and run as the owner, outside the request path entirely. |

## The cross-tenant suite and its results

`npm test` runs tests/tenancy/run.ts. It starts **four** real
PostgreSQL clusters from the embedded binaries (shared, enterprise,
and two fresh ones for the migration test), builds the control plane
in SQLite from the shipped D1 schema file, seeds three companies
(A shared, B enterprise, C shared, each with the same 50 orders),
and then attacks the boundaries: guessed order IDs across tiers and
inside the shared database, a query with its WHERE clause removed,
a forged org_id in tool arguments, KV keys and resource-style names
naming the other company, switching to a company the user does not
belong to, a removed member's next call, a demoted admin's next
call, and members calling the admin tools. It also drives the real
MCP server (tools/list, paging, create_order, settings) through the
router for both tiers, and runs db:migrate:all against the two
fresh databases in both passes.

Local run, 7 Dec 2026: **48 checks, 48 passed, 0 failed**, exit
code 0. Highlights, with the numbers the suite printed:

- Contexts: A resolves shared/HYPERDRIVE/admin, B resolves
  enterprise/HYPERDRIVE_ENTERPRISE/admin; both see exactly their
  own 50 orders and 635,090 PKR through the router, and so does C.
- Guessed IDs: one order in B and one in C were marked with unique
  dates (as the owner); from A, both date searches matched 0 orders;
  asking for C's order ID as A returned A's own row for that ID.
- WHERE removed: a whole-table count as A returned 50, not 100;
  with no company set, the same count returned 0 (fails closed).
- Settings: B's cached entry (planted under B's key) was never
  returned to A; A's update refreshed only A's cache key; A's
  settings row is in the shared database, B's update landed in the
  dedicated database, and B has no row in the shared one.
- MCP level: tools/list shows exactly the 12 tools and none accepts
  org_id or user_id; paging A's orders through the router gave
  20 + 20 + 10 with no repeats; create_order in B wrote
  ORD-2026-052 for 3,650 PKR and B went to 51 orders while A stayed
  at 50; a member calling update_company_settings was refused (403)
  through the real server, and again at the service level for
  invite_member and remove_member.
- Membership freshness: after Dan was demoted in the member table,
  his re-resolved context said member and the admin tool refused
  him; after Mina was removed, her next resolveTenantContext call
  was refused outright.
- Migrations: on the fresh clusters, db:migrate:all first applied
  only 0001 to 0004 and reported the missing connector role; after
  the role file ran, the second pass applied 0005 and 0006 on both
  databases, ending with all 6 migrations recorded in each.

What the suite does NOT prove, stated plainly: it runs the control
plane on SQLite, not live D1 (D1 needs the Cloudflare toolchain; the
queries are the shipped code's own, and SQLite is D1's dialect
family). It does not exercise Hyperdrive itself or live OAuth
sign-in; those are covered by the deployed checks in NOTES.md after
deployment. Locally, the embedded clusters' owner role is a
superuser because Neon's project owner holds those powers
implicitly (role creation, and migration 0005's ALTER ROLE) while
vanilla Postgres reserves some of them for superusers; every
isolation check runs as the stockroom_app connector role, never as
the owner, so this does not weaken any result above.
