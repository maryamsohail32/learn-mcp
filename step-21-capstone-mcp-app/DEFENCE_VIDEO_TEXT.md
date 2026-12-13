# Step 21 Defence Video Text

Defence video: https://youtu.be/rMH5vS2AfRE
Demo video: https://youtu.be/QHe5g2zCYaI

# Step 21 Defence Script FINAL: Stockroom Inventory Capstone

Record in your own voice, after the live Claude and ChatGPT checks pass.
About 7 to 9 minutes, plus the separate 3 minute demo. Result first,
static frames, screenshots large and readable, close-ups only on the
part being discussed. If a live number differs from this script, say
the live number. Never claim a client feature loaded if it did not.

## 1. Hook
[Screen: weekly stock check, low flags visible, large.]
"Twenty steps ago I had never built an MCP server. This is the
product those steps became. A distributor's staff ask one question
in Claude: what is running low? They get the answer, a suggested
reorder, and a purchase order a manager approves in one line. No
new dashboard to learn, no new login. I am Maryam Sohail Ahmed,
and this is Stockroom Inventory, my capstone."

## 2. Result first, end to end
[Screen: setup stock, stock check, purchase order, approve, receive.]
"Here is the whole weekly cycle, live. Demo stock is set up.
The stock check flags what is low and suggests the reorder from
Karachi Wholesale Co. I create a purchase order for 20 bags of
Wheat Flour 10kg, 22,000 PKR. It waits as a draft, because
spending money needs a manager. The manager approves. The
delivery is received, stock rises by exactly 20, and a stock
movement records why. Then, on the same connector and the same
login, a sales question and the plan and usage answer. One
connector for the business, because that is what a client
actually wants. Every screen the model chose also exists as
plain text, so a client that does not render widgets yet still
gets the job done. That fallback rule runs through the whole
product, and my NOTES record what each client really did,
including the times tools did not load in the first chat after
reconnecting."

## 3. One tool end to end
[Screen: create_purchase_order result, then refusal if captured.]
"Trace create_purchase_order. The model sends product and
quantity only, never a company id. There is no company input to
forge. The server resolves company and role from the verified
token, re-reads membership from the database on every request,
checks the write rate limit, then writes in one transaction on
that company's database with row-level security set. Unknown
product or bad quantity: a clear refusal, nothing written.
Approval is admin only. Receiving adds stock and writes the
movement in the same transaction, so stock and its history can
never disagree. And background work re-checks authority when it
runs, not only when it is queued. I proved that live in the bulk
import fix: an import started by someone removed mid-import is
refused, and each imported order emits its own event, which I
verified in the live event list."

## 4. The tenant-isolation decision
[Screen: enterprise not-found for the shared purchase order.]
"Two companies share tables, separated by forced row-level
security with org_id in every key. One enterprise customer sits
on a dedicated Neon database behind the same router. Shared
plus RLS for most companies, because it is cheaper and simpler
to run. Dedicated only where a customer requires it. Watch:
signed in as the enterprise company, I approve the shared
company's purchase order id. Not found, the same answer as a
made-up id, so even the existence of another company's order
does not leak. My cross-tenant suite proves this 53 ways,
including a query with its WHERE clause removed, and I ran the
full suite set on my own PC before this capstone. One honest
limit from Step 07 stays in my NOTES: a member invitation was
accepted live, but the client offers no company switch, so the
live member refusal is proven in the test suite, not on screen.
I would rather show you that sentence than hide it."

## 5. Judgment, extras, price
"The capstone grades judgment, so I will defend my choices.
Every extra kept earns its place. Search by meaning answers
with citations or abstains, 15 percent cap for one company, 8
for the other, never mixed. Skills carry a per-company
playbook. Durable Objects hold drafts and exact rate limits.
Queues and Events do background work without duplicates.
Workflows run the month-end report that waits for a manager.
Billing checks usage on every call, and when Stripe test
checkout is not configured, the upgrade refuses honestly
instead of pretending. What I left out: SSO, because no
customer asked for it, and a fresh capstone database, honestly,
because reusing the proven auth and tenant databases kept every
earlier step live, and that mattered more than purity. Price:
15,000 PKR per company per month, for a weekly reorder cycle a
shop trusts. One avoided stock-out is worth more than that,
and my running cost on free tiers is near zero."

## 6. The journey and close
"Four lessons built this. Step 4: a stolen valid token works
until expiry, so expiry and fresh role checks matter. Step 7:
a timezone bug skipped one order, and only my own PC caught
it. Step 8: never generate a fresh secret against a shared
auth database. Step 10: never claim a skill loaded when the
client did not load it. That honesty is in every NOTES file,
the gaps included. Stockroom Inventory: ask what is low,
approve the reorder, receive the stock, and never see another
company's data. Thank you, I am ready for questions."

Practice: why shared RLS; where company id comes from; member
approving; receive in one transaction; extras to cut first;
free evals meaning; what breaks at 100 companies; 15,000 PKR
reasoning; fresh database left out; member-gate honest limit;
bulk import authority re-check; client fallback rule.

## Recording checklist (do not read aloud)
1. Live checks first: Claude shared full PO cycle, enterprise
   not-found on same PO id, ChatGPT shared stock check and PO.
2. Screenshots large and readable: stock check, PO created,
   approved, received, enterprise not-found.
3. Record in your own voice, one chapter at a time is fine.
4. Upload unlisted, link at top of step-21 NOTES.md, full
   spoken text in DEFENCE_VIDEO_TEXT.md, commit and push.
5. Final form update: last step 21, fork URL, live
   https://learn-mcp-step-21.maryamsohail.workers.dev/mcp
   Screenshot of the submitted form, before 13 Dec 23:59 PKT.
