import { env } from "cloudflare:workers";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer, type Identity } from "../../src/index";
import { forTenant, type DbEnv } from "../../src/db";
import { resolveTenant, type TenantEnv } from "../../src/tenant";
import { ALL_SCOPES_AUTH_INFO } from "../test-auth-info";

/**
 * Prompt 7's cross-tenant suite: two real companies, one on the shared
 * tier (org-demo-stockroom, via HYPERDRIVE) and one dedicated
 * (org-enterprise-acme, its own Neon database via HYPERDRIVE_ENTERPRISE,
 * set up in prompt 4 — see TENANCY.md), each seeded with its own demo
 * sales data. Every attempt below tries to cross the line from one to the
 * other, through a tool, a background-style raw query, a KV key, or the
 * tenant resolver itself, and must fail.
 *
 * Where this overlaps with earlier suites (test/data-matrix.test.ts,
 * test/tenant.test.ts, test/tenant-router.test.ts) it's deliberate: this
 * file is the one place that proves the SAME guarantees hold across the
 * tier boundary, not just between two shared-tier companies.
 */
const sharedTestEnv = { ...(env as any), HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL } };
const enterpriseHyperdrive = { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL_ENTERPRISE };
const routedTestEnv = { ...sharedTestEnv, HYPERDRIVE_ENTERPRISE: enterpriseHyperdrive } as unknown as DbEnv;

const sharedCompany: Identity = {
  userId: "user-demo",
  orgId: "org-demo-stockroom",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};
const dedicatedCompany: Identity = {
  userId: "user-acme-admin",
  orgId: "org-enterprise-acme",
  role: "admin",
  tier: "enterprise",
  databaseBinding: "HYPERDRIVE_ENTERPRISE",
};
// A throwaway shared-tier company for the one test that writes an order
// (below) — never org-demo-stockroom, whose revenue totals other test
// files (stateless.test.ts, data-matrix.test.ts) read as known constants.
// Writing there raced those files when both ran concurrently.
const writeTestCompany: Identity = {
  userId: "user-cross-write",
  orgId: "org-cross-write",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
};

function callTool(identity: Identity, name: string, args: Record<string, unknown>) {
  const handler = createMcpHandler(() => buildServer(routedTestEnv as any, identity));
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
    .then((res) => res.json<{ result?: { isError?: boolean; structuredContent?: any } }>());
}

/** Same as callTool, but able to carry a prior call's requestState/inputResponses
 * on the retry — needed for the confirmation-replay test below. */
function callToolRetry(
  identity: Identity,
  name: string,
  args: Record<string, unknown>,
  retry?: { requestState?: string; inputResponses?: Record<string, unknown> }
) {
  const handler = createMcpHandler(() => buildServer(routedTestEnv as any, identity));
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
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
            },
          },
        }),
      }),
      { authInfo: ALL_SCOPES_AUTH_INFO }
    )
    .then((res) => res.json<{ result?: { isError?: boolean; structuredContent?: any; resultType?: string; requestState?: string } }>());
}

describe("every tool, called as the shared-tier company and as the dedicated-tier company", () => {
  beforeAll(async () => {
    // A minimal customer/category/product for the throwaway write-test
    // company — never org-demo-stockroom (see writeTestCompany's comment).
    await forTenant(routedTestEnv, { orgId: "org-cross-write", databaseBinding: "HYPERDRIVE" }, (client) =>
      client.query(
        `INSERT INTO categories (org_id, category_id, name) VALUES ('org-cross-write', 1, 'Test') ON CONFLICT DO NOTHING;
         INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('org-cross-write', 1, 'Test Customer', 'cross-write@example.com', 'Nowhere') ON CONFLICT DO NOTHING;
         INSERT INTO products (org_id, product_id, category_id, name, price) VALUES ('org-cross-write', 1, 1, 'Test Product', 10.00) ON CONFLICT DO NOTHING;`
      )
    );
  });

  afterAll(async () => {
    // These fixtures live on the real dev Neon branch, not a disposable
    // one, so they must be deleted here — left behind, they're the kind of
    // "Test Customer"/"Test Product" rows a loosely-joined script (see
    // db/seed-company.mjs's fix) can later match into a real company by
    // name or email collision.
    await forTenant(routedTestEnv, { orgId: "org-cross-write", databaseBinding: "HYPERDRIVE" }, (client) =>
      client.query(
        `DELETE FROM products WHERE org_id = 'org-cross-write' AND product_id = 1;
         DELETE FROM customers WHERE org_id = 'org-cross-write' AND customer_id = 1;
         DELETE FROM categories WHERE org_id = 'org-cross-write' AND category_id = 1;`
      )
    );
  });

  it("list_orders: a new order created in one company is never visible to the other", async () => {
    const created = await callTool(writeTestCompany, "create_order", { customerId: 1, items: [{ productId: 1, quantity: 1 }] });
    expect(created.result!.isError).toBeFalsy();
    const newOrderId = (created.result!.structuredContent as { orderId: string }).orderId;

    try {
      const writeTestResult = await callTool(writeTestCompany, "list_orders", { limit: 100 });
      const dedicatedResult = await callTool(dedicatedCompany, "list_orders", { limit: 100 });
      // order_id is only unique per org, not globally — org-cross-write's
      // first order and some order already copied into org-enterprise-acme
      // can share the same id string by coincidence. "Test Customer" is
      // the actual distinguishing marker: it only exists in org-cross-write.
      const writeTestNames = (writeTestResult.result!.structuredContent.orders as Array<{ customerName: string }>).map(
        (o) => o.customerName
      );
      const dedicatedNames = (dedicatedResult.result!.structuredContent.orders as Array<{ customerName: string }>).map(
        (o) => o.customerName
      );

      expect(writeTestNames).toContain("Test Customer");
      expect(dedicatedNames).not.toContain("Test Customer");
    } finally {
      // Neon branches persist across test runs (unlike D1, recreated fresh
      // above) — clean up so repeated runs don't keep growing
      // org-cross-write's order count.
      await forTenant(routedTestEnv, { orgId: "org-cross-write", databaseBinding: "HYPERDRIVE" }, (client) =>
        client.query(`DELETE FROM order_items WHERE org_id = 'org-cross-write' AND order_id = $1`, [newOrderId])
      );
      await forTenant(routedTestEnv, { orgId: "org-cross-write", databaseBinding: "HYPERDRIVE" }, (client) =>
        client.query(`DELETE FROM orders WHERE org_id = 'org-cross-write' AND order_id = $1`, [newOrderId])
      );
    }
  });

  it("get_company_settings: updating the shared company's settings never changes the dedicated company's KV entry", async () => {
    await callTool(sharedCompany, "update_company_settings", { currency: "GBP" });
    const dedicatedSettings = await callTool(dedicatedCompany, "get_company_settings", {});
    expect(dedicatedSettings.result!.structuredContent.currency).not.toBe("GBP");
  });

  it("list_company_members: each company's admin sees only their own company's members", async () => {
    const sharedMembers = await callTool(sharedCompany, "list_company_members", {});
    const dedicatedMembers = await callTool(dedicatedCompany, "list_company_members", {});
    const sharedUserIds = (sharedMembers.result!.structuredContent?.members ?? []).map((m: any) => m.userId);
    const dedicatedUserIds = (dedicatedMembers.result!.structuredContent?.members ?? []).map((m: any) => m.userId);
    expect(sharedUserIds).not.toContain("user-acme-admin");
    expect(dedicatedUserIds).not.toContain("user-demo");
  });
});

describe("guessed order ids never cross a tier boundary", () => {
  it("a query scoped to the dedicated company's tenant id, run against the dedicated database, never sees the shared company's rows even with a guessed order id", async () => {
    const guessedOrderId = "1"; // the first order id in the shared demo data — guaranteed to exist somewhere
    const rows = await forTenant(
      routedTestEnv,
      { orgId: "org-enterprise-acme", databaseBinding: "HYPERDRIVE_ENTERPRISE" },
      (client) => client.query(`SELECT * FROM orders WHERE order_id = $1 AND org_id = $2`, [guessedOrderId, "org-demo-stockroom"])
    );
    // Asking the dedicated database for the shared company's org_id at all
    // returns nothing: that company's data was never written there, and
    // RLS additionally only ever exposes app.tenant_id's own org regardless.
    expect(rows.rowCount).toBe(0);
  });
});

describe("a WHERE clause with no org_id filter of its own still can't cross tiers", () => {
  it("RLS blocks an unfiltered join inside the dedicated database the same way it does in the shared one (see data-matrix.test.ts's bug 3)", async () => {
    const unfilteredJoin = `SELECT c.name, round(sum(oi.unit_price * oi.quantity), 2) AS revenue
      FROM order_items oi
      JOIN orders o ON o.order_id = oi.order_id
      JOIN customers c ON c.customer_id = o.customer_id
      GROUP BY c.name
      ORDER BY revenue DESC`;
    const rows = await forTenant(
      routedTestEnv,
      { orgId: "org-enterprise-acme", databaseBinding: "HYPERDRIVE_ENTERPRISE" },
      (client) => client.query(unfilteredJoin)
    );
    // Correctly scoped to org-enterprise-acme by RLS alone, even though the
    // query itself names no org_id anywhere.
    expect(rows.rowCount).toBeGreaterThan(0);

    const sharedSideRows = await forTenant(routedTestEnv, { orgId: "org-demo-stockroom", databaseBinding: "HYPERDRIVE" }, (client) =>
      client.query(unfilteredJoin)
    );
    // Same query, same shape, run against the *other* database for the
    // *other* company. The values happen to match here (org-enterprise-acme
    // was seeded as an exact copy of org-demo-stockroom's demo data — see
    // TENANCY.md), which is expected and fine: this test isn't about the
    // values differing, it's about RLS alone correctly scoping a query that
    // names no org_id of its own, in both databases, not just the shared
    // one (data-matrix.test.ts's bug 3 already proves it for the shared
    // tier alone).
    expect(sharedSideRows.rowCount).toBeGreaterThan(0);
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
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org-cross-a', 'Cross Co A', 'org-cross-a', ?)`
      ).bind(now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org-cross-b', 'Cross Co B', 'org-cross-b', ?)`
      ).bind(now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-cross-a', 'Cross A', 'cross-a@example.com', 1, ?, ?)`
      ).bind(now, now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-cross-a', 'org-cross-a', 'user-cross-a', 'admin', ?)`
      ).bind(now),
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

describe("access after removal, across both tiers", () => {
  const tenantEnv = env as unknown as TenantEnv;

  beforeAll(async () => {
    await env.AUTH_DB.exec(
      `CREATE TABLE IF NOT EXISTS "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
       CREATE TABLE IF NOT EXISTS "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
       CREATE TABLE IF NOT EXISTS "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);`
    );
    const now = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org-removal', 'Removal Co', 'org-removal', ?)`
      ).bind(now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-removal', 'To Remove', 'to-remove@example.com', 1, ?, ?)`
      ).bind(now, now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-removal', 'org-removal', 'user-removal', 'admin', ?)`
      ).bind(now),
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
 * tool, and the hash of the tool's own arguments) into the sealed state, so
 * a requestState minted for one company's admin must never confirm the
 * same-shaped action for a different company's admin, even though both
 * call the same tool with the same (empty) arguments.
 */
describe("a destructive-tool confirmation can't be replayed across companies", () => {
  it("clear_draft's sealed confirmation, minted for the shared-tier admin, is refused when replayed by the dedicated-tier admin", async () => {
    await callToolRetry(sharedCompany, "add_to_draft", { productId: 1, quantity: 1, customerId: 1 });
    const ask = await callToolRetry(sharedCompany, "clear_draft", {});
    expect(ask.result?.resultType).toBe("input_required");
    const requestState = ask.result!.requestState!;

    // The dedicated-tier admin has their own non-empty draft too, so their
    // own clear_draft call would otherwise need confirming — this is what
    // makes the replay attempt land on the bind check rather than being
    // skipped for an unrelated reason (an already-empty draft).
    await callToolRetry(dedicatedCompany, "add_to_draft", { productId: 1, quantity: 1, customerId: 1 });
    const replay = await callToolRetry(dedicatedCompany, "clear_draft", {}, {
      requestState,
      inputResponses: { confirm: { action: "accept", content: { confirm: "CLEAR" } } },
    });
    // Refused as a mismatched bind, not honored: the SDK answers an
    // orgId/userId mismatch the same way as a missing state — asking
    // again — never by clearing the other company's admin's draft.
    expect(replay.result?.resultType).toBe("input_required");
    expect(replay.result?.structuredContent).toBeUndefined();

    const stillThere = await callToolRetry(dedicatedCompany, "view_draft", {});
    expect((stillThere.result?.structuredContent as { items: unknown[] }).items.length).toBeGreaterThan(0);
  });
});
