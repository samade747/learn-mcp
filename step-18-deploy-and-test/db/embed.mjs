// Loads db/policies/<org_id>.txt into policy_documents/policy_passages for
// the production branches, using the real bge-m3 model so the stored
// embeddings are comparable with a real question at search time (the
// deployed Worker's search_sales_policy never uses the test embedder).
// evals/run-retrieval.mjs reuses loadDocument() below with the test
// embedder instead, against the dev branches, for a CI-safe check.
//
// Runs on your machine, not inside the Worker, so it calls Workers AI
// directly over HTTPS rather than through an `AI` binding. The token it
// needs is named WORKERS_AI_API_TOKEN, not CLOUDFLARE_API_TOKEN, because
// Wrangler reads that second name for deploys too — keeping them separate
// means rotating one never breaks the other.
//
// Usage: node --env-file=.dev.vars db/embed.mjs
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Client } from "pg";
import { parsePolicyDocument } from "./policy-parser.mjs";
import { embedReal } from "./embedder.mjs";
import { connectionStringFor } from "./tenant-routing.mjs";

export const DOCUMENT_ID = "sales-policy";
export const POLICIES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "policies");

async function setTenant(client, orgId) {
  await client.query("SELECT set_config('app.tenant_id', $1, false)", [orgId]);
}

/**
 * Replaces one company's sales-policy document with the passages from
 * db/policies/<orgId>.txt, embedding each with `embedFn(text)`. Exported
 * so evals/run-retrieval.mjs can load the same content with the test
 * embedder, against the dev branches, without duplicating this logic.
 */
export async function loadDocument(client, embedFn, orgId) {
  const text = readFileSync(path.join(POLICIES_DIR, `${orgId}.txt`), "utf8");
  const passages = parsePolicyDocument(text);

  await setTenant(client, orgId);
  await client.query("BEGIN");
  try {
    const { rows } = await client.query(
      `INSERT INTO policy_documents (org_id, document_id, version) VALUES ($1, $2, 1)
       ON CONFLICT (org_id, document_id) DO UPDATE SET version = policy_documents.version + 1
       RETURNING version`,
      [orgId, DOCUMENT_ID]
    );
    await client.query(`DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`, [orgId, DOCUMENT_ID]);

    for (const passage of passages) {
      const embedding = await embedFn(passage.content);
      await client.query(
        `INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5)`,
        [orgId, DOCUMENT_ID, passage.line, passage.content, `[${embedding.join(",")}]`]
      );
    }

    await client.query("COMMIT");
    console.log(`${orgId}: loaded ${passages.length} passages (version ${rows[0].version})`);
    return passages.length;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

/**
 * Loads every db/policies/*.txt file into whichever database each org
 * actually routes to (`connectionStringFor`), opening a second connection
 * only when that's a different database than `sharedClient`'s own.
 */
export async function loadAllDocuments(sharedClient, embedFn, urlPrefix) {
  const sharedUrl = process.env[urlPrefix];
  for (const fileName of readdirSync(POLICIES_DIR)) {
    const orgId = fileName.replace(/\.txt$/, "");
    const connectionString = await connectionStringFor(sharedClient, orgId, urlPrefix);
    if (connectionString === sharedUrl) {
      await loadDocument(sharedClient, embedFn, orgId);
      continue;
    }
    const client = new Client({ connectionString });
    client.on("error", (err) => console.error("Postgres connection error:", err));
    await client.connect();
    try {
      await loadDocument(client, embedFn, orgId);
    } finally {
      await client.end();
    }
  }
}

async function main() {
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

  try {
    await loadAllDocuments(sharedClient, (text) => embedReal(accountId, apiToken, text), "DATABASE_URL");
  } finally {
    await sharedClient.end();
  }
}

// Only run main() when this file is executed directly (`npm run embed`),
// not when evals/run-retrieval.mjs imports loadDocument/loadAllDocuments.
if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
