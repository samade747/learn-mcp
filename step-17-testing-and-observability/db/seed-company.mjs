// Copies the demo company's sales data (loaded by migration 0004) into a
// real company, so a signed-in account has something to ask about. Takes
// the target org_id as an argument because that id lives in D1 (Better
// Auth's organization table), not in Neon — a migration can't know it.
//
// Copies products' name/price/description only, never description_embedding
// (found during step 17's manual eval pass, E21: find_products returned []
// for every query against a freshly seeded company). Run
// `node --env-file=.dev.vars db/embed-products.mjs <org_id>` right after
// this script for find_products to actually work — it needs a real
// Workers AI–scoped WORKERS_AI_API_TOKEN, not the placeholder value.
//
// Row-level security (0007_row_level_security.sql) makes ONE company's rows
// visible at a time (book lesson 19.9, "one company per transaction"), so
// the copy runs in two scoped phases: read while scoped to the demo company,
// then write while scoped to the target company, matching rows by
// name/email rather than by id (ids differ per company anyway).
//
// But this script connects as the Neon owner role, which is a member of
// neon_superuser and so has BYPASSRLS: FORCE ROW LEVEL SECURITY does not
// apply to it, and set_config alone filters nothing. Every query below
// therefore names org_id explicitly, in each table and each join, the same
// way db/embed-products.mjs does. RLS is the server's guard (app_connector
// has no BYPASSRLS); explicit filters are this script's.
//
// Usage: node --env-file=.dev.vars db/seed-company.mjs <org_id>
import { Client } from "pg";

const DEMO_ORG_ID = "org-demo-stockroom";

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
    const { rows: customers } = await client.query("SELECT name, email, city FROM customers WHERE org_id = $1", demo);
    const { rows: categories } = await client.query("SELECT name FROM categories WHERE org_id = $1", demo);
    const { rows: products } = await client.query(
      `SELECT p.name, p.price, p.description, c.name AS category_name
       FROM products p JOIN categories c ON c.org_id = p.org_id AND c.category_id = p.category_id
       WHERE p.org_id = $1`,
      demo
    );
    const { rows: orders } = await client.query(
      `SELECT o.order_id, o.order_date, c.email AS customer_email
       FROM orders o JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       WHERE o.org_id = $1`,
      demo
    );
    const { rows: orderItems } = await client.query(
      `SELECT oi.order_id, oi.line_no, p.name AS product_name, oi.unit_price, oi.quantity
       FROM order_items oi JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE oi.org_id = $1`,
      demo
    );

    // Phase 2: write it all, scoped to the target company. Each insert
    // resolves the ids it needs (category_id, customer_id, product_id) by
    // joining against rows already inserted in this same phase — all of
    // them visible because they're all the target company's own rows now.
    await setTenant(client, targetOrgId);
    await client.query("BEGIN");

    for (const c of customers) {
      await client.query(
        `INSERT INTO customers (org_id, name, email, city) VALUES ($1, $2, $3, $4) ON CONFLICT (org_id, email) DO NOTHING`,
        [targetOrgId, c.name, c.email, c.city]
      );
    }
    for (const c of categories) {
      await client.query(`INSERT INTO categories (org_id, name) VALUES ($1, $2) ON CONFLICT (org_id, name) DO NOTHING`, [
        targetOrgId,
        c.name,
      ]);
    }
    for (const p of products) {
      await client.query(
        `INSERT INTO products (org_id, category_id, name, price, description)
         SELECT $1, category_id, $3, $4, $5 FROM categories WHERE org_id = $1 AND name = $2
         ON CONFLICT (org_id, name) DO NOTHING`,
        [targetOrgId, p.category_name, p.name, p.price, p.description]
      );
    }
    for (const o of orders) {
      await client.query(
        `INSERT INTO orders (org_id, order_id, customer_id, order_date)
         SELECT $1, $2, customer_id, $4 FROM customers WHERE org_id = $1 AND email = $3
         ON CONFLICT (org_id, order_id) DO NOTHING`,
        [targetOrgId, o.order_id, o.customer_email, o.order_date]
      );
    }
    for (const oi of orderItems) {
      await client.query(
        `INSERT INTO order_items (org_id, order_id, line_no, product_id, unit_price, quantity)
         SELECT $1, $2, $3, product_id, $5, $6 FROM products WHERE org_id = $1 AND name = $4
         ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
        [targetOrgId, oi.order_id, oi.line_no, oi.product_name, oi.unit_price, oi.quantity]
      );
    }

    await client.query("COMMIT");
    console.log(`Copied ${DEMO_ORG_ID}'s sales data into ${targetOrgId}.`);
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
