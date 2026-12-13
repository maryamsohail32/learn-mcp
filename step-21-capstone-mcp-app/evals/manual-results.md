# Manual eval pass: Claude and ChatGPT

Dataset: evals/tool-selection.json (30 prompts). The free
deterministic run (`npm run eval:tools`) proves description
coverage. This file records what the real clients chose.
Fill it during the live pass; tick only what actually happened.
A prompt passes when the client calls the expected tool (widget
shown where one is named). Ten prompts per client is the
minimum pass; all 30 is the full pass.

## Claude (shared company)

| # | Prompt (short) | Expected tool | Actual tool | Pass |
|---|---|---|---|---|
| 4 | Latest orders in a table | list_orders | | |
| 5 | Chart sales by month | get_sales_summary | | |
| 6 | Create order Korangi 2x Flour | create_order | | |
| 9 | What is in my draft | view_draft | | |
| 13 | Recent sales events | list_recent_events | | |
| 16 | Company settings | get_company_settings | | |
| 20 | 12 percent discount policy | search_sales_policy | | |
| 21 | Washing clothes product | find_products | | |
| 24 | Import status | get_import_status | | |
| 26 | Report status | get_report_status | | |

## ChatGPT (shared company)

| # | Prompt (short) | Expected tool | Actual tool | Pass |
|---|---|---|---|---|
| 4 | Latest orders in a table | list_orders | | |
| 5 | Chart sales by month | get_sales_summary | | |
| 6 | Create order Korangi 2x Flour | create_order | | |
| 9 | What is in my draft | view_draft | | |
| 13 | Recent sales events | list_recent_events | | |
| 16 | Company settings | get_company_settings | | |
| 20 | 12 percent discount policy | search_sales_policy | | |
| 21 | Washing clothes product | find_products | | |
| 24 | Import status | get_import_status | | |
| 26 | Report status | get_report_status | | |

## Notes

- Date, client versions and any description change made because
  a prompt failed: TO FILL IN AFTER THE LIVE PASS.
