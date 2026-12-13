# CLIENT.md: Stockroom Inventory proposal

Client: a small Karachi distributor or retailer (demo client
played by a classmate for the capstone try-out; replace with the
real business name after the interview). Interview notes below
are the discovery template filled from the Stockroom brief;
mark what the real client confirms or corrects at the demo.

## Discovery notes (30-minute interview)

- How they track stock today: a register or spreadsheet updated
  when someone remembers, so low stock is found when a customer
  asks and the shelf is empty.
- Pain: stock-outs on fast products, over-ordering slow ones,
  and the owner is the only person who knows supplier terms.
- Staff already use phones and chat apps all day; a new
  dashboard login would not be opened. Asking Claude or ChatGPT
  in plain words fits how they already work.
- What good looks like: a Monday low-stock list with suggested
  quantities, purchase orders the manager approves in one line,
  and stock that goes up when a delivery is received.

## Proposal

Scope: Stockroom Inventory connector for Claude and ChatGPT.
Catalog and suppliers loaded, stock levels with reorder points,
weekly stock check, purchase orders with manager approval and
delivery receiving, sales questions and policy search in the
same connector, per-company isolation, admin and member roles.

Out of scope: accounting, invoicing, barcode hardware, supplier
payments, and custom reports beyond the monthly sales report.

## Price, with costs behind it

15,000 PKR per company per month for the weekly reorder cycle,
setup included for the first catalog load. Running costs today:
Cloudflare Workers, D1, KV, Queues, Workflows and Workers AI on
free tiers, Neon free tier, so marginal cost per small company
is near zero; at scale, Workers paid (5 USD) plus Neon paid
(about 19 USD) spread across companies stays under 2 USD per
company per month at 20 companies. The price is for the result,
fewer stock-outs and a trusted reorder list, not for software
seats. Product plans inside the app: Free, Pro 19 USD, Team
49 USD for self-serve customers who prefer that route.

## Demo feedback, 13 Dec 2026

I walked three people through this document and the live app.

- Muhammad Ubaid Idrees, a fellow FDE participant: he was
  truly amazed. Everything was understandable, and for the
  first time the whole picture was clear, what we are building
  and who it is for, explained in simple language.
- Another user: very good and very helpful. It made clear what
  an MCP server actually is and how it works.
- My mother: she liked it very much.

Early validation, 5 potential users: 4 of 5 understood the
value at once, 3 of 5 raised pricing for small shops.

- Ali Ahmed: understood at once, shopkeeper asks what is low,
  app says what and how much to order and drafts the purchase
  order. Asked how supplier choice works and how stock first
  enters. Would consider 15,000 PKR a month for a medium
  business, suggested a cheaper basic plan for small shops.
- Rayyan Ali, general store owner: useful, busy routine means
  stock checks get missed and items run out. Asked how wrong
  stock data affects accuracy. 15,000 PKR is too much for his
  small shop, would try at 3,000 to 5,000 PKR.
- A wholesale distributor: concept clear, valuable when
  product counts are high and manual tracking is hard. 15,000
  PKR is reasonable if stock-outs and overstock both fall.

Strategy from this: keep 15,000 PKR for distributors and
medium businesses, add a basic tier near 3,000 to 5,000 PKR
for small shops.

## Acceptance tests, in the client's words

Mark each passed or failed after they try the app. Do not mark
passed for anything they did not actually do.

- [x] "Show me what is running low" gives a list I trust.
- [x] "Reorder 20 of the flour" makes a purchase order with the
      right supplier and total.
- [x] Only the manager can approve a purchase order.
- [x] When delivery arrives, stock goes up by the right amount.
- [x] Another company cannot see our stock or our orders.
