import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { useApp } from "@modelcontextprotocol/ext-apps/react";
import { dataFromResult, pkr } from "./shared";

// TaskStatus (step 14): shows a sales report task's progress, then
// the finished report. It renders only the tool result the host
// pipes in (generate_sales_report or get_report_status), which is
// already scoped to the signed-in company. Refresh calls
// get_report_status back through the host, where the company is
// re-checked from the verified token.
function TaskStatus() {
  const [data, setData] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const { app, isConnected, error } = useApp({
    appInfo: { name: "TaskStatus", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (app) => {
      app.ontoolresult = (result) => setData(dataFromResult(result));
    },
  });

  if (error) return <div className="msg err">Widget could not connect: {error.message}</div>;
  if (!isConnected || !data) return <div className="sub">Loading report task...</div>;

  const task = data.task ?? {};
  const runId = data.run_id ?? task.taskId ?? "";
  const status = data.status ?? task.status ?? "working";
  const summary = data.summary ?? data.result?.summary ?? null;
  const progress =
    typeof task.progress === "number"
      ? task.progress
      : status === "published" || status === "completed"
        ? 100
        : status === "waiting_approval" || status === "input_required"
          ? 90
          : 30;

  async function refresh() {
    if (!app || !runId) return;
    setBusy(true);
    try {
      const result = await app.callServerTool({
        name: "get_report_status",
        arguments: { run_id: runId },
      });
      setData(dataFromResult(result));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <h2>Sales report task</h2>
      <div className="sub">
        {runId} · {status}
        {data.current_step ? ` · ${data.current_step}` : ""}. Your company only.
      </div>
      <div className="bar-row">
        <div>Progress</div>
        <div className="bar-track">
          <div className="bar-fill" style={{ width: `${progress}%` }} />
        </div>
        <div>{progress}%</div>
      </div>
      {summary ? (
        <div className="msg">
          {summary.orders} orders, {summary.lines} lines, total revenue{" "}
          {pkr(summary.total_revenue)}.
        </div>
      ) : (
        <div className="msg">The report is still building in the background.</div>
      )}
      {data.refusal_reason || data.error ? (
        <div className="msg err">{data.refusal_reason ?? data.error}</div>
      ) : null}
      <button onClick={refresh} disabled={busy || !runId}>
        {busy ? "Checking..." : "Check again"}
      </button>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<TaskStatus />);
