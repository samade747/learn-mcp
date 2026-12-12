// Measures search_sales_policy's retrieval quality against evals/retrieval.json
// (book lesson 19.16): for each question, is the expected passage in the
// top three, and does the tool abstain exactly where it should?
//
// Two modes, both driven by EMBEDDINGS_MODE (same variable the Worker
// itself reads, src/embeddings.ts):
//   - EMBEDDINGS_MODE=test (the default in .dev.vars): the deterministic
//     test embedder, against the dev branches (TEST_DATABASE_URL /
//     TEST_DATABASE_URL_ENTERPRISE). Needs no network or Cloudflare
//     login, so this is what CI runs, and its numbers are compared
//     against evals/retrieval-baseline.json — a drop fails the build.
//   - Any other value: the real bge-m3 model, against the production
//     branches (DATABASE_URL / DATABASE_URL_ENTERPRISE) — the same data
//     `npm run embed` loaded. Run this to tune SIMILARITY_THRESHOLD
//     (src/search.ts) against real embeddings; it only reports numbers,
//     it never fails the build.
//
// Usage: node --env-file=.dev.vars evals/run-retrieval.mjs [--update-baseline]
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Client } from "pg";
import { loadAllDocuments } from "../db/embed.mjs";
import { embedReal, embedTest } from "../db/embedder.mjs";
import { connectionStringFor } from "../db/tenant-routing.mjs";

// Mirrors src/search.ts's SIMILARITY_THRESHOLD. Kept in sync by hand (the
// two files can't share a module across the Worker-bundle boundary) —
// prompt 7 tunes both together against the real model's numbers.
const SIMILARITY_THRESHOLD = 0.6;

const EVALS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BASELINE_PATH = path.join(EVALS_DIR, "retrieval-baseline.json");

async function searchTop3(client, orgId, embedding) {
  const vector = `[${embedding.join(",")}]`;
  await client.query("SELECT set_config('app.tenant_id', $1, false)", [orgId]);
  const { rows } = await client.query(
    `SELECT document_id AS document, line, 1 - (embedding <=> $1) AS similarity
     FROM policy_passages WHERE org_id = $2 ORDER BY embedding <=> $1 LIMIT 3`,
    [vector, orgId]
  );
  return rows.map((r) => ({ ...r, similarity: Number(r.similarity) }));
}

async function clientFor(sharedClient, sharedUrl, orgId, urlPrefix) {
  const url = await connectionStringFor(sharedClient, orgId, urlPrefix);
  if (url === sharedUrl) return sharedClient;
  const client = new Client({ connectionString: url });
  client.on("error", (err) => console.error("Postgres connection error:", err));
  await client.connect();
  return client;
}

async function main() {
  const isTestMode = process.env.EMBEDDINGS_MODE === "test";
  const urlPrefix = isTestMode ? "TEST_DATABASE_URL" : "DATABASE_URL";
  const sharedUrl = process.env[urlPrefix];
  if (!sharedUrl) {
    console.error(`${urlPrefix} is not set.`);
    process.exit(1);
  }

  let embedFn;
  if (isTestMode) {
    embedFn = (text) => embedTest(text);
  } else {
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
    const apiToken = process.env.WORKERS_AI_API_TOKEN;
    if (!accountId || !apiToken) {
      console.error("Real-model mode needs CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN.");
      process.exit(1);
    }
    embedFn = (text) => embedReal(accountId, apiToken, text);
  }

  const sharedClient = new Client({ connectionString: sharedUrl });
  sharedClient.on("error", (err) => console.error("Postgres connection error:", err));
  await sharedClient.connect();

  const openClients = new Map();
  try {
    // Make sure the target database actually has the policy content
    // loaded — the dev branches start empty, and this keeps the eval
    // runnable with no manual setup step.
    await loadAllDocuments(sharedClient, embedFn, urlPrefix);

    const questions = JSON.parse(readFileSync(path.join(EVALS_DIR, "retrieval.json"), "utf8"));
    const answerable = questions.filter((q) => q.expected !== "abstain");
    const abstainable = questions.filter((q) => q.expected === "abstain");
    let foundInTop3 = 0;
    let abstentionCorrect = 0;

    for (const q of questions) {
      let client = openClients.get(q.orgId);
      if (!client) {
        client = await clientFor(sharedClient, sharedUrl, q.orgId, urlPrefix);
        openClients.set(q.orgId, client);
      }
      const embedding = await embedFn(q.question);
      const top3 = await searchTop3(client, q.orgId, embedding);
      const bestSimilarity = top3[0]?.similarity ?? -1;
      const shouldAbstain = bestSimilarity < SIMILARITY_THRESHOLD;

      if (q.expected === "abstain") {
        if (shouldAbstain) abstentionCorrect++;
      } else {
        // found-in-top-3 measures ranking quality on its own, independent
        // of the abstain threshold (abstentions are measured separately,
        // on the abstain-only questions above).
        const hit = top3.some((p) => p.document === q.expected.document && p.line === q.expected.line);
        if (hit) foundInTop3++;
        else console.log(`  MISS: "${q.question}" (${q.orgId}) — expected ${JSON.stringify(q.expected)}, got ${JSON.stringify(top3)}`);
      }
    }

    const foundInTop3Rate = foundInTop3 / answerable.length;
    const abstentionAccuracy = abstentionCorrect / abstainable.length;
    console.log(`\nfound-in-top-3: ${foundInTop3}/${answerable.length} (${(foundInTop3Rate * 100).toFixed(0)}%)`);
    console.log(`abstentions correct: ${abstentionCorrect}/${abstainable.length} (${(abstentionAccuracy * 100).toFixed(0)}%)`);

    if (process.argv.includes("--update-baseline")) {
      writeFileSync(BASELINE_PATH, JSON.stringify({ foundInTop3Rate, abstentionAccuracy }, null, 2) + "\n");
      console.log(`Wrote ${BASELINE_PATH}`);
      return;
    }

    if (isTestMode) {
      const baseline = JSON.parse(readFileSync(BASELINE_PATH, "utf8"));
      const regressed = foundInTop3Rate < baseline.foundInTop3Rate || abstentionAccuracy < baseline.abstentionAccuracy;
      if (regressed) {
        console.error(`\nRegression: baseline was found-in-top-3 ${baseline.foundInTop3Rate}, abstentions ${baseline.abstentionAccuracy}.`);
        process.exit(1);
      }
    }
  } finally {
    for (const client of openClients.values()) {
      if (client !== sharedClient) await client.end();
    }
    await sharedClient.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
