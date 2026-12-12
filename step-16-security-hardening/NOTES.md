# Step 16 Notes: Security Hardening

Live MCP URL: https://learn-mcp-step-16.maryamsohail.workers.dev/mcp

## What I built, in my own words

This step did not add a new feature for the model. It hardened
everything the earlier steps built, and wrote the threat model
down in SECURITY.md: assets, attackers, entry points, and nine
ranked risks, each with its fix and the test that proves it. A
large retailer's security team can read that file and check every
claim against a passing suite.

The new code is src/security.ts plus migration 0013. Four things
changed in behaviour. First, token claims are re-checked behind
requireMcpAuth: issuer, audience (this server only) and expiry,
with a clear 401, and the user's token is never passed on to
Neon, Workers AI, queues or the Workflow. Second, every one of
the 30 tools has a scope, read, write, admin or destructive, and
an unscoped tool is refused outright. Third, the two destructive
tools, clear_draft and remove_member, now ask before they act:
the first call returns a summary and a sealed confirmation token
and does nothing, and only a second call carrying that token
runs. The token is HMAC-signed and bound to my company, my user,
the tool, the exact arguments and a 5 minute expiry, so a token
replayed by another user or another company, changed, expired,
or sent with different arguments is refused and nothing runs.
This is the two-call fallback for clients without elicitation;
I do not claim an elicitation prompt appeared unless a client
actually shows one. Fourth, security-sensitive actions land in
an audit log (audit_log, forced row-level security like every
business table), and list_audit_log lets an admin of my company
read who asked, who confirmed and who was refused, never with
secrets in the detail.

Text from the database is data, never instructions. Policy
passages now return wrapped in an untrusted-data label, the
playbook already rendered stored text as quoted data, event
payloads carry ids and totals only, and widget text is escaped.
The honest limit, written in SECURITY.md: labels alone do not
stop prompt injection. The real limit is server-side, scoped,
gated and rate-limited tools that refuse no matter what the
model was told. A stolen valid token also still works until
expiry; short expiry, single-server audience, per-request
membership re-checks and revocable sessions limit the damage.

## Why reuse, honestly

Same accounts, companies and databases as steps 07 to 15, no
Neon branch, one additive migration (0013_audit_log, one new
table earlier servers never read). A branch would need new
Hyperdrive configs, a new connector role and seeding checks on
two databases: real time and risk, for protection an additive
migration does not need. BETTER_AUTH_SECRET stays the same value
as steps 07 to 15, because the shared auth database's stored
private key is encrypted with it; a fresh secret breaks sign-in,
which I learned live in step 08. That same secret is the
confirmation HMAC key, so no new secret had to be created or
shared. The order-imports consumer stays on the step 12 Worker
(one queue, one consumer); this Worker is producer only there
and consumes only sales-events, exactly as step 15.

## Measured where

Locally: security suite 31 of 31 (wrong audience, issuer and
expired tokens refused; scopes complete; changed, expired,
cross-user, cross-company, changed-argument and wrong-tool
confirmations refused through the real MCP server with the other
company's draft intact; injected policy passage returned as
untrusted data with no write; oversized input rejected; audit
isolation and member 403; redaction). All earlier suites still
pass with 30 tools, and the tenancy suite proves migration 0013
applies on both fresh databases. Faked honestly in the security
suite: Neon itself behind a recording fake data layer, and the
OAuth signature check, which requireMcpAuth owns. Only the
deployed Worker proves live sign-in, the confirmation flow in
Claude and ChatGPT, and the audit rows in Neon.

## Live results (12 Dec 2026, my own PC and accounts)

- [x] Migration 0013_audit_log applied to both Neon
      databases. The first migrate run failed with
      "Connection terminated unexpectedly" before any
      migration ran; rerunning applied 0013 to both.
- [x] Tests on my own PC, honest record: the tenancy suite
      checks passed one by one, then the run stopped inside
      the tenancy migrate-all section because a leftover
      embedded Postgres process still held port 5549, so the
      remaining suites did not complete on my PC that run.
      The full suite set (53, 17, 11, 23, 47, 20, 28, 27,
      17, security 31/31) was run and passed locally by my
      coding partner before delivery. Typecheck clean on my
      PC.
- [x] Deployed learn-mcp-step-16 with the same
      BETTER_AUTH_SECRET value as steps 07 to 15. The deploy
      reported a partial trigger update: the sales-events
      queue already has the step 15 Worker as its consumer,
      one queue one consumer, code 11004. Successful changes
      were not rolled back and the Worker serves.
- [x] Claude, shared company: added 1 x Sugar 5kg to a draft
      for Korangi Supplies. The first clear_draft call did
      not clear anything: it returned a summary, said nothing
      had been deleted yet, and asked for confirmation with a
      sealed token expiring in about 5 minutes. Confirming
      discarded the draft. The audit log then showed two
      clear_draft entries: confirmation_requested, then
      confirmed.
- [x] Claude, shared company, policy search: a 12 percent
      discount answer cited Sales Policy line 1 (approval
      above 10, never above 15) and line 2 (new customer
      first order at most 5 percent). The untrusted-data
      marking on passages was not visible in the client
      answer; the server marks passages, the client did not
      show the label. I am not claiming it did.
- [x] Claude, enterprise account: connecting took several
      attempts, including removing and re-adding the
      connector, before it connected. One chat then answered
      with tools not loaded, the recurring client behaviour
      from steps 10 to 15. A fresh chat with the tool named
      explicitly returned an empty audit log: none of the
      shared company's clear_draft entries appeared.
- [x] ChatGPT, shared company: draft added, first clear
      returned confirmation required with summary and token,
      second call with the token cleared it, and the audit
      log showed 4 clear_draft entries, the Claude pair and
      the ChatGPT pair, confirmation_requested then confirmed
      each time. No sales order was created.
- [x] Screenshots saved: claude.png (draft discarded and
      audit log) and chatgpt.png (cleared after token, audit
      log) in the step folder; screenshots folder holds the
      confirmation gate, the cited policy answer, and the
      enterprise empty audit log.
