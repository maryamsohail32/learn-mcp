# Step 14 Notes: Long-Running Work with Tasks

Live MCP URL: https://learn-mcp-step-14.maryamsohail.workers.dev/mcp

## What I built, in my own words

In step 13 my sales report already ran as a durable Cloudflare
Workflow, but the model had to poll my own get_report_status tool
to follow it. This step puts the standard MCP face on the same
job. The new generate_sales_report tool starts the Workflow and
returns a task handle straight away, which is the Workflow run
id. A client that supports the Tasks extension
(io.modelcontextprotocol/tasks) then polls tasks/get for progress
and the finished report, answers input_required through
tasks/update, and cancels through tasks/cancel. The step 13 tools
start_sales_report, get_report_status and approve_report stay as
the fallback for clients without Tasks support, because Tasks is
still a beta extension and Claude Free and ChatGPT may not load
it. I would rather record that honestly than claim a client used
tasks when it only used my tools.

The status mapping is: running is working, waiting for a large
report confirmation and waiting for admin approval are both
input_required with an elicitation form saying what is needed,
published is completed with the saved report as the task result,
refused and failed are failed with the reason, and cancelled is
cancelled. A TaskStatus widget shows progress and then the
report, linked from generate_sales_report and get_report_status.

## The tenant isolation decision

Every tasks/get, tasks/update and tasks/cancel first reads the
report row for the caller's own company. A guessed handle from
another company gets the identical not-found answer as a made-up
one, and the Workflow instance is never even probed. The handle
alone is not a capability in my server: the verified company
check comes first, every time, because the Worker is stateless
and any copy of it may answer the poll.

## Large reports and input_required

A report covering more than one year pauses in input_required
before it reads any sales, with an elicitation form that states
the size and asks the starter to confirm. The Workflow waits on
step.waitForEvent for the answer. The answer must come from the
same company and the same user who started the task, and that
user must still be a member when the answer arrives; a starter
removed while the task waited gets the task cancelled with a
clear reason instead of continuing. Declining also cancels
before any sales are read. Answering the approval elicitation
never publishes by itself: an admin still approves through
approve_report, and publish re-checks both people, as in step 13.

## Cancellation

tasks/cancel terminates the Workflow instance and marks the row
cancelled. Cancelling a finished task changes nothing. The row
is the record the tools trust, so a cancelled task stays
cancelled even if a late step tries to move it.

## What I reused, and why

Same accounts, companies and databases as steps 07 to 13, same
BETTER_AUTH_SECRET value (a fresh one breaks sign-in, the step 08
lesson), and one additive migration, 0011_report_tasks: a years
column and two new report states, waiting_confirmation and
cancelled. Earlier step servers never write those states, so
they keep working on these databases. No Neon branch: it would
need new Hyperdrive configs, a connector role and seeding checks
for protection an additive migration does not need. The
order-imports queue consumer stays on the step 12 Worker, one
consumer per queue, so this Worker is producer only and the
deploy does not partially fail like step 13. The Workflow here
is named generate-sales-report-14 so it sits beside step 13's.

## Measured where

Locally, with real embedded PostgreSQL, the shipped migrations
including 0011, the connector role with forced row-level
security, two companies, and the real MCP server over an
in-memory transport plus the HTTP wire in the 2026-07-28
protocol: tenancy 53/53, retrieval 17/17, widgets 11/11, skills
23/23, user-state 46/46, queues 20/20, workflows 28/28, tasks
27/27, typecheck clean. The tasks suite covers the handle and
status mapping, input_required with the elicitation, another
company's handle refused by get, update and cancel, only the
starter answering the confirmation, a declined confirmation
cancelling before reading sales, a starter removed while
input_required cancelling instead of continuing, cancel
terminating the instance, and tasks/get, tasks/update and
tasks/cancel over HTTP with server/discover advertising the
extension. What is faked locally, honestly: the Cloudflare
Workflow runtime (an in-memory binding and fake step runner, as
in step 13) and the membership store. Whether Claude or ChatGPT
actually drives tasks/get live is only proven by the live run
below, and if a client only uses the fallback tools I will write
that here.

## Live results (12 Dec 2026, my own PC and accounts)

- [x] Migration 0011_report_tasks applied to both Neon
      databases with npm run db:migrate:all.
- [x] Tests on my own PC, honest record: the tenancy suite
      passed 53/53. A second full run stopped inside the
      tenancy migrate-all section because a leftover embedded
      Postgres process still held port 5549, so the remaining
      suites did not complete on my PC that run. The full
      suite set (53, 17, 11, 23, 46, 20, 28, tasks 27/27) was
      run and passed locally by my coding partner before the
      package was delivered. Typecheck clean on my PC.
- [x] Deployed learn-mcp-step-14 with the same BETTER_AUTH_SECRET
      value as steps 07 to 13. The deploy was clean: producer
      for order-imports and workflow generate-sales-report-14
      registered, no partial trigger error this time.
- [x] Claude, shared company: generate_sales_report for 2026
      covering 2 years returned task handle rep-e2b658d8a0ef
      with status input_required, and the TaskStatus widget
      rendered with progress. When I confirmed the large report
      in chat, Claude honestly said it has no tool to confirm a
      report size itself and the run stayed waiting_confirmation:
      this client does not drive tasks/update yet. I am not
      claiming it did. The confirmation path is proven by the
      local tasks suite (27/27) over the real HTTP wire.
- [x] Claude fallback flow: a 1-year report task
      rep-393275b8434f started as working, reached waiting for
      approval, I approved it, and it published with the widget
      at 100 percent: 59 orders, 143 lines, total revenue
      653,890 PKR, workflow complete.
- [x] Claude, enterprise account: checking the shared
      company's handle rep-393275b8434f returned the same
      not-found answer as a mistyped or other-company id.
- [x] ChatGPT, shared company: a 1-year report task published
      end to end through the fallback tools, widget at 100
      percent, 59 orders, 143 lines, 849 units, 653,890 PKR,
      monthly, product and customer breakdowns shown, workflow
      status complete, no errors.
- [x] Screenshots saved: claude.png (published task, widget
      100 percent) and chatgpt.png (published report) in the
      step folder; the screenshots folder holds the
      input_required task, the confirmation client limit, the
      working task, and the enterprise not-found answer.
