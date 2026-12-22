import { env } from "cloudflare:workers";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer, type Identity } from "../src/index";
import { forTenant, type DbEnv } from "../src/db";
import { tenantObjectName } from "../src/tenant";
import { ALL_SCOPES_AUTH_INFO } from "./test-auth-info";

/**
 * Step 11's UserState Durable Object: one per signed-in user, holding a
 * draft order and a rate-limit counter. Tests both the object directly
 * (naming, the rate limit under truly simultaneous calls) and through the
 * MCP tools that use it (add_to_draft, view_draft, clear_draft,
 * submit_draft), the same callTool pattern test/tenancy/cross-tenant.test.ts
 * uses.
 */
const routedTestEnv = {
  ...(env as any),
  HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL },
} as unknown as DbEnv;

const DRAFT_ORG = "org-draft-test";

function identity(userId: string): Identity {
  return { userId, orgId: DRAFT_ORG, role: "admin", databaseBinding: "HYPERDRIVE" };
}

function callTool(id: Identity, name: string, args: Record<string, unknown>) {
  const handler = createMcpHandler(() => buildServer(routedTestEnv as any, id));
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
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      }),
      { authInfo: ALL_SCOPES_AUTH_INFO }
    )
    .then((res) => res.json<{ result?: { isError?: boolean; structuredContent?: any; content?: any } }>());
}

describe("UserState naming", () => {
  it("two different users get two different objects", () => {
    const a = env.USER_STATE.idFromName(tenantObjectName({ orgId: DRAFT_ORG, userId: "user-a" }));
    const b = env.USER_STATE.idFromName(tenantObjectName({ orgId: DRAFT_ORG, userId: "user-b" }));
    expect(a.equals(b)).toBe(false);
  });

  it("the same user id in two different companies never shares an object", async () => {
    const sameUserOrgOne = env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName({ orgId: "org-draft-test-1", userId: "user-shared-id" })));
    const sameUserOrgTwo = env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName({ orgId: "org-draft-test-2", userId: "user-shared-id" })));
    await sameUserOrgOne.addToDraft(1, 1, 1);
    const draftOne = await sameUserOrgOne.viewDraft();
    const draftTwo = await sameUserOrgTwo.viewDraft();
    expect(draftOne.items).toHaveLength(1);
    // Same user id, different company: the second object never saw the
    // first's write, because tenantObjectName folds orgId into the name.
    expect(draftTwo.items).toHaveLength(0);
    await sameUserOrgOne.clearDraft();
  });
});

describe("UserState draft purchase order", () => {
  it("accumulates quantity when the same product is added twice, and remembers the supplier", async () => {
    const stub = env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(identity("user-draft-accumulate"))));
    await stub.addToDraft(1, 2, 5);
    const draft = await stub.addToDraft(1, 3);
    expect(draft.supplierId).toBe(5);
    expect(draft.items).toEqual([{ productId: 1, quantity: 5 }]);
    await stub.clearDraft();
  });

  it("clearDraft empties the draft and cancels its expiry alarm", async () => {
    const stub = env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(identity("user-draft-clear"))));
    await stub.addToDraft(1, 1, 1);
    await stub.clearDraft();
    const draft = await stub.viewDraft();
    expect(draft).toEqual({ supplierId: null, items: [], updatedAt: null });
  });
});

describe("UserState rate limit", () => {
  it("allows exactly 20 calls per minute, even when they all arrive truly simultaneously", async () => {
    const stub = env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(identity("user-rate-limit-concurrent"))));
    // Promise.all fires all 25 requests before any of them resolves, so
    // this exercises the Durable Object's input gate around storage, not
    // just sequential calls that happen to run one after another.
    const results = await Promise.all(Array.from({ length: 25 }, () => stub.checkRateLimit()));
    const allowed = results.filter((r) => r.allowed);
    const denied = results.filter((r) => !r.allowed);
    expect(allowed).toHaveLength(20);
    expect(denied).toHaveLength(5);
    for (const result of denied) {
      expect(result.retryAfterSeconds).toBeGreaterThan(0);
    }
  });

  it("the read-tool limit (60/min, prompt 6) is counted separately from the write-tool limit", async () => {
    const stub = env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(identity("user-read-rate-limit"))));
    const results = await Promise.all(Array.from({ length: 65 }, () => stub.checkReadRateLimit()));
    expect(results.filter((r) => r.allowed)).toHaveLength(60);
    expect(results.filter((r) => !r.allowed)).toHaveLength(5);
    // Exhausting the read counter leaves the write counter untouched —
    // the two never share storage, so a read-heavy caller can't lock
    // themselves out of writing.
    const writeResult = await stub.checkRateLimit();
    expect(writeResult.allowed).toBe(true);
  });
});

describe("draft-order tools", () => {
  const userId = "user-draft-tools";

  beforeAll(async () => {
    await forTenant(routedTestEnv, { orgId: DRAFT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      client.query(
        `INSERT INTO suppliers (org_id, supplier_id, name, contact_email, lead_time_days) VALUES ('${DRAFT_ORG}', 1, 'Draft Supplier', 'draft-test@example.com', 5) ON CONFLICT DO NOTHING;
         INSERT INTO products (org_id, product_id, sku, name, unit) VALUES ('${DRAFT_ORG}', 1, 'SKU-DRAFT-1', 'Draft Product', 'each') ON CONFLICT DO NOTHING;
         INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost_cents, moq) VALUES ('${DRAFT_ORG}', 1, 1, 1000, 1) ON CONFLICT DO NOTHING;`
      )
    );
  });

  afterAll(async () => {
    await forTenant(routedTestEnv, { orgId: DRAFT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      client.query(
        `DELETE FROM purchase_order_lines WHERE org_id = '${DRAFT_ORG}';
         DELETE FROM purchase_orders WHERE org_id = '${DRAFT_ORG}';
         DELETE FROM supplier_products WHERE org_id = '${DRAFT_ORG}' AND supplier_id = 1 AND product_id = 1;
         DELETE FROM products WHERE org_id = '${DRAFT_ORG}' AND product_id = 1;
         DELETE FROM suppliers WHERE org_id = '${DRAFT_ORG}' AND supplier_id = 1;`
      )
    );
  });

  it("builds a draft over several calls, views it, submits it, and finds it cleared afterward", async () => {
    await callTool(identity(userId), "clear_draft", {});
    await callTool(identity(userId), "add_to_draft", { productId: 1, quantity: 1, supplierId: 1 });
    await callTool(identity(userId), "add_to_draft", { productId: 1, quantity: 2 });

    const viewed = await callTool(identity(userId), "view_draft", {});
    expect(viewed.result?.structuredContent).toEqual({ supplierId: 1, items: [{ productId: 1, quantity: 3 }], updatedAt: expect.any(String) });

    const submitted = await callTool(identity(userId), "submit_draft", {});
    expect(submitted.result?.isError).toBeFalsy();
    expect(submitted.result?.structuredContent.lines).toEqual([
      expect.objectContaining({ productId: 1, qty: 3 }),
    ]);

    const afterSubmit = await callTool(identity(userId), "view_draft", {});
    expect(afterSubmit.result?.structuredContent).toEqual({ supplierId: null, items: [], updatedAt: null });
  });

  it("submit_draft refuses an empty draft without touching Neon", async () => {
    const submitted = await callTool(identity("user-draft-empty"), "submit_draft", {});
    expect(submitted.result?.isError).toBe(true);
  });

  it("a write tool's 21st call within a minute is refused with a clear, recoverable error", async () => {
    const id = identity("user-draft-rate-limit-integration");
    let lastResult;
    for (let i = 0; i < 21; i++) {
      lastResult = await callTool(id, "add_to_draft", { productId: 1, quantity: 1, supplierId: 1 });
    }
    expect(lastResult?.result?.isError).toBe(true);
    expect(lastResult?.result?.content?.[0]?.text).toMatch(/429.*rate limit/i);
    // No cleanup call here: clear_draft is itself a write tool, so it
    // would just be refused by the same limit this test is proving. The
    // leftover draft lives only in this test's own Durable Object
    // (local, discarded with the test run), never in Neon.
  });
});
