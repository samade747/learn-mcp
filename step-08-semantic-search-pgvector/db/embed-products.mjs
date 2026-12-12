// Fills products.description_embedding from products.description (set by
// migration 0012) for every org_id that has products in a database, using
// the real bge-m3 model so the stored embeddings are comparable with a
// real find_products question at search time.
//
// Usage: node --env-file=.dev.vars db/embed-products.mjs <org_id> [org_id...]
import { Client } from "pg";
import { embedReal } from "./embedder.mjs";
import { connectionStringFor } from "./tenant-routing.mjs";

async function setTenant(client, orgId) {
  await client.query("SELECT set_config('app.tenant_id', $1, false)", [orgId]);
}

async function embedProductsFor(client, embedFn, orgId) {
  // Scoped by an explicit org_id filter, not RLS alone: these scripts
  // connect as the Neon owner role (BYPASSRLS), the same reason
  // db/seed-company.mjs's writes always name org_id explicitly rather
  // than leaning on set_config — RLS only protects the Worker's own
  // app_connector connection, never an admin script's.
  await setTenant(client, orgId);
  const { rows } = await client.query(
    `SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL AND description_embedding IS NULL`,
    [orgId]
  );
  for (const p of rows) {
    const embedding = await embedFn(p.description);
    await client.query(`UPDATE products SET description_embedding = $1 WHERE org_id = $2 AND product_id = $3`, [
      `[${embedding.join(",")}]`,
      orgId,
      p.product_id,
    ]);
  }
  console.log(`${orgId}: embedded ${rows.length} product description(s)`);
}

async function main() {
  const orgIds = process.argv.slice(2);
  if (orgIds.length === 0) {
    console.error("Usage: node --env-file=.dev.vars db/embed-products.mjs <org_id> [org_id...]");
    process.exit(1);
  }

  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const apiToken = process.env.WORKERS_AI_API_TOKEN;
  const sharedUrl = process.env.DATABASE_URL;
  if (!accountId || !apiToken || !sharedUrl) {
    console.error("CLOUDFLARE_ACCOUNT_ID, WORKERS_AI_API_TOKEN and DATABASE_URL must all be set.");
    process.exit(1);
  }

  const sharedClient = new Client({ connectionString: sharedUrl });
  sharedClient.on("error", (err) => console.error("Postgres connection error:", err));
  await sharedClient.connect();

  const embedFn = (text) => embedReal(accountId, apiToken, text);
  try {
    for (const orgId of orgIds) {
      const connectionString = await connectionStringFor(sharedClient, orgId, "DATABASE_URL");
      if (connectionString === sharedUrl) {
        await embedProductsFor(sharedClient, embedFn, orgId);
        continue;
      }
      const client = new Client({ connectionString });
      client.on("error", (err) => console.error("Postgres connection error:", err));
      await client.connect();
      try {
        await embedProductsFor(client, embedFn, orgId);
      } finally {
        await client.end();
      }
    }
  } finally {
    await sharedClient.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
