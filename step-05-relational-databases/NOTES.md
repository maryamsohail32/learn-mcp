# Step 05: Relational Databases and Normal Forms with Neon

Live MCP URL: https://learn-mcp-step-05.maryamsohail.workers.dev/mcp

## What this step does

Stockroom's customers want to ask about their sales, not just keep notes.
Their sales history arrives as a messy spreadsheet, so this step gives the
server a real business database in Neon Postgres, and takes that
spreadsheet through the first three normal forms, 1NF, 2NF and 3NF.

Sign-in stays exactly as in step 04: Better Auth with D1, same companies,
same roles, same token check on every request. The KV notes tools are
gone, and the NOTES binding is gone too. The sales data lives in Neon,
and the sign-in data lives in D1, because they are two different jobs
and they belong in two different stores.

## The flat spreadsheet I started from

Migration 0001 loads a year of sales into `staging.flat_sales`, one row
per order line, exactly like the spreadsheet Stockroom received. Every
row repeats the customer's name, email and city, and the product's name,
category and price. There are 129 rows, 50 orders, 9 customers and 11
products, all in the demo company. Total revenue is 635,090 PKR.

I built four problems into the data on purpose, so the tools can show
them later:

1. Karachi Foods has the city Lahore on exactly 2 lines, and Karachi on
   the rest. One customer, two cities.
2. Cooking Oil 1L costs 900 PKR on exactly 3 lines, and 850 PKR
   everywhere else. One product, two prices.
3. Three rows put several products in one cell, for example "Basmati
   Rice 5kg; Cooking Oil 1L" in a single product_name cell.
4. Soap Bar 4-pack appears in exactly 1 line, with quantity 1, so its
   whole existence depends on that one order.

## 1NF: one value per cell

The rule: each cell holds one value, and there are no repeating groups.

The columns that broke it: `product_name` held several products in one
cell, joined with a semicolon, on 3 rows. A cell that says "Basmati Rice
5kg; Cooking Oil 1L" is two facts pretending to be one, and no query can
count the rice or the oil separately from it.

Migration 0002 fixed it by creating `staging.sales_1nf` with the primary
key (org_id, order_id, product_name). Each multi-product cell is split
into one row per product, each split row has quantity 1, and the price
and category for each split product are looked up from the rows where
that product appears on its own. The standard price is the lowest price
seen for the product, so the 900 PKR Cooking Oil rows are treated as the
mistake, not as the catalog price. After the split there are 132 rows,
and the total is still exactly 635,090 PKR, so nothing was lost or
added.

## 2NF: every fact depends on the whole key

The rule: in a table with a composite key, every other column must
depend on the whole key, not on part of it.

The columns that broke it: in the 1NF table the key is
(org_id, order_id, product_name), but `customer_name`,
`customer_email` and `customer_city` depend only on the customer, not
on the order or the product. And `product_category` and `unit_price`
depend only on the product, not on the order. So the same customer
details and the same product details are repeated on every line, and
that is how Karachi Foods ends up with two cities and Cooking Oil ends
up with two prices.

Migration 0003 fixed it by splitting the table into four tables:

- `customers`: one row per customer. City comes from the customer's
  most recent order. Karachi Foods now has exactly one city, Karachi.
- `products`: one row per product, with its catalog price. Cooking Oil
  1L now has exactly one price, 850 PKR.
- `orders`: one row per order, pointing at its customer.
- `order_items`: one row per order line, pointing at its order and its
  product, and carrying the price that was actually charged on that
  order, as `unit_price`.

Every table has `org_id` in its key, and every foreign key includes
`org_id` too, so a row can never point at another company's row. There
are 9 customers, 11 products, 50 orders and 132 order items.

## 3NF: no fact depends on another non-key column

The rule: no column may depend on another column that is not a key.
Each fact is stored once, in the table it describes.

The column that broke it: in `products`, `product_category` depended on
the product, not on the product id. The category is a fact about a
category, not about a product, so it did not belong in the products
table.

Migration 0004 fixed it by creating a `categories` table with short
ids like `CAT-pantry`, and replacing `product_category` with
`category_id`, a foreign key into `categories`. There are 3 categories:
Pantry, Cleaning and Personal Care. The same migration adds one product
that was never ordered, Instant Noodles 8-pack at 520 PKR in Pantry.
It exists in `products` but in no order, which is the proof that the
flat table cannot answer "which products were never ordered", because
a product that was never sold never appears in the flat table at all.

## The copy we keep on purpose

`unit_price` on `order_items` breaks 3NF on purpose, and the migration
says so in a comment. The catalog price in `products` can change, but
the price a customer actually paid on an order must never change
afterwards. So each order line keeps its own copy of the price at the
time of sale. The rule is: normalize everything, except a fact that is
about the order line itself.

## ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--o{ order_items : contains
    products ||--o{ order_items : sold_as
    categories ||--o{ products : groups
    customers {
        uuid org_id PK
        text customer_id PK
        text name
        text email UK
        text city
    }
    orders {
        uuid org_id PK
        text order_id PK
        text customer_id FK
        date order_date
    }
    order_items {
        uuid org_id PK
        text order_id PK
        text product_id PK
        int quantity
        numeric unit_price
    }
    products {
        uuid org_id PK
        text product_id PK
        text name UK
        text category_id FK
        numeric price
    }
    categories {
        uuid org_id PK
        text category_id PK
        text name UK
    }
    staging_flat_sales {
        uuid org_id PK
        text order_id PK
        date order_date
        text customer_name
        text customer_email
        text customer_city
        text product_name
        text product_category
        numeric unit_price
        int quantity
    }
```

## Why Neon, and why this driver

Cloudflare Workers have no TCP, so a normal Postgres driver
(node-postgres, pg) cannot connect from a Worker. Neon offers an HTTP
driver, `@neondatabase/serverless`, which sends each query as an HTTPS
request. That is why the Worker uses it: it is the driver that actually
works from a Worker, and the connection string stays a secret, set with
`wrangler secret put DATABASE_URL` in production and kept in `.dev.vars`
for local runs, never in git.

I also made a dev branch in Neon before the step-05 branch, and ran the
migrations on the dev branch first. A branch is a throwaway copy of the
database, so a mistake in a migration cannot break the branch that is
being graded.

## The tools

Four tools, all read-only. The three sales tools only ever run fixed
SQL that I wrote and reviewed, with the signed-in user's company id as
a parameter. The model never writes SQL, and it never sends SQL. The
company id always comes from the token and the D1 database, never from
a tool argument, so one company can never ask for another company's
rows.

- `describe_schema`: the tables, columns and keys, plus live row
  counts for my own company. This is how the model explains the
  design. It does not return my company id: the tools never expose
  the raw org id, so I read it from D1 directly
  (`SELECT id, name FROM organization`) when the seed script needed
  it.
- `answer_business_question`: one of ten named questions, each a fixed
  parameterized query: monthly_revenue, top_products, best_customers,
  revenue_by_category, orders_by_city, top_customers_by_orders,
  average_order_value, products_never_ordered, monthly_orders,
  revenue_by_month_and_category.
- `compare_designs`: runs the same question against
  `staging.flat_sales` and against the normalized tables, and reports
  the differences and the anomalies.
- `list_company_members`: unchanged from step 04, admin only.

### Why fixed SQL, and what the bad tool looks like

There is a deliberately bad tool in `src/bad-tool.ts`, called
`run_sql`, which takes raw SQL text from the model and runs it. It is
never imported and never registered. It is the wrong design on purpose:
a model that can write its own SQL can read another company's rows,
delete data, or change prices. The three real tools are the opposite:
the model only picks a question name from a list of ten, and the server
runs the SQL it already wrote. The full comparison is in
`BAD_VS_GOOD.md`.

### The ten answers, on the demo data

These are the real numbers from the demo company, so I can check any
answer the model gives me against them. Total revenue is 635,090 PKR
in both designs, and average order value is 12,701.80 PKR (635,090
divided by 50 orders).

- Top products: Wheat Flour 10kg 143,000 PKR (130 units), Basmati Rice
  5kg 137,750 PKR (95 units), Cooking Oil 1L 75,750 PKR (88 units).
- Best customers: Korangi Supplies 111,280 PKR (8 orders), Clifton
  Mart 94,800 PKR (6 orders), Gulshan Grocery 92,530 PKR (9 orders).
- Revenue by category: Pantry 458,660 PKR, Cleaning 146,150 PKR,
  Personal Care 30,280 PKR.
- Monthly revenue 2026: Jan 48,220, Feb 41,670, Mar 37,020, Apr
  46,790, May 66,300, Jun 44,960, Jul 54,700, Aug 72,730, Sep 35,150,
  Oct 81,960, Nov 71,270, Dec 34,320 PKR.
- Orders by city: the normalized tables give 2 rows, Karachi and
  Hyderabad. The flat table gives 3 rows, because it adds Lahore.
- Products never ordered: Instant Noodles 8-pack, 520 PKR, Pantry.
  The flat table cannot answer this question at all.

## Tenant isolation

Every row in every table carries `org_id`, the company from step 04.
Primary keys are composite, for example (org_id, order_id), and every
foreign key includes `org_id`, so a row can never point at another
company's row. The local tests checked this directly: for a company
with no data, all ten questions return zero rows, and describe_schema
reports zero counts. One small detail the tests caught: for an empty
company, average_order_value returns a single row of zeros. That is
correct SQL, an average over nothing is zero, not a leak, because the
row has no data in it.

## The three anomaly proofs

I proved each anomaly with real queries, not just by describing it:

1. Update anomaly. In the flat table, I changed one Lahore line to
   Karachi. Karachi Foods still had two cities in the flat table,
   because the other Lahore line was still there. In the normalized
   `customers` table, Karachi Foods has one row and one city, so one
   fix fixes it everywhere.
2. Insert anomaly. Instant Noodles 8-pack is in `products` (1 row)
   and nowhere in `staging.flat_sales` (0 rows). The flat table cannot
   hold a product that has never been sold.
3. Delete anomaly. I deleted the only order that contained Soap Bar
   4-pack. The product vanished from the flat table completely, as if
   it never existed. In the normalized design it stays in `products`,
   because a product and an order are separate facts.

## Testing

All local tests were run on this computer before deploy. They ran
against an in-memory copy of Postgres (pg-mem), not against a real
Neon database, because no Neon account exists on this computer. The
shipped SQL is real Postgres and was not changed for the tests. The
test code registered small JavaScript versions of exactly three real
Postgres functions the shipped SQL uses (split_part, lower, replace),
because pg-mem does not have them. That is the only difference between
the test database and a real one.

- SQL and tools harness: 70 passed, 0 failed. It ran the real
  migration runner on all four migrations, checked it skips them on a
  second run, checked every row count and the 635,090 PKR total,
  checked that Karachi Foods has one city and Cooking Oil costs 850
  PKR in the normalized tables, checked all ten questions, checked
  that the flat and normalized totals agree, ran the three anomaly
  proofs above, checked the constraints refuse bad data (a duplicate
  customer email, a foreign key pointing at another company, a
  quantity of 0), checked tenant isolation for a second company, and
  checked that the seed script copies every demo row into a second
  company and copies nothing on a second run.
- MCP harness: 15 passed, 0 failed. A real MCP client talked to the
  real server code over an in-memory transport. tools/list shows
  exactly the four tools, all three sales tools carry readOnlyHint,
  the question enum has exactly ten values, no run_sql tool is
  registered, describe_schema returns my company id and the correct
  counts, top_products returns 10 rows with Wheat Flour first,
  monthly_revenue returns 12 rows that add up to 635,090 PKR, and an
  unknown question name is refused with an error result, not a crash.
- HTTP harness: 7 passed, 0 failed. The Worker's own fetch function
  was called directly: the sign-in page returns 200, the OAuth
  discovery documents return 200, /mcp without a token returns 401
  with a WWW-Authenticate header, /mcp with a garbage token returns
  401, and an unknown route returns 404.
- Typecheck: `npx tsc` passes with zero errors.

What was not tested locally, and why:

- The Neon HTTP transport itself, because no Neon account exists on
  this computer and I did not create one. The runner and the tools
  were tested through the same interface the Neon driver implements,
  and the driver's query shape was checked against its installed type
  definitions. The first real Neon test happens when I run the
  migrations on my dev branch.
- `wrangler dev` could not run in the build sandbox: wrangler 4.169.1
  fails at startup there with "BillingAPI.Billing is not a
  constructor". The same commands worked on my PC for step 04. The
  HTTP harness above is the replacement: it calls the Worker's own
  fetch function directly, so the sign-in page, the discovery
  documents and the 401 gate were still tested for real.
- The live Claude and ChatGPT OAuth flow cannot run here. I test it
  after deploy, as in steps 01 to 04.
- The seed script's command line itself was typechecked but not run
  end to end against Neon. Its exact SQL statements were run in the
  SQL harness and they copy every row correctly.

## Things I had to fix while building

- The build base is the step-04 package I deployed and verified live,
  not a fresh clone of my fork, because cloning from this computer
  kept failing with a connection error. The base is the exact code
  that is live at step 04, so nothing was lost.
- The `wrangler types` command fails in the sandbox for the same
  BillingAPI reason as `wrangler dev`, so `worker-configuration.d.ts`
  was edited by hand to remove the NOTES KV binding line. The shipped
  file is the step 04 generated file with that one line removed.
- zod stays pinned to 4.5.4 with an npm overrides entry, the same fix
  as step 04. Version 4.6.7 crashes the Worker at startup with
  "ZodLazy is not a constructor", and 4.2.1 breaks Better Auth.

## Live results, 4 Dec 2026 (Claude)

Deployed the same evening. Neon project `learn-mcp-step-05`, branches
`step-05` (Never expires) and `dev` (expires 18 Dec 2026, disposable).
A new D1 database `learn-mcp-step-05-auth` holds the sign-in data.
Migrations ran on dev first, then on step-05, all four applied on
both. Typecheck passed with zero errors. Live URL:
https://learn-mcp-step-05.maryamsohail.workers.dev/mcp

Three things went wrong during the evening, and all three are worth
recording because each one taught me something:

1. The Claude connector failed with "Couldn't register with the
   sign-in service". The cause was my own URL: I had typed it without
   `/mcp` at the end, so Claude got a 404 from the Worker root.
   Adding `/mcp` fixed it at once. The registration endpoint itself
   is slow (8 to 9 seconds), but it works.
2. Opening the sign-in page on its own and creating an account ends
   in a Better Auth error page, "invalid_request, client_id is
   required". The account is still created: the error comes after the
   sign-up, when the page tries to continue an OAuth flow that was
   never started. The page is meant to be reached through a client
   like Claude, which carries the client id with it.
3. I made two accounts by accident, one per email, each with its own
   company. I seeded the demo data into the first company, then
   Claude kept returning zero rows, because I was signed in to Claude
   with the second account. That is tenant isolation working exactly
   as designed: one company cannot see another company's rows, even
   by mistake. I seeded the second company too, and then every
   question worked. Both companies now hold the full demo data,
   635,090 PKR each.

The seed script needed one fix of its own. The first version copied
only the five normalized tables, so `compare_designs` could not show
the flat table's faults inside my own company: `staging.flat_sales`
was empty for my company. The fixed script also copies
`staging.flat_sales` (129 rows) and `staging.sales_1nf` (132 rows).
The first seed run also died halfway with a Neon "fetch failed"
error (orders done, order items pending); running it again finished
cleanly, and nothing was copied twice.

Claude results, all checked against the numbers above:

- `describe_schema`: 7 tables, 5 normalized plus 2 staging, all
  empty before the seed, every key carrying `org_id`.
- Top products: Wheat Flour 10kg 143,000 PKR (130 units), Basmati
  Rice 5kg 137,750 PKR (95 units), Cooking Oil 1L 75,750 PKR
  (88 units).
- Best customers: Korangi Supplies 111,280 PKR (8 orders), Clifton
  Mart 94,800 PKR (6 orders), Gulshan Grocery 92,530 PKR
  (9 orders). All nine customers add up to exactly 635,090 PKR.
- Monthly revenue 2026: best month October, 81,960 PKR. All twelve
  months add up to exactly 635,090 PKR.
- `compare_designs` on best customers: Karachi Foods appears twice
  in the flat answer, Karachi 11,150 PKR and Lahore 7,840 PKR, and
  once in the normalized answer, Karachi 18,990 PKR. The other two
  anomalies came back too: Cooking Oil 1L at two prices, and 3 rows
  with several products in one cell.

ChatGPT results, the same evening, signed in with the same account:

- `describe_schema`: the same 7 tables, now with their row counts:
  flat_sales 129, sales_1nf 132, customers 9, categories 3,
  products 11, orders 50, order_items 132.
- Top products: identical to Claude. Wheat Flour 10kg 143,000 PKR,
  Basmati Rice 5kg 137,750 PKR, Cooking Oil 1L 75,750 PKR.
- `compare_designs` on best customers: Karachi Foods twice in the
  flat answer (Karachi 11,150 PKR, Lahore 7,840 PKR), once in the
  normalized answer. The flat answer has 10 rows, the normalized
  answer 9, and the extra row is exactly the duplicate city.

One security cleanup from the same evening: while I was repairing a
truncated DATABASE_URL secret, an error message in my Claude chat
printed the connection string. The chat is my own account and
nothing reached GitHub, but a printed password is a printed
password, so I rotated the Neon password for the step-05 branch and
put the new string into the Worker secret and into `.dev.vars`.
The old string no longer works anywhere.

Step 05 is complete: both clients pass every check, and every
number above was verified against the seeded totals.
