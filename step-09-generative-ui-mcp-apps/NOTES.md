# Step 09: Generative UI with MCP Apps

Live MCP URL: https://learn-mcp-step-09.maryamsohail.workers.dev/mcp

## What this step does

Until now my server answered in text. A page of orders in a chat
is hard to read, and a sales breakdown as JSON lines is worse.
Step 09 gives the server a face: three fixed React widgets that
render inside the chat in Claude and ChatGPT. An orders table with
a Next page button, a sales chart, and an order-entry form. The
model picks the screen by picking the tool, and each widget shows
only the signed-in company's data.

This is the fixed-screen end of the three ways to make a screen:
the screens are written by me, in advance, and the model only
chooses which one fits the request and fills it with data. The
model never writes HTML. Composing screens from approved parts is
step 19, and open model-written screens are out of scope because
they are hard to keep safe.

Everything else carries over unchanged from step 08: the same
accounts, the same two companies, the same D1 auth database, the
same two Neon databases behind the tenant router, the same
row-level security, and all fifteen step 08 tools. Step 09 is a
new Worker, learn-mcp-step-09, beside the step 07 and 08 ones.
There is no new migration in this step.

## How a tool gets a screen

An MCP App has two registrations that meet in the host. The
widget is a resource: my server registers three ui:// resources
(orders-table.html, sales-chart.html, order-form.html) with the
MCP Apps mime type text/html;profile=mcp-app. The tool points at
its widget through _meta.ui.resourceUri: list_orders points at
the orders table, get_sales_summary at the sales chart, and the
new open_order_form tool at the order form. Sixteen tools in
total now.

When the model calls one of those tools, the host fetches the
widget resource, renders it in a sandboxed iframe inside the
chat, and pipes the tool result into it. The widget reads that
result through the standard ext-apps App class (ontoolresult) and
renders it with React. The tool itself still returns its full
text answer and structured content, exactly as before. That is
the fallback that makes this safe to ship: a host without the
apps surface ignores the widget link and shows the text, and the
model can keep reasoning from the text either way.

The widgets are bundled into self-contained HTML files
(scripts/build-widgets.mjs, esbuild) with React and the ext-apps
bridge inlined, because the iframe sandbox blocks CDN scripts.
The generated bundles are committed in src/widgets.generated.ts,
so deploying never needs a widget build first. Each bundle is
about 850 KB before compression, most of it React, which is the
honest cost of a real screen; the text answer stays small.

## Two-way: widgets call tools back

Two widgets talk back through the host with app.callServerTool.
The orders table's Next page button calls list_orders again with
the cursor from the previous page. The order form's submit calls
create_order with the customer, products and quantities the user
picked. open_order_form itself is read-only: it returns this
company's customers and catalog to fill the form's dropdowns, and
its text answer lists them too, so without the widget the model
can still ask for the details and call create_order itself.

The important part is what does not change. A widget never sees a
token and never makes a network call. Its tool call goes through
the host to the same server, with the same verified token, and
the server re-resolves the company and re-checks membership on
that call exactly like a model-made call. create_order validates
the customer, products and quantities again on the server, so the
form cannot write into another company or skip validation, even
if someone tampered with the widget. No tool accepts org_id or
user_id, and a test checks that across all sixteen tools.

## Portability: one standard, two clients

I used only the standard @modelcontextprotocol/ext-apps APIs,
nothing Claude-specific and nothing ChatGPT-specific, no
window.openai calls. The same three widgets should render in
both clients. The widgets follow the host's light or dark theme
through CSS color-scheme, keep to system fonts, and carry labels
on every form control. Where the two clients behave differently,
the live results below record what I actually saw instead of what
the docs promise.

## What was measured where, honestly

- Tenancy suite (npm test, first part): 52 checks, 52 passed,
  0 failed, on embedded Postgres in the Asia/Karachi timezone.
  The four new checks prove through the real MCP server that the
  three tools link their widgets in _meta, the three ui://
  resources are registered, the orders table resource is a
  self-contained MCP App bundle with the right mime type, and
  open_order_form returns the company's own 9 customers and
  11 products. The original 48 checks still pass: sixteen tools,
  no org_id or user_id input, paging, member gates, demotion and
  removal on the next call.
- Retrieval suite: 17 checks, 17 passed, 0 failed. Eval:
  found in top three 10/10, correct abstentions 2/2. Step 08
  behaviour is unchanged.
- Widget suite (tests/widgets/run.ts): 9 checks, 9 passed,
  0 failed. The bundles are self-contained with no external
  script or stylesheet the sandbox would block, carry the
  ext-apps host bridge, and the callbacks reuse list_orders and
  create_order.
- Typecheck clean.
- What local testing could NOT prove: that Claude or ChatGPT
  actually renders these iframes, that the host pipes the tool
  result in the shape the widget expects, or that the form's
  submit callback completes in a real chat. Only the live run
  below proves that. I would rather write that here than claim a
  render I did not see.

One lesson carried from step 08, written down so it is not
repeated: steps 07, 08 and 09 share one auth database, so they
must share one BETTER_AUTH_SECRET. A fresh secret in step 08
broke the token endpoint because the stored JWKS private key is
encrypted with the step 07 secret. Step 09 reuses the same secret
value on purpose.

## Live results (12 Dec 2026, my own PC and accounts)

- [x] npm test on my own PC: tenancy suite 52 checks, 52 passed,
      0 failed. Retrieval suite 17/17. Widget suite 9/9.
      Typecheck clean.
- [x] Deployed learn-mcp-step-09 with the same BETTER_AUTH_SECRET
      value as steps 07 and 08, and the Claude connector
      connected first try this time.
- [x] Claude, my company (shared tier): the orders table widget
      rendered in the chat, showing 10 of 51 matching orders
      worth 638,740 PKR, and the Next page button inside the
      widget paged to the next 10 through list_orders. The sales
      chart widget rendered sales by month, 51 orders, 638,740
      PKR total, October the best month at 81,960 PKR. The order
      form widget opened with my 9 customers and 11 products, and
      submitting it inside the widget created ORD-2026-053 for
      Al-Noor Traders, 1 Basmati Rice 5kg, total 1,450 PKR,
      validated server-side by create_order.
- [x] Claude, the enterprise account: the orders table showed
      only the enterprise company's orders, 10 of 51 worth
      637,640 PKR, including its own ORD-2026-052 for Gulshan
      Grocery, 2,550 PKR, dated 2026-12-11. The shared company's
      ORD-2026-052 for Korangi Supplies never appeared. Same
      widget, same tool, each company sees only its own rows.
- [x] ChatGPT: the orders table widget rendered in the chat too,
      10 of 51 matching orders, 638,740 PKR, with the Next page
      button, and ChatGPT also repeated the page as text below
      the widget. No rendering difference that mattered: both
      hosts render the same standard MCP App.
- [x] Screenshots saved: claude.png (orders table widget) and
      chatgpt.png (orders table widget) in the step folder, more
      proof in the screenshots folder: sales chart, order form,
      the created order, enterprise orders, and a Next page.
