# Cross-client test plan: claude.ai, Claude Desktop, ChatGPT

Same server, three hosts. Run the same prompts in each client
and record what actually happens. Clients differ: tools may not
load in the first chat after reconnecting (open a new chat),
widgets render in Claude and ChatGPT, skills/tasks/events
support is partial. Record behaviour honestly, never claim a
feature loaded when it did not.

## Setup per client

- claude.ai: remove old connector, add custom connector
  https://learn-mcp-step-19.maryamsohail.workers.dev/mcp named
  learn-mcp-step-19, sign in maryamsohailahmed@gmail.com.
- Claude Desktop: same URL and account if installed; if not
  installed, record that honestly instead of claiming it.
- ChatGPT: custom MCP server, same URL, OAuth, same account.

## Prompts (shared company, then enterprise check)

1. Orders widget: "Use learn-mcp-step-19 to list my latest 10
   orders." Expect the orders table widget and totals.
2. Policy cite: "Use learn-mcp-step-19: can I give a customer a
   12 percent discount?" Expect a cited Sales Policy answer.
3. Policy abstain: "Use learn-mcp-step-19: does the policy
   cover office wifi?" Expect an honest abstention.
4. Create order (one write): "Use learn-mcp-step-19 to create
   an order for Korangi Supplies: 1 x Sugar 5kg." Expect an
   order number. Counts once toward the 20-per-minute limit.
5. Draft: add, view, clear with confirmation (step 16 flow).
6. Report task: generate 2026 report, approve, published.
7. Events: subscribe, list recent events.
8. Audit: list_audit_log as admin.
9. Enterprise isolation: reconnect as
   maryam786sohail@gmail.com, ask for the shared order/report
   id from above. Expect not found, every time.

## Record

For each client: date, account, which prompts passed, widget
rendered or text only, any tools-not-loaded retry, screenshots
claude.png and chatgpt.png from the production URL.
