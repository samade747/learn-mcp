import { env } from "cloudflare:workers";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer, type Identity } from "../src/index";
import { forTenant, type DbEnv } from "../src/db";
import { ALL_SCOPES_AUTH_INFO } from "./test-auth-info";

/**
 * This capstone's own core tools, proven the same way step 20's
 * stateless.test.ts proved the sales assistant's: buildServer() called
 * directly with a chosen Identity, against the real Neon dev branch.
 */
const testEnv = { ...(env as any), HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL } } as unknown as DbEnv;

const ORG = "org-inventory-tools";
const admin: Identity = { userId: "user-inv-admin", orgId: ORG, role: "admin", databaseBinding: "HYPERDRIVE" };
const member: Identity = { userId: "user-inv-member", orgId: ORG, role: "member", databaseBinding: "HYPERDRIVE" };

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
    .then((res) => res.json<{ result?: { isError?: boolean; structuredContent?: any; content?: Array<{ text?: string }> } }>());
}

beforeAll(async () => {
  // approve_purchase_order re-checks the caller's admin status against D1
  // right before approving (Authority at run time, AGENTS.md) -- needs a
  // real organization/member row to resolve, not just this file's own
  // in-memory Identity literals.
  await env.AUTH_DB.exec(
    `CREATE TABLE IF NOT EXISTS "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
     CREATE TABLE IF NOT EXISTS "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
     CREATE TABLE IF NOT EXISTS "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);`
  );
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`).bind(ORG, ORG, ORG, now),
    env.AUTH_DB.prepare(`INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).bind(
      admin.userId,
      "Inv Admin",
      "inv-admin@example.com",
      now,
      now
    ),
    env.AUTH_DB.prepare(`INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)`).bind(
      `mem-${admin.userId}`,
      ORG,
      admin.userId,
      now
    ),
  ]);

  await forTenant(testEnv, { orgId: ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
    client.query(
      `INSERT INTO suppliers (org_id, supplier_id, name, contact_email, lead_time_days) VALUES ('${ORG}', 1, 'Acme Supplier', 'acme@example.com', 5) ON CONFLICT DO NOTHING;
       INSERT INTO products (org_id, product_id, sku, name, unit, reorder_point, reorder_qty) VALUES ('${ORG}', 1, 'SKU-INV-1', 'Widget', 'each', 10, 50) ON CONFLICT DO NOTHING;
       INSERT INTO products (org_id, product_id, sku, name, unit, reorder_point, reorder_qty) VALUES ('${ORG}', 2, 'SKU-INV-2', 'Gadget', 'each', 5, 20) ON CONFLICT DO NOTHING;
       INSERT INTO supplier_products (org_id, supplier_id, product_id, unit_cost_cents, moq) VALUES ('${ORG}', 1, 1, 200, 10) ON CONFLICT DO NOTHING;
       INSERT INTO stock_movements (org_id, product_id, delta_qty, reason, created_by) VALUES ('${ORG}', 1, 3, 'receipt', 'test-setup') ON CONFLICT DO NOTHING;
       INSERT INTO stock_movements (org_id, product_id, delta_qty, reason, created_by) VALUES ('${ORG}', 2, 100, 'receipt', 'test-setup') ON CONFLICT DO NOTHING;`
    )
  );
  // bulk_import_stock_count is Starter-excluded (STARTER_BLOCKED_TOOLS,
  // src/billing.ts) -- this org needs to be on Growth so the
  // bulk_import_stock_count tests below reach their own role/CSV checks
  // instead of being refused by the plan gate first.
  await forTenant(testEnv, { orgId: ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
    client.query(`INSERT INTO company_plan (org_id, plan) VALUES ($1, 'growth') ON CONFLICT (org_id) DO UPDATE SET plan = 'growth'`, [ORG])
  );
});

afterAll(async () => {
  // app_connector has no DELETE on stock_imports/stock_import_rows (by
  // design, same reasoning as company_plan in test/billing.test.ts) --
  // left alone, not deleted here.
  await forTenant(testEnv, { orgId: ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
    client.query(`DELETE FROM purchase_order_lines WHERE org_id = '${ORG}'`)
  );
  await forTenant(testEnv, { orgId: ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
    client.query(`DELETE FROM purchase_orders WHERE org_id = '${ORG}'`)
  );
  await forTenant(testEnv, { orgId: ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
    client.query(`DELETE FROM stock_movements WHERE org_id = '${ORG}'`)
  );
  await forTenant(testEnv, { orgId: ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
    client.query(`DELETE FROM supplier_products WHERE org_id = '${ORG}'`)
  );
  await forTenant(testEnv, { orgId: ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
    client.query(`DELETE FROM products WHERE org_id = '${ORG}'`)
  );
  await forTenant(testEnv, { orgId: ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
    client.query(`DELETE FROM suppliers WHERE org_id = '${ORG}'`)
  );
});

describe("find_products and list_stock", () => {
  it("find_products matches by name or SKU, with current stock", async () => {
    const result = await callTool(admin, "find_products", { query: "Widget" });
    const products = result.result!.structuredContent.products as Array<{ sku: string; currentQty: number }>;
    expect(products).toEqual([expect.objectContaining({ sku: "SKU-INV-1", currentQty: 3 })]);
  });

  it("list_stock flags a product at or below its reorder point", async () => {
    const result = await callTool(admin, "list_stock", {});
    const stock = result.result!.structuredContent.stock as Array<{ sku: string; low: boolean }>;
    const widget = stock.find((s) => s.sku === "SKU-INV-1")!;
    const gadget = stock.find((s) => s.sku === "SKU-INV-2")!;
    expect(widget.low).toBe(true); // 3 on hand, reorder point 10
    expect(gadget.low).toBe(false); // 100 on hand, reorder point 5
  });
});

describe("list_suppliers and get_supplier_terms", () => {
  it("lists suppliers and their agreed terms for a product", async () => {
    const suppliers = await callTool(admin, "list_suppliers", {});
    expect(suppliers.result!.structuredContent.suppliers).toEqual([
      expect.objectContaining({ supplierId: 1, name: "Acme Supplier" }),
    ]);

    const terms = await callTool(admin, "get_supplier_terms", { supplierId: 1 });
    expect(terms.result!.structuredContent.terms).toEqual([
      expect.objectContaining({ sku: "SKU-INV-1", unitCostCents: 200, moq: 10 }),
    ]);
  });
});

describe("draft purchase order -> submit_draft -> approve_purchase_order", () => {
  // Each test below uses its own userId so a draft a prior test left dirty
  // (submit_draft only clears the draft on success -- a failed submit, like
  // the below-MOQ test's, leaves it in place on purpose) never bleeds into
  // the next test's own draft, the same way a fresh account would start.
  const belowMoqAdmin: Identity = { ...admin, userId: "user-inv-admin-below-moq" };
  const createPoAdmin: Identity = { ...admin, userId: "user-inv-admin-create-po" };

  it("below the supplier's minimum order quantity is refused", async () => {
    await callTool(belowMoqAdmin, "add_to_draft", { productId: 1, quantity: 2, supplierId: 1 }); // moq is 10
    const submitted = await callTool(belowMoqAdmin, "submit_draft", {});
    expect(submitted.result!.isError).toBe(true);
    expect(submitted.result!.content?.[0]?.text).toMatch(/minimum order quantity/);
  });

  it("creates a pending_approval order, which a member can't approve but an admin can", async () => {
    await callTool(createPoAdmin, "add_to_draft", { productId: 1, quantity: 10, supplierId: 1 });
    const submitted = await callTool(createPoAdmin, "submit_draft", {});
    expect(submitted.result!.isError).toBeFalsy();
    const po = submitted.result!.structuredContent as { poId: number; status: string; totalCostCents: number };
    expect(po.status).toBe("pending_approval");
    expect(po.totalCostCents).toBe(2000); // 10 * 200

    const memberApprove = await callTool(member, "approve_purchase_order", { poId: po.poId });
    expect(memberApprove.result!.isError).toBe(true);

    const first = await callTool(admin, "approve_purchase_order", { poId: po.poId });
    const match = first.result!.content![0].text!.match(/confirmToken: "([^"]+)"/);
    const confirmToken = match![1];
    const approved = await callTool(admin, "approve_purchase_order", { poId: po.poId, confirmToken, confirm: String(po.poId) });
    expect(approved.result!.structuredContent).toEqual({ poId: po.poId, approved: true });

    const listed = await callTool(admin, "list_purchase_orders", {});
    const found = (listed.result!.structuredContent.orders as Array<{ poId: number; status: string }>).find((o) => o.poId === po.poId);
    expect(found!.status).toBe("approved");
  });
});

describe("get_dashboard_overview", () => {
  it("counts low-stock products, open purchase orders, and total stock value in one call", async () => {
    const result = await callTool(admin, "get_dashboard_overview", {});
    const overview = result.result!.structuredContent as { lowStockCount: number; openPurchaseOrders: number; stockValueCents: number };
    expect(overview.lowStockCount).toBeGreaterThanOrEqual(1); // SKU-INV-1
    expect(overview.openPurchaseOrders).toBeGreaterThanOrEqual(1); // the approved PO above
    expect(overview.stockValueCents).toBeGreaterThan(0);
  });
});

describe("bulk_import_stock_count", () => {
  it("a member can't start an import", async () => {
    const result = await callTool(member, "bulk_import_stock_count", { csv: "sku,counted_qty\nSKU-INV-1,50" });
    expect(result.result!.isError).toBe(true);
    expect(result.result!.content?.[0]?.text).toMatch(/403/);
  });

  it("rejects a CSV with the wrong header", async () => {
    const result = await callTool(admin, "bulk_import_stock_count", { csv: "sku,qty\nSKU-INV-1,50" });
    expect(result.result!.isError).toBe(true);
    expect(result.result!.content?.[0]?.text).toMatch(/header/);
  });
});
