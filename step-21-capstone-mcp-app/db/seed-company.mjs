// Copies the demo company's inventory data (loaded by db/seed-demo.mjs)
// into a real company, so a signed-in account has something to ask about.
// Takes the target org_id as an argument because that id lives in D1
// (Better Auth's organization table), not in Neon -- a migration can't
// know it.
//
// Row-level security (0003_row_level_security.sql) makes ONE company's
// rows visible at a time (book lesson 19.9, "one company per
// transaction"), so the copy runs in two scoped phases: read while scoped
// to the demo company, then write while scoped to the target company,
// matching rows by name/sku rather than by id (ids differ per company
// anyway).
//
// This script connects as the Neon owner role, which has BYPASSRLS:
// FORCE ROW LEVEL SECURITY does not apply to it, and set_config alone
// filters nothing. Every query below therefore names org_id explicitly,
// in each table and each join. RLS is the server's guard (app_connector
// has no BYPASSRLS); explicit filters are this script's.
//
// Usage: node --env-file=.dev.vars db/seed-company.mjs <org_id>
import { Client } from "pg";
import { DEMO_ORG_ID } from "./seed-demo.mjs";

async function setTenant(client, orgId) {
  // Session-level (is_local = false), not per-transaction: this script
  // holds one dedicated connection for its whole run, not a pooled one, so
  // there's no risk of the setting leaking to another request.
  await client.query("SELECT set_config('app.tenant_id', $1, false)", [orgId]);
}

async function main() {
  const targetOrgId = process.argv[2];
  if (!targetOrgId) {
    console.error("Usage: node --env-file=.dev.vars db/seed-company.mjs <org_id>");
    process.exit(1);
  }
  if (targetOrgId === DEMO_ORG_ID) {
    console.error(`${DEMO_ORG_ID} is the demo company itself; nothing to copy.`);
    process.exit(1);
  }

  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("DATABASE_URL is not set.");
    process.exit(1);
  }

  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (err) => console.error("Postgres connection error:", err));
  await client.connect();

  try {
    // Phase 1: read everything needed, scoped to the demo company.
    await setTenant(client, DEMO_ORG_ID);
    const demo = [DEMO_ORG_ID];
    const { rows: suppliers } = await client.query(
      "SELECT name, contact_email, lead_time_days FROM suppliers WHERE org_id = $1",
      demo
    );
    const { rows: products } = await client.query(
      "SELECT sku, name, unit, reorder_point, reorder_qty FROM products WHERE org_id = $1",
      demo
    );
    const { rows: supplierProducts } = await client.query(
      `SELECT s.name AS supplier_name, p.sku, sp.unit_cost_cents, sp.moq
       FROM supplier_products sp
       JOIN suppliers s ON s.org_id = sp.org_id AND s.supplier_id = sp.supplier_id
       JOIN products p ON p.org_id = sp.org_id AND p.product_id = sp.product_id
       WHERE sp.org_id = $1`,
      demo
    );
    const { rows: openingStock } = await client.query(
      `SELECT p.sku, SUM(sm.delta_qty) AS qty
       FROM stock_movements sm
       JOIN products p ON p.org_id = sm.org_id AND p.product_id = sm.product_id
       WHERE sm.org_id = $1
       GROUP BY p.sku`,
      demo
    );

    // Phase 2: write it all, scoped to the target company. Each insert
    // resolves the ids it needs (supplier_id, product_id) by joining
    // against rows already inserted in this same phase -- all of them
    // visible because they're all the target company's own rows now.
    await setTenant(client, targetOrgId);
    await client.query("BEGIN");

    for (const s of suppliers) {
      await client.query(
        `INSERT INTO suppliers (org_id, name, contact_email, lead_time_days) VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, name) DO NOTHING`,
        [targetOrgId, s.name, s.contact_email, s.lead_time_days]
      );
    }
    for (const p of products) {
      await client.query(
        `INSERT INTO products (org_id, sku, name, unit, reorder_point, reorder_qty) VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (org_id, sku) DO NOTHING`,
        [targetOrgId, p.sku, p.name, p.unit, p.reorder_point, p.reorder_qty]
      );
    }
    for (const sp of supplierProducts) {
      await client.query(
        `INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost_cents, moq)
         SELECT $1, s.supplier_id, p.product_id, $4, $5
         FROM suppliers s, products p
         WHERE s.org_id = $1 AND s.name = $2 AND p.org_id = $1 AND p.sku = $3
         ON CONFLICT (org_id, supplier_id, product_id) DO NOTHING`,
        [targetOrgId, sp.supplier_name, sp.sku, sp.unit_cost_cents, sp.moq]
      );
    }
    for (const stock of openingStock) {
      await client.query(
        `INSERT INTO stock_movements (org_id, product_id, delta_qty, reason, created_by)
         SELECT $1, product_id, $3, 'receipt', 'seed-company.mjs'
         FROM products WHERE org_id = $1 AND sku = $2`,
        [targetOrgId, stock.sku, stock.qty]
      );
    }

    await client.query("COMMIT");
    console.log(`Copied ${DEMO_ORG_ID}'s inventory data into ${targetOrgId}.`);
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
