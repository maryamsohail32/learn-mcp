import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { useApp } from "@modelcontextprotocol/ext-apps/react";
import { dataFromResult } from "./shared";

// PlanUsage (step 20): shows the company's plan and this month's
// usage. No checkout inside the widget, ever: upgrading opens
// Stripe's own page through the start_upgrade tool result link,
// outside the chat. The widget only renders the tenant-scoped
// get_my_plan result the host pipes in.
function PlanUsage() {
  const [data, setData] = useState<any>(null);
  const { app, isConnected, error } = useApp({
    appInfo: { name: "PlanUsage", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (app) => {
      app.ontoolresult = (result) => setData(dataFromResult(result));
    },
  });
  if (error) return <div className="msg err">Widget could not connect: {error.message}</div>;
  if (!isConnected || !data) return <div className="sub">Loading plan...</div>;
  const used = data.usage?.used ?? 0;
  const limit = data.usage?.limit ?? 1;
  const pct = Math.min(100, Math.round((used / Math.max(1, limit)) * 100));
  return (
    <div>
      <h2>{data.plan_name ?? "Free"} plan</h2>
      <div className="sub">
        {data.company} · status {data.status} · {data.usage?.period}. Your company only.
      </div>
      <div className="bar-row">
        <span>Tool calls</span>
        <div className="bar-track"><div className="bar-fill" style={{ width: `${pct}%` }} /></div>
        <span>{used} / {limit}</span>
      </div>
      <div className="msg">
        {data.upgrade_hint ?? "Ask an admin to upgrade outside the chat; payment happens on Stripe's own page, never here."}
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<PlanUsage />);
