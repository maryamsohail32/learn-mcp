# Step 19 notes: Generative UI sales dashboard

Live MCP URL: https://learn-mcp-step-19.maryamsohail.workers.dev/mcp
Staging URL: https://learn-mcp-step-19-staging.maryamsohail.workers.dev/mcp

## What I built

An intent-driven sales dashboard on top of the step 18 server.
The new read-only tool show_sales_dashboard takes a view
(overview, last_quarter, forecast, top_customers, top_products,
recent_orders) or the user's plain-language question, and the
server composes KPI cards, a bar chart and a table for that
view from fixed, tenant-scoped queries. The Dashboard widget
renders the composition and its view buttons call the same tool
back through the host, so the company is re-resolved from the
verified token on every click.

This is the approved-parts screen: the model chooses and fills,
it never writes HTML, SQL or a company id. DASHBOARD.md holds
the ten-intent map and the retrospective on where generative
UI helps and where a fixed UI is better. The monthly sales
review skill now opens with the overview dashboard.

The forecast view is a straight-line trend over the last six
monthly revenues, extended three months, labelled an estimate
with its method in the title, note and text answer. With under
two months of history it refuses to invent a trend.

## Decisions and honest limits

- Same accounts, companies and databases as steps 07 to 18, no
  migration: the dashboard only reads existing tables, so no
  schema change can break earlier live servers. No Neon branch
  for the same reason as before: new Hyperdrive configs, a new
  connector role and seeding checks would cost real time and
  risk for protection a read-only step does not need.
- BETTER_AUTH_SECRET stays the same value as steps 07 to 18.
  The shared auth database's private key is encrypted with it;
  a fresh secret breaks sign-in (the step 08 lesson).
- The deterministic dashboard eval (20 prompts) checks the
  server intent mapping, not a real model's choice. The manual
  Claude and ChatGPT pass below is the real-model evidence.
- Widget text renders through React, so customer names holding
  markup show as text, never as page code.

## Live results (12 Dec 2026)

- [x] On my own PC: dashboard suite 20/20 passed. The other
      suites were rerun suite by suite on my PC at step 18 the
      same night and passed (tenancy 53/53, retrieval 17/17,
      widgets 11/11, skills 23/23, user-state 47/47, queues
      20/20, workflows 28/28, tasks 27/27, events 17/17,
      security 31/31, observability 15/15, release 19/20 with
      only the expected local .dev.vars check failing). The full
      step 19 suite set was not rerun as one chain on my PC.
      Typecheck clean on my PC.
- [x] npm run evals on my PC: retrieval 10/10 with 2/2
      abstentions, tool-selection 31/31, dashboard intents
      20/20 passed. Free deterministic evals, no paid API.
- [x] Deployed learn-mcp-step-19 with the same
      BETTER_AUTH_SECRET value as steps 07 to 18. The deploy
      reported the known partial trigger error: the sales-events
      queue already has the step 15 Worker as its consumer
      (one queue, one consumer). Successful changes were not
      rolled back and the Worker served.
- [x] A real bug was found live and fixed: month labels showed
      as undefined-2026-10 because the summary rows already
      carry a labelled month, and the average order showed
      decimals. Fixed, redeployed, and the overview then showed
      2026-10 style labels and a whole-number average. While
      applying the fix I replaced the whole src folder once and
      the deploy failed with src/worker.ts not found; restoring
      the full src folder fixed it.
- [x] Claude, shared company: last quarter dashboard, latest
      three months 2026-10 to 2026-12, quarter revenue
      212,890 PKR. Forecast dashboard labelled an estimate,
      next month 69,301 PKR, next three months 213,666 PKR.
      Overview 67 orders, 660,430 PKR, average 9,857 PKR.
      Top customers: Korangi Supplies 130,150 PKR first.
      Two different intents produced two different screens.
- [x] Claude, enterprise account: overview showed the
      enterprise company's own numbers only, 52 orders,
      639,090 PKR, average 12,290 PKR. The shared company's
      67 orders never appeared.
- [x] ChatGPT, shared company: last quarter dashboard
      212,890 PKR and forecast dashboard 213,666 PKR next
      three months, both widgets rendered, matching Claude.
- [x] Screenshots saved: claude.png and chatgpt.png in the step
      folder, more proof in the screenshots folder.
