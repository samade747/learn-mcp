// Copies the demo company's sales data (loaded by migration 0004) into a
// real company, so a signed-in account has something to ask about. Takes
// the target org_id as an argument because that id lives in D1 (Better
// Auth's organization table), not in Neon — a migration can't know it.
//
// Usage: node --env-file=.dev.vars db/seed-company.mjs <org_id>
import { Client } from "pg";

const DEMO_ORG_ID = "org-demo-stockroom";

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
    await client.query("BEGIN");

    await client.query(
      `INSERT INTO customers (org_id, name, email, city)
       SELECT $1, name, email, city FROM customers WHERE org_id = $2
       ON CONFLICT (org_id, email) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID]
    );

    await client.query(
      `INSERT INTO categories (org_id, name)
       SELECT $1, name FROM categories WHERE org_id = $2
       ON CONFLICT (org_id, name) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID]
    );

    await client.query(
      `INSERT INTO products (org_id, category_id, name, price)
       SELECT $1, c2.category_id, p.name, p.price
       FROM products p
       JOIN categories c1 ON c1.org_id = $2 AND c1.category_id = p.category_id
       JOIN categories c2 ON c2.org_id = $1 AND c2.name = c1.name
       WHERE p.org_id = $2
       ON CONFLICT (org_id, name) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID]
    );

    await client.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date)
       SELECT $1, o.order_id, c2.customer_id, o.order_date
       FROM orders o
       JOIN customers c1 ON c1.org_id = $2 AND c1.customer_id = o.customer_id
       JOIN customers c2 ON c2.org_id = $1 AND c2.email = c1.email
       WHERE o.org_id = $2
       ON CONFLICT (org_id, order_id) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID]
    );

    await client.query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, unit_price, quantity)
       SELECT $1, oi.order_id, oi.line_no, p2.product_id, oi.unit_price, oi.quantity
       FROM order_items oi
       JOIN products p1 ON p1.org_id = $2 AND p1.product_id = oi.product_id
       JOIN products p2 ON p2.org_id = $1 AND p2.name = p1.name
       WHERE oi.org_id = $2
       ON CONFLICT (org_id, order_id, line_no) DO NOTHING`,
      [targetOrgId, DEMO_ORG_ID]
    );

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
