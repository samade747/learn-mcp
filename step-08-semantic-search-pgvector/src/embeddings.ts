const DIMENSIONS = 1024;

export interface EmbeddingEnv {
  AI: Ai;
  EMBEDDINGS_MODE?: string;
}

/**
 * Embeds one piece of text as a 1,024-number vector, for storing in a
 * `vector(1024)` column or for comparing against one by cosine distance.
 * A question and the passages it's compared against must always come
 * from the same embedder (real or test) — embeddings from different
 * models aren't comparable at all, not even roughly.
 */
export async function embed(env: EmbeddingEnv, text: string): Promise<number[]> {
  const vector = env.EMBEDDINGS_MODE === "test" ? testEmbed(text) : await realEmbed(env, text);
  if (vector.length !== DIMENSIONS) {
    throw new Error(`Embedding had ${vector.length} dimensions, expected ${DIMENSIONS}`);
  }
  return vector;
}

async function realEmbed(env: EmbeddingEnv, text: string): Promise<number[]> {
  const result = await env.AI.run("@cf/baai/bge-m3", { text: [text] });
  const vector = (result as { data: number[][] }).data[0];
  if (!vector) {
    throw new Error("bge-m3 returned no embedding");
  }
  return vector;
}

/**
 * A deterministic stand-in for bge-m3, used only when EMBEDDINGS_MODE is
 * "test" (scripts/test.mjs sets it for `npm test` and CI, never for
 * `npm run dev` or the deployed Worker). Needs no network and no
 * Cloudflare login, and the same text always gets the same vector.
 *
 * Uses the "hashing trick": each word hashes to one of 1,024 buckets with
 * a +1 or -1 sign, and the buckets are summed and normalized to unit
 * length. Texts sharing more words land closer together by cosine
 * distance, which is enough structure for the retrieval evals to tell a
 * relevant passage from an irrelevant one without a real model.
 */
function testEmbed(text: string): number[] {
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

function hashString(value: string): number {
  let hash = 2166136261; // FNV-1a offset basis
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}
