import type { Client } from "pg";

export interface ProductMatch {
  productId: number;
  sku: string;
  name: string;
  unit: string;
  currentQty: number;
}

/** Plain name/SKU search (ILIKE), not search-by-meaning — NOTES.md records
 * why this product leaves pgvector out: its tools answer structured
 * questions, not open-ended ones against a document corpus. */
export async function findProducts(client: Client, orgId: string, query: string): Promise<ProductMatch[]> {
  const { rows } = await client.query<{ product_id: number; sku: string; name: string; unit: string; current_qty: string }>(
    `SELECT p.product_id, p.sku, p.name, p.unit,
            COALESCE((SELECT SUM(sm.delta_qty) FROM stock_movements sm WHERE sm.org_id = p.org_id AND sm.product_id = p.product_id), 0) AS current_qty
     FROM products p
     WHERE p.org_id = $1 AND (p.name ILIKE '%' || $2 || '%' OR p.sku ILIKE '%' || $2 || '%')
     ORDER BY p.name
     LIMIT 50`,
    [orgId, query]
  );
  return rows.map((r) => ({ productId: r.product_id, sku: r.sku, name: r.name, unit: r.unit, currentQty: Number(r.current_qty) }));
}

export interface StockLevel {
  productId: number;
  sku: string;
  name: string;
  unit: string;
  currentQty: number;
  reorderPoint: number;
  reorderQty: number;
  low: boolean;
}

export async function listStock(client: Client, orgId: string): Promise<StockLevel[]> {
  const { rows } = await client.query<{
    product_id: number;
    sku: string;
    name: string;
    unit: string;
    reorder_point: number;
    reorder_qty: number;
    current_qty: string;
  }>(
    `SELECT p.product_id, p.sku, p.name, p.unit, p.reorder_point, p.reorder_qty,
            COALESCE(SUM(sm.delta_qty), 0) AS current_qty
     FROM products p
     LEFT JOIN stock_movements sm ON sm.org_id = p.org_id AND sm.product_id = p.product_id
     WHERE p.org_id = $1
     GROUP BY p.product_id, p.sku, p.name, p.unit, p.reorder_point, p.reorder_qty
     ORDER BY p.name`,
    [orgId]
  );
  return rows.map((r) => ({
    productId: r.product_id,
    sku: r.sku,
    name: r.name,
    unit: r.unit,
    currentQty: Number(r.current_qty),
    reorderPoint: r.reorder_point,
    reorderQty: r.reorder_qty,
    low: Number(r.current_qty) <= r.reorder_point,
  }));
}

export interface AdjustStockResult {
  productId: number;
  previousQty: number;
  newQty: number;
  deltaQty: number;
}

/** A direct write to the number everything else (low-stock flags, the
 * dashboard's stock value) is computed from -- why adjust_stock confirms
 * first in src/index.ts, unlike a read. */
export async function adjustStock(client: Client, orgId: string, productId: number, deltaQty: number, createdBy: string): Promise<AdjustStockResult> {
  const { rows: productRows } = await client.query(`SELECT 1 FROM products WHERE org_id = $1 AND product_id = $2`, [orgId, productId]);
  if (productRows.length === 0) throw new Error(`Product ${productId} not found in this company.`);
  const { rows: beforeRows } = await client.query<{ qty: string }>(
    `SELECT COALESCE(SUM(delta_qty), 0) AS qty FROM stock_movements WHERE org_id = $1 AND product_id = $2`,
    [orgId, productId]
  );
  const previousQty = Number(beforeRows[0].qty);
  await client.query(`INSERT INTO stock_movements (org_id, product_id, delta_qty, reason, created_by) VALUES ($1, $2, $3, 'adjustment', $4)`, [
    orgId,
    productId,
    deltaQty,
    createdBy,
  ]);
  return { productId, previousQty, newQty: previousQty + deltaQty, deltaQty };
}

export interface SupplierSummary {
  supplierId: number;
  name: string;
  contactEmail: string;
  leadTimeDays: number;
}

export async function listSuppliers(client: Client, orgId: string): Promise<SupplierSummary[]> {
  const { rows } = await client.query<{ supplier_id: number; name: string; contact_email: string; lead_time_days: number }>(
    `SELECT supplier_id, name, contact_email, lead_time_days FROM suppliers WHERE org_id = $1 ORDER BY name`,
    [orgId]
  );
  return rows.map((r) => ({ supplierId: r.supplier_id, name: r.name, contactEmail: r.contact_email, leadTimeDays: r.lead_time_days }));
}

export interface SupplierTerm {
  productId: number;
  sku: string;
  productName: string;
  unitCostCents: number;
  moq: number;
}

export async function getSupplierTerms(client: Client, orgId: string, supplierId: number): Promise<SupplierTerm[]> {
  const { rows } = await client.query<{ product_id: number; sku: string; name: string; unit_cost_cents: number; moq: number }>(
    `SELECT p.product_id, p.sku, p.name, sp.unit_cost_cents, sp.moq
     FROM supplier_products sp
     JOIN products p ON p.org_id = sp.org_id AND p.product_id = sp.product_id
     WHERE sp.org_id = $1 AND sp.supplier_id = $2
     ORDER BY p.name`,
    [orgId, supplierId]
  );
  return rows.map((r) => ({ productId: r.product_id, sku: r.sku, productName: r.name, unitCostCents: r.unit_cost_cents, moq: r.moq }));
}

export interface PurchaseOrderFormOptions {
  suppliers: { supplierId: number; name: string }[];
  products: { productId: number; sku: string; name: string }[];
}

export async function listPurchaseOrderFormOptions(client: Client, orgId: string): Promise<PurchaseOrderFormOptions> {
  const { rows: suppliers } = await client.query<{ supplier_id: number; name: string }>(
    `SELECT supplier_id, name FROM suppliers WHERE org_id = $1 ORDER BY name`,
    [orgId]
  );
  const { rows: products } = await client.query<{ product_id: number; sku: string; name: string }>(
    `SELECT product_id, sku, name FROM products WHERE org_id = $1 ORDER BY name`,
    [orgId]
  );
  return {
    suppliers: suppliers.map((s) => ({ supplierId: s.supplier_id, name: s.name })),
    products: products.map((p) => ({ productId: p.product_id, sku: p.sku, name: p.name })),
  };
}

export interface PurchaseOrderInput {
  supplierId: number;
  items: { productId: number; quantity: number }[];
}

export interface PurchaseOrderResult {
  poId: number;
  supplierId: number;
  supplierName: string;
  status: string;
  totalCostCents: number;
  lines: { productId: number; productName: string; qty: number; unitCostCents: number }[];
}

/**
 * Creates a purchase order straight into pending_approval -- this product
 * has no separate "submit for approval" step beyond the draft itself
 * (NOTES.md: a Workflow with a wait was left out as technology without a
 * need). Priced at the supplier's CURRENT terms, copied into
 * purchase_order_lines at creation time so a later price change never
 * rewrites what was actually agreed (same deliberate copy the sales
 * assistant's own order_items.unit_price makes).
 */
export async function createPurchaseOrder(client: Client, orgId: string, input: PurchaseOrderInput, createdBy: string): Promise<PurchaseOrderResult> {
  const { rows: supplierRows } = await client.query<{ name: string }>(`SELECT name FROM suppliers WHERE org_id = $1 AND supplier_id = $2`, [
    orgId,
    input.supplierId,
  ]);
  if (supplierRows.length === 0) throw new Error(`Supplier ${input.supplierId} not found in this company.`);

  const lines: { productId: number; productName: string; qty: number; unitCostCents: number }[] = [];
  for (const item of input.items) {
    const { rows: termRows } = await client.query<{ name: string; unit_cost_cents: number; moq: number }>(
      `SELECT p.name, sp.unit_cost_cents, sp.moq
       FROM supplier_products sp JOIN products p ON p.org_id = sp.org_id AND p.product_id = sp.product_id
       WHERE sp.org_id = $1 AND sp.supplier_id = $2 AND sp.product_id = $3`,
      [orgId, input.supplierId, item.productId]
    );
    if (termRows.length === 0) {
      throw new Error(`Product ${item.productId} has no agreed terms with supplier ${input.supplierId}.`);
    }
    if (item.quantity < termRows[0].moq) {
      throw new Error(`Product ${item.productId} needs at least ${termRows[0].moq} units from this supplier (minimum order quantity).`);
    }
    lines.push({ productId: item.productId, productName: termRows[0].name, qty: item.quantity, unitCostCents: termRows[0].unit_cost_cents });
  }

  const { rows: poRows } = await client.query<{ po_id: number }>(
    `INSERT INTO purchase_orders (org_id, supplier_id, status, created_by) VALUES ($1, $2, 'pending_approval', $3) RETURNING po_id`,
    [orgId, input.supplierId, createdBy]
  );
  const poId = poRows[0].po_id;
  let lineNo = 1;
  for (const line of lines) {
    await client.query(
      `INSERT INTO purchase_order_lines (org_id, po_id, line_no, product_id, qty, unit_cost_cents) VALUES ($1, $2, $3, $4, $5, $6)`,
      [orgId, poId, lineNo, line.productId, line.qty, line.unitCostCents]
    );
    lineNo += 1;
  }
  const totalCostCents = lines.reduce((sum, l) => sum + l.qty * l.unitCostCents, 0);
  return { poId, supplierId: input.supplierId, supplierName: supplierRows[0].name, status: "pending_approval", totalCostCents, lines };
}

/** manager-only in src/index.ts (identity.role === "admin"); re-checks the
 * PO is still pending_approval so a double-approve or an approve on an
 * already-cancelled order is refused, not silently repeated. */
export async function approvePurchaseOrder(client: Client, orgId: string, poId: number, approvedBy: string): Promise<boolean> {
  const { rows } = await client.query<{ status: string }>(`SELECT status FROM purchase_orders WHERE org_id = $1 AND po_id = $2`, [orgId, poId]);
  if (rows.length === 0) throw new Error(`Purchase order ${poId} not found in this company.`);
  if (rows[0].status !== "pending_approval") return false;
  await client.query(`UPDATE purchase_orders SET status = 'approved', approved_by = $3, approved_at = now() WHERE org_id = $1 AND po_id = $2`, [
    orgId,
    poId,
    approvedBy,
  ]);
  return true;
}

export interface PurchaseOrderSummary {
  poId: number;
  supplierId: number;
  supplierName: string;
  status: string;
  totalCostCents: number;
  createdAt: string;
}

export async function listPurchaseOrders(client: Client, orgId: string, limit: number): Promise<PurchaseOrderSummary[]> {
  const { rows } = await client.query<{
    po_id: number;
    supplier_id: number;
    supplier_name: string;
    status: string;
    total_cost_cents: string;
    created_at: string;
  }>(
    `SELECT po.po_id, po.supplier_id, s.name AS supplier_name, po.status, po.created_at,
            COALESCE((SELECT SUM(pol.qty * pol.unit_cost_cents) FROM purchase_order_lines pol WHERE pol.org_id = po.org_id AND pol.po_id = po.po_id), 0) AS total_cost_cents
     FROM purchase_orders po
     JOIN suppliers s ON s.org_id = po.org_id AND s.supplier_id = po.supplier_id
     WHERE po.org_id = $1
     ORDER BY po.created_at DESC
     LIMIT $2`,
    [orgId, limit]
  );
  return rows.map((r) => ({
    poId: r.po_id,
    supplierId: r.supplier_id,
    supplierName: r.supplier_name,
    status: r.status,
    totalCostCents: Number(r.total_cost_cents),
    createdAt: new Date(r.created_at).toISOString(),
  }));
}

export interface DashboardOverview {
  lowStockCount: number;
  openPurchaseOrders: number;
  stockValueCents: number;
}

/** The one call for a "how's the stockroom doing" question: low-stock
 * count, open POs, and stock value (current qty times each product's
 * cheapest known supplier cost) -- a dashboard's job is to answer that in
 * one call, not make the model assemble it from list_stock and
 * list_purchase_orders itself. */
export async function getDashboardOverview(client: Client, orgId: string): Promise<DashboardOverview> {
  const { rows: lowStockRows } = await client.query<{ count: string }>(
    `SELECT COUNT(*) AS count FROM (
       SELECT p.product_id, COALESCE(SUM(sm.delta_qty), 0) AS qty, p.reorder_point
       FROM products p LEFT JOIN stock_movements sm ON sm.org_id = p.org_id AND sm.product_id = p.product_id
       WHERE p.org_id = $1 GROUP BY p.product_id, p.reorder_point
     ) t WHERE qty <= reorder_point`,
    [orgId]
  );
  const { rows: openPoRows } = await client.query<{ count: string }>(
    `SELECT COUNT(*) AS count FROM purchase_orders WHERE org_id = $1 AND status IN ('draft', 'pending_approval', 'approved', 'sent')`,
    [orgId]
  );
  const { rows: valueRows } = await client.query<{ value: string }>(
    `SELECT COALESCE(SUM(qty.current_qty * COALESCE(cost.min_cost, 0)), 0) AS value
     FROM (
       SELECT p.product_id, COALESCE(SUM(sm.delta_qty), 0) AS current_qty
       FROM products p LEFT JOIN stock_movements sm ON sm.org_id = p.org_id AND sm.product_id = p.product_id
       WHERE p.org_id = $1 GROUP BY p.product_id
     ) qty
     LEFT JOIN (
       SELECT product_id, MIN(unit_cost_cents) AS min_cost FROM supplier_products WHERE org_id = $1 GROUP BY product_id
     ) cost ON cost.product_id = qty.product_id`,
    [orgId]
  );
  return {
    lowStockCount: Number(lowStockRows[0].count),
    openPurchaseOrders: Number(openPoRows[0].count),
    stockValueCents: Number(valueRows[0].value),
  };
}
