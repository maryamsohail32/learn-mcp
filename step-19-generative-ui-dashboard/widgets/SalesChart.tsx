import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { useApp } from "@modelcontextprotocol/ext-apps/react";
import { dataFromResult, pkr } from "./shared";

// get_sales_summary rows are grouped by month, product or customer.
// Each row carries a label field and a revenue field; the chart
// finds them by shape so one widget serves all three groupings.
function labelOf(row: any): string {
  for (const key of ["month", "product", "customer", "name", "label"]) {
    if (typeof row?.[key] === "string") return row[key];
  }
  const first = Object.values(row ?? {}).find((v) => typeof v === "string");
  return String(first ?? "");
}

function valueOf(row: any): number {
  for (const key of ["total_revenue", "revenue", "total", "amount"]) {
    if (typeof row?.[key] === "number") return row[key];
  }
  const nums = Object.values(row ?? {}).filter((v) => typeof v === "number") as number[];
  return nums.length ? Math.max(...nums) : 0;
}

function SalesChart() {
  const [data, setData] = useState<any>(null);
  const { isConnected, error } = useApp({
    appInfo: { name: "SalesChart", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (app) => {
      app.ontoolresult = (result) => setData(dataFromResult(result));
    },
  });

  if (error) return <div className="msg err">Widget could not connect: {error.message}</div>;
  if (!isConnected || !data) return <div className="sub">Loading sales chart...</div>;

  const rows = (data.rows ?? []).map((r: any) => ({ label: labelOf(r), value: valueOf(r) }));
  const max = Math.max(1, ...rows.map((r: any) => r.value));
  return (
    <div>
      <h2>Sales by {data.group_by ?? "group"}</h2>
      <div className="sub">
        {data.totals?.orders ?? 0} orders, {pkr(data.totals?.total_revenue)} total,
        average order {pkr(data.totals?.average_order_value)}. Your company only.
      </div>
      {rows.length === 0 ? (
        <div className="msg">No sales to chart yet.</div>
      ) : (
        rows.map((r: any) => (
          <div className="bar-row" key={r.label}>
            <div>{r.label}</div>
            <div className="bar-track">
              <div className="bar-fill" style={{ width: `${Math.max(2, (r.value / max) * 100)}%` }} />
            </div>
            <div>{pkr(r.value)}</div>
          </div>
        ))
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
