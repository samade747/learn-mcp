import { describe, expect, it } from "vitest";
// Plain JS, run directly by Node (db/embed.mjs) outside the Worker bundle,
// so it has no declaration file.
// @ts-expect-error - see above
import { parsePolicyDocument } from "../db/policy-parser.mjs";

describe("parsePolicyDocument", () => {
  it("splits numbered lines into line/content pairs", () => {
    const passages = parsePolicyDocument("1. First rule.\n2. Second rule.\n");
    expect(passages).toEqual([
      { line: 1, content: "First rule." },
      { line: 2, content: "Second rule." },
    ]);
  });

  it("skips blank lines", () => {
    const passages = parsePolicyDocument("1. First rule.\n\n2. Second rule.\n");
    expect(passages).toHaveLength(2);
  });

  it("throws on a line that isn't numbered", () => {
    expect(() => parsePolicyDocument("1. First rule.\nnot numbered\n")).toThrow();
  });
});
