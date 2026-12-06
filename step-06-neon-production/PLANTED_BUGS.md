# The Three Planted Bugs (Book Lesson 19.12)

A data matrix is only worth anything if it can catch a real bug, so
before trusting it I planted the three bugs from the lesson, one at
a time, in scratch copies and scratch databases, and made the tests
catch each one. Then I removed all three. The shipped code in this
folder contains none of them.

Everything below was run locally before deploy, against a real
PostgreSQL running on this computer (not a mock and not pg-mem: row
level security is the whole point of this step, so the tests needed
a database that really enforces policies). Two test companies were
used: company A, a fresh company seeded with the demo data, and
company B, the demo company itself. Both hold the same 50 orders, so
any leak is visible at once.

## Bug 1: a tool query with no WHERE clause

**How it was planted.** In a scratch copy of `src/orders.ts`, the
first condition in `listOrders` was deleted, so the conditions array
started empty and the company parameter was never used:

```ts
const conditions: string[] = []; // PLANTED BUG 1: the org filter is gone
const params: unknown[] = [];    // the company parameter is gone too
```

**How it was caught.** The tool level test called the bugged
`listOrders` as company A, filtered by the customer name `Korangi`.
Both companies have a customer called Korangi Supplies (company B is
the seeded original), and the name filter itself carries no company
condition, so only the deleted filter could have kept them apart.
On a scratch database where migration 0005 had not run (no policies
yet), the real output was:

```text
BUG1 / no RLS: customer=Korangi, correct list_orders = 8 orders, bugged = 16 orders
```

Sixteen instead of eight: the other company's Korangi orders leaked
straight into the answer. Caught.

The same bugged code was then run on the real database, with
row-level security on:

```text
BUG1 / with RLS: customer=Korangi, bugged list_orders = 9 orders
```

Nine is company A's own count (its 8 Korangi orders plus one order
the test suite had just created for it). The policies refused the
other company's rows even though the code asked for them. That is
the whole design of this step in one experiment: the code filter and
the database policy guard each other, and either one alone would
have kept the data apart here.

**Removal.** The scratch copy was deleted. The shipped
`src/orders.ts` keeps `o.org_id = $1` as the first condition of every
list query, and the data matrix passes 27 of 27.

## Bug 2: a write policy that does not check the company

**How it was planted.** On a scratch database, the `categories`
policy was dropped and recreated by hand in its broken form. Two
forms were tried, and the difference between them is the most useful
thing I learned in this step.

First form, the one the lesson names: the policy with its
`WITH CHECK` line simply removed, keeping
`USING (org_id = current_setting('app.tenant_id', true))`. The data
matrix was run against that database, and it passed 27 of 27,
including the insert check. The hole did not open. The reason is a
Postgres rule I did not know before testing it: **when a policy has
no WITH CHECK, Postgres uses the USING expression as the check.**
Deleting the line changed nothing, because the check expression was
still there, doing both jobs.

Second form, the one that really leaks: the policy recreated with a
check that does not test the company at all:

```sql
CREATE POLICY tenant_isolation ON categories FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (true);
```

**How it was caught.** The shipped data matrix
(`scripts/matrix-test.ts`), run against that scratch database,
failed exactly the check that guards writes:

```text
26/27 checks passed.
Failing checks:
- insert with B's company as A is refused (WITH CHECK)
Do not deploy until every check passes.
```

**Removal.** The policy was dropped and recreated exactly as
migration 0005 writes it, with the same expression in USING and in
WITH CHECK, and the matrix passed 27 of 27 again. The lesson I take
from this bug is sharper than "always write WITH CHECK": what
matters is that the check expression tests the company. A missing
line can be harmless; a wrong expression is not, and only the matrix
can tell the two apart.

## Bug 3: a query outside forTenant

**How it was planted.** No code was changed for this one. The real
`listOrders` was called with the pool's plain query client instead
of the transaction client that `forTenant` hands out, so no
transaction was opened and `set_config('app.tenant_id', ...)` never
ran. That is exactly what happens if a future tool forgets to use
the helper.

**How it was caught.** The tool level test compared the two calls on
the real database:

```text
BUG3 / outside forTenant: list_orders returned 0 orders, summary.matching_orders = 0
BUG3 / outside forTenant: a direct insert with no company set fails with:
  new row violates row-level security policy for table "orders"
```

Inside `forTenant`, the same call returns company A's 50 orders.
Outside it, the tool sees nothing at all, and a direct insert is
refused by the policy itself. A tool that forgets `forTenant` does
not leak; it fails closed, loudly, which is the behaviour this step
was built for.

**Removal.** There was nothing to remove: the shipped tools all run
inside `forTenant` (see `src/index.ts`, where every handler wraps
its work in it), and this test is the proof of what happens to any
call that does not.

## The final state

After all three removals, on the clean build:

- Tool level tests against the real database: 21 passed, 0 failed
  (schema counts, all the checked questions, pagination, filters,
  summaries, create_order and its rollbacks).
- The data matrix, connecting as `stockroom_app`: 27 of 27 checks
  passed, ending with "The data stays apart. Safe to deploy."
- An MCP level test through the real server code listed exactly the
  seven tools (no `run_sql`), paged `list_orders` and refused a
  quantity of 0 in `create_order`.
