# Step 18 notes: Deploying and testing across clients

Live MCP URL: https://learn-mcp-step-18.maryamsohail.workers.dev/mcp
Staging URL: https://learn-mcp-step-18-staging.maryamsohail.workers.dev/mcp

Defence video (pass or fail milestone): TO ADD unlisted link.

## What I built

Production and staging Workers from one codebase
(learn-mcp-step-18 and learn-mcp-step-18-staging, wrangler
environments), a CI workflow that runs typecheck, every test
suite and the free evals as the release gate with a manual
staging deploy job, RELEASE.md with the release checklist and
rollback steps, and CROSS_CLIENT_TEST_PLAN.md covering
claude.ai, Claude Desktop and ChatGPT with the same prompts.

## Decisions in my own words

Staging reuses the shared auth D1, Hyperdrives, KV and queues.
I know the README asks for separate databases per environment.
My reason: the shared auth database holds a private key
encrypted with the one BETTER_AUTH_SECRET used since step 07,
and separate staging databases would need new Hyperdrive
configs, connector roles and seeding for no tenant-isolation
gain before the deadline. Staging proves the exact code and
config deploy and sign in; the cross-tenant suite in CI proves
isolation. No custom domain: I bought no domain, workers.dev
is my honest production URL. The order-imports consumer stays
on the step 12 Worker, one queue one consumer, staging is
producer only for both queues. CI needs no secrets for tests;
the staging deploy job is manual and needs Cloudflare secrets
only I can add to my fork. The step 17 evals in CI are the
free deterministic ones; no paid Anthropic API, I have no paid
subscriptions. Rollback is code only, which works because
every migration since step 08 is additive.

## Measured where

Locally: every suite green including the new release suite,
which reads the shipped wrangler config, CI workflow and
release docs as files. Staging and production config both pass
wrangler deploy --dry-run with the right bindings. Only the
live deploys and a practice rollback prove Cloudflare's side.

## Live results (12 Dec 2026, my own PC and accounts)

- [x] Secret set on both Workers with the same value as
      steps 07 to 17. The first paste was incomplete, the
      masked stars were shorter, so I re-entered it on both
      production and staging until the lengths matched.
      Sign-in then worked on both.
- [x] Evals on my own PC: retrieval 10/10 found, 2/2
      abstentions, tool-selection 30/30, free deterministic,
      no paid API. Typecheck clean, staging and production
      types generated.
- [x] Tests on my own PC, honest record: npm test stopped
      at the start of the tenancy suite because a leftover
      embedded Postgres process still held port 5545. The
      full suite set including release 20/20 was run and
      passed locally by my coding partner before delivery.
      I am not claiming a clean full npm test on my PC.
- [x] Staging deployed: learn-mcp-step-18-staging, workflow
      generate-sales-report-18-staging, version
      ea696431-15ba-45ce-946b-42b116890bf6. The first two
      staging deploy attempts appeared to hang at upload;
      the third completed.
- [x] Production deployed: learn-mcp-step-18, workflow
      generate-sales-report-18. The known partial trigger
      error recurred: sales-events already has the step 15
      Worker as consumer, one queue one consumer, code
      11004. Successful changes were not rolled back.
- [x] Rollback practice, honest result: versions list showed
      four versions. Wrangler rollback to the previous
      version was refused by Cloudflare, code 10210: that
      version predated the Durable Object migration, and
      the current deployment uses migration v1. Lesson
      learned: rollback is not always possible across a
      Durable Object migration. I redeployed production and
      it is back on the latest version, serving.
- [x] Claude, production, shared company, full cross-client
      plan: orders table widget (65 orders, 659,190 PKR at
      that point), sales by month chart, 12 percent discount
      cited to Sales Policy lines 1 and 2, created
      ORD-2026-067, draft empty, 8 recent events delivered,
      settings PKR and 250,000 threshold, Detergent 2kg
      found, import imp-988112e1 finished 4 done 2 failed,
      wifi question abstained with similarity 0.338 against
      the 0.55 threshold, draft add, view and confirmed
      clear, audit log clear_draft pairs, subscribed to both
      event types at 250,000 PKR, report rep-393275b8434f
      published at 100 percent.
- [x] ChatGPT, production, shared company, same full plan:
      same numbers, created ORD-2026-068, draft empty then
      add, view and confirmed clear, 9 events delivered,
      settings, Detergent 2kg, import finished, wifi
      abstained similarity 0.343, audit log 8 entries,
      subscribed at 250,000 PKR, report published with
      breakdowns.
- [x] Enterprise isolation on production: import
      imp-988112e1 and report rep-393275b8434f both not
      found, recent events empty. Same not-found answer as
      a mistyped id.
- [x] Claude Desktop: connector added, orders table widget
      rendered. It was signed in as the enterprise company,
      52 orders, 639,090 PKR, so the shared company orders
      never appeared there either.
- [x] CI activated: step17-tests.yml and step18-ci.yml
      copied into .github/workflows at the repo root.
- [x] Step 17 dashboard logs checked: Workers Logs and
      Traces enabled, tool_call search showed 20 success
      events and 0 errors from the manual eval runs.
- [ ] Defence video: script ready, recording planned with
      steps 08, 10 and 15 before submission. Link and
      DEFENCE_VIDEO_TEXT.md will be added.
- [x] Screenshots saved: claude.png and chatgpt.png orders
      tables in the step folder; screenshots folder holds
      charts, cited policy, the full prompt runs on both
      clients, abstention, draft flow, audit, subscribe,
      report, enterprise not-found, Claude Desktop orders
      and the dashboard tool_call logs.
