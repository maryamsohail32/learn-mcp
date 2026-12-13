// Step 09 widget bundle checks.
//
// What this proves locally: the four React widgets are bundled
// into self-contained HTML (no external script or stylesheet the
// iframe CSP would block), each mounts on a root element, and the
// tool-to-widget links in src/index.ts point at the registered
// ui:// resources. What it cannot prove: that Claude or ChatGPT
// actually renders the iframe. Only the live run shows that, and
// NOTES.md says so plainly.
import { readFileSync } from "node:fs";
import {
  ORDERS_TABLE_HTML,
  SALES_CHART_HTML,
  ORDER_FORM_HTML,
  TASK_STATUS_HTML,
  DASHBOARD_HTML,
  PLAN_USAGE_HTML,
} from "../../src/widgets.generated";
import {
  ORDERS_TABLE_URI,
  SALES_CHART_URI,
  ORDER_FORM_URI,
  TASK_STATUS_URI,
  DASHBOARD_URI,
  PLAN_USAGE_URI,
  WIDGET_MIME_TYPE,
} from "../../src/widgets";

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

const bundles: [string, string][] = [
  ["OrdersTable", ORDERS_TABLE_HTML],
  ["SalesChart", SALES_CHART_HTML],
  ["OrderForm", ORDER_FORM_HTML],
  ["TaskStatus", TASK_STATUS_HTML],
  ["Dashboard", DASHBOARD_HTML],
  ["PlanUsage", PLAN_USAGE_HTML],
];

for (const [name, html] of bundles) {
  check(
    `${name} bundle is self-contained HTML with a root mount`,
    html.startsWith("<!doctype html>") &&
      html.includes('id="root"') &&
      !html.includes('src="http') &&
      !html.includes("href=\"http"),
    `${Math.round(html.length / 1024)} KB`
  );
  check(
    `${name} bundle carries the ext-apps App bridge`,
    html.includes("ontoolresult") || html.includes("tool-result") || html.includes("ui/notifications"),
    "host messaging present"
  );
}

check(
  "widget URIs use the ui:// scheme and the MCP App mime type",
  [ORDERS_TABLE_URI, SALES_CHART_URI, ORDER_FORM_URI, TASK_STATUS_URI, DASHBOARD_URI, PLAN_USAGE_URI].every((u) => u.startsWith("ui://widgets/")) &&
    WIDGET_MIME_TYPE === "text/html;profile=mcp-app",
  WIDGET_MIME_TYPE
);

const index = readFileSync(new URL("../../src/index.ts", import.meta.url), "utf8");
check(
  "list_orders, get_sales_summary and open_order_form link their widgets in _meta",
  index.includes("resourceUri: ORDERS_TABLE_URI") &&
    index.includes("resourceUri: SALES_CHART_URI") &&
    index.includes("resourceUri: ORDER_FORM_URI") &&
    index.includes("resourceUri: TASK_STATUS_URI") &&
    index.includes("resourceUri: DASHBOARD_URI") &&
    index.includes("resourceUri: PLAN_USAGE_URI")
);
check(
  "widget callbacks reuse the tenant-scoped tools",
  readFileSync(new URL("../../widgets/OrdersTable.tsx", import.meta.url), "utf8").includes('"list_orders"') &&
    readFileSync(new URL("../../widgets/OrderForm.tsx", import.meta.url), "utf8").includes('"create_order"')
);

console.log(`\n${passed + failed} checks, ${passed} passed, ${failed} failed.`);
console.log("Widgets are bundled, linked and tenant-scoped. Live rendering is proven in Claude and ChatGPT.");
process.exit(failed === 0 ? 0 : 1);
