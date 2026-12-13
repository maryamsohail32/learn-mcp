// Stockroom Inventory (step 21 capstone): stock levels, reorder
// suggestions and purchase orders on the same tenant data layer.
// Every query carries org_id and runs under forced RLS, so one
// company can never see or move another company's stock.
import type { TenantDataLayer } from "./router";

export interface StockRow {
  product: string; quantity: number; reorder_point: number;
  supplier: string | null; low: boolean; suggested_order: number;
}

type Row = Record<string, unknown>;
const rows = (v: unknown) => v as Row[];

export async function listStock(data: TenantDataLayer, lowOnly = false): Promise<StockRow[]> {
  const found = rows(await data.run((tx) => tx.query(
    `SELECT p.name AS product, COALESCE(s.quantity,0) AS quantity,
            COALESCE(s.reorder_point,10) AS reorder_point, sup.name AS supplier
     FROM products p
     LEFT JOIN stock_levels s ON s.org_id=p.org_id AND s.product_id=p.product_id
     LEFT JOIN suppliers sup ON sup.org_id=s.org_id AND sup.supplier_id=s.supplier_id
     WHERE p.org_id=$1 ORDER BY p.name`, [data.orgId])));
  return found.map((r) => {
    const quantity = Number(r.quantity), reorder = Number(r.reorder_point);
    return { product: String(r.product), quantity, reorder_point: reorder,
      supplier: r.supplier ? String(r.supplier) : null,
      low: quantity <= reorder,
      suggested_order: quantity <= reorder ? Math.max(reorder * 2 - quantity, 1) : 0 };
  }).filter((r) => !lowOnly || r.low);
}

export async function seedDemoStock(data: TenantDataLayer): Promise<string> {
  return data.run(async (tx) => {
    await tx.query(
      `INSERT INTO suppliers (org_id,supplier_id,name,lead_days,terms)
       VALUES ($1,'sup-demo','Karachi Wholesale Co',3,'Net 14 days, free delivery over 50,000 PKR')
       ON CONFLICT (org_id,supplier_id) DO NOTHING`, [data.orgId]);
    const products = rows(await tx.query(
      `SELECT product_id,name FROM products WHERE org_id=$1 ORDER BY name`, [data.orgId]));
    let n = 0;
    for (const p of products) {
      const qty = n % 3 === 0 ? 4 : 40 + n; // every third product starts low
      await tx.query(
        `INSERT INTO stock_levels (org_id,product_id,quantity,reorder_point,supplier_id)
         VALUES ($1,$2,$3,10,'sup-demo') ON CONFLICT (org_id,product_id) DO NOTHING`,
        [data.orgId, String(p.product_id), qty]);
      n++;
    }
    return `Demo stock ready for ${n} products with supplier Karachi Wholesale Co. Products already stocked were left unchanged.`;
  });
}

export async function createPurchaseOrder(
  data: TenantDataLayer, productName: string, quantity: number
): Promise<{ po_id: string; total: number; supplier: string }> {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10000)
    throw new Error("Quantity must be a whole number from 1 to 10000. Nothing was created.");
  return data.run(async (tx) => {
    const found = rows(await tx.query(
      `SELECT p.product_id,p.unit_price,sup.supplier_id,sup.name AS supplier
       FROM products p
       LEFT JOIN stock_levels s ON s.org_id=p.org_id AND s.product_id=p.product_id
       LEFT JOIN suppliers sup ON sup.org_id=s.org_id AND sup.supplier_id=s.supplier_id
       WHERE p.org_id=$1 AND lower(p.name)=lower($2)`, [data.orgId, productName]));
    const row = found[0];
    if (!row) throw new Error(`Product "${productName}" was not found in your company catalog. Nothing was created.`);
    if (!row.supplier_id) throw new Error(`No supplier is linked to "${productName}" yet. Run the demo stock setup or link a supplier first. Nothing was created.`);
    const poId = `PO-${Date.now().toString(36).toUpperCase()}`;
    const total = Number(row.unit_price) * quantity;
    await tx.query(
      `INSERT INTO purchase_orders (org_id,po_id,supplier_id,product_id,quantity,unit_cost,status)
       VALUES ($1,$2,$3,$4,$5,$6,'draft')`,
      [data.orgId, poId, String(row.supplier_id), String(row.product_id), quantity, Number(row.unit_price)]);
    return { po_id: poId, total, supplier: String(row.supplier) };
  });
}

export async function transitionPurchaseOrder(
  data: TenantDataLayer, poId: string, action: "approve" | "receive"
): Promise<string> {
  return data.run(async (tx) => {
    const found = rows(await tx.query(
      `SELECT po_id,product_id,quantity,status FROM purchase_orders WHERE org_id=$1 AND po_id=$2`,
      [data.orgId, poId]));
    const po = found[0];
    if (!po) throw new Error(`Purchase order ${poId} was not found in your company.`);
    if (action === "approve") {
      if (po.status !== "draft") throw new Error(`Purchase order ${poId} is ${po.status}, only a draft can be approved. Nothing changed.`);
      await tx.query(`UPDATE purchase_orders SET status='approved' WHERE org_id=$1 AND po_id=$2`, [data.orgId, poId]);
      return `Purchase order ${poId} approved. It can now be received when the delivery arrives.`;
    }
    if (po.status !== "approved") throw new Error(`Purchase order ${poId} is ${po.status}, only an approved order can be received. Nothing changed.`);
    await tx.query(`UPDATE purchase_orders SET status='received' WHERE org_id=$1 AND po_id=$2`, [data.orgId, poId]);
    await tx.query(
      `INSERT INTO stock_levels (org_id,product_id,quantity,reorder_point)
       VALUES ($1,$2,$3,10) ON CONFLICT (org_id,product_id)
       DO UPDATE SET quantity=stock_levels.quantity+EXCLUDED.quantity, updated_at=now()`,
      [data.orgId, String(po.product_id), Number(po.quantity)]);
    await tx.query(
      `INSERT INTO stock_movements (org_id,movement_id,product_id,delta,reason)
       VALUES ($1,$2,$3,$4,$5)`,
      [data.orgId, `mov-${poId}`, String(po.product_id), Number(po.quantity), `Received ${poId}`]);
    return `Delivery received for ${poId}: stock increased by ${po.quantity}.`;
  });
}
