# Release checklist: staging, production, rollback

Production URL: https://learn-mcp-step-20.maryamsohail.workers.dev/mcp
Staging URL: https://learn-mcp-step-20-staging.maryamsohail.workers.dev/mcp

## Environments, honestly

Production is the top-level Worker learn-mcp-step-20. Staging is
learn-mcp-step-20-staging, the same code deployed with
`npm run deploy:staging`. Both reuse the shared auth D1, the two
Hyperdrive configs, the settings KV and the queues. That is a
deliberate trade-off, not an oversight: the shared auth database
holds a private key encrypted with the one BETTER_AUTH_SECRET
used since step 07, and fully separate staging databases would
need new Hyperdrive configs, connector roles and seeding checks
for no tenant-isolation gain. Tenant isolation is proven by the
cross-tenant suite, which gates every release in CI. Staging
proves this exact code and config deploy, sign in and answer
before production changes. There is no custom domain: no paid
domain was bought, workers.dev is the production URL.

Secrets: BETTER_AUTH_SECRET is set per Worker with
`npx wrangler secret put BETTER_AUTH_SECRET` (add `--env staging`
for staging), always the SAME value, never committed, never in
chat. A fresh value breaks sign-in (step 08 lesson).

## Before any production deploy

1. `npm test` all suites green, including tenancy 53/53.
2. `npm run evals` green (free, deterministic, no paid API).
3. `npm run typecheck` clean.
4. Deploy staging: `npm run deploy:staging`, sign in, run the
   smoke prompts in CROSS_CLIENT_TEST_PLAN.md against staging.
5. Check Workers Logs for staging: tool_call lines, no errors.
6. Only then deploy production: `npm run deploy`.

## Rollback (practice it once)

1. `npm run versions` lists deployed versions with ids and times.
2. `npx wrangler rollback` returns production to the previous
   version. It asks for confirmation; read the version it names.
3. Re-run the smoke prompt and check the sign-in page loads.
4. Roll forward again with `npm run deploy` when fixed.
Rollback changes code only. Additive migrations stay, which is
why every migration since step 08 only adds tables or columns:
old code keeps working on the new schema.

## After release, watch

- Workers Logs: filter event = tool_call, watch result = error.
- Metrics: requests, errors, CPU time for the first hour.
- One real order prompt in Claude and one in ChatGPT.
