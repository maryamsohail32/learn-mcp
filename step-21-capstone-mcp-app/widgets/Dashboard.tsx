import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { useApp } from "@modelcontextprotocol/ext-apps/react";
import { dataFromResult, pkr } from "./shared";

// Step 19 composable dashboard: KPI cards, a bar chart and a
// table, composed by the server from the chosen view. All text
// renders through React, so company or customer names that hold
// markup are shown as text, never run as page code. Buttons call
// the same tenant-scoped dashboard tool back through the host;
// the server re-resolves the company from the verified token.
const VIEWS = [
  ["overview", "Overview"],
  ["last_quarter", "Last quarter"],
  ["forecast", "Forecast"],
  ["top_customers", "Top customers"],
  ["top_products", "Top products"],
  ["recent_orders", "Recent orders"],
] as const;

function Dashboard() {
  const [data, setData] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const { app, isConnected, error } = useApp({
    appInfo: { name: "SalesDashboard", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (a) => {
      a.ontoolresult = (result) => setData(dataFromResult(result));
    },
  });

  if (error) return <div className="msg err">Widget could not connect: {error.message}</div>;
  if (!isConnected || !data) return <div className="sub">Loading dashboard...</div>;

  const chart = data.chart ?? [];
  const max = Math.max(1, ...chart.map((c: any) => Number(c.value ?? 0)));
  const switchView = async (view: string) => {
    if (!app || busy) return;
    setBusy(true);
    try {
      const result = await app.callServerTool({
        name: "show_sales_dashboard",
        arguments: { view },
      });
      setData(dataFromResult(result));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <h2>{data.title ?? "Sales dashboard"}</h2>
      <div className="sub">{data.note ?? "Your company only."}</div>
      <div className="row">
        {VIEWS.map(([view, label]) => (
          <button
            key={view}
            disabled={busy || data.view === view}
            className={data.view === view ? "primary" : ""}
            onClick={() => switchView(view)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="row">
        {(data.kpis ?? []).map((k: any) => (
          <div key={k.label} style={{ flex: "1 1 120px", border: "1px solid rgba(128,128,128,.35)", borderRadius: 10, padding: 10 }}>
            <div className="sub" style={{ margin: 0 }}>{k.label}</div>
            <strong>{k.unit === "PKR" ? pkr(k.value) : `${k.value} ${k.unit}`}</strong>
          </div>
        ))}
      </div>
      {chart.map((c: any) => (
        <div className="bar-row" key={c.label}>
          <div>{c.label}</div>
          <div className="bar-track">
            <div className="bar-fill" style={{ width: `${Math.max(2, (Number(c.value) / max) * 100)}%` }} />
          </div>
          <div>{pkr(c.value)}</div>
        </div>
      ))}
      {data.table?.rows?.length > 0 && (
        <table>
          <thead>
            <tr>{data.table.columns.map((c: string) => <th key={c}>{c}</th>)}</tr>
          </thead>
          <tbody>
            {data.table.rows.map((row: any[], i: number) => (
              <tr key={i}>
                {row.map((cell, j) => (
                  <td key={j} className={typeof cell === "number" ? "num" : ""}>
                    {typeof cell === "number" ? cell.toLocaleString("en-PK") : String(cell)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Dashboard />);
