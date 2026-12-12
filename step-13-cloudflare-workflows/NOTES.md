# Step 13: Durable Jobs with Cloudflare Workflows

Live MCP URL: https://learn-mcp-step-13.maryamsohail.workers.dev/mcp

## What this step does

Some jobs take minutes, run in several stages, wait for a person,
or must survive a crash. A year-end sales report is exactly that:
it reads a year of orders, computes the summaries, and then waits
for a manager's approval before it is published. A tool call that
tried to do all of that inside one request could be cut off, and
anything kept in the Worker's memory would be lost, because a
different copy of the Worker may answer the next call. Step 13
hands that job to Cloudflare Workflows: the Workflow is defined
and bound inside the same Worker that serves `/mcp`, and runs the
job as named durable steps. Each finished step's result is saved,
a failed step is retried, and the job picks up where it left off
after a crash or a redeploy instead of starting again.

Three new tools, twenty-six in total:

- `start_sales_report` takes an optional year (the current year
  if left out), records the run in Neon (migration 0010), starts
  the `generate-sales-report` Workflow with the tenant envelope as
  its params, and returns a run id straight away.
- `get_report_status` shows the run's status, its current step,
  any error or refusal reason, and the saved summary (totals by
  month, product and customer) once it is built, for the signed-in
  company's runs only.
- `approve_report` is admin only. It sends the approval event the
  Workflow is waiting for, and the final publish step then
  re-checks both people before publishing (below).

The Workflow's named steps are: verify starter membership, read
orders page 1, 2, and so on (a year of order lines in keyset
pages of 200, through the tenant router, so row-level security
applies exactly as it does to a tool call), compute totals, save
report, wait for approval (`step.waitForEvent`, 7 day timeout),
and publish report. Each step retries up to 3 times with
exponential backoff. While the instance waits for approval it
uses no CPU. Everything else carries over from step 12: the same
accounts, companies, D1 auth database, two Neon databases,
widgets, skills, draft orders, bulk imports and the
20-per-minute write rate limit. `start_sales_report` and
`approve_report` each count as one write call toward that limit;
`get_report_status` is a read and never counts.

## The run carries the company, and authority is re-checked

The Workflow params carry the step 07 tenant envelope,
`{ orgId, userId, requestId }`, built from the verified tenant
context, never from tool input; no tool accepts an org_id or a
user_id. The report row is named by `(org_id, report_id)`, and
every step's queries run through the tenant router for the
envelope's company. Another company's run id given to
`get_report_status` or `approve_report` gets the identical
not-found answer as a made-up one, and the status tool checks the
company in Neon before it ever asks Cloudflare about the
instance, so another company's run is never even probed.

Durable work can run long after the request that started it, and
people's rights can change while it waits. So authority is
re-checked at run time, twice. The first step re-reads the
starter's membership in D1: if they are no longer a member, the
run ends refused before reading any sales. The publish step
re-reads both people right before publishing: the approver named
in the approval event must still be an admin of the company, and
the starter must still be a member. If either has lost the right
since the approval was sent, the run ends refused with a clear
reason and the report is not published; the summary stays saved
but unpublished. The approval event carries the approver's user
id from the verified context of `approve_report`, never from a
tool argument, so a model cannot approve as somebody else. A
member calling `approve_report` gets a plain 403 refusal and no
event is sent. If no admin approves within 7 days, the wait times
out and the run ends refused with that reason recorded, instead
of waiting forever.

## Retries, so every step is idempotent

A step that fails is retried, so each step must give the same
result if it runs twice:

- The read pages are keyset pages over a fixed year, ordered by
  order date, order id and product id, so a retried page returns
  the same rows and an order inserted mid-run cannot shift the
  pages.
- Compute totals is a pure step over the saved page results, and
  money is summed in whole cents so the totals never drift.
- Save report updates the one report row for
  `(org_id, report_id)` and refuses to overwrite a row that
  already reached a terminal state, so a retried save cannot
  create a second report or resurrect a finished one.
- Publish report first checks whether the row is already
  published and then changes nothing, so a retry after a
  successful publish cannot unpublish or double-publish, and does
  not re-judge people after the fact.
- Status and current-step updates never overwrite a published,
  refused or failed row.

A step that keeps failing after its retries ends the Workflow
instance errored, and the run first records the failure on the
report row, so `get_report_status` shows the error instead of a
run that looks stuck forever.

## Workflow, Queue or Durable Object

A Workflow is one job with ordered steps, waits and a status to
check: this report. A Queue (step 12) is many independent pieces
of work: 500 order rows that do not depend on each other. A
Durable Object (step 11) is small per-user state that must always
be consistent: a draft order and a rate-limit counter. The report
is the first shape, so it is a Workflow; the run id and
`get_report_status` are how the model checks on it with plain
tools, which works in Claude and ChatGPT today.

## Reusing the same databases, honestly

The step README suggests a new Neon branch per step. Like steps
08 to 12, this step reuses the same shared and enterprise Neon
databases instead, and the reason is the same: migration 0010 is
additive only (one new table, `reports`, with forced row-level
security and grants to the connector role). Earlier step servers
never read it, so they keep working on these databases while
step 13 is graded beside them. A branch would need new Hyperdrive
configs, a new connector role and seeding checks on two
databases: real time and real risk, for protection an additive
migration does not need. The same argument covers the shared D1
auth database, which is also why `BETTER_AUTH_SECRET` must be the
same value as steps 07 to 12: its stored private key is encrypted
with that secret, and a fresh one breaks sign-in, which I learned
live in step 08. The Workflow runs inside this same Worker with
the same env, so that one secret value covers it too.

No new Cloudflare resource has to be created by hand before
deploy, unlike the step 12 queues: the `workflows` section of
wrangler.jsonc (name `generate-sales-report`, binding
`GENERATE_SALES_REPORT`, class `GenerateSalesReportWorkflow`)
creates the Workflow with the Worker. The class lives in
src/report-workflow.ts and is exported from src/worker.ts, the
Worker entry point, because it imports `cloudflare:workers`,
which only exists inside the Workers runtime; keeping that import
out of src/index.ts lets the local suites import the MCP server
in plain Node, exactly as in steps 07 to 12. The report logic
itself is in src/reports.ts, written against a small step-runner
shape that the Workflow class adapts to the real `step.do` and
`step.waitForEvent`.

## What was tested locally, and what was not

Local suites, all passing before deploy:

- Cross-tenant suite 53/53, retrieval 17/17, widgets 9/9,
  skills 23/23, user-state 46/46, queues 20/20: the step 07 to 12
  behaviour is unchanged, now with 26 tools, and migrate-all
  applies 0010 on both fresh databases. The only changed
  assertions are the tool count (23 to 26, three report tools
  added) and the fresh-database migration list (0010 added).
- New workflows suite 28/28 against a real embedded PostgreSQL
  cluster with the shipped migrations and connector role: report
  computation on known lines (totals and month, product and
  customer buckets), a future year refused, start returns a run
  id and creates the instance with the tenant envelope, the run
  builds the seeded 2026 report (50 orders, total revenue
  635090, all three bucket sets agreeing) and waits for approval,
  a member approving gets 403 with no event sent, company C
  asking for company A's run gets the identical not-found answer
  and its admin cannot approve it, admin approval publishes with
  the durable steps recorded by name in order, approving again
  changes nothing, re-running the whole job and re-running the
  save step each create no duplicate report, an approver demoted
  between approval and publish is refused and not published, a
  starter removed between approval and publish is refused, a
  starter removed before the Workflow runs is refused before
  reading sales, an approval timeout ends refused with the reason
  and the summary kept, a forged envelope naming another company
  is refused with nothing written there, a publish step failure
  ends the instance errored with the row failed and the error
  recorded, and all three tools work through the real MCP server
  with the right annotations and no org_id or user_id inputs.
- Typecheck clean (`npm run typecheck`, which also regenerates
  worker-configuration.d.ts with the GENERATE_SALES_REPORT
  Workflow binding), and a wrangler deploy dry run bundles the
  Worker and lists `env.GENERATE_SALES_REPORT` as a Workflow. A
  dry run is not a deploy; it proves the bundle and the binding
  shape, nothing live.

Honest limits of the local proof: the Cloudflare Workflow runtime
itself is faked locally. An in-memory binding stands in for
create, get, sendEvent and status (including buffering an event
sent before the wait, as Cloudflare does), and a fake step runner
records the step names, runs the save step twice to simulate a
retry, holds the publish step at a gate so demotion and removal
land between approval and publish, and makes the approval wait
time out. The membership store is a mutable in-memory map behind
the shipped interface so those changes are one line; the tenancy
suite proves the real D1-backed store. So the local suite proves
the shipped logic, the SQL, the isolation and the authority
re-checks, but only the deployed Worker proves Cloudflare stores
step results durably, retries a failed step after a crash, keeps
a waiting instance alive, and wakes it when `approve_report`
sends the event. The live checklist below records what actually
happened there.

## Live results (12 Dec 2026, my own PC and accounts)

- [x] Migration 0010_reports applied to both Neon databases
      with npm run db:migrate:all.
- [x] npm test on my own PC: tenancy 53/53, retrieval 17/17,
      widgets 9/9, skills 23/23, user-state 46/46, queues
      20/20, workflows 28/28, all passed. Typecheck clean,
      GENERATE_SALES_REPORT Workflow binding in the types.
- [x] Deployed learn-mcp-step-13 with the same BETTER_AUTH_SECRET
      value as steps 07 to 12. The deploy registered the
      workflow trigger generate-sales-report. One honest deploy
      note: wrangler reported the trigger update as partial
      because the order-imports queue already has a consumer,
      the step 12 Worker, and a queue has only one consumer.
      Step 13 does not need the queue consumer; its Workflow
      registered and ran, as the live runs below show.
- [x] Claude, shared company: start_sales_report for 2026
      answered straight away with run id rep-ae6c262df717. The
      status then showed waiting_approval with the summary
      built: 59 orders, 143 lines, total revenue 653,890 PKR,
      top product Wheat Flour 10kg at 151,800 PKR, top customer
      Korangi Supplies at 125,810 PKR. After my admin approval
      the status showed published, current step published,
      workflow instance complete, summary unchanged.
- [x] Claude, enterprise account: checking the shared
      company's run rep-ae6c262df717 returned the same not-found
      answer as a mistyped or never-existing run id, so the run
      does not leak across companies.
- [x] ChatGPT, shared company: the first attempt failed
      because the step-13 server was not enabled in ChatGPT yet;
      nothing was started. After enabling it, the report
      started as run rep-2d26012929be and reached
      waiting_approval with the same totals: 59 orders, 143
      lines, 849 units, 653,890 PKR, monthly, product and
      customer breakdowns shown. One approval attempt used a
      mistyped run id and was refused as not found, nothing
      approved; approving the correct id published the report,
      workflow status complete, finished, no error.
- [ ] Workflow instance seen in the Cloudflare dashboard: not
      checked live; the deploy output and the two published
      runs are the recorded proof.
- [x] Screenshots saved: claude.png (approval and published
      status) and chatgpt.png (published report) in the step
      folder; the screenshots folder holds the waiting-approval
      status with summary in both clients, the enterprise
      not-found answer, and the ChatGPT report breakdown.
