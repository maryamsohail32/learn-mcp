// Step 17 free deterministic tool-selection eval.
//
// The bootcamp README suggests running the eval set through the
// Claude API MCP connector, which needs a paid Anthropic API key.
// Maryam has no paid subscriptions, so this script is the free
// alternative that still catches the failure evals exist for: a
// reworded tool description that no longer tells the model when
// to pick the tool. For each of the 31 prompts in
// evals/tool-selection.json it checks that the expected tool
// exists in the registry, carries a security scope, links the
// expected widget where one is named, and that the prompt's
// keywords are actually covered by the description text the
// model reads in src/index.ts. It also ranks every tool by
// keyword overlap and reports where the expected tool lands.
//
// Honest limit: this measures description coverage, not a real
// model's choice. The real-model evidence is the manual pass in
// Claude and ChatGPT, recorded in evals/manual-results.md. If a
// paid key ever exists, the same dataset can drive the API run
// unchanged; nothing here requires one.

import { readFileSync } from "node:fs";
import { TOOL_SCOPES } from "../src/security";

interface EvalPrompt {
  id: number;
  prompt: string;
  expected_tool: string;
  expected_widget: string | null;
  keywords: string[];
}

const dataset = JSON.parse(
  readFileSync(new URL("../evals/tool-selection.json", import.meta.url), "utf8")
) as { prompts: EvalPrompt[] };
const source = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");

// Extract each registered tool's description text: the string
// literals between `description:` and `inputSchema:` in its
// registerTool block.
function toolDescriptions(): Map<string, string> {
  const out = new Map<string, string>();
  const blocks = source.split("server.registerTool(").slice(1);
  for (const block of blocks) {
    const nameMatch = block.match(/^\s*"([a-z_]+)"/);
    if (!nameMatch) continue;
    const descStart = block.indexOf("description:");
    const descEnd = block.indexOf("inputSchema:");
    if (descStart < 0 || descEnd < 0) continue;
    const literals = block
      .slice(descStart, descEnd)
      .match(/"([^"\\]|\\.)*"/g) ?? [];
    out.set(
      nameMatch[1],
      literals.map((s) => s.slice(1, -1)).join(" ").toLowerCase()
    );
  }
  return out;
}

const descriptions = toolDescriptions();
const WIDGET_TOOLS: Record<string, string[]> = {
  "orders-table": ["list_orders"],
  "sales-chart": ["get_sales_summary"],
  "order-form": ["open_order_form"],
  "task-status": ["generate_sales_report", "get_report_status"],
  dashboard: ["show_sales_dashboard"],
  "plan-usage": ["get_my_plan"],
};

let passed = 0;
let failed = 0;
console.log("| # | Expected tool | Keywords covered | Rank by overlap | Result |");
console.log("|---|---|---|---|---|");
for (const row of dataset.prompts) {
  const problems: string[] = [];
  if (!descriptions.has(row.expected_tool)) problems.push("tool not registered");
  if (!TOOL_SCOPES[row.expected_tool]) problems.push("tool has no scope");
  if (
    row.expected_widget &&
    !(WIDGET_TOOLS[row.expected_widget] ?? []).includes(row.expected_tool)
  ) {
    problems.push("widget not linked from tool");
  }
  const desc = descriptions.get(row.expected_tool) ?? "";
  const covered = row.keywords.filter((k) => desc.includes(k.toLowerCase()));
  if (covered.length < Math.ceil(row.keywords.length / 2)) {
    problems.push(`only ${covered.length}/${row.keywords.length} keywords in description`);
  }
  const scored = [...descriptions.entries()]
    .map(([tool, text]) => ({
      tool,
      score: row.keywords.filter((k) => text.includes(k.toLowerCase())).length,
    }))
    .sort((a, b) => b.score - a.score);
  const rank = scored.findIndex((s) => s.tool === row.expected_tool) + 1;
  const ok = problems.length === 0;
  if (ok) passed++;
  else failed++;
  console.log(
    `| ${row.id} | ${row.expected_tool} | ${covered.length}/${row.keywords.length} | ${rank} | ${ok ? "PASS" : "FAIL: " + problems.join("; ")} |`
  );
}
console.log(
  `\nTool-selection eval: ${passed}/${dataset.prompts.length} passed, ${failed} failed. ` +
    "Free deterministic description-coverage eval; no paid API used. " +
    "Manual Claude and ChatGPT results live in evals/manual-results.md."
);
if (failed > 0) process.exit(1);
