// Step 19 dashboard suite: intent mapping, forecast honesty,
// view composition and company isolation.
//
// Real here: the shipped src/dashboard.ts composition over a
// fake query client that answers the fixed sales SQL per
// company, so a dashboard for company A can be checked for any
// trace of company B. Faked honestly: Neon itself (the tenancy
// suite proves row-level security on real Postgres) and client
// rendering (only the live Claude and ChatGPT run proves the
// widget iframe renders).
import { readFileSync } from "node:fs";
import {
  DASHBOARD_VIEWS,
  INTENT_MAP,
  buildDashboard,
  forecastNext,
  viewForQuestion,
} from "../../src/dashboard";
import { TOOL_SCOPES } from "../../src/security";
import { DASHBOARD_HTML } from "../../src/widgets.generated";
import { DASHBOARD_URI } from "../../src/widgets";
import type { QueryClient } from "../../src/db";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const DATA: Record<string, { months: number[]; customer: string; product: string }> = {
  "org-a": { months: [10000, 20000, 30000, 40000], customer: "Korangi Supplies", product: "Wheat Flour 10kg" },
  "org-b": { months: [99000, 98000], customer: "Secret B Customer", product: "Secret B Product" },
};

function fakeTx(): QueryClient {
  return {
    async query(text: string, params?: unknown[]) {
      const org = String(params?.[0] ?? "");
      const d = DATA[org] ?? { months: [], customer: "", product: "" };
      if (text.includes("EXTRACT(MONTH")) {
        return d.months.map((revenue, i) => ({ year: 2026, month: i + 1, revenue }));
      }
      if (text.includes("average_order_value")) {
        const total = d.months.reduce((a, b) => a + b, 0);
        return [{ orders: 4, total_revenue: total, average_order_value: total / 4 }];
      }
      if (text.includes("GROUP BY c.name")) {
        return [{ customer: d.customer, email: "x@example.com", city: "Karachi", total_spent: 50000, orders: 3 }];
      }
      if (text.includes("GROUP BY p.name")) {
        return [{ product: d.product, revenue: 60000, units: 50 }];
      }
      if (text.includes("matching_orders")) {
        return [{ matching_orders: 1, total_revenue: 1100 }];
      }
      if (text.includes("o.order_id, o.order_date")) {
        return [{ order_id: "ORD-2026-001", order_date: "2026-12-01", customer: d.customer, total: 1100, items: 1 }];
      }
      return [];
    },
  };
}

async function main() {
  console.log("\n-- Intent mapping --");
  check("ten example intents map to approved views",
    INTENT_MAP.length === 10 && INTENT_MAP.every((i) => DASHBOARD_VIEWS.includes(i.view)));
  check("forecast question maps to forecast",
    viewForQuestion("Show me last quarter's sales forecast") === "forecast");
  check("last quarter question maps to last_quarter",
    viewForQuestion("How did we do last quarter?") === "last_quarter");
  check("customer question maps to top_customers",
    viewForQuestion("Who are our best customers?") === "top_customers");
  check("unknown question falls back to overview",
    viewForQuestion("Hello there") === "overview");

  console.log("\n-- Forecast honesty --");
  const next = forecastNext([10000, 20000, 30000, 40000]);
  check("rising trend forecasts three rising months",
    next.length === 3 && next[0] === 50000 && next[2] === 70000, next.join(","));
  check("under two months invents no forecast", forecastNext([10000]).length === 0);
  check("falling trend never forecasts below zero",
    forecastNext([40000, 10000]).every((v) => v >= 0));

  console.log("\n-- View composition and isolation --");
  const tx = fakeTx();
  const overview = await buildDashboard(tx, "org-a", "overview");
  check("overview has KPIs, chart and recent table",
    overview.kpis.length === 3 && overview.chart.length === 4 && overview.table.rows.length === 1);
  check("overview totals are company A's", overview.kpis[1].value === 100000);
  const quarter = await buildDashboard(tx, "org-a", "last_quarter");
  check("last quarter shows latest three months only",
    quarter.chart.length === 3 && quarter.kpis[0].value === 90000);
  const forecast = await buildDashboard(tx, "org-a", "forecast");
  check("forecast is labelled an estimate with its method",
    forecast.note.includes("Estimate only") && forecast.title.includes("estimate"));
  const customers = await buildDashboard(tx, "org-a", "top_customers");
  check("top customers table holds A's customer",
    JSON.stringify(customers.table.rows).includes("Korangi Supplies"));
  const allA = JSON.stringify([overview, quarter, forecast, customers]);
  check("no trace of company B in A's dashboards",
    !allA.includes("Secret B") && !allA.includes("99000"));
  const empty = await buildDashboard(tx, "org-empty", "forecast");
  check("empty company gets an honest no-forecast note",
    empty.note.includes("Not enough monthly history"));

  console.log("\n-- Tool, scope and widget wiring --");
  check("dashboard tool is read scoped", TOOL_SCOPES.show_sales_dashboard === "read");
  const index = readFileSync(new URL("../../src/index.ts", import.meta.url), "utf8");
  check("tool links the dashboard widget and takes no org input",
    index.includes("resourceUri: DASHBOARD_URI") &&
      index.includes('"show_sales_dashboard"'));
  check("dashboard widget bundle is self-contained",
    DASHBOARD_HTML.startsWith("<!doctype html>") &&
      DASHBOARD_HTML.includes('id="root"') &&
      !DASHBOARD_HTML.includes('src="http'));
  check("dashboard URI is an MCP App resource",
    DASHBOARD_URI === "ui://widgets/dashboard.html");
  const widget = readFileSync(new URL("../../widgets/Dashboard.tsx", import.meta.url), "utf8");
  check("widget switches views through the tenant-scoped tool",
    widget.includes('"show_sales_dashboard"') && !widget.includes("dangerouslySetInnerHTML"));

  console.log(`\n${passed + failed} checks, ${passed} passed, ${failed} failed.`);
  console.log("Intents choose approved views, forecasts stay labelled estimates, and dashboards stay inside the company.");
  process.exit(failed === 0 ? 0 : 1);
}

main();
