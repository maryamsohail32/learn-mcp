// Step 21 capstone inventory tests. Fake tenant data layer keyed
// by org, same keys migration 0015 creates. Tenancy suite proves
// the real migration and RLS on embedded Postgres.
import { listStock, seedDemoStock, createPurchaseOrder, transitionPurchaseOrder } from "../../src/inventory";
import type { TenantDataLayer } from "../../src/router";

let passed = 0, failed = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) passed++; else failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

interface Db { products: any[]; stock: Map<string, any>; pos: Map<string, any>; movements: any[] }
function fakeData(orgId: string, dbs: Map<string, Db>): TenantDataLayer {
  const db = dbs.get(orgId)!;
  return { orgId, tier: "shared", bindingName: "HYPERDRIVE",
    run: async (fn) => fn({ query: async (sql: string, p: unknown[] = []) => {
      if (p[0] !== orgId) return []; // RLS stand-in: other org sees nothing
      if (sql.includes("FROM products p") && sql.includes("LEFT JOIN stock_levels") && sql.includes("ORDER BY p.name") && !sql.includes("lower(p.name)"))
        return db.products.map((pr) => { const s = db.stock.get(pr.product_id);
          return { product: pr.name, quantity: s?.quantity ?? 0, reorder_point: s?.reorder_point ?? 10, supplier: s ? "Karachi Wholesale Co" : null }; });
      if (sql.includes("INSERT INTO suppliers")) return [];
      if (sql.includes("SELECT product_id,name FROM products")) return db.products;
      if (sql.includes("INSERT INTO stock_levels") && sql.includes("DO NOTHING")) {
        if (!db.stock.has(String(p[1]))) db.stock.set(String(p[1]), { quantity: p[2], reorder_point: 10 });
        return [];
      }
      if (sql.includes("lower(p.name)")) {
        const pr = db.products.find((x) => x.name.toLowerCase() === String(p[1]).toLowerCase());
        if (!pr) return [];
        const s = db.stock.get(pr.product_id);
        return [{ product_id: pr.product_id, unit_price: pr.unit_price, supplier_id: s ? "sup-demo" : null, supplier: s ? "Karachi Wholesale Co" : null }];
      }
      if (sql.includes("INSERT INTO purchase_orders")) {
        db.pos.set(String(p[1]), { po_id: p[1], product_id: p[3], quantity: p[4], status: "draft" }); return [];
      }
      if (sql.includes("FROM purchase_orders")) { const po = db.pos.get(String(p[1])); return po ? [po] : []; }
      if (sql.includes("status='approved'")) { db.pos.get(String(p[1])).status = "approved"; return []; }
      if (sql.includes("status='received'")) { db.pos.get(String(p[1])).status = "received"; return []; }
      if (sql.includes("INSERT INTO stock_levels")) {
        const s = db.stock.get(String(p[1])) ?? { quantity: 0, reorder_point: 10 };
        s.quantity += Number(p[2]); db.stock.set(String(p[1]), s); return [];
      }
      if (sql.includes("INSERT INTO stock_movements")) { db.movements.push(p); return []; }
      throw new Error(`unexpected SQL: ${sql.slice(0, 70)}`);
    } } as never) };
}

const mk = (): Db => ({ products: [
  { product_id: "p1", name: "Wheat Flour 10kg", unit_price: 1100 },
  { product_id: "p2", name: "Sugar 5kg", unit_price: 620 },
  { product_id: "p3", name: "Basmati Rice 5kg", unit_price: 1450 },
], stock: new Map(), pos: new Map(), movements: [] });
const dbs = new Map([["org-a", mk()], ["org-b", mk()]]);
const A = fakeData("org-a", dbs), B = fakeData("org-b", dbs);

const seedMsg = await seedDemoStock(A);
check("demo stock seeds supplier and levels", seedMsg.includes("3 products"), seedMsg);
const stock = await listStock(A);
check("stock lists all products with supplier", stock.length === 3 && stock.every((s) => s.supplier));
check("low products flagged with suggestion", stock.some((s) => s.low && s.suggested_order > 0));
const lowOnly = await listStock(A, true);
check("low_only filters", lowOnly.length > 0 && lowOnly.every((s) => s.low));
check("company B stock untouched by A seed", (await listStock(B)).every((s) => s.supplier === null));

const po = await createPurchaseOrder(A, "Wheat Flour 10kg", 20);
check("purchase order draft with catalog total", po.total === 22000 && po.po_id.startsWith("PO-"), po.po_id);
let refused = "";
try { await createPurchaseOrder(A, "No Such Product", 5); } catch (e) { refused = String(e); }
check("unknown product refused, nothing created", refused.includes("not found"));
try { await createPurchaseOrder(A, "Sugar 5kg", 0); refused = ""; } catch (e) { refused = String(e); }
check("bad quantity refused", refused.includes("whole number"));
try { await transitionPurchaseOrder(B, po.po_id, "approve"); refused = ""; } catch (e) { refused = String(e); }
check("other company cannot approve A's PO", refused.includes("not found"));
try { await transitionPurchaseOrder(A, po.po_id, "receive"); refused = ""; } catch (e) { refused = String(e); }
check("draft cannot be received before approval", refused.includes("only an approved"));
const before = (await listStock(A)).find((s) => s.product === "Wheat Flour 10kg")!.quantity;
await transitionPurchaseOrder(A, po.po_id, "approve");
const recv = await transitionPurchaseOrder(A, po.po_id, "receive");
const after = (await listStock(A)).find((s) => s.product === "Wheat Flour 10kg")!.quantity;
check("receive adds stock and records movement", after === before + 20 && dbs.get("org-a")!.movements.length === 1, recv);
try { await transitionPurchaseOrder(A, po.po_id, "receive"); refused = ""; } catch (e) { refused = String(e); }
check("double receive refused", refused.includes("only an approved"));

console.log(`\n${passed} checks, ${passed} passed, ${failed} failed.`);
console.log("Inventory stays inside the company, purchase orders follow draft, approve, receive.");
if (failed) process.exit(1);
