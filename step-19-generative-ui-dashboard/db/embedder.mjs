// Shared by db/embed.mjs and evals/run-retrieval.mjs: the real embedder
// (calls Workers AI directly over HTTPS, since these are plain Node
// scripts outside the Worker bundle) and the deterministic test embedder,
// kept in one place so both scripts always embed the same way. Mirrors
// src/embeddings.ts, which the Worker itself uses — same algorithm, two
// copies, because the Worker bundle and these standalone scripts can't
// share a module across that boundary.
const DIMENSIONS = 1024;

export async function embedReal(accountId, apiToken, text) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/@cf/baai/bge-m3`, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
    body: JSON.stringify({ text: [text] }),
  });
  const body = await response.json();
  if (!response.ok || !body.result?.data?.[0]) {
    throw new Error(`Workers AI embed failed: ${JSON.stringify(body)}`);
  }
  const vector = body.result.data[0];
  if (vector.length !== DIMENSIONS) {
    throw new Error(`Expected ${DIMENSIONS} dimensions, got ${vector.length}`);
  }
  return vector;
}

export function embedTest(text) {
  const vector = new Array(DIMENSIONS).fill(0);
  const words = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  for (const word of words) {
    const hash = hashString(word);
    const bucket = hash % DIMENSIONS;
    const sign = hash & 0x1 ? 1 : -1;
    vector[bucket] += sign;
  }
  const magnitude = Math.sqrt(vector.reduce((sum, v) => sum + v * v, 0));
  return magnitude === 0 ? vector : vector.map((v) => v / magnitude);
}

function hashString(value) {
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
