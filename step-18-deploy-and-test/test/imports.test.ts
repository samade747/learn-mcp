import { env } from "cloudflare:workers";
import { Client } from "pg";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import worker, { buildServer, type Identity } from "../src/index";
import { forTenant, withTenantConnection, type DbEnv } from "../src/db";
import { failImportBatch, getImportStatus, parseImportCsv, processImportBatch, startImport, type ImportBatchMessage } from "../src/imports";
import { ALL_SCOPES_AUTH_INFO } from "./test-auth-info";

/**
 * app_connector (the role every other helper in this file connects as,
 * through forTenant) only has SELECT/INSERT/UPDATE on imports/import_rows
 * — no tool or queue consumer ever deletes an import row, so DELETE was
 * never granted (0014_create_imports_table.sql). Test cleanup therefore
 * connects as the owner role instead, the same way
 * test/report-workflow.test.ts's cleanupOrg does, rather than widening
 * the least-privilege grant just to make afterAll convenient.
 */
async function cleanupOrg(orgId: string): Promise<void> {
  const client = new Client({ connectionString: (env as any).DATABASE_URL });
  await client.connect();
  try {
    // Every business table is FORCE ROW LEVEL SECURITY (0007_row_level_security.sql
    // onward) — even the owner role must set app.tenant_id, or these DELETEs
    // silently match zero rows and the next run's INSERT of the same id hits a
    // duplicate-key error. `false` (session-scoped, not transaction-local) so it
    // stays set across every statement in the multi-statement DELETE below.
    await client.query("SELECT set_config('app.tenant_id', $1, false)", [orgId]);
    await client.query(
      `DELETE FROM order_items WHERE org_id = '${orgId}';
       DELETE FROM orders WHERE org_id = '${orgId}';
       DELETE FROM import_rows WHERE org_id = '${orgId}';
       DELETE FROM imports WHERE org_id = '${orgId}';
       DELETE FROM products WHERE org_id = '${orgId}';
       DELETE FROM customers WHERE org_id = '${orgId}';
       DELETE FROM categories WHERE org_id = '${orgId}';`
    );
  } finally {
    await client.end();
  }
}

/**
 * Step 12's bulk_import_orders / get_import_status / queue() consumer: CSV
 * parsing, the idempotent consumer (a redelivered message never creates a
 * second order), authority re-checked mid-import (a user removed between
 * sending and consuming has their remaining rows refused, not written),
 * and tenant isolation of the new imports tables.
 *
 * The vitest Cloudflare pool runs a real local Queues simulation from
 * wrangler.jsonc's bindings, so calling bulk_import_orders for real really
 * does send a message that gets consumed in the background, racing with
 * anything this file tries to assert afterwards. Every test below that
 * needs deterministic control over one row's processing seeds its import
 * directly with startImport instead of calling the tool, so no message
 * is ever actually sent; only the "starts and answers immediately" test
 * calls the real tool, and makes no assumption about when (or whether,
 * concurrently) the background consumer finishes it.
 */
const routedTestEnv = {
  ...(env as any),
  HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL },
} as unknown as DbEnv;

const IMPORT_ORG = "org-import-test";
const admin: Identity = { userId: "user-import-admin", orgId: IMPORT_ORG, role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" };
const member: Identity = { userId: "user-import-member", orgId: IMPORT_ORG, role: "member", tier: "shared", databaseBinding: "HYPERDRIVE" };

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
    .then((res) => res.json<{ result?: { isError?: boolean; structuredContent?: any; content?: any } }>());
}

/** A fake Cloudflare Queue message, just real enough for queue() to use. */
function fakeMessage(body: ImportBatchMessage) {
  let acked = false;
  let retried = false;
  return {
    body,
    ack: () => {
      acked = true;
    },
    retry: () => {
      retried = true;
    },
    get acked() {
      return acked;
    },
    get retried() {
      return retried;
    },
  };
}

describe("parseImportCsv", () => {
  it("rejects the wrong header", () => {
    expect(() => parseImportCsv("wrong,header\n1,2026-01-01,1,1")).toThrow(/header/);
  });

  it("rejects a non-integer quantity", () => {
    expect(() => parseImportCsv("customer_id,order_date,product_id,quantity\n1,2026-01-01,1,abc")).toThrow(/whole numbers/);
  });

  it("rejects a malformed date", () => {
    expect(() => parseImportCsv("customer_id,order_date,product_id,quantity\n1,01-01-2026,1,1")).toThrow(/order_date/);
  });

  it("parses valid rows in order, numbering them from 1", () => {
    const rows = parseImportCsv("customer_id,order_date,product_id,quantity\n1,2026-01-01,1,2\n1,2026-01-01,1,3");
    expect(rows).toEqual([
      { rowNumber: 1, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 2 },
      { rowNumber: 2, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 3 },
    ]);
  });
});

/**
 * Registers an org plus one admin member in D1, idempotently, for tests
 * that go through the real queue() handler — it re-checks the caller's
 * membership there with resolveTenant, unlike callTool's manufactured
 * Identity, which skips D1 entirely (user-state.test.ts and friends can
 * get away with that; this file's queue() tests can't).
 */
async function registerAdmin(orgId: string, userId: string): Promise<void> {
  await env.AUTH_DB.exec(
    `CREATE TABLE IF NOT EXISTS "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
     CREATE TABLE IF NOT EXISTS "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
     CREATE TABLE IF NOT EXISTS "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);`
  );
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`).bind(orgId, orgId, orgId, now),
    env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`
    ).bind(userId, userId, `${userId}@example.com`, now, now),
    env.AUTH_DB.prepare(`INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, 'admin', ?)`).bind(
      `mem-${userId}`,
      orgId,
      userId,
      now
    ),
  ]);
}

/** Seeds one import directly (bypassing the tool, so no real message is ever sent) and returns its id. */
async function seedImport(orgId: string, startedBy: string, rows: Parameters<typeof startImport>[4]): Promise<string> {
  const importId = crypto.randomUUID();
  await forTenant(routedTestEnv, { orgId, databaseBinding: "HYPERDRIVE" }, (client) => startImport(client, orgId, importId, startedBy, rows));
  return importId;
}

describe("bulk_import_orders and get_import_status", () => {
  beforeAll(async () => {
    await registerAdmin(IMPORT_ORG, admin.userId);
    await forTenant(routedTestEnv, { orgId: IMPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      client.query(
        `INSERT INTO categories (org_id, category_id, name) VALUES ('${IMPORT_ORG}', 1, 'Test') ON CONFLICT DO NOTHING;
         INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('${IMPORT_ORG}', 1, 'Import Customer', 'import-test@example.com', 'Nowhere') ON CONFLICT DO NOTHING;
         INSERT INTO products (org_id, product_id, category_id, name, price) VALUES ('${IMPORT_ORG}', 1, 1, 'Import Product', 10.00) ON CONFLICT DO NOTHING;`
      )
    );
  });

  afterAll(async () => {
    await cleanupOrg(IMPORT_ORG);
  });

  it("answers immediately with an import id and the right row count, once confirmed", async () => {
    // A customer id that exists nowhere, so whatever the real background
    // consumer does with this message in parallel, it never creates an
    // order this file's other tests could collide with.
    const csv = "customer_id,order_date,product_id,quantity\n999999,2026-01-01,1,2\n999999,2026-01-01,1,3";
    // This test file's callTool never declares elicitation support, so
    // bulk_import_orders (always confirmed — src/confirm.ts, SECURITY.md
    // risk #4) answers the two-call fallback: the first call returns a
    // sealed token, never structuredContent.
    const first = await callTool(admin, "bulk_import_orders", { csv });
    expect(first.result?.isError).toBe(true);
    const match = first.result!.content![0].text.match(/confirmToken: "([^"]+)"/);
    const confirmToken = match![1];
    const started = await callTool(admin, "bulk_import_orders", { csv, confirmToken, confirm: "2" });
    expect(started.result?.isError).toBeFalsy();
    const { importId, totalRows } = started.result!.structuredContent;
    expect(typeof importId).toBe("string");
    expect(totalRows).toBe(2);
  });

  it("a non-admin can't start a bulk import", async () => {
    const result = await callTool(member, "bulk_import_orders", {
      csv: "customer_id,order_date,product_id,quantity\n1,2026-01-01,1,1",
    });
    expect(result.result?.isError).toBe(true);
  });

  it("get_import_status reports a clear error for an unknown import id", async () => {
    const result = await callTool(admin, "get_import_status", { importId: crypto.randomUUID() });
    expect(result.result?.isError).toBe(true);
  });

  it("a freshly seeded import is reported as processing, with nothing done yet", async () => {
    const importId = await seedImport(IMPORT_ORG, admin.userId, [
      { rowNumber: 1, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 1 },
    ]);
    const status = await callTool(admin, "get_import_status", { importId });
    expect(status.result?.structuredContent).toMatchObject({ status: "processing", totalRows: 1, rowsDone: 0, rowsFailed: 0, finished: false });
  });

  it("processImportBatch is idempotent: processing the same message twice never creates a second order", async () => {
    const importId = await seedImport(IMPORT_ORG, admin.userId, [
      { rowNumber: 1, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 1 },
    ]);
    const rows = [{ importId, rowNumber: 1, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 1 }];

    const first = await withTenantConnection(routedTestEnv, admin, (client, orgId) => processImportBatch(client, orgId, rows));
    const second = await withTenantConnection(routedTestEnv, admin, (client, orgId) => processImportBatch(client, orgId, rows));

    expect(first).toEqual([{ rowNumber: 1, outcome: "done" }]);
    // The redelivered message finds row 1 already "done", not "pending",
    // and skips it instead of creating a second order.
    expect(second).toEqual([{ rowNumber: 1, outcome: "skipped" }]);

    const status = await callTool(admin, "get_import_status", { importId });
    expect(status.result?.structuredContent).toMatchObject({ status: "done", rowsDone: 1, rowsFailed: 0, finished: true });
  });

  it("a row for a customer that doesn't exist fails with a clear reason, without stopping the rest of the batch", async () => {
    const rowInputs = [
      { rowNumber: 1, customerId: 999, orderDate: "2026-01-01", productId: 1, quantity: 1 },
      { rowNumber: 2, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 1 },
    ];
    const importId = await seedImport(IMPORT_ORG, admin.userId, rowInputs);
    const rows = rowInputs.map((r) => ({ ...r, importId }));
    await withTenantConnection(routedTestEnv, admin, (client, orgId) => processImportBatch(client, orgId, rows));

    const status = await callTool(admin, "get_import_status", { importId });
    expect(status.result?.structuredContent.rowsDone).toBe(1);
    expect(status.result?.structuredContent.rowsFailed).toBe(1);
    expect(status.result?.structuredContent.failures).toEqual([{ rowNumber: 1, error: expect.stringContaining("999") }]);
  });

  it("the queue() handler consumes a message end to end and acks it", async () => {
    const importId = await seedImport(IMPORT_ORG, admin.userId, [
      { rowNumber: 1, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 5 },
    ]);
    const message = fakeMessage({
      orgId: IMPORT_ORG,
      userId: admin.userId,
      requestId: crypto.randomUUID(),
      importId,
      rows: [{ importId, rowNumber: 1, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 5 }],
    });

    await worker.queue!({ queue: "learn-mcp-step-18-order-imports", messages: [message] } as any, routedTestEnv as any);

    expect(message.acked).toBe(true);
    expect(message.retried).toBe(false);
    const status = await callTool(admin, "get_import_status", { importId });
    expect(status.result?.structuredContent).toMatchObject({ status: "done", rowsDone: 1 });
  });

  it("authority at run time: a user removed from the company between sending and consuming has their remaining rows refused, not written", async () => {
    const now = new Date().toISOString();
    await env.AUTH_DB.exec(
      `CREATE TABLE IF NOT EXISTS "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
       CREATE TABLE IF NOT EXISTS "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
       CREATE TABLE IF NOT EXISTS "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);`
    );
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`).bind(
        IMPORT_ORG,
        "Import Test Co",
        IMPORT_ORG,
        now
      ),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-import-removed', 'Removed', 'import-removed@example.com', 1, ?, ?)`
      ).bind(now, now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-import-removed', ?, 'user-import-removed', 'admin', ?)`
      ).bind(IMPORT_ORG, now),
    ]);

    const importId = await seedImport(IMPORT_ORG, "user-import-removed", [
      { rowNumber: 1, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 1 },
    ]);

    // Removed after the import started, before its one batch is consumed —
    // the same gap AGENTS.md's "Authority at run time" is about.
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE id = 'mem-import-removed'`).run();

    const message = fakeMessage({
      orgId: IMPORT_ORG,
      userId: "user-import-removed",
      requestId: crypto.randomUUID(),
      importId,
      rows: [{ importId, rowNumber: 1, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 1 }],
    });
    await worker.queue!({ queue: "learn-mcp-step-18-order-imports", messages: [message] } as any, routedTestEnv as any);

    expect(message.acked).toBe(true);
    const status = await callTool(admin, "get_import_status", { importId });
    expect(status.result?.structuredContent).toMatchObject({ status: "refused", rowsDone: 0, finished: true });
  });

  it("tenant isolation: one company's import rows are never visible scoped to another company's org_id", async () => {
    const importId = await seedImport(IMPORT_ORG, admin.userId, [
      { rowNumber: 1, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 1 },
    ]);
    const rows = await forTenant(routedTestEnv, { orgId: "org-import-other", databaseBinding: "HYPERDRIVE" }, (client) =>
      client.query(`SELECT * FROM import_rows WHERE import_id = $1`, [importId])
    );
    expect(rows.rowCount).toBe(0);
  });

  it("get_import_status refuses another company's import id (SECURITY.md risk #1)", async () => {
    const importId = await seedImport("org-import-other-tool-check", "user-import-other-admin", [
      { rowNumber: 1, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 1 },
    ]);
    const result = await callTool(admin, "get_import_status", { importId });
    expect(result.result?.isError).toBe(true);
  });
});

describe("the dead-letter queue consumer", () => {
  const DLQ_ORG = "org-import-dlq-test";

  beforeAll(async () => {
    await forTenant(routedTestEnv, { orgId: DLQ_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      client.query(
        `INSERT INTO categories (org_id, category_id, name) VALUES ('${DLQ_ORG}', 1, 'Test') ON CONFLICT DO NOTHING;
         INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('${DLQ_ORG}', 1, 'DLQ Customer', 'dlq-test@example.com', 'Nowhere') ON CONFLICT DO NOTHING;
         INSERT INTO products (org_id, product_id, category_id, name, price) VALUES ('${DLQ_ORG}', 1, 1, 'DLQ Product', 10.00) ON CONFLICT DO NOTHING;`
      )
    );
  });

  afterAll(async () => {
    await cleanupOrg(DLQ_ORG);
  });

  it("marks a still-pending row failed, so an import whose batch ran out of retries still finishes", async () => {
    const importId = await seedImport(DLQ_ORG, "user-dlq-admin", [
      { rowNumber: 1, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 1 },
    ]);
    const message = fakeMessage({
      orgId: DLQ_ORG,
      userId: "user-dlq-admin",
      requestId: crypto.randomUUID(),
      importId,
      rows: [{ importId, rowNumber: 1, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 1 }],
    });

    await worker.queue!({ queue: "learn-mcp-step-18-order-imports-dlq", messages: [message] } as any, routedTestEnv as any);

    expect(message.acked).toBe(true);
    const status = await forTenant(routedTestEnv, { orgId: DLQ_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      getImportStatus(client, DLQ_ORG, importId)
    );
    expect(status).toMatchObject({ status: "done", rowsDone: 0, rowsFailed: 1, finished: true });
    expect(status!.failures[0].error).toMatch(/ran out of retries/);
  });

  it("failImportBatch only touches rows still pending, never one already done or failed", async () => {
    const importId = await seedImport(DLQ_ORG, "user-dlq-admin-2", [
      { rowNumber: 1, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 1 },
      { rowNumber: 2, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 1 },
    ]);
    const rows = [
      { importId, rowNumber: 1, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 1 },
      { importId, rowNumber: 2, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 1 },
    ];
    // Row 1 already succeeded for real (the main queue's own consumer, say)
    // before the dead-letter consumer ever sees this message.
    await withTenantConnection(routedTestEnv, { orgId: DLQ_ORG, databaseBinding: "HYPERDRIVE" }, (client, orgId) =>
      processImportBatch(client, orgId, [rows[0]])
    );

    const failedCount = await withTenantConnection(routedTestEnv, { orgId: DLQ_ORG, databaseBinding: "HYPERDRIVE" }, (client, orgId) =>
      failImportBatch(client, orgId, rows, "ran out of retries")
    );
    // Only row 2 (still pending) was marked failed; row 1 stayed "done".
    expect(failedCount).toBe(1);
    const status = await forTenant(routedTestEnv, { orgId: DLQ_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      getImportStatus(client, DLQ_ORG, importId)
    );
    expect(status).toMatchObject({ rowsDone: 1, rowsFailed: 1 });
  });
});
