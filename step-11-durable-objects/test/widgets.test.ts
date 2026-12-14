import { env } from "cloudflare:workers";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { buildServer } from "../src/index";

/**
 * Proves the widget wiring itself, not what a widget renders (that needs a
 * real client's iframe sandbox — see the step README's cross-client
 * checklist): every widget-linked tool actually carries the resourceUri the
 * host needs to pick a widget, and every ui:// resource it points at is
 * actually registered and serves the MCP Apps mime type.
 */
describe("widget-linked tools and resources", () => {
  const identity = {
    userId: "user-widget-check",
    orgId: "org-widget-check",
    role: "admin" as const,
    tier: "shared" as const,
    databaseBinding: "HYPERDRIVE",
  };
  const handler = createMcpHandler(() => buildServer(env as any, identity));

  async function rpc(method: string, params: Record<string, unknown> = {}, name?: string) {
    const res = await handler.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": method,
          ...(name ? { "Mcp-Name": name } : {}),
        } as Record<string, string>,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: method,
          method,
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
            ...params,
          },
        }),
      })
    );
    return res.json<{ result?: Record<string, unknown> }>();
  }

  function resourceUriOf(tool: { _meta?: Record<string, unknown> }): string | undefined {
    const meta = tool._meta as { ui?: { resourceUri?: string }; "ui/resourceUri"?: string } | undefined;
    return meta?.ui?.resourceUri ?? meta?.["ui/resourceUri"];
  }

  it("list_orders, get_sales_summary and new_order_form each point at their own widget", async () => {
    const body = await rpc("tools/list");
    const tools = (body.result?.tools ?? []) as Array<{ name: string; _meta?: Record<string, unknown> }>;
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));

    expect(resourceUriOf(byName.list_orders)).toBe("ui://widgets/orders-table.html");
    expect(resourceUriOf(byName.get_sales_summary)).toBe("ui://widgets/sales-chart.html");
    expect(resourceUriOf(byName.new_order_form)).toBe("ui://widgets/order-form.html");
  });

  it("every widget resource it points at is registered with the MCP Apps mime type", async () => {
    const body = await rpc("resources/list");
    const resources = (body.result?.resources ?? []) as Array<{ uri: string; mimeType?: string }>;
    const byUri = Object.fromEntries(resources.map((r) => [r.uri, r]));

    for (const uri of ["ui://widgets/orders-table.html", "ui://widgets/sales-chart.html", "ui://widgets/order-form.html"]) {
      expect(byUri[uri]?.mimeType).toBe("text/html;profile=mcp-app");
    }
  });

  it("reading each widget resource returns non-empty, self-contained HTML", async () => {
    for (const uri of ["ui://widgets/orders-table.html", "ui://widgets/sales-chart.html", "ui://widgets/order-form.html"]) {
      const body = await rpc("resources/read", { uri }, uri);
      const contents = (body.result?.contents ?? []) as Array<{ text?: string }>;
      expect(contents[0]?.text).toContain("<!doctype html>");
      expect(contents[0]?.text?.length ?? 0).toBeGreaterThan(1000);
    }
  });
});
