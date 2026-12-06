## Live results

Deployed at https://learn-mcp-step-06.maryamsohail.workers.dev/mcp
and tested live on 7 December 2026.

- [x] Migrations: I ran them on the dev-06 branch first, then on
      the step-06 branch. On both, migrations 0001 to 0004 were
      already recorded (they came with the branch from step 05),
      and only 0005, the row-level security migration, applied
      (37 statements). I verified the result on the step-06 branch
      directly: 7 policies in pg_policies, one per table.
- [x] The data matrix against the step-06 branch, my company
      against the demo company: 27 out of 27 checks passed. As my
      company, the connector role could not count, read, update or
      delete a single row of the demo company, an insert carrying
      the demo company's id was refused by the WITH CHECK policy,
      and with no company set at all, zero rows were visible.
      The last line of the run: "The data stays apart."
- [x] Two companies, on purpose this time: I signed up a second
      account (Ali Ahmed) whose company I left empty, next to my
      own company, which I seeded (50 orders, 635,090 PKR). When I
      first connected Claude, it was still signed in as Ali, and
      describe_schema honestly showed all 7 tables at 0 rows. The
      empty company could not see one row of mine. That accident
      is the tenant isolation working in a real client, before any
      test script ran.
- [x] Claude: schema counts matched the seed exactly (orders 50,
      order_items 132, customers 9, products 11, categories 3,
      flat_sales 129, sales_1nf 132). Filters: October 2026 gave
      5 orders (81,960 PKR), Korangi Supplies gave 8 orders
      (111,280 PKR), orders containing Wheat Flour 10kg were 19.
      The monthly summary totalled 50 orders and 635,090 PKR,
      average order value 12,701.8 PKR, best month October.
      I created order ORD-2026-052 for Korangi Supplies (2 x Wheat
      Flour 10kg at the catalog price 1,100, 1 x Basmati Rice 5kg
      at 1,450, total 3,650 PKR), which took my totals to
      51 orders and 638,740 PKR. A deliberate bad order with
      quantity 0 was refused with a clear reason and nothing was
      written.
- [x] Claude paging, including the bug I found and fixed: on the
      first attempt, Claude reported that the tool's answer said
      there was another page but never printed the cursor value,
      so it worked around with a bigger page size and a date
      filter, and one order repeated where the filter overlapped.
      The cursor existed, but only inside the structured output,
      which the client does not show the model. I changed the
      tool's text answer to print the cursor value itself,
      redeployed, and paging then ran cleanly with the cursor:
      pages of 20, 20 and 11, all 51 orders, no repeats, ending
      with no cursor left. Lesson I am keeping: a tool's text
      answer is part of its interface. If the model cannot see a
      value, the feature does not exist for the model.
- [x] ChatGPT: the same company and the same numbers as Claude.
      Schema counts matched (orders 51, order_items 134). Paging
      ran cleanly with the cursor from the start: pages of 20, 20
      and 11, all 51 orders displayed, total 638,740 PKR, ending
      with "All orders retrieved". The product summary matched
      Claude, Wheat Flour 10kg on top at 145,200 PKR. I created
      order ORD-2026-053 for Gulshan Grocery (3 x Cooking Oil 1L
      at the catalog price 850, total 2,550 PKR), which took my
      totals to 52 orders. The two clients agree because they
      read the same company through the same server.
- [x] Hyperdrive confirmation: after the Claude tests, the
      Hyperdrive metrics for learn-mcp-step-06 showed 62 queries,
      0 errors, about 20 ms latency, and 0 bytes cached, with the
      cache-disabled queries counted separately. The requests are
      going through Hyperdrive, and query caching is off, exactly
      as configured, so no cached row can cross companies.
- [x] Screenshots saved: claude.png (page 2 of the orders list,
      fetched with the cursor from page 1), claude-page3.png,
      claude-create.png (the created order), chatgpt.png
      (page 1 of the orders list), chatgpt-page3.png and
      chatgpt-create.png.
