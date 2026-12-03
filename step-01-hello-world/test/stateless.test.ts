import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

/**
 * Each tool call must be answered by a fresh McpServer built from scratch,
 * because Cloudflare may route any of 20 concurrent requests to a different
 * copy of this Worker. If the McpServer were built once at module scope
 * instead of inside the factory passed to createMcpHandler, every call would
 * share the same server instance, and under real concurrency (not simulated
 * here, since SELF.fetch runs in one isolate) requests could interleave and
 * one response could pick up state meant for another.
 */
async function callGreet(name: string) {
  const res = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2026-07-28",
      "Mcp-Method": "tools/call",
      "Mcp-Name": "greet",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: name,
      method: "tools/call",
      params: {
        name: "greet",
        arguments: { name },
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  return res.json<{ result: { structuredContent: { greeting: string } } }>();
}

describe("greet", () => {
  it("answers 20 concurrent calls each with their own name", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Person-${i}`);
    const results = await Promise.all(names.map((name) => callGreet(name)));

    results.forEach((result, i) => {
      expect(result.result.structuredContent.greeting).toContain(names[i]);
    });
  });
});
