import type { Client } from "pg";

/**
 * The lowest similarity (1 - cosine distance) a passage must reach to be
 * returned at all. Below it, search_sales_policy abstains instead of
 * handing back the closest wrong rule. Tuned against bge-m3 and the
 * retrieval question set (evals/run-retrieval.mjs): answerable questions
 * score 0.69-0.83, questions the policies don't cover score 0.55-0.57 —
 * 0.6 sits cleanly between the two. Exported so retuning touches one
 * line, not the query itself.
 */
export const SIMILARITY_THRESHOLD = 0.6;

export interface PolicyMatch {
  document: string;
  line: number;
  content: string;
  similarity: number;
}

/**
 * Finds the company's own policy passages closest in meaning to the
 * question's embedding. The WHERE org_id = $2 is belt-and-suspenders, the
 * same as every query in src/sales.ts: row-level security (0010's
 * tenant_isolation policy) already scopes this to the signed-in company
 * even if this filter were removed, since the caller always runs inside
 * forTenant's transaction with app.tenant_id set.
 */
export async function searchSalesPolicy(client: Client, orgId: string, embedding: number[]): Promise<PolicyMatch[]> {
  const vector = `[${embedding.join(",")}]`;
  const { rows } = await client.query(
    `SELECT document_id AS document, line, content, 1 - (embedding <=> $1) AS similarity
     FROM policy_passages
     WHERE org_id = $2
     ORDER BY embedding <=> $1
     LIMIT 3`,
    [vector, orgId]
  );
  return rows.map((row) => ({ ...row, similarity: Number(row.similarity) }));
}

export interface ProductMatch {
  productId: number;
  name: string;
  description: string;
  similarity: number;
}

/**
 * Finds the company's own products closest in meaning to a free-text
 * query ("something for keeping vaccines cold"), by their description.
 * A product with no description yet (description_embedding IS NULL)
 * can't match anything and is excluded rather than sorted arbitrarily.
 */
export async function findProducts(client: Client, orgId: string, embedding: number[]): Promise<ProductMatch[]> {
  const vector = `[${embedding.join(",")}]`;
  const { rows } = await client.query(
    `SELECT product_id AS "productId", name, description, 1 - (description_embedding <=> $1) AS similarity
     FROM products
     WHERE org_id = $2 AND description_embedding IS NOT NULL
     ORDER BY description_embedding <=> $1
     LIMIT 5`,
    [vector, orgId]
  );
  return rows.map((row) => ({ ...row, similarity: Number(row.similarity) }));
}

export interface PassageToStore {
  line: number;
  content: string;
  embedding: number[];
}

/**
 * Replaces a document's passages for one company in one go: bump the
 * document's version, delete its old passages, insert the new ones. The
 * caller runs this inside forTenant's own transaction, so a failure
 * midway rolls back the whole replacement rather than leaving half an
 * old and half a new document live.
 */
export async function replacePolicyDocument(
  client: Client,
  orgId: string,
  documentId: string,
  passages: PassageToStore[]
): Promise<number> {
  const { rows } = await client.query(
    `INSERT INTO policy_documents (org_id, document_id, version) VALUES ($1, $2, 1)
     ON CONFLICT (org_id, document_id) DO UPDATE SET version = policy_documents.version + 1
     RETURNING version`,
    [orgId, documentId]
  );
  await client.query(`DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2`, [orgId, documentId]);
  for (const passage of passages) {
    await client.query(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding) VALUES ($1, $2, $3, $4, $5)`,
      [orgId, documentId, passage.line, passage.content, `[${passage.embedding.join(",")}]`]
    );
  }
  return rows[0].version;
}
