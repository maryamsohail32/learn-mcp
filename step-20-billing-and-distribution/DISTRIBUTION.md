# Distribution: directory submission materials (step 20)

Prepared, not submitted. Listing in Claude's Connectors Directory
or ChatGPT's plugin directory is a separate decision after the
bootcamp deadline; this file holds everything a reviewer needs so
the submission is a form-filling exercise, not a scramble.

## The server

- Name: Stockroom Sales Assistant
- Live MCP URL: https://learn-mcp-step-20.maryamsohail.workers.dev/mcp
- Staging URL: https://learn-mcp-step-20-staging.maryamsohail.workers.dev/mcp
- Sign-in: https://learn-mcp-step-20.maryamsohail.workers.dev/sign-in
- Auth: OAuth (Better Auth), per-company tenant isolation, admin
  gates on billing and member management
- Plans: Free 1,000 tool calls a month, Pro 10,000, Team 50,000.
  Payment on Stripe Checkout (test mode in this bootcamp build),
  outside the chat. No card detail ever passes through the chat,
  a tool or a widget.

## Claude Connectors Directory checklist

- [x] Remote MCP server over Streamable HTTP at a stable URL
- [x] OAuth sign-in with per-user, per-company isolation
- [x] Tool descriptions state scope, limits and admin gates
- [x] Widgets render through MCP Apps with full text fallback
- [x] Privacy policy draft below
- [x] Terms draft below
- [ ] Test account for reviewers: create a fresh company with
      sample data only, admin role, no real customer data, and
      share its sign-in through the submission form, never in
      this repo
- [ ] Screenshots: orders table widget, sales dashboard, plan
      and usage widget, cited policy answer with abstention,
      monthly review with playbook scorecard
- [ ] Support email and website URL on a real domain (workers.dev
      is the honest bootcamp URL; a custom domain is a pre-launch
      purchase, not bought yet)

## ChatGPT plugin directory checklist

- [x] Custom MCP server connects with OAuth in ChatGPT
- [x] Same tools and widgets work in both clients (cross-client
      test plan from step 18)
- [x] Privacy policy and terms drafts below
- [ ] Test account and screenshots as above
- [ ] Submission through OpenAI's plugin submission guide

## Privacy policy draft

Stockroom Sales Assistant stores the sales data each company puts
into it (customers, products, orders, policies, settings) in that
company's own tenant space, isolated by row-level security and,
for enterprise companies, a dedicated database. Tool calls are
logged as structured lines naming the tool, company, user, role
and duration, never arguments or result text. Billing plan and
monthly usage counts are stored per company. Payment is handled
by Stripe on Stripe's pages; this server never sees card details.
Data is never sold and never shared across companies. A company
admin can ask for export or deletion of the company's data.

## Terms draft

The service is provided as-is for sales assistance. Plan limits
apply per company per month and are enforced on the server.
Upgrades take effect when Stripe confirms payment by webhook.
Cancelling a subscription returns the company to the free plan at
the end of the paid period. Test-mode checkouts in the bootcamp
build move no real money.

## What is still missing before a real submission

1. A custom domain and support email.
2. A reviewer test account with sample data only.
3. Final screenshots at directory sizes from the live server.
4. Stripe live mode, tax and payout setup, deliberately out of
   scope here: test mode only, no real charges.
5. The actual directory submissions, which wait for a deliberate
   launch decision.
