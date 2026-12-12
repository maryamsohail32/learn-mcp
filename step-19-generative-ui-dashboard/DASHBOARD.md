# Step 19 dashboard: intent map and retrospective

The dashboard is an approved-parts screen. The model chooses one
of six views from the user's plain-language ask, and the server
composes that view from KPI cards, a bar chart and a table using
fixed, tenant-scoped queries. The model never writes HTML, SQL
or a company id, and no view accepts a company or user input.

## Ten intents and where they land

| Intent | View | Parts shown |
| --- | --- | --- |
| How did we do overall? | overview | KPI cards, monthly chart, recent orders |
| How did we do last quarter? | last_quarter | Quarter KPI, three month chart |
| Show me next quarter's sales forecast | forecast | Forecast KPIs, history plus estimate chart |
| Who are our best customers? | top_customers | KPIs, customer chart and table |
| Which products earn the most? | top_products | KPIs, product chart and table |
| What orders came in recently? | recent_orders | KPIs, recent orders table |
| Monthly sales review dashboard | overview | KPI cards, monthly chart, recent orders |
| Are sales growing or falling? | forecast | Forecast KPIs, history plus estimate chart |
| Top buyers this year | top_customers | KPIs, customer chart and table |
| Latest sales activity | recent_orders | KPIs, recent orders table |

The same map lives in code as INTENT_MAP in src/dashboard.ts,
and evals/dashboard-intents.json holds 20 prompts checked by
npm run eval:dashboard.

## Forecast honesty

The forecast is a straight-line trend over the last six monthly
revenues, extended three months. It is labelled an estimate in
the title, the note and the text answer, it never goes below
zero, and with under two months of history it refuses to invent
a trend. It ignores seasonality, so it is a conversation
starter, not a planning number.

## Where generative UI helps, and where fixed UI is better

Helps: managers ask questions, not navigate menus. One ask
("how did we do last quarter?") produces the right screen with
live company data in both Claude and ChatGPT, and view buttons
let them pivot without re-asking. The monthly review skill now
opens with the dashboard, then reads the same numbers as text.

Fixed is better: data entry (the step 09 order form), anything
destructive (step 16 confirmations), and exact record work
(paging every order) stay fixed screens with explicit controls.
A generated screen must never be the only path to a write.

## Safety

- Every view runs through the tenant data layer and row-level
  security; the dashboard suite checks company A's views hold
  no trace of company B.
- Widget text renders through React, so names holding markup
  show as text, never as page code.
- View switching calls show_sales_dashboard back through the
  host, so the company is re-resolved from the verified token
  on every click.
- The tool is read-only and read-scoped; it cannot write.
