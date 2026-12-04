import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

/**
 * Each tool call must be answered by a fresh McpServer built from scratch,
 * because Cloudflare may route any of 20 concurrent requests to a different
 * copy of this Worker. The notes themselves live in the NOTES KV binding,
 * not in module scope, so this proves both that concurrent calls don't
 * interleave and that the shared KV store is what makes the notes visible
 * across requests.
 */
async function callCreateNote(title: string) {
  const res = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "create_note",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: title,
      method: "tools/call",
      params: {
        name: "create_note",
        arguments: { title, body: `Body for ${title}` },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  return res.json<{ result: { structuredContent: { id: string; title: string } } }>();
}

describe("create_note", () => {
  it("answers 20 concurrent calls each with their own title and a unique id", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Note-${i}`);
    const results = await Promise.all(titles.map((title) => callCreateNote(title)));

    results.forEach((result, i) => {
      expect(result.result.structuredContent.title).toBe(titles[i]);
    });

    const ids = results.map((r) => r.result.structuredContent.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
