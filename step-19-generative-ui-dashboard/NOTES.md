# Step 20 notes: Billing and distribution

Live MCP URL: https://learn-mcp-step-20.maryamsohail.workers.dev/mcp
Staging URL: https://learn-mcp-step-20-staging.maryamsohail.workers.dev/mcp

## What I built

Plans and payment on top of the step 19 server. Three plans in
Neon (migration 0014): Free 1,000 tool calls a month, Pro 10,000,
Team 50,000. Every tool call is checked on the server against the
company's plan, with usage counted per company in a Durable
Object named org:<orgId>, one call at a time inside the object so
concurrent calls cannot slip past the limit together. Billing
tools themselves are exempt, so a company at its limit can always
see its plan and upgrade.

get_my_plan shows plan, status and this month's usage with a
PlanUsage widget and no checkout inside it. start_upgrade is
admin only and returns a Stripe Checkout link that opens on
Stripe's own page outside the chat. The plan changes only when
Stripe's webhook confirms: the webhook verifies the signature,
finds the company from the checkout session record stored when
the admin started checkout (never from metadata), processes each
event once, and ignores an event older than the last applied one.
Cancellation returns the company to free and queued work re-checks
the plan before finishing.

DISTRIBUTION.md holds the Claude and ChatGPT directory checklists,
privacy policy and terms drafts, the reviewer test account plan
and the screenshot list. Prepared, not submitted.

## Decisions and honest limits

- Stripe test mode only. The Worker refuses any secret key that
  does not start with sk_test_, so a live key pasted by mistake
  can never charge anyone. No real payment, no paid subscription.
  If Stripe test keys are not configured, start_upgrade says so
  plainly and takes no payment; the billing suite proves the
  checkout, webhook, dedupe, ordering and concurrency logic with
  Stripe faked at the fetch boundary.
- A free Stripe account in test mode is the one new signup this
  step can use. It is optional for the live demo: get_my_plan and
  the limit logic work without it, and the upgrade link appears
  once test keys and price ids are set as secrets.
- Same accounts, companies and databases as steps 07 to 19, one
  additive migration (0014) plus a D1 checkout-record table. No
  Neon branch, same reason as before. BETTER_AUTH_SECRET stays
  the same value; a fresh secret breaks sign-in (step 08 lesson).
- Checkout session records live in the auth D1 control plane
  because the webhook arrives with no tenant context; the plan
  itself lives in Neon under forced RLS.
- Directory submission is prepared, not sent. Custom domain,
  reviewer test account and final screenshots are listed in
  DISTRIBUTION.md as still missing.

## Live results (13 Dec 2026)

- [x] On my own PC: billing suite 16/16 passed, run twice with
      the same result. The other suites were rerun suite by
      suite on my PC at step 18 and passed; the full step 20
      suite set was not rerun as one chain on my PC. Typecheck
      clean on my PC, COMPANY_USAGE Durable Object in the types.
- [x] npm run evals on my PC: retrieval 10/10 with 2/2
      abstentions, tool-selection 33/33, dashboard intents
      20/20 passed. Free deterministic evals, no paid API.
- [x] Migration 0014_billing applied to both Neon databases,
      11 statements each, earlier migrations skipped. D1 billing
      tables created with 2 queries on learn-mcp-step-07-auth.
- [x] Deployed learn-mcp-step-20 with the same
      BETTER_AUTH_SECRET value as steps 07 to 19. The first
      deploy hung at upload and was retried; the upload took
      about six minutes. The deploy reported the known partial
      trigger error: the sales-events queue already has the
      step 15 Worker as its consumer. Successful changes were
      not rolled back and the Worker served. The workflow name
      generate-sales-report-19 was reassigned to this Worker.
- [x] Claude, shared company: get_my_plan showed Free plan,
      status active, December 2026, 0 of 1,000 tool calls, with
      the PlanUsage widget rendered.
- [x] Claude, shared company: start_upgrade as admin honestly
      reported that Stripe test checkout is not configured on
      the server (test secret key and price id missing). No
      payment was taken and the plan stayed Free. No Stripe
      account was created for this step; the checkout, webhook,
      dedupe, ordering and concurrency logic is proven by the
      billing suite with Stripe faked at the fetch boundary.
- [x] Enterprise: get_my_plan showed its own Free plan and
      0 of 1,000 usage, never the shared company's.
- [x] ChatGPT, shared company: get_my_plan showed Free plan
      active with 0 of 1,000 calls and the widget rendered;
      start_upgrade honestly reported checkout unavailable
      because Stripe test checkout is not configured, no
      payment taken, plan unchanged.
- [x] Screenshots saved: claude.png and chatgpt.png in the step
      folder, more proof in the screenshots folder.

## Update, 13 Dec 2026

Bulk-imported orders now emit order.created. The import
consumer emits per done row with a deterministic event id
(evt-import-<importId>-<rowNumber>), so redelivery dedupes.
Queues suite 22/22 and events suite 17/17 on my PC. Live:
import imp-fd3420c4 wrote ORD-2026-071 and its order.created
event was delivered and listed in list_recent_events.
