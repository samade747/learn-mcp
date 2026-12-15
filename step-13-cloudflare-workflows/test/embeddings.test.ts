import { describe, expect, it } from "vitest";
import { embed } from "../src/embeddings";

/**
 * Covers the test embedder directly (EMBEDDINGS_MODE=test, set by
 * scripts/test.mjs for this whole run) since it's new logic the real
 * model's own correctness doesn't tell us anything about.
 */
describe("embed (test embedder)", () => {
  it("always returns exactly 1024 dimensions", async () => {
    const vector = await embed({ AI: {} as Ai, EMBEDDINGS_MODE: "test" }, "a short sentence");
    expect(vector).toHaveLength(1024);
  });

  it("is deterministic: the same text embeds to the same vector", async () => {
    const env = { AI: {} as Ai, EMBEDDINGS_MODE: "test" };
    const a = await embed(env, "discounts above 20% require approval");
    const b = await embed(env, "discounts above 20% require approval");
    expect(a).toEqual(b);
  });

  it("gives different texts different vectors", async () => {
    const env = { AI: {} as Ai, EMBEDDINGS_MODE: "test" };
    const a = await embed(env, "returns are accepted within 30 days");
    const b = await embed(env, "cold storage items ship on dry ice");
    expect(a).not.toEqual(b);
  });

  it("gives texts sharing words a smaller cosine distance than unrelated texts", async () => {
    const env = { AI: {} as Ai, EMBEDDINGS_MODE: "test" };
    const question = await embed(env, "approval discount limit");
    const related = await embed(env, "the approval discount limit matters a lot for finance");
    const unrelated = await embed(env, "cold storage seal broken items shipped");

    const cosineDistance = (x: number[], y: number[]) => 1 - x.reduce((sum, v, i) => sum + v * y[i], 0);
    expect(cosineDistance(question, related)).toBeLessThan(cosineDistance(question, unrelated));
  });
});
