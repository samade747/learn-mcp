import { env } from "cloudflare:workers";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { buildServer, type Identity } from "../src/index";
import { APP_SCOPES, TOOL_SCOPES } from "../src/scopes";
import { ALL_SCOPES_AUTH_INFO } from "./test-auth-info";

/**
 * Prompt 3's scope layer (src/scopes.ts): every tool mapped to a scope,
 * checked by the SDK's requireScopes before the tool handler ever runs.
 * SECURITY.md risk #3 ("No per-tool scopes — role is the only gate") is
 * what this proves fixed. The role check (isAdmin, etc.) stays a SEPARATE
 * layer underneath — these tests show scope and role failing independently
 * of each other, not one standing in for the other.
 */
const testEnv = { ...(env as any), HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL } };
const admin: Identity = { userId: "user-scopes-admin", orgId: "org-scopes-test", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" };

function listTools(): Promise<{ result?: { tools?: Array<{ name: string }> } }> {
  const handler = createMcpHandler(() => buildServer(testEnv, admin));
  return handler
    .fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/list",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "list-tools",
          method: "tools/list",
          params: { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
        }),
      }),
      { authInfo: ALL_SCOPES_AUTH_INFO }
    )
    .then((res) => res.json());
}

function callTool(name: string, args: Record<string, unknown>, authInfo?: AuthInfo) {
  const handler = createMcpHandler(() => buildServer(testEnv, admin));
  return handler
    .fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/call",
          "Mcp-Name": name,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `${name}-${Math.random()}`,
          method: "tools/call",
          params: {
            name,
            arguments: args,
            _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
          },
        }),
      }),
      authInfo === undefined ? undefined : { authInfo }
    )
    .then((res) => res.json<{ result?: { isError?: boolean }; error?: { code: number; message: string; data?: unknown } }>());
}

describe("every registered tool has a scope", () => {
  it("TOOL_SCOPES covers exactly the server's live tool list", async () => {
    const body = await listTools();
    const liveNames = (body.result?.tools ?? []).map((t) => t.name).sort();
    const cataloguedNames = Object.keys(TOOL_SCOPES).sort();
    // Equal, not "catalogued is a superset": a tool the catalogue still
    // names but the server no longer registers would silently never be
    // exercised by the enforcement test below either.
    expect(liveNames).toEqual(cataloguedNames);
  });

  it("every scope in TOOL_SCOPES is one of this server's own APP_SCOPES", () => {
    for (const scope of Object.values(TOOL_SCOPES)) {
      expect(APP_SCOPES as readonly string[]).toContain(scope);
    }
  });
});

describe("scope enforcement", () => {
  it("refuses a tool call with a token that has every scope except the one the tool needs", async () => {
    const scopesWithoutMembersAdmin = APP_SCOPES.filter((s) => s !== "members:admin");
    const authInfo: AuthInfo = { token: "t", clientId: "c", scopes: [...scopesWithoutMembersAdmin] };
    const res = await callTool("list_company_members", {}, authInfo);
    // A scope challenge is a protocol-level refusal (JSON-RPC error or a
    // non-2xx the SDK turns into one), not a normal tool result — so this
    // checks the call never reached list_company_members' own isError-true
    // success path, the same distinction SECURITY.md draws between a 403
    // scope challenge and a tool's own "403 Forbidden:" text error.
    expect(res.result).toBeUndefined();
  });

  it("allows the same tool once the required scope is present", async () => {
    // get_company_settings, not list_company_members: it only touches
    // Neon and KV, so this proves the scope gate lets the call through
    // without also depending on org-scopes-test having rows in D1's
    // member/user tables, which no test here sets up.
    const authInfo: AuthInfo = { token: "t", clientId: "c", scopes: [...APP_SCOPES] };
    const res = await callTool("get_company_settings", {}, authInfo);
    expect(res.result).toBeDefined();
    expect(res.result?.isError).toBeFalsy();
  });

  it("fails closed (refuses, not skips) when a tool call carries no AuthInfo at all", async () => {
    const res = await callTool("get_company_settings", {}, undefined);
    // requireScopes() itself would silently pass this through (its own doc:
    // "Requests without authentication are left to the server's
    // authentication gate") — toolScopeChallenge wraps it specifically so a
    // broken /mcp wiring (index.ts always builds AuthInfo before this
    // point) shows up as a refusal, never as an unscoped tool call.
    expect(res.result).toBeUndefined();
  });

  it("scope and role are independent: full scopes still can't skip the admin-only role check", async () => {
    const memberIdentityEnv = { ...testEnv };
    const member: Identity = { ...admin, userId: "user-scopes-member", role: "member" };
    const handler = createMcpHandler(() => buildServer(memberIdentityEnv, member));
    const res = await handler
      .fetch(
        new Request("https://example.com/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": "2026-07-28",
            "Mcp-Method": "tools/call",
            "Mcp-Name": "list_company_members",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: "role-check",
            method: "tools/call",
            params: {
              name: "list_company_members",
              arguments: {},
              _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
            },
          }),
        }),
        { authInfo: ALL_SCOPES_AUTH_INFO }
      )
      .then((res2) => res2.json<{ result?: { isError?: boolean; content?: Array<{ text?: string }> } }>());
    // Scope passed (ALL_SCOPES_AUTH_INFO has members:admin) — the tool
    // itself ran and returned its own 403, not a protocol-level refusal.
    expect(res.result?.isError).toBe(true);
    expect(res.result?.content?.[0]?.text).toContain("403");
  });
});
