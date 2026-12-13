// Step 19: intent-driven dashboard composition.
//
// The model maps the user's plain-language ask to one approved
// view (or passes the question and this module maps it by
// keywords). The server then composes that view from fixed,
// tenant-scoped queries. This is the approved-parts screen from
// the book: the model chooses and fills, it never writes HTML,
// SQL or a company id. Every number comes from getSalesSummary
// and listOrders, which run under row-level security for the
// signed-in company only.
import type { QueryClient } from "./db";
import { getSalesSummary, listOrders } from "./orders";

export const DASHBOARD_VIEWS = [
  "overview",
  "last_quarter",
  "forecast",
  "top_customers",
  "top_products",
  "recent_orders",
] as const;
export type DashboardView = (typeof DASHBOARD_VIEWS)[number];

// Ten example intents and where each lands. DASHBOARD.md carries
// the same map for humans; the eval set checks it stays true.
export const INTENT_MAP: { intent: string; view: DashboardView; widgets: string[] }[] = [
  { intent: "How did we do overall?", view: "overview", widgets: ["kpi", "chart", "table"] },
  { intent: "How did we do last quarter?", view: "last_quarter", widgets: ["kpi", "chart"] },
  { intent: "Show me next quarter's sales forecast", view: "forecast", widgets: ["kpi", "chart"] },
  { intent: "Who are our best customers?", view: "top_customers", widgets: ["kpi", "table"] },
  { intent: "Which products earn the most?", view: "top_products", widgets: ["kpi", "chart", "table"] },
  { intent: "What orders came in recently?", view: "recent_orders", widgets: ["kpi", "table"] },
  { intent: "Monthly sales review dashboard", view: "overview", widgets: ["kpi", "chart", "table"] },
  { intent: "Are sales growing or falling?", view: "forecast", widgets: ["kpi", "chart"] },
  { intent: "Top buyers this year", view: "top_customers", widgets: ["kpi", "table"] },
  { intent: "Latest sales activity", view: "recent_orders", widgets: ["kpi", "table"] },
];

const RULES: { view: DashboardView; words: string[] }[] = [
  { view: "forecast", words: ["forecast", "predict", "next quarter", "growing", "falling", "trend", "future"] },
  { view: "last_quarter", words: ["last quarter", "quarter", "last three months", "past quarter"] },
  { view: "top_customers", words: ["customer", "buyer", "client"] },
  { view: "top_products", words: ["product", "item", "seller", "selling"] },
  { view: "recent_orders", words: ["recent", "latest", "activity", "orders came"] },
];

export function viewForQuestion(question: string): DashboardView {
  const q = question.toLowerCase();
  for (const rule of RULES) {
    if (rule.words.some((w) => q.includes(w))) return rule.view;
  }
  return "overview";
}

export interface Dashboard {
  view: DashboardView;
  title: string;
  company_only: true;
  kpis: { label: string; value: number; unit: string }[];
  chart: { label: string; value: number }[];
  table: { columns: string[]; rows: (string | number)[][] };
  note: string;
}

const TITLES: Record<DashboardView, string> = {
  overview: "Sales overview",
  last_quarter: "Last quarter",
  forecast: "Sales forecast (estimate)",
  top_customers: "Top customers",
  top_products: "Top products",
  recent_orders: "Recent orders",
};

function monthLabel(row: Record<string, unknown>): string {
  // runQuestion already labels months as "2026-01" in row.month.
  if (typeof row.month === "string" && /^\d{4}-\d{2}$/.test(row.month)) return row.month;
  return `${row.year}-${String(row.month).padStart(2, "0")}`;
}

// Simple linear trend over the last six monthly revenues. It is
// labelled an estimate with its method, never presented as a
// fact, and it refuses to invent a trend from under two months.
export function forecastNext(monthly: number[], count = 3): number[] {
  const data = monthly.slice(-6);
  if (data.length < 2) return [];
  const n = data.length;
  const meanX = (n - 1) / 2;
  const meanY = data.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let den = 0;
  data.forEach((y, x) => {
    num += (x - meanX) * (y - meanY);
    den += (x - meanX) ** 2;
  });
  const slope = den === 0 ? 0 : num / den;
  const intercept = meanY - slope * meanX;
  return Array.from({ length: count }, (_, i) =>
    Math.max(0, Math.round(intercept + slope * (n + i)))
  );
}

export async function buildDashboard(
  tx: QueryClient,
  orgId: string,
  view: DashboardView
): Promise<Dashboard> {
  const byMonth = await getSalesSummary(tx, orgId, "month");
  const months = byMonth.rows.map((r) => ({
    label: monthLabel(r),
    value: Number(r.revenue ?? 0),
  }));
  const kpis = [
    { label: "Orders", value: byMonth.totals.orders, unit: "orders" },
    { label: "Total revenue", value: byMonth.totals.total_revenue, unit: "PKR" },
    { label: "Average order", value: Math.round(byMonth.totals.average_order_value), unit: "PKR" },
  ];
  const base: Dashboard = {
    view,
    title: TITLES[view],
    company_only: true,
    kpis,
    chart: months,
    table: { columns: [], rows: [] },
    note: "Your company only. Every number comes from your own orders.",
  };

  if (view === "last_quarter") {
    const quarter = months.slice(-3);
    const total = quarter.reduce((a, m) => a + m.value, 0);
    return {
      ...base,
      chart: quarter,
      kpis: [
        { label: "Quarter revenue", value: total, unit: "PKR" },
        { label: "Months shown", value: quarter.length, unit: "months" },
        ...kpis.slice(2),
      ],
      note: `The latest ${quarter.length} month(s) in your data (${quarter.map((m) => m.label).join(", ") || "none"}), your company only.`,
    };
  }
  if (view === "forecast") {
    const next = forecastNext(months.map((m) => m.value));
    return {
      ...base,
      chart: [
        ...months.slice(-6),
        ...next.map((value, i) => ({ label: `Forecast +${i + 1}`, value })),
      ],
      kpis: [
        { label: "Next month forecast", value: next[0] ?? 0, unit: "PKR" },
        { label: "Next 3 months forecast", value: next.reduce((a, b) => a + b, 0), unit: "PKR" },
        ...kpis.slice(1, 2),
      ],
      note:
        next.length === 0
          ? "Not enough monthly history to forecast. At least two months of orders are needed, and no trend was invented."
          : "Estimate only: a straight-line trend over your last six monthly revenues, extended three months. It is not a promise and ignores seasonality.",
    };
  }
  if (view === "top_customers" || view === "top_products") {
    const summary = await getSalesSummary(
      tx,
      orgId,
      view === "top_customers" ? "customer" : "product"
    );
    const rows = summary.rows.slice(0, 10);
    const nameKey = view === "top_customers" ? "customer" : "product";
    const moneyKey = view === "top_customers" ? "total_spent" : "revenue";
    return {
      ...base,
      chart: rows.map((r) => ({
        label: String(r[nameKey] ?? ""),
        value: Number(r[moneyKey] ?? 0),
      })),
      table: {
        columns: [view === "top_customers" ? "Customer" : "Product", "Revenue PKR"],
        rows: rows.map((r) => [String(r[nameKey] ?? ""), Number(r[moneyKey] ?? 0)]),
      },
    };
  }
  const recent = await listOrders(tx, orgId, { pageSize: 10 });
  return {
    ...base,
    table: {
      columns: ["Order", "Date", "Customer", "Total PKR"],
      rows: recent.orders.map((o) => [o.order_id, o.order_date, o.customer, o.total]),
    },
    note:
      view === "recent_orders"
        ? "Your ten most recent orders, your company only."
        : base.note,
  };
}
