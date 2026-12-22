import { env } from "cloudflare:workers";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer, type Identity } from "../src/index";
import { withDb } from "../src/db";
import { ALL_SCOPES_AUTH_INFO } from "./test-auth-info";

/**
 * These tests call buildServer() directly with a chosen Identity, instead of
 * going through the full HTTP + OAuth stack: they're proving our own
 * authorization logic (per-company data scoping, the admin-only role check),
 * not Better Auth's OAuth protocol, which is exercised by hand in each client
 * (see step 7: "Connecting and signing in from Claude and ChatGPT").
 *
 * The sales tools read real Postgres data, so they run against the `dev`
 * Neon branch (TEST_DATABASE_URL), never the step-05 branch DATABASE_URL
 * points at — see db.test.ts for why.
 */
const testEnv = { ...(env as any), HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL } };

function callTool(testEnvOverride: any, identity: Identity, name: string, args: Record<string, unknown>) {
  const handler = createMcpHandler(() => buildServer(testEnvOverride, identity));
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

const demoCompany: Identity = { userId: "user-demo", orgId: "org-demo-stockroom", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" };
const emptyCompany: Identity = { userId: "user-empty", orgId: "org-empty-for-tests", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" };

describe("describe_schema", () => {
  it("lists the five normalized tables with the demo company's row counts", async () => {
    const result = await callTool(testEnv, demoCompany, "describe_schema", {});
    const tables = result.result!.structuredContent.tables as Array<{ name: string; rowCount: number }>;
    const byName = Object.fromEntries(tables.map((t) => [t.name, t.rowCount]));
    expect(byName).toMatchObject({ customers: 6, categories: 3, products: 10, orders: 24, order_items: 37 });
  });
});

describe("answer_business_question", () => {
  it("sums monthly_revenue to the demo company's known total", async () => {
    const result = await callTool(testEnv, demoCompany, "answer_business_question", { question: "monthly_revenue" });
    const rows = result.result!.structuredContent.rows as Array<{ revenue: string }>;
    const total = rows.reduce((sum, row) => sum + Number(row.revenue), 0);
    expect(total).toBeCloseTo(403950, 2);
  });

  it("counts Bilal Ahmed's revenue once, combined across his two recorded cities", async () => {
    const result = await callTool(testEnv, demoCompany, "answer_business_question", { question: "best_customers" });
    const rows = result.result!.structuredContent.rows as Array<{ name: string; revenue: string }>;
    const bilal = rows.find((r) => r.name === "Bilal Ahmed");
    expect(Number(bilal!.revenue)).toBeCloseTo(90350, 2);
  });
});

describe("tenant isolation", () => {
  it("a company with no sales data sees zero rows, never the demo company's", async () => {
    const result = await callTool(testEnv, emptyCompany, "answer_business_question", { question: "best_customers" });
    expect(result.result!.structuredContent.rows).toEqual([]);
  });
});

describe("compare_designs", () => {
  it("agrees with the normalized tables when identity isn't ambiguous (revenue_by_category)", async () => {
    const result = await callTool(testEnv, demoCompany, "compare_designs", { question: "revenue_by_category" });
    expect(result.result!.structuredContent.matches).toBe(true);
  });

  it("disagrees when a customer's city is inconsistent in the flat data (best_customers)", async () => {
    const result = await callTool(testEnv, demoCompany, "compare_designs", { question: "best_customers" });
    expect(result.result!.structuredContent.matches).toBe(false);
  });
});

describe("list_orders", () => {
  it("pages through the demo company's 24 orders, newest first", async () => {
    const first = await callTool(testEnv, demoCompany, "list_orders", { limit: 10 });
    const firstPage = first.result!.structuredContent.orders as Array<{ orderId: string; orderDate: string }>;
    expect(firstPage).toHaveLength(10);
    expect(first.result!.structuredContent.nextCursor).not.toBeNull();
    for (let i = 1; i < firstPage.length; i++) {
      expect(firstPage[i - 1].orderDate >= firstPage[i].orderDate).toBe(true);
    }

    const second = await callTool(testEnv, demoCompany, "list_orders", {
      limit: 10,
      cursor: first.result!.structuredContent.nextCursor,
    });
    const secondPage = second.result!.structuredContent.orders as Array<{ orderId: string }>;
    const seenTwice = secondPage.filter((o) => firstPage.some((f) => f.orderId === o.orderId));
    expect(seenTwice).toHaveLength(0);
  });

  it("filters by customer", async () => {
    const result = await callTool(testEnv, demoCompany, "list_orders", { customerId: 1, limit: 100 });
    const orders = result.result!.structuredContent.orders as Array<{ customerId: number }>;
    expect(orders.length).toBeGreaterThan(0);
    expect(orders.every((o) => o.customerId === 1)).toBe(true);
  });

  it("a company with no orders sees an empty page, never the demo company's", async () => {
    const result = await callTool(testEnv, emptyCompany, "list_orders", {});
    expect(result.result!.structuredContent.orders).toEqual([]);
    expect(result.result!.structuredContent.nextCursor).toBeNull();
  });
});

describe("get_sales_summary", () => {
  it("groups by month, product and customer", async () => {
    const byMonth = await callTool(testEnv, demoCompany, "get_sales_summary", { groupBy: "month" });
    expect((byMonth.result!.structuredContent.rows as unknown[]).length).toBeGreaterThan(0);

    const byProduct = await callTool(testEnv, demoCompany, "get_sales_summary", { groupBy: "product" });
    expect((byProduct.result!.structuredContent.rows as unknown[]).length).toBeGreaterThan(0);

    const byCustomer = await callTool(testEnv, demoCompany, "get_sales_summary", { groupBy: "customer" });
    const customers = byCustomer.result!.structuredContent.rows as Array<{ name: string }>;
    expect(customers.some((c) => c.name === "Bilal Ahmed")).toBe(true);
  });
});

describe("create_order", () => {
  const writeTestOrg: Identity = { userId: "user-write-test", orgId: "org-write-test", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" };

  beforeAll(async () => {
    await withDb(testEnv, async (client) => {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [writeTestOrg.orgId]);
      await client.query(
        `INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 1, 'Test Customer', 'test@example.com', 'Testville')
         ON CONFLICT (org_id, customer_id) DO NOTHING`,
        [writeTestOrg.orgId]
      );
      await client.query(
        `INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, 'Test Category')
         ON CONFLICT (org_id, category_id) DO NOTHING`,
        [writeTestOrg.orgId]
      );
      await client.query(
        `INSERT INTO products (org_id, product_id, category_id, name, price) VALUES ($1, 1, 1, 'Test Widget', 10.00)
         ON CONFLICT (org_id, product_id) DO NOTHING`,
        [writeTestOrg.orgId]
      );
      await client.query("COMMIT");
    });
  });

  afterAll(async () => {
    await withDb(testEnv, async (client) => {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [writeTestOrg.orgId]);
      await client.query("DELETE FROM order_items WHERE org_id = $1", [writeTestOrg.orgId]);
      await client.query("DELETE FROM orders WHERE org_id = $1", [writeTestOrg.orgId]);
      await client.query("DELETE FROM products WHERE org_id = $1", [writeTestOrg.orgId]);
      await client.query("DELETE FROM categories WHERE org_id = $1", [writeTestOrg.orgId]);
      await client.query("DELETE FROM customers WHERE org_id = $1", [writeTestOrg.orgId]);
      await client.query("COMMIT");
    });
  });

  it("creates an order, copying the product's current price into unit_price", async () => {
    const result = await callTool(testEnv, writeTestOrg, "create_order", {
      customerId: 1,
      items: [{ productId: 1, quantity: 3 }],
    });
    expect(result.result!.isError).toBeFalsy();
    expect(result.result!.structuredContent.total).toBe("30.00");
    expect(result.result!.structuredContent.items[0].unitPrice).toBe("10.00");
  });

  it("refuses a product that doesn't belong to this company", async () => {
    const result = await callTool(testEnv, writeTestOrg, "create_order", {
      customerId: 1,
      items: [{ productId: 999, quantity: 1 }],
    });
    expect(result.result!.isError).toBe(true);
  });
});

describe("list_company_members", () => {
  beforeAll(async () => {
    // The test runtime's D1 binding starts empty — it doesn't share state
    // with `wrangler d1 migrations apply --local`'s on-disk database, and
    // there's no migrations hook in this vitest plugin yet, so we create
    // just the tables this test touches, matching migrations/0001 exactly.
    await env.AUTH_DB.exec(
      `CREATE TABLE IF NOT EXISTS "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
       CREATE TABLE IF NOT EXISTS "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
       CREATE TABLE IF NOT EXISTS "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);`
    );

    const now = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org-a', 'Org A', 'org-a', ?)`
      ).bind(now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-alice', 'Alice', 'alice@example.com', 1, ?, ?)`
      ).bind(now, now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-member', 'Mel', 'mel@example.com', 1, ?, ?)`
      ).bind(now, now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-alice', 'org-a', 'user-alice', 'admin', ?)`
      ).bind(now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-member', 'org-a', 'user-member', 'member', ?)`
      ).bind(now),
    ]);
  });

  const alice: Identity = { userId: "user-alice", orgId: "org-a", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" };
  const member: Identity = { userId: "user-member", orgId: "org-a", role: "member", tier: "shared", databaseBinding: "HYPERDRIVE" };

  it("a member gets a 403-style error instead of the member list", async () => {
    const result = await callTool(testEnv, member, "list_company_members", {});
    expect(result.result!.isError).toBe(true);
  });

  it("an admin sees every member of their company", async () => {
    const result = await callTool(testEnv, alice, "list_company_members", {});
    expect(result.result!.isError).toBeFalsy();
    const userIds = (result.result!.structuredContent.members as Array<{ userId: string }>).map((m) => m.userId);
    expect(userIds).toEqual(expect.arrayContaining(["user-alice", "user-member"]));
  });
});
