import React, { useState } from "react";
import { createRoot } from "react-dom/client";
import { useApp } from "@modelcontextprotocol/ext-apps/react";
import { dataFromResult, pkr } from "./shared";

interface Item { product: string; quantity: number }

function OrderForm() {
  const [data, setData] = useState<any>(null);
  const [customer, setCustomer] = useState("");
  const [items, setItems] = useState<Item[]>([{ product: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [isError, setIsError] = useState(false);

  const { app, isConnected, error } = useApp({
    appInfo: { name: "OrderForm", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (app) => {
      app.ontoolresult = (result) => {
        const d = dataFromResult(result);
        setData(d);
        if (d?.customers?.length) setCustomer(d.customers[0].name);
        if (d?.products?.length) setItems([{ product: d.products[0].name, quantity: 1 }]);
      };
    },
  });

  if (error) return <div className="msg err">Widget could not connect: {error.message}</div>;
  if (!isConnected || !data) return <div className="sub">Loading order form...</div>;

  const priceOf = (name: string) =>
    Number(data.products?.find((p: any) => p.name === name)?.unit_price ?? 0);
  const total = items.reduce((sum, i) => sum + priceOf(i.product) * (i.quantity || 0), 0);

  async function submit() {
    if (!app) return;
    setBusy(true);
    setMessage("");
    setIsError(false);
    try {
      // The form calls create_order back through the host. The
      // server re-checks the company from the token and validates
      // the customer, products and quantities again, so the form
      // cannot write into another company or skip validation.
      const result: any = await app.callServerTool({
        name: "create_order",
        arguments: { customer, items },
      });
      const d = dataFromResult(result);
      if (result?.isError || !d?.order_id) {
        setIsError(true);
        setMessage(d?.message ?? "The order was refused. Check the customer, products and quantities.");
      } else {
        setMessage(`Order ${d.order_id} created for ${d.customer}: total ${pkr(d.total)}.`);
      }
    } catch (e) {
      setIsError(true);
      setMessage(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div>
      <h2>New order</h2>
      <div className="sub">For your company only. Prices come from your catalog at the time of sale.</div>
      <label htmlFor="customer">Customer</label>
      <div className="row">
        <select id="customer" value={customer} onChange={(e) => setCustomer(e.target.value)}>
          {(data.customers ?? []).map((c: any) => (
            <option key={c.customer_id} value={c.name}>{c.name}</option>
          ))}
        </select>
      </div>
      <label>Items</label>
      {items.map((item, idx) => (
        <div className="row" key={idx}>
          <select
            aria-label="Product"
            value={item.product}
            onChange={(e) => setItems(items.map((it, i) => (i === idx ? { ...it, product: e.target.value } : it)))}
          >
            {(data.products ?? []).map((p: any) => (
              <option key={p.product_id} value={p.name}>{p.name} ({pkr(p.unit_price)})</option>
            ))}
          </select>
          <input
            aria-label="Quantity"
            type="number" min={1} max={1000} value={item.quantity}
            onChange={(e) => setItems(items.map((it, i) => (i === idx ? { ...it, quantity: Number(e.target.value) } : it)))}
          />
          {items.length > 1 && (
            <button onClick={() => setItems(items.filter((_, i) => i !== idx))}>Remove</button>
          )}
        </div>
      ))}
      <div className="row">
        <button onClick={() => setItems([...items, { product: data.products?.[0]?.name ?? "", quantity: 1 }])}>
          Add item
        </button>
        <span className="sub" style={{ margin: 0 }}>Estimated total: {pkr(total)}</span>
      </div>
      <button className="primary" onClick={submit} disabled={busy || !customer}>
        {busy ? "Creating..." : "Create order"}
      </button>
      {message && <div className={isError ? "msg err" : "msg"}>{message}</div>}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
