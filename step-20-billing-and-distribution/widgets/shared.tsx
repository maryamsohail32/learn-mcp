// Shared helpers for the three Step 09 widgets.
//
// Every widget is a fixed React screen. The model picks which tool
// to call, the tool returns the signed-in company's data, and the
// host (Claude or ChatGPT) renders the matching widget in a
// sandboxed iframe and pipes the tool result into it. The widget
// never sees a token and never calls the network itself: the only
// way back is app.callServerTool through the host, and that call
// lands on the same server, which re-checks the caller's company
// from the verified token exactly like a model-made call.

export function dataFromResult(result: unknown): any {
  const r = result as any;
  if (r?.structuredContent) return r.structuredContent;
  const text = r?.content?.find((c: any) => c.type === "text")?.text;
  if (typeof text === "string") {
    try {
      return JSON.parse(text);
    } catch {
      return { message: text };
    }
  }
  return null;
}

export function pkr(value: unknown): string {
  const n = Number(value ?? 0);
  return `${n.toLocaleString("en-PK")} PKR`;
}

export const WIDGET_CSS = `
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body {
    font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif;
    margin: 0; padding: 12px;
    background: transparent; color: #1a1a1a;
  }
  @media (prefers-color-scheme: dark) { body { color: #f0f0f0; } }
  h2 { font-size: 15px; margin: 0 0 4px; }
  .sub { opacity: .72; font-size: 12.5px; margin-bottom: 10px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid rgba(128,128,128,.28); }
  th { font-weight: 600; opacity: .8; }
  td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
  button {
    font: inherit; font-size: 13px; padding: 7px 14px; border-radius: 8px;
    border: 1px solid rgba(128,128,128,.45); background: transparent;
    color: inherit; cursor: pointer;
  }
  button.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
  button:disabled { opacity: .5; cursor: default; }
  select, input {
    font: inherit; font-size: 13px; padding: 6px 8px; border-radius: 8px;
    border: 1px solid rgba(128,128,128,.45); background: transparent; color: inherit;
  }
  .row { display: flex; gap: 8px; align-items: center; margin-bottom: 8px; flex-wrap: wrap; }
  .row select { flex: 1; min-width: 160px; }
  .row input[type=number] { width: 76px; }
  label { font-size: 12.5px; opacity: .8; display: block; margin: 10px 0 4px; }
  .bar-row { display: grid; grid-template-columns: minmax(90px, 1fr) 2fr auto; gap: 8px; align-items: center; margin: 5px 0; font-size: 13px; }
  .bar-track { height: 14px; border-radius: 4px; background: rgba(128,128,128,.18); overflow: hidden; }
  .bar-fill { height: 100%; background: #2563eb; border-radius: 4px; }
  .msg { margin-top: 10px; font-size: 13px; white-space: pre-wrap; }
  .err { color: #dc2626; }
  @media (prefers-color-scheme: dark) { .err { color: #f87171; } }
`;
