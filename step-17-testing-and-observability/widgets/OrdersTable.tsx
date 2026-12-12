import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { useApp } from "@modelcontextprotocol/ext-apps/react";
import { dataFromResult, pkr } from "./shared";

function OrdersTable() {
  const [data, setData] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const { app, isConnected, error: connectError } = useApp({
    appInfo: { name: "OrdersTable", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (app) => {
      app.ontoolresult = (result) => setData(dataFromResult(result));
    },
  });

  async function nextPage() {
    if (!app || !data?.next_cursor) return;
    setBusy(true);
    setError("");
    try {
      // The widget calls the same list_orders tool back through the
      // host. The server resolves the company from the token again,
      // so paging can never reach another company's orders.
      const result = await app.callServerTool({
        name: "list_orders",
        arguments: { cursor: data.next_cursor, page_size: data.page_size ?? 20 },
      });
      const next = dataFromResult(result);
      if (next?.orders) setData(next);
      else setError(next?.message ?? "Could not load the next page.");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  if (connectError) return <div className="msg err">Widget could not connect: {connectError.message}</div>;
  if (!isConnected || !data) return <div className="sub">Loading orders...</div>;

  const orders = data.orders ?? [];
  return (
    <div>
      <h2>Orders</h2>
      <div className="sub">
        Showing {orders.length} of {data.summary?.matching_orders ?? orders.length} matching orders,
        worth {pkr(data.summary?.total_revenue)} in total. Only your company's orders are shown.
      </div>
      {orders.length === 0 ? (
        <div className="msg">No orders match these filters.</div>
      ) : (
        <table>
          <thead>
            <tr><th>Order</th><th>Date</th><th>Customer</th><th className="num">Items</th><th className="num">Total</th></tr>
          </thead>
          <tbody>
            {orders.map((o: any) => (
              <tr key={o.order_id}>
                <td>{o.order_id}</td><td>{o.order_date}</td><td>{o.customer}</td>
                <td className="num">{o.items}</td><td className="num">{pkr(o.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {data.next_cursor && (
        <div style={{ marginTop: 10 }}>
          <button onClick={nextPage} disabled={busy}>{busy ? "Loading..." : "Next page"}</button>
        </div>
      )}
      {error && <div className="msg err">{error}</div>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
