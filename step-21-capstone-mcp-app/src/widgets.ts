// Step 09: MCP Apps widgets.
//
// Three fixed React screens, registered as ui:// resources and
// linked from tools through _meta.ui.resourceUri:
// - list_orders        -> OrdersTable (paging calls list_orders back)
// - get_sales_summary  -> SalesChart
// - open_order_form    -> OrderForm (submit calls create_order back)
//
// The model picks the screen by picking the tool; the widget only
// renders the tool result the host pipes into its sandboxed iframe.
// Hosts without the apps surface ignore _meta.ui and show the tool's
// text answer, so every tool still returns a full text result.
//
// Tenant isolation does not change: widget data comes from the same
// tenant-scoped tools, and a widget calling a tool back through the
// host lands on this server with the same verified token, so the
// company is re-resolved and re-checked on that call too. No widget
// and no tool accepts an org_id or user_id.
import type { McpServer } from "@modelcontextprotocol/server";
import {
  ORDERS_TABLE_HTML,
  SALES_CHART_HTML,
  ORDER_FORM_HTML,
  TASK_STATUS_HTML,
  DASHBOARD_HTML,
  PLAN_USAGE_HTML,
} from "./widgets.generated";

// The MCP Apps resource mime type: how the host knows to render the
// resource as an interactive iframe instead of displaying its source.
export const WIDGET_MIME_TYPE = "text/html;profile=mcp-app";

export const ORDERS_TABLE_URI = "ui://widgets/orders-table.html";
export const SALES_CHART_URI = "ui://widgets/sales-chart.html";
export const ORDER_FORM_URI = "ui://widgets/order-form.html";
export const TASK_STATUS_URI = "ui://widgets/task-status.html";
export const DASHBOARD_URI = "ui://widgets/dashboard.html";
export const PLAN_USAGE_URI = "ui://widgets/plan-usage.html";

export function registerWidgets(server: McpServer): void {
  server.registerResource(
    "Orders table",
    ORDERS_TABLE_URI,
    {
      title: "Orders table",
      description: "Interactive table of your company's orders, with paging.",
      mimeType: WIDGET_MIME_TYPE,
    },
    async () => ({
      contents: [{ uri: ORDERS_TABLE_URI, mimeType: WIDGET_MIME_TYPE, text: ORDERS_TABLE_HTML }],
    })
  );
  server.registerResource(
    "Sales chart",
    SALES_CHART_URI,
    {
      title: "Sales chart",
      description: "Bar chart of your company's sales summary.",
      mimeType: WIDGET_MIME_TYPE,
    },
    async () => ({
      contents: [{ uri: SALES_CHART_URI, mimeType: WIDGET_MIME_TYPE, text: SALES_CHART_HTML }],
    })
  );
  server.registerResource(
    "Order form",
    ORDER_FORM_URI,
    {
      title: "Order form",
      description: "Form to create an order for one of your company's customers.",
      mimeType: WIDGET_MIME_TYPE,
    },
    async () => ({
      contents: [{ uri: ORDER_FORM_URI, mimeType: WIDGET_MIME_TYPE, text: ORDER_FORM_HTML }],
    })
  );
  server.registerResource(
    "Sales dashboard",
    DASHBOARD_URI,
    {
      title: "Sales dashboard",
      description: "Intent-driven dashboard: KPI cards, chart and table composed for the chosen view, your company only.",
      mimeType: WIDGET_MIME_TYPE,
    },
    async () => ({
      contents: [{ uri: DASHBOARD_URI, mimeType: WIDGET_MIME_TYPE, text: DASHBOARD_HTML }],
    })
  );
  server.registerResource(
    "Report task status",
    TASK_STATUS_URI,
    {
      title: "Report task status",
      description: "Progress of a sales report task, then the finished report.",
      mimeType: WIDGET_MIME_TYPE,
    },
    async () => ({
      contents: [{ uri: TASK_STATUS_URI, mimeType: WIDGET_MIME_TYPE, text: TASK_STATUS_HTML }],
    })
  );
}

export function registerPlanWidget(server: McpServer): void {
  server.registerResource(
    "Plan and usage",
    PLAN_USAGE_URI,
    {
      title: "Plan and usage",
      description: "Your company's billing plan and this month's usage. No checkout inside the widget.",
      mimeType: WIDGET_MIME_TYPE,
    },
    async () => ({
      contents: [{ uri: PLAN_USAGE_URI, mimeType: WIDGET_MIME_TYPE, text: PLAN_USAGE_HTML }],
    })
  );
}
