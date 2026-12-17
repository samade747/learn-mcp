// One-off: embeds this org's product descriptions by calling the temp
// local Worker (.tmp-embed-worker, running via `wrangler dev --remote`)
// instead of the Workers AI REST API directly, since the REST API token
// wasn't authorizing. Usage: node --env-file=.dev.vars db/embed-via-tmp-worker.mjs <org_id>
import { Client } from "pg";

const orgId = process.argv[2];
if (!orgId) {
  console.error("Usage: node --env-file=.dev.vars db/embed-via-tmp-worker.mjs <org_id>");
  process.exit(1);
}

const client = new Client({ connectionString: process.env.DATABASE_URL });
await client.connect();
try {
  await client.query("SELECT set_config('app.tenant_id', $1, false)", [orgId]);
  const { rows } = await client.query(
    "SELECT product_id, description FROM products WHERE org_id = $1 AND description IS NOT NULL AND description_embedding IS NULL",
    [orgId]
  );
  if (rows.length === 0) {
    console.log("Nothing to embed.");
    process.exit(0);
  }
  const res = await fetch("http://127.0.0.1:58123/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ texts: rows.map((r) => r.description) }),
  });
  if (!res.ok) throw new Error(`tmp worker returned ${res.status}: ${await res.text()}`);
  const { vectors } = await res.json();
  for (let i = 0; i < rows.length; i++) {
    const vectorLiteral = `[${vectors[i].join(",")}]`;
    await client.query("UPDATE products SET description_embedding = $1 WHERE org_id = $2 AND product_id = $3", [
      vectorLiteral,
      orgId,
      rows[i].product_id,
    ]);
  }
  console.log(`Embedded ${rows.length} product description(s) for ${orgId}.`);
} finally {
  await client.end();
}
