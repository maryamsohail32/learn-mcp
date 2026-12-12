// Step 17: structured logs, in-isolate metrics and span timing
// for every tool call.
//
// One JSON line per tool call: event, tool, company id, user id,
// role, request id, duration, result, error type. Never tool
// arguments, never result text, never secrets or personal data:
// arguments can carry customer names, policy text and playbook
// content, and a log that copies them becomes a second database
// nobody secured. Error messages pass through redactSecrets
// (step 16) and are truncated, so a connection string or bearer
// token inside an exception cannot reach Workers Logs.
//
// Metrics are counters in this isolate's memory: calls, errors
// and total duration per tool. They reset when the isolate
// recycles, which is fine: they answer "what is this Worker
// doing right now", while Workers Logs and the Cloudflare
// dashboard metrics answer the durable questions. See
// OBSERVABILITY.md for where to look when something breaks.

import { redactSecrets } from "./security";
import type { TenantContext } from "./tenant-context";

export interface ToolCallLog {
  event: "tool_call";
  ts: string;
  tool: string;
  org_id: string;
  user_id: string;
  role: string;
  request_id: string;
  duration_ms: number;
  result: "ok" | "error" | "exception";
  error_type?: string;
  error?: string;
}

export type LogSink = (line: string) => void;

export const consoleLogSink: LogSink = (line) => console.log(line);

export function buildToolCallLog(input: {
  tool: string;
  ctx: TenantContext;
  durationMs: number;
  result: ToolCallLog["result"];
  error?: unknown;
  now?: Date;
}): ToolCallLog {
  const log: ToolCallLog = {
    event: "tool_call",
    ts: (input.now ?? new Date()).toISOString(),
    tool: input.tool,
    org_id: input.ctx.orgId,
    user_id: input.ctx.userId,
    role: input.ctx.role,
    request_id: input.ctx.requestId,
    duration_ms: Math.round(input.durationMs * 100) / 100,
    result: input.result,
  };
  if (input.error !== undefined) {
    const err = input.error;
    log.error_type = err instanceof Error ? err.name : typeof err;
    const message = err instanceof Error ? err.message : String(err);
    log.error = redactSecrets(message).slice(0, 300);
  }
  return log;
}

// ---- In-isolate metrics ----

export interface ToolMetrics {
  calls: number;
  errors: number;
  total_duration_ms: number;
  max_duration_ms: number;
}

const metrics = new Map<string, ToolMetrics>();

export function recordMetric(log: ToolCallLog): void {
  const entry =
    metrics.get(log.tool) ??
    { calls: 0, errors: 0, total_duration_ms: 0, max_duration_ms: 0 };
  entry.calls += 1;
  if (log.result !== "ok") entry.errors += 1;
  entry.total_duration_ms += log.duration_ms;
  entry.max_duration_ms = Math.max(entry.max_duration_ms, log.duration_ms);
  metrics.set(log.tool, entry);
}

export function metricsSnapshot(): Record<
  string,
  ToolMetrics & { avg_duration_ms: number; error_rate: number }
> {
  const out: Record<string, ToolMetrics & { avg_duration_ms: number; error_rate: number }> = {};
  for (const [tool, entry] of metrics) {
    out[tool] = {
      ...entry,
      avg_duration_ms:
        entry.calls === 0 ? 0 : Math.round((entry.total_duration_ms / entry.calls) * 100) / 100,
      error_rate: entry.calls === 0 ? 0 : entry.errors / entry.calls,
    };
  }
  return out;
}

export function resetMetrics(): void {
  metrics.clear();
}

// ---- Span timing ----
// A tiny span helper with the same shape a tracing backend
// wants (name, duration, ok), logged as one JSON line. Cloudflare
// traces pick up the Worker request itself; these spans name the
// part inside it (database, queue, workflow) without sending any
// payload anywhere.

export async function withSpan<T>(
  name: string,
  ctx: TenantContext,
  sink: LogSink,
  fn: () => Promise<T>
): Promise<T> {
  const started = performance.now();
  try {
    const value = await fn();
    sink(
      JSON.stringify({
        event: "span",
        ts: new Date().toISOString(),
        span: name,
        org_id: ctx.orgId,
        request_id: ctx.requestId,
        duration_ms: Math.round((performance.now() - started) * 100) / 100,
        result: "ok",
      })
    );
    return value;
  } catch (error) {
    sink(
      JSON.stringify({
        event: "span",
        ts: new Date().toISOString(),
        span: name,
        org_id: ctx.orgId,
        request_id: ctx.requestId,
        duration_ms: Math.round((performance.now() - started) * 100) / 100,
        result: "exception",
        error_type: error instanceof Error ? error.name : typeof error,
      })
    );
    throw error;
  }
}

// Wrap one tool handler so every call is timed, logged and
// counted, whatever the tool does. The handler's own result is
// returned untouched; a result flagged isError counts as an
// error, a thrown exception is logged and rethrown so the MCP
// layer still reports it the usual way. Logging itself can never
// break a tool call.
export function instrumentToolHandler<Args extends unknown[], Result>(
  tool: string,
  ctx: TenantContext,
  sink: LogSink,
  handler: (...args: Args) => Promise<Result>
): (...args: Args) => Promise<Result> {
  return async (...args: Args): Promise<Result> => {
    const started = performance.now();
    try {
      const result = await handler(...args);
      const isError =
        typeof result === "object" &&
        result !== null &&
        (result as { isError?: unknown }).isError === true;
      const log = buildToolCallLog({
        tool,
        ctx,
        durationMs: performance.now() - started,
        result: isError ? "error" : "ok",
      });
      try {
        recordMetric(log);
        sink(JSON.stringify(log));
      } catch {
        /* logging must never break the tool */
      }
      return result;
    } catch (error) {
      const log = buildToolCallLog({
        tool,
        ctx,
        durationMs: performance.now() - started,
        result: "exception",
        error,
      });
      try {
        recordMetric(log);
        sink(JSON.stringify(log));
      } catch {
        /* logging must never break the tool */
      }
      throw error;
    }
  };
}
