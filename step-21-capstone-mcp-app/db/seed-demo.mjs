// Loads the demo company's own inventory data directly (suppliers,
// products, supplier terms, and an opening stock receipt for each
// product). db/seed-company.mjs then copies this demo company's data into
// any other signed-in company, the same two-phase pattern step 20's own
// seed-company.mjs used for sales data.
//
// Usage: node --env-file=.dev.vars db/seed-demo.mjs
import { Client } from "pg";

export const DEMO_ORG_ID = "org-demo-stockroom-inventory";

const SUPPLIERS = [
  { name: "Acme Wholesale", contact_email: "orders@acmewholesale.example", lead_time_days: 5 },
  { name: "Northwind Distributors", contact_email: "sales@northwind.example", lead_time_days: 10 },
];

const PRODUCTS = [
  { sku: "SKU-100", name: "Cardboard Box (Small)", unit: "each", reorder_point: 50, reorder_qty: 200, opening_qty: 180 },
  { sku: "SKU-101", name: "Cardboard Box (Large)", unit: "each", reorder_point: 30, reorder_qty: 100, opening_qty: 20 },
  { sku: "SKU-102", name: "Packing Tape", unit: "roll", reorder_point: 40, reorder_qty: 150, opening_qty: 95 },
  { sku: "SKU-103", name: "Bubble Wrap", unit: "roll", reorder_point: 15, reorder_qty: 50, opening_qty: 8 },
  { sku: "SKU-104", name: "Shipping Labels", unit: "box", reorder_point: 20, reorder_qty: 80, opening_qty: 60 },
];

// supplier index (into SUPPLIERS), product sku, cost in cents, moq
const SUPPLIER_PRODUCTS = [
  [0, "SKU-100", 45, 50],
  [0, "SKU-101", 90, 25],
  [0, "SKU-102", 320, 10],
  [1, "SKU-103", 280, 10],
  [1, "SKU-104", 1500, 5],
];

async function setTenant(client, orgId) {
  await client.query("SELECT set_config('app.tenant_id', $1, false)", [orgId]);
}

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("DATABASE_URL is not set. Run with: node --env-file=.dev.vars db/seed-demo.mjs");
    process.exit(1);
  }

  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (err) => console.error("Postgres connection error:", err));
  await client.connect();

  try {
    await setTenant(client, DEMO_ORG_ID);
    await client.query("BEGIN");

    for (const s of SUPPLIERS) {
      await client.query(
        `INSERT INTO suppliers (org_id, name, contact_email, lead_time_days) VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, name) DO NOTHING`,
        [DEMO_ORG_ID, s.name, s.contact_email, s.lead_time_days]
      );
    }

    for (const p of PRODUCTS) {
      await client.query(
        `INSERT INTO products (org_id, sku, name, unit, reorder_point, reorder_qty) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, sku) DO NOTHING`,
        [DEMO_ORG_ID, p.sku, p.name, p.unit, p.reorder_point, p.reorder_qty]
      );
    }

    for (const [supplierIdx, sku, costCents, moq] of SUPPLIER_PRODUCTS) {
      const supplierName = SUPPLIERS[supplierIdx].name;
      await client.query(
        `INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost_cents, moq)
         SELECT $1, s.supplier_id, p.product_id, $4, $5
         FROM suppliers s, products p
         WHERE s.org_id = $1 AND s.name = $2 AND p.org_id = $1 AND p.sku = $3
         ON CONFLICT (org_id, supplier_id, product_id) DO NOTHING`,
        [DEMO_ORG_ID, supplierName, sku, costCents, moq]
      );
    }

    for (const p of PRODUCTS) {
      await client.query(
        `INSERT INTO stock_movements (org_id, product_id, delta_qty, reason, created_by)
         SELECT $1, product_id, $3, 'receipt', 'seed-demo.mjs'
         FROM products WHERE org_id = $1 AND sku = $2`,
        [DEMO_ORG_ID, p.sku, p.opening_qty]
      );
    }

    await client.query("COMMIT");
    console.log(`Seeded demo inventory data for ${DEMO_ORG_ID}.`);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    await client.end();
  }
}

// Guarded so importing DEMO_ORG_ID (db/seed-company.mjs does this) never
// re-runs the seed as a side effect -- stock_movements has no unique key to
// make a repeat run idempotent, so an unguarded import silently doubled the
// demo company's stock on every seed-company.mjs run.
if (import.meta.url === `file://${process.argv[1]}`.replace(/\\/g, "/").replace(/^file:\/\/\//, "file://")) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
