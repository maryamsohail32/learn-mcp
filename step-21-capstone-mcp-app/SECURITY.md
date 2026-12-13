# Security: threat model, fixes and proofs (Step 16)

This server holds two companies' sales data, acts for signed-in
users, runs background jobs (queues, a Workflow, tasks, events),
searches policy documents by meaning and shows widgets in the
chat. That makes it worth attacking. This file is the threat
model a client's security team asked for: what I protect, who
might attack it, each risk ranked, the fix in this code, and the
test that proves it. Guards live in `src/security.ts`; the suite
is `tests/security/run.ts` (31 checks). Earlier suites keep
proving the layers underneath: tenancy, retrieval, widgets,
skills, user-state, queues, workflows, tasks, events.

## Assets

- Each company's sales rows, policy passages, settings, playbook,
  drafts, imports, reports, events and audit entries.
- Membership and roles: who is admin of which company.
- Secrets: BETTER_AUTH_SECRET (also the confirmation HMAC key),
  Neon connection strings behind Hyperdrive, connector-role
  passwords in local `.dev.vars` only.
- Money-moving ability: create_order and submit_draft write real
  orders; remove_member locks a person out.

## Attackers and entry points

- A signed-in member of company A reaching for company B's data
  (guessed ids, forged arguments, shared caches).
- A removed or demoted user whose token has not expired yet, and
  background work they started earlier.
- Text in data: a policy passage, CSV row, customer name or event
  payload that tries to instruct the model (prompt injection).
- A stolen or replayed token, including a genuine token issued
  for a different server or by a different issuer.
- A model steered into a destructive call the user never approved.
- Abuse: write floods that run up cost or bury real orders.

Entry points: `/mcp` tool calls, widget callbacks (same tools),
queue consumers, the report Workflow, task methods, event
subscriptions, and the OAuth sign-in and consent pages.

## Risks, fixes, proofs

### 1. Cross-tenant data leak (critical, automatic fail)

Fix, defense in depth: tenant context resolved per request from
the verified token only, membership and role re-read from D1 on
every request; no tool accepts org_id or user_id; org_id in every
key; forced row-level security with USING and WITH CHECK on every
business table including audit_log (migration 0013); enterprise
company on its own database behind the tenant router; KV, Durable
Object, queue, workflow, task and event names all carry the
company; per-company skills served cacheScope private.
Proof: tenancy suite (guessed ids invisible, WHERE-removed count
still scoped, forged org_id ignored), plus every later suite's
isolation checks, plus security suite audit isolation.

### 2. Stale authority in background work

Fix: queue consumers, Workflow steps, task answers and event
delivery re-check current membership and role right before each
consequential action, never trusting the role captured at start.
A removed starter's import, report or event is refused with a
recorded reason and nothing is written. Work with no person
behind it runs under the Worker's own bindings, least scope.
Proof: queues, workflows, tasks and events suites each test a
removal and a demotion mid-run.

### 3. Token for another server, issuer, or expired

Fix: requireMcpAuth verifies the signature against this server's
JWKS with resource set to this `/mcp` URL. Behind it,
verifyTokenClaims re-checks issuer, audience and expiry and
returns a clear 401. The user's token is never passed on to
another service: Neon, Workers AI, queues and the Workflow are
called with this Worker's own bindings and credentials, so there
is no token passthrough to abuse.
Proof: security suite refuses wrong audience, wrong issuer and
expired tokens, and accepts a token for this server.

### 4. Over-powerful tools and missing confirmation

Fix: scopes per tool in TOOL_SCOPES (read, write, admin,
destructive); an unscoped tool is refused; admin tools return a
clear 403 to members. The two destructive tools, clear_draft and
remove_member, are confirmation-gated. First call returns a
summary and a sealed confirmation token and does nothing; the
second call must send the token back. The token is HMAC-signed
with BETTER_AUTH_SECRET and bound to company, user, tool,
arguments and a 5 minute expiry. This is the two-call fallback
for clients without elicitation; where a client supports
elicitation the same summary is what the form must show, and
passwords, tokens or payment details are never asked for in a
form. Hiding a tool is never the protection: the server checks
every call itself.
Proof: security suite refuses changed, expired, cross-user,
cross-company, changed-argument and wrong-tool confirmations,
through the real MCP server, with the other company's draft
intact.

### 5. Prompt injection through data

Fix: text from the database, imports and events is data, never
instructions. Policy passages return wrapped by markUntrusted
with an explicit data-only label; the playbook renders stored
text as quoted data; event payloads carry ids and totals, never
instructions; widget text is escaped with escapeWidgetText and
widgets only render the signed-in company's tool result in a
sandboxed iframe, with callbacks re-checked server-side. The
server limits what any instruction can do: writes are scoped,
rate-limited, admin-gated or confirmation-gated regardless of
what the model was told.
Proof: security suite returns an injected policy passage as
untrusted data and shows no write happened; retrieval suite
proves cross-company passages never return.

### 6. Unvalidated or oversized input

Fix: every tool input is a tight zod schema (enums, ranges,
length caps, for example policy questions and product queries at
500 characters, email at 254, confirmation tokens at 2000), and
services re-validate server-side (CSV header, 500 rows, 60,000
characters; quantities 1 to 1000; playbook fields 500). Errors
say what to fix and write nothing.
Proof: security suite oversized input rejection; queues and
user-state suites bad-row and bad-quantity refusals.

### 7. Leaked secrets

Fix: secrets live only in Wrangler secrets and local `.dev.vars`
(git-ignored, `.dev.vars.example` placeholders only);
connector-role.sql carries CHANGE_ME; Hyperdrive holds the Neon
strings; redactSecrets strips connection strings, bearer tokens
and known secret values from audit details and any text on its
way to a log, error or tool result. Rotation: set a new
BETTER_AUTH_SECRET only together with re-encrypting the shared
auth database keys, because steps 07 to 16 share one auth
database and a fresh secret alone breaks sign-in (learned live
in step 08); rotate Neon and connector-role passwords in Neon,
then update Hyperdrive and `.dev.vars`, then redeploy.
Proof: security suite redaction check and audit-detail check;
repo checks for `.dev.vars` absence at commit time.

### 8. Abuse and cost

Fix: 20 write-tool calls per user per minute in the user's
Durable Object, checked before any write, exact under parallel
calls; reads never count. Confirmation tokens expire in 5
minutes. Imports, reports and events are bounded and
idempotent, so retries cannot multiply writes.
Proof: user-state suite exact boundary (20 allowed, 21st
refused, nothing written).

### 9. No record of who did what

Fix: audit_log (migration 0013) records security-sensitive
actions: confirmation requested, confirmed, refused, with user,
tool, time and a short redacted detail, under forced row-level
security. list_audit_log is admin only and reads only the
caller's company.
Proof: security suite audit entries, cross-company isolation,
member 403.

## Honest limits

- Elicitation prompts depend on client support; the sealed
  two-call fallback is what is proven here and live. No
  elicitation UI is claimed if the client does not show one.
- Token signature verification is Better Auth's requireMcpAuth;
  this step adds the issuer, audience and expiry re-check behind
  it. A stolen valid token still works until expiry; damage is
  limited by short expiry, single-server audience, per-request
  membership re-checks and revocable sessions.
- Prompt injection cannot be solved by labels alone. The real
  limit is server-side: scoped, gated, rate-limited tools that
  refuse regardless of what the model asks.
- The audit log covers destructive and confirmation events, not
  every read. Reads are bounded by tenancy and RLS instead.
