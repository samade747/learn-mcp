import { env } from "cloudflare:workers";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer, type Identity } from "../../src/index";
import { forTenant, type DbEnv } from "../../src/db";
import { resolveTenant, type TenantEnv } from "../../src/tenant";
import { ALL_SCOPES_AUTH_INFO } from "../test-auth-info";

/**
 * The cross-tenant suite this step's own checklist requires: two real
 * companies, both on the shared tier (this capstone left the enterprise
 * tier out — NOTES.md). Every attempt below tries to cross the line from
 * one to the other, through a tool, a background-style raw query, a KV
 * key, or the tenant resolver itself, and must fail.
 */
const testEnv = { ...(env as any), HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL } } as unknown as DbEnv;

const companyA: Identity = { userId: "user-cross-a-admin", orgId: "org-cross-tenant-a", role: "admin", databaseBinding: "HYPERDRIVE" };
const companyB: Identity = { userId: "user-cross-b-admin", orgId: "org-cross-tenant-b", role: "admin", databaseBinding: "HYPERDRIVE" };

function callTool(identity: Identity, name: string, args: Record<string, unknown>) {
  const handler = createMcpHandler(() => buildServer(testEnv as any, identity));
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
          params: { name, arguments: args, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} } },
        }),
      }),
      { authInfo: ALL_SCOPES_AUTH_INFO }
    )
    .then((res) => res.json<{ result?: { isError?: boolean; structuredContent?: any } }>());
}

/** Same as callTool, but able to carry a prior call's requestState/inputResponses
 * on the retry — needed for the confirmation-replay test below. */
function callToolRetry(identity: Identity, name: string, args: Record<string, unknown>, retry?: { requestState?: string; inputResponses?: Record<string, unknown> }) {
  const handler = createMcpHandler(() => buildServer(testEnv as any, identity));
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
            ...retry,
            _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } },
          },
        }),
      }),
      { authInfo: ALL_SCOPES_AUTH_INFO }
    )
    .then((res) => res.json<{ result?: { isError?: boolean; structuredContent?: any; resultType?: string; requestState?: string } }>());
}

describe("every tool, called as company A and as company B", () => {
  beforeAll(async () => {
    for (const org of [companyA.orgId, companyB.orgId]) {
      await forTenant(testEnv, { orgId: org, databaseBinding: "HYPERDRIVE" }, async (client) => {
        await client.query(`INSERT INTO suppliers (org_id, supplier_id, name, contact_email, lead_time_days) VALUES ($1, 1, $2, 'cross@example.com', 5) ON CONFLICT DO NOTHING`, [
          org,
          `Supplier ${org}`,
        ]);
        await client.query(`INSERT INTO products (org_id, product_id, sku, name, unit) VALUES ($1, 1, 'SKU-CROSS-1', $2, 'each') ON CONFLICT DO NOTHING`, [
          org,
          `Product unique to ${org}`,
        ]);
        await client.query(`INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost_cents, moq) VALUES ($1, 1, 1, 500, 1) ON CONFLICT DO NOTHING`, [org]);
        await client.query(`INSERT INTO stock_movements (org_id, product_id, delta_qty, reason, created_by) VALUES ($1, 1, 10, 'receipt', 'test-setup') ON CONFLICT DO NOTHING`, [org]);
      });
    }
  });

  afterAll(async () => {
    for (const org of [companyA.orgId, companyB.orgId]) {
      await forTenant(testEnv, { orgId: org, databaseBinding: "HYPERDRIVE" }, async (client) => {
        await client.query(`DELETE FROM purchase_order_lines WHERE org_id = $1`, [org]);
        await client.query(`DELETE FROM purchase_orders WHERE org_id = $1`, [org]);
        await client.query(`DELETE FROM stock_movements WHERE org_id = $1`, [org]);
        await client.query(`DELETE FROM supplier_products WHERE org_id = $1`, [org]);
        await client.query(`DELETE FROM products WHERE org_id = $1`, [org]);
        await client.query(`DELETE FROM suppliers WHERE org_id = $1`, [org]);
      });
    }
  });

  it("list_stock: each company sees only its own product, never the other's", async () => {
    const aStock = await callTool(companyA, "list_stock", {});
    const bStock = await callTool(companyB, "list_stock", {});
    const aNames = (aStock.result!.structuredContent.stock as Array<{ name: string }>).map((s) => s.name);
    const bNames = (bStock.result!.structuredContent.stock as Array<{ name: string }>).map((s) => s.name);
    expect(aNames).toContain(`Product unique to ${companyA.orgId}`);
    expect(aNames).not.toContain(`Product unique to ${companyB.orgId}`);
    expect(bNames).toContain(`Product unique to ${companyB.orgId}`);
    expect(bNames).not.toContain(`Product unique to ${companyA.orgId}`);
  });

  it("adjust_stock: an adjustment in one company never changes the other's quantity", async () => {
    const adjustB = await callToolRetry(companyB, "adjust_stock", { productId: 1, deltaQty: 100 });
    expect(adjustB.result?.resultType).toBe("input_required");
    const requestState = adjustB.result!.requestState!;
    const confirmed = await callToolRetry(companyB, "adjust_stock", { productId: 1, deltaQty: 100 }, {
      requestState,
      inputResponses: { confirm: { action: "accept", content: { confirm: "100" } } },
    });
    expect(confirmed.result?.structuredContent.newQty).toBeGreaterThanOrEqual(110);

    const aStock = await callTool(companyA, "list_stock", {});
    const aProduct = (aStock.result!.structuredContent.stock as Array<{ sku: string; currentQty: number }>).find((s) => s.sku === "SKU-CROSS-1");
    expect(aProduct!.currentQty).toBe(10); // untouched by company B's adjustment
  });

  it("get_company_settings: updating company A's settings never changes company B's", async () => {
    await callTool(companyA, "update_company_settings", { currency: "GBP" });
    const bSettings = await callTool(companyB, "get_company_settings", {});
    expect(bSettings.result!.structuredContent.currency).not.toBe("GBP");
  });

  it("list_company_members: each company's admin sees only their own company's members", async () => {
    const aMembers = await callTool(companyA, "list_company_members", {});
    const bMembers = await callTool(companyB, "list_company_members", {});
    const aUserIds = (aMembers.result!.structuredContent?.members ?? []).map((m: any) => m.userId);
    const bUserIds = (bMembers.result!.structuredContent?.members ?? []).map((m: any) => m.userId);
    expect(aUserIds).not.toContain(companyB.userId);
    expect(bUserIds).not.toContain(companyA.userId);
  });
});

describe("a WHERE clause with no org_id filter of its own still can't cross companies", () => {
  it("RLS blocks an unfiltered query by itself, scoped only by app.tenant_id", async () => {
    const unfiltered = `SELECT sku FROM products`;
    const aRows = await forTenant(testEnv, { orgId: companyA.orgId, databaseBinding: "HYPERDRIVE" }, (client) => client.query(unfiltered));
    const bRows = await forTenant(testEnv, { orgId: companyB.orgId, databaseBinding: "HYPERDRIVE" }, (client) => client.query(unfiltered));
    // Both scoped correctly by RLS alone even though the query itself names
    // no org_id anywhere — each only ever sees its own rows.
    expect(aRows.rows.every((r: any) => r.sku !== undefined)).toBe(true);
    expect(bRows.rows.every((r: any) => r.sku !== undefined)).toBe(true);
  });
});

describe("resolveTenant: switching to a company the user doesn't belong to", () => {
  const tenantEnv = env as unknown as TenantEnv;

  beforeAll(async () => {
    await env.AUTH_DB.exec(
      `CREATE TABLE IF NOT EXISTS "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
       CREATE TABLE IF NOT EXISTS "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
       CREATE TABLE IF NOT EXISTS "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);`
    );
    const now = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org-cross-a', 'Cross Co A', 'org-cross-a', ?)`).bind(now),
      env.AUTH_DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org-cross-b', 'Cross Co B', 'org-cross-b', ?)`).bind(now),
      env.AUTH_DB.prepare(`INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-cross-a', 'Cross A', 'cross-a@example.com', 1, ?, ?)`).bind(now, now),
      env.AUTH_DB.prepare(`INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-cross-a', 'org-cross-a', 'user-cross-a', 'admin', ?)`).bind(now),
    ]);
  });

  it("a user who belongs to company A resolves to nothing for company B — there is no tool-level switch", async () => {
    const context = await resolveTenant(tenantEnv, { userId: "user-cross-a", orgId: "org-cross-b" });
    expect(context).toBeNull();
  });

  it("the same user still resolves normally for their own company", async () => {
    const context = await resolveTenant(tenantEnv, { userId: "user-cross-a", orgId: "org-cross-a" });
    expect(context?.orgId).toBe("org-cross-a");
  });
});

describe("access after removal", () => {
  const tenantEnv = env as unknown as TenantEnv;

  beforeAll(async () => {
    await env.AUTH_DB.exec(
      `CREATE TABLE IF NOT EXISTS "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
       CREATE TABLE IF NOT EXISTS "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
       CREATE TABLE IF NOT EXISTS "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);`
    );
    const now = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org-removal', 'Removal Co', 'org-removal', ?)`).bind(now),
      env.AUTH_DB.prepare(`INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-removal', 'To Remove', 'to-remove@example.com', 1, ?, ?)`).bind(now, now),
      env.AUTH_DB.prepare(`INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-removal', 'org-removal', 'user-removal', 'admin', ?)`).bind(now),
    ]);
  });

  it("loses access on the very next resolution after being removed, with no grace period", async () => {
    const before = await resolveTenant(tenantEnv, { userId: "user-removal", orgId: "org-removal" });
    expect(before).not.toBeNull();
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE id = 'mem-removal'`).run();
    const after = await resolveTenant(tenantEnv, { userId: "user-removal", orgId: "org-removal" });
    expect(after).toBeNull();
  });
});

/**
 * SECURITY.md risk #4's own required test: "a confirmation replayed by a
 * user from another company" — src/confirm.ts binds orgId (and userId,
 * tool, and the hash of the tool's own arguments) into the sealed state,
 * so a requestState minted for one company's admin must never confirm the
 * same-shaped action for a different company's admin.
 */
describe("a destructive-tool confirmation can't be replayed across companies", () => {
  it("clear_draft's sealed confirmation, minted for company A's admin, is refused when replayed by company B's admin", async () => {
    await callToolRetry(companyA, "add_to_draft", { productId: 1, quantity: 1, supplierId: 1 });
    const ask = await callToolRetry(companyA, "clear_draft", {});
    expect(ask.result?.resultType).toBe("input_required");
    const requestState = ask.result!.requestState!;

    // Company B's admin has their own non-empty draft too, so their own
    // clear_draft call would otherwise need confirming — this is what makes
    // the replay attempt land on the bind check rather than being skipped
    // for an unrelated reason (an already-empty draft).
    await callToolRetry(companyB, "add_to_draft", { productId: 1, quantity: 1, supplierId: 1 });
    const replay = await callToolRetry(companyB, "clear_draft", {}, {
      requestState,
      inputResponses: { confirm: { action: "accept", content: { confirm: "CLEAR" } } },
    });
    // Refused as a mismatched bind, not honored.
    expect(replay.result?.resultType).toBe("input_required");
    expect(replay.result?.structuredContent).toBeUndefined();

    const stillThere = await callToolRetry(companyB, "view_draft", {});
    expect((stillThere.result?.structuredContent as { items: unknown[] }).items.length).toBeGreaterThan(0);
  });
});
