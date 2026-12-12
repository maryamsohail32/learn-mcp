// Step 17 observability suite: structured tool-call logs,
// redaction, in-isolate metrics, spans, and the eval dataset.
//
// Real here: the shipped src/observability.ts and the real MCP
// server (buildServer) over in-memory transport with a capturing
// log sink, so the log lines asserted below are the lines
// Workers Logs receives in production. Faked honestly: the data
// layer (draft tools run on the in-memory UserState registry,
// as in earlier suites) and Cloudflare's log storage and traces
// themselves, which only a deploy can prove. The eval check runs
// the free deterministic dataset validation; no paid model API
// is called anywhere in this step.

import { readFileSync } from "node:fs";
import { Client as McpClient, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildServer, type ServerDeps } from "../../src/index";
import type { TenantContext } from "../../src/tenant-context";
import { memoryUserStateRegistry } from "../../src/user-state";
import { TOOL_SCOPES } from "../../src/security";
import {
  buildToolCallLog,
  instrumentToolHandler,
  metricsSnapshot,
  resetMetrics,
  withSpan,
} from "../../src/observability";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

function ctxFor(orgId: string, userId: string): TenantContext {
  return {
    orgId, orgName: orgId, userId, userName: userId,
    userEmail: `${userId}@example.com`, role: "admin", tier: "shared",
    bindingName: "HYPERDRIVE", requestId: `req-${orgId}`,
  };
}

async function unitChecks(): Promise<void> {
  console.log("\n-- Structured log shape and redaction --");
  const ctx = ctxFor("org-a", "u-maryam");
  const log = buildToolCallLog({ tool: "list_orders", ctx, durationMs: 12.345, result: "ok" });
  check("log carries tool, company, user, role, request and duration",
    log.event === "tool_call" && log.tool === "list_orders" &&
    log.org_id === "org-a" && log.user_id === "u-maryam" &&
    log.request_id === "req-org-a" && log.duration_ms === 12.35);
  check("log has no arguments or result fields",
    !("arguments" in log) && !("result_text" in log) && !("args" in log));
  const errLog = buildToolCallLog({
    tool: "create_order", ctx, durationMs: 1, result: "exception",
    error: new Error("connect postgresql://user:hunter2@host/db failed, Bearer abc.def-123"),
  });
  check("error text is redacted before it can reach the logs",
    !(errLog.error ?? "").includes("hunter2") &&
    !(errLog.error ?? "").includes("abc.def-123") &&
    errLog.error_type === "Error", errLog.error);
  const longLog = buildToolCallLog({
    tool: "x", ctx, durationMs: 1, result: "exception",
    error: new Error("y".repeat(1000)),
  });
  check("error text is truncated to 300 characters", (longLog.error ?? "").length === 300);

  console.log("\n-- Metrics and spans --");
  resetMetrics();
  const lines: string[] = [];
  const sink = (line: string) => lines.push(line);
  const okHandler = instrumentToolHandler("view_draft", ctx, sink, async () => ({ content: [] }));
  await okHandler();
  const errHandler = instrumentToolHandler("view_draft", ctx, sink, async () => ({ isError: true }));
  await errHandler();
  const boom = instrumentToolHandler("create_order", ctx, sink, async () => {
    throw new Error("database down");
  });
  await boom().catch(() => undefined);
  const snap = metricsSnapshot();
  check("metrics count calls and errors per tool",
    snap.view_draft.calls === 2 && snap.view_draft.errors === 1 &&
    snap.view_draft.error_rate === 0.5 && snap.create_order.errors === 1);
  check("every instrumented call emitted exactly one JSON line",
    lines.length === 3 && lines.every((l) => JSON.parse(l).event === "tool_call"));
  check("a throwing handler still throws after logging",
    await boom().then(() => false).catch(() => true));
  const spanLines: string[] = [];
  const value = await withSpan("db.query", ctx, (l) => spanLines.push(l), async () => 42);
  const span = JSON.parse(spanLines[0]);
  check("span logs name, company, request and result, no payload",
    value === 42 && span.span === "db.query" && span.org_id === "org-a" &&
    span.result === "ok" && !("payload" in span));
  const brokenSink = instrumentToolHandler("view_draft", ctx, () => {
    throw new Error("sink down");
  }, async () => ({ content: [{ type: "text", text: "fine" }] }));
  check("a broken log sink never breaks the tool call",
    (await brokenSink()).content[0].text === "fine");

  console.log("\n-- Eval dataset integrity (free, deterministic) --");
  const dataset = JSON.parse(
    readFileSync(new URL("../../evals/tool-selection.json", import.meta.url), "utf8")
  ) as { prompts: { expected_tool: string; keywords: string[] }[] };
  check("eval set has exactly 30 prompts", dataset.prompts.length === 30);
  check("every expected tool exists and carries a scope",
    dataset.prompts.every((p) => TOOL_SCOPES[p.expected_tool] !== undefined));
  check("eval set covers every registered tool at least once",
    new Set(dataset.prompts.map((p) => p.expected_tool)).size ===
      Object.keys(TOOL_SCOPES).length,
    `${new Set(dataset.prompts.map((p) => p.expected_tool)).size} tools`);
}

async function mcpChecks(): Promise<void> {
  console.log("\n-- Through the real MCP server: logs per company --");
  resetMetrics();
  const registry = memoryUserStateRegistry();
  const lines: string[] = [];
  async function mcpFor(ctx: TenantContext): Promise<McpClient> {
    const deps = {
      data: undefined, db: undefined, store: undefined,
      settings: undefined, playbook: undefined, retrieval: undefined,
      userState: registry.forContext(ctx),
      imports: undefined, reports: undefined,
      securityKey: "test-key",
      logSink: (line: string) => lines.push(line),
    } as unknown as ServerDeps;
    const server = buildServer(ctx, deps);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new McpClient({ name: "observability-suite", version: "1.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    return client;
  }
  const ctxA = ctxFor("org-a", "u-maryam");
  const ctxB = ctxFor("org-b", "u-carol");
  const mcpA = await mcpFor(ctxA);
  const mcpB = await mcpFor(ctxB);
  await mcpA.callTool({
    name: "add_to_draft",
    arguments: { customer: "Korangi Supplies", product: "Sugar 5kg", quantity: 1 },
  });
  await mcpB.callTool({ name: "view_draft", arguments: {} });
  const refused = await mcpA.callTool({
    name: "add_to_draft",
    arguments: { customer: "Gulshan Grocery", product: "Sugar 5kg", quantity: 1 },
  });
  const logs = lines.map((l) => JSON.parse(l));
  check("each real tool call logged once with its own company",
    logs.length === 3 &&
    logs[0].tool === "add_to_draft" && logs[0].org_id === "org-a" && logs[0].result === "ok" &&
    logs[1].tool === "view_draft" && logs[1].org_id === "org-b");
  check("a refused call logs result error, still without arguments",
    refused.isError === true && logs[2].result === "error" &&
    !lines.join("").includes("Korangi") && !lines.join("").includes("Gulshan"));
  check("metrics saw the same three calls",
    metricsSnapshot().add_to_draft.calls === 2 &&
    metricsSnapshot().view_draft.calls === 1);
}

async function main(): Promise<void> {
  console.log("== Observability suite: logs, metrics, spans, evals ==");
  await unitChecks();
  await mcpChecks();
  console.log(`\n${passed + failed} checks, ${passed} passed, ${failed} failed.`);
  if (failed > 0) process.exit(1);
  console.log("Every tool call leaves one searchable, secret-free log line, and the eval set covers every tool.");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
