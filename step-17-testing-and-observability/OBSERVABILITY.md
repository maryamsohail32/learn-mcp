# Observability: where to look when something breaks

## The one log line per tool call

Every tool call writes one structured JSON line to Workers Logs
(src/observability.ts, wired into every registration in
src/index.ts, so no tool can forget):

```json
{"event":"tool_call","ts":"2026-12-13T10:00:00.000Z","tool":"list_orders","org_id":"...","user_id":"...","role":"admin","request_id":"...","duration_ms":42.1,"result":"ok"}
```

Fields: tool, company id, user id, role, request id, duration,
result (`ok`, `error` for a refused call, `exception` for a
thrown one), and for exceptions the error type plus a redacted,
truncated message. Never tool arguments, never result text,
never secrets or personal data. Arguments carry customer names
and policy text; a log that copies them becomes a second,
unsecured database.

Span lines (`event:"span"`) name the part inside a request
(database, queue, workflow) with the same company and request
id, so one request can be followed without any payload.

## Where to look, by symptom

- A client says a tool failed: Cloudflare dashboard, Workers and
  Pages, learn-mcp-step-17, Logs. Filter `event = tool_call` and
  the tool name; `result` and `error` say what happened, and
  `request_id` ties the line to the trace.
- One company affected, others fine: filter by `org_id`. If the
  lines show `error` with 403 wording, it is membership or role,
  re-checked per request since step 07. If `exception` with a
  database error, check that company's Neon database (shared
  versus enterprise, step 07 router).
- Everything slow: dashboard Metrics for request duration and
  CPU, then Logs sorted by `duration_ms` to find the tool.
  Hyperdrive metrics show query latency and confirm caching is
  still off (it must stay off: step 06).
- Imports or events stuck: Queues in the dashboard,
  order-imports (consumer on the step 12 Worker) and
  sales-events (consumer here), plus their dead-letter queues.
  A message in a DLQ means retries ran out; the import or event
  row in Neon carries the reason.
- A report never publishes: Workflows in the dashboard,
  generate-sales-report-17, instance status; the report row
  says waiting, refused or failed with the reason (steps 13, 14).
- Who did this: the audit log (step 16, list_audit_log, admin
  only) answers who asked, confirmed or was refused for
  security-sensitive actions. Tool-call logs answer what ran,
  when, for which company, and how it ended.

## Metrics in the isolate

src/observability.ts also counts calls, errors and durations
per tool in memory. They reset when the isolate recycles, so
they answer "right now", while Workers Logs and dashboard
metrics are the durable record.

## What is deliberately not logged

Arguments, result text, tokens, connection strings, customer
names, policy or playbook content. Error messages pass through
the step 16 redaction and a 300 character cap before logging.
