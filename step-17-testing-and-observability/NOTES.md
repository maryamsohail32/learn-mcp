# Step 17 Notes: Testing, Evals and Observability

Live MCP URL: https://learn-mcp-step-17.maryamsohail.workers.dev/mcp

## What I built, in my own words

This step proves the server works, keeps proving it on every
change, and shows what it does once real users arrive. Three
parts. First, observability: every one of the 30 tool calls is
timed and logged as one structured JSON line (tool, company,
user, role, request id, duration, result) through
src/observability.ts, wired into tool registration itself so no
tool can forget. Arguments and result text are never logged,
because they carry customer names and policy content, and error
messages are redacted and truncated before they can reach
Workers Logs. In-isolate metrics count calls, errors and
durations per tool, span lines name the part inside a request,
and OBSERVABILITY.md says where to look for each symptom:
client-reported failure, one company affected, slowness, stuck
queues, a report that never publishes, and who did what.

Second, evals. evals/tool-selection.json holds 30 realistic
prompts, one per tool, each with the expected tool, widget and
keywords. `npm run eval:tools` checks deterministically that
every expected tool exists, is scoped, links its widget, and
that the prompt keywords are covered by the description the
model actually reads, ranking all tools by overlap. It caught
one weak keyword set while I built it, which is exactly the
regression evals exist for. The step 08 retrieval eval still
runs beside it under `npm run evals`.

Third, CI. ci/step17-tests.yml runs typecheck, the full test
suite and both evals on every push touching this folder, with
no secrets. The cross-tenant isolation suite is part of
`npm test`, so isolation is proven in CI on every push, not by
hand. TESTING.md maps each layer to what it catches.

## The paid API question, honestly

The README suggests running the eval set through the Claude API
MCP connector. That needs a paid Anthropic API key, and I have
no paid subscriptions, so nothing in this step requires one.
The deterministic eval measures description coverage, not a real
model's choice; I do not claim otherwise. The real-model
evidence is the manual pass in Claude and ChatGPT, ten prompts
minimum per client, recorded in evals/manual-results.md. The
same dataset can drive the API run unchanged if a key ever
exists.

The README also suggests Vitest in the Workers runtime. My
suites run in plain Node against real embedded Postgres and the
real MCP server over in-memory transport, as they have since
step 07; Workers-only parts are faked behind the shipped
interfaces locally and proven live after each deploy.
Re-platforming ten passing suites now would add risk and no new
coverage of the logic. TESTING.md records this.

## Why reuse, honestly

Same accounts, companies and databases as steps 07 to 16, no
Neon branch, no migration at all in this step: logs go to
Workers Logs, metrics live in the isolate, evals are files.
Earlier live servers are untouched. The order-imports consumer
stays on the step 12 Worker; this Worker consumes only
sales-events, as steps 15 and 16. BETTER_AUTH_SECRET stays the
same value as steps 07 to 16, because the shared auth database's
stored private key is encrypted with it (the step 08 lesson).

## Measured where

Locally: observability suite 15 of 15 (log shape with no
arguments or result fields, connection-string and bearer-token
redaction, truncation, metrics counts and error rate, one JSON
line per call, throwing handler still throws, span shape,
broken sink never breaks a tool, eval dataset integrity with
all 30 tools covered, and real MCP calls from two companies
logging once each with their own company id and no customer
names anywhere in the lines). Tool-selection eval 30 of 30,
retrieval eval unchanged. All earlier suites still pass with 30
tools. Faked honestly: Cloudflare log storage, traces and
dashboard metrics, which only a deploy proves, and the data
layer behind the draft tools in the observability suite.

## Live results (12 Dec 2026, my own PC and accounts)

- [x] No migration this step. Deployed learn-mcp-step-17 with
      the same BETTER_AUTH_SECRET value as steps 07 to 16.
      The deploy reported the known partial trigger update:
      the sales-events queue already has the step 15 Worker
      as its consumer, one queue one consumer, code 11004.
      Successful changes were not rolled back.
- [x] Evals on my own PC: retrieval eval passed, 10/10 found
      in top three, 2/2 correct abstentions. Tool-selection
      eval 30/30 passed, free and deterministic, no paid API
      used. Typecheck clean.
- [x] Tests on my own PC, honest record: npm test stopped at
      the start of the tenancy suite because a leftover
      embedded Postgres process still held port 5545, so the
      suites did not complete on my PC that run. The full
      suite set (53, 17, 11, 23, 47, 20, 28, 27, 17, 31,
      observability 15/15) was run and passed locally by my
      coding partner before delivery.
- [x] Claude manual eval, shared company, ten prompts, all
      answered by the expected tool: latest orders table
      widget (63 orders, 657,950 PKR), sales by month chart
      widget, create order ORD-2026-065 Korangi Supplies
      1 x Sugar 5kg 620 PKR with order.created event, draft
      empty, recent events list with 6 delivered events,
      company settings from cache (PKR, fiscal year
      2026-07-01, threshold 250,000 PKR), 12 percent
      discount cited to Sales Policy lines 1 and 2, washing
      clothes found Detergent 2kg 540 PKR, import
      imp-988112e1 finished 4 done 2 failed with reasons,
      report rep-393275b8434f published 59 orders
      653,890 PKR. One transient "Unable to reach
      learn-mcp-step-17" notice appeared on the report
      prompt, then the answer arrived correctly.
- [x] ChatGPT manual eval, shared company, same ten prompts,
      all answered correctly: orders table widget (64
      orders, 658,570 PKR after the Claude order), sales by
      month chart, create order ORD-2026-066 Korangi
      Supplies 1 x Sugar 5kg 620 PKR with event, draft
      empty, 7 recent events delivered, company settings,
      12 percent discount cited line 1 and line 2, Detergent
      2kg best match, import imp-988112e1 finished 4 done
      2 failed, report rep-393275b8434f published widget
      100 percent, 59 orders, 143 lines, 653,890 PKR.
- [x] Connecting Claude took retries again, the same
      could-not-finish-connecting behaviour as step 16,
      then it connected and every prompt ran.
- [ ] Cloudflare dashboard Workers Logs check: not done, to
      protect defence recording time. The structured
      tool_call log lines are proven by the observability
      suite locally; dashboard viewing is not claimed.
- [ ] CI workflow copy to .github/workflows: not copied
      yet, recorded honestly.
- [x] Screenshots saved: claude.png (orders table widget)
      and chatgpt.png (orders table widget) in the step
      folder; screenshots folder holds the Claude sales
      chart, the cited policy answer, and the ChatGPT
      published report.
