import { env } from "cloudflare:workers";
import { Client } from "pg";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer, type Identity } from "../src/index";
import { forTenant, type DbEnv } from "../src/db";
import {
  cancelReport,
  computeSummaries,
  fetchYearRangeOrders,
  getReportStatus,
  publishReport,
  saveReportSummary,
  startReport,
  type YearOrderLine,
} from "../src/reports";
import { ALL_SCOPES_AUTH_INFO } from "./test-auth-info";

/**
 * start_sales_report / get_report_status / approve_report / cancel_report,
 * and the SalesReportWorkflow that drives them: idempotent steps, the
 * authority recheck right before publishing (AGENTS.md "Authority at run
 * time"), tenant isolation of the `reports` table, and step 14's own
 * additions — the multi-year confirmation (a real MCP input_required
 * multi-round-trip, sealed with createRequestStateCodec) and cancellation
 * (terminating the report's Workflow instance).
 *
 * Like test/imports.test.ts (step 12), the vitest Cloudflare pool runs a
 * real local Workflows engine: env.SALES_REPORT.create() really starts an
 * instance whose steps execute in the background, racing with anything
 * this file asserts right after. Every test that needs deterministic
 * control calls reports.ts's functions directly instead (the same
 * functions the Workflow's steps call), bypassing the engine entirely.
 * Only one smoke test drives the real engine end to end, polling with a
 * generous timeout rather than assuming a fixed completion time.
 */
const routedTestEnv = {
  ...(env as any),
  HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL },
} as unknown as DbEnv;

const REPORT_ORG = "org-report-test";
const OTHER_ORG = "org-report-other";
const admin: Identity = { userId: "user-report-admin", orgId: REPORT_ORG, role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" };
const member: Identity = { userId: "user-report-member", orgId: REPORT_ORG, role: "member", tier: "shared", databaseBinding: "HYPERDRIVE" };

/** Calls a tool, optionally carrying the multi-round-trip retry fields
 * (inputResponses/requestState) a confirmation retry needs — these are
 * top-level params siblings of name/arguments on the wire, not under
 * _meta (confirmed from @modelcontextprotocol/server's own lifting code,
 * src-*.mjs's RETRY_PARAMS_KEYS). */
function callTool(
  identity: Identity,
  name: string,
  args: Record<string, unknown>,
  retry?: { inputResponses?: Record<string, unknown>; requestState?: string },
  clientCapabilities: Record<string, unknown> = { elicitation: { form: {} } }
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
              // elicitation.form must be declared for the server to be
              // allowed to move a tool call into input_required with an
              // elicit() request (start_sales_report's multi-year
              // confirmation) — an empty clientCapabilities object makes
              // the server refuse with -32021 instead. Tests covering the
              // plain two-call fallback for non-elicitation clients pass
              // `{}` here instead.
              "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
            },
          },
        }),
      }),
      { authInfo: ALL_SCOPES_AUTH_INFO }
    )
    .then((res) =>
      res.json<{
        result?: { isError?: boolean; structuredContent?: any; content?: any; resultType?: string; inputRequests?: any; requestState?: string };
      }>()
    );
}

/** Idempotently registers an org and members in D1, same helper shape as test/imports.test.ts. */
async function registerMembers(orgId: string, members: { userId: string; role: string }[]): Promise<void> {
  await env.AUTH_DB.exec(
    `CREATE TABLE IF NOT EXISTS "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
     CREATE TABLE IF NOT EXISTS "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
     CREATE TABLE IF NOT EXISTS "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);`
  );
  const now = new Date().toISOString();
  const statements = [env.AUTH_DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`).bind(orgId, orgId, orgId, now)];
  for (const m of members) {
    statements.push(
      env.AUTH_DB.prepare(`INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).bind(
        m.userId,
        m.userId,
        `${m.userId}@example.com`,
        now,
        now
      ),
      env.AUTH_DB.prepare(`INSERT OR REPLACE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`).bind(
        `mem-${orgId}-${m.userId}`,
        orgId,
        m.userId,
        m.role,
        now
      )
    );
  }
  await env.AUTH_DB.batch(statements);
}

async function removeMember(orgId: string, userId: string): Promise<void> {
  await env.AUTH_DB.prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`).bind(orgId, userId).run();
}

async function seedSalesData(orgId: string, year: number): Promise<void> {
  // order_id is keyed (org_id, order_id), so it must be unique per year
  // within an org — otherwise seeding two different years for the same
  // org collides on the first year's id and ON CONFLICT DO NOTHING drops
  // the second year's rows silently.
  await forTenant(routedTestEnv, { orgId, databaseBinding: "HYPERDRIVE" }, (client) =>
    client.query(
      `INSERT INTO categories (org_id, category_id, name) VALUES ('${orgId}', 1, 'Test') ON CONFLICT DO NOTHING;
       INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('${orgId}', 1, 'Report Customer', '${orgId}@example.com', 'Nowhere') ON CONFLICT DO NOTHING;
       INSERT INTO products (org_id, product_id, category_id, name, price) VALUES ('${orgId}', 1, 1, 'Report Product', 10.00) ON CONFLICT DO NOTHING;
       INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ('${orgId}', 'ORD-REPORT-${year}-1', 1, '${year}-02-10') ON CONFLICT DO NOTHING;
       INSERT INTO order_items (org_id, order_id, line_no, product_id, unit_price, quantity) VALUES ('${orgId}', 'ORD-REPORT-${year}-1', 1, 1, 10.00, 3) ON CONFLICT DO NOTHING;
       INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ('${orgId}', 'ORD-REPORT-${year}-2', 1, '${year}-05-20') ON CONFLICT DO NOTHING;
       INSERT INTO order_items (org_id, order_id, line_no, product_id, unit_price, quantity) VALUES ('${orgId}', 'ORD-REPORT-${year}-2', 1, 1, 10.00, 2) ON CONFLICT DO NOTHING;`
    )
  );
}

/**
 * app_connector (the role every other helper in this file connects as,
 * through forTenant) only has SELECT/INSERT/UPDATE on reports — no tool or
 * Workflow step ever deletes a report, so it was never granted DELETE
 * (0015_create_reports_table.sql). Test cleanup therefore connects as the
 * owner role instead, the same way db/seed-company.mjs does, rather than
 * widening the least-privilege grant just to make afterAll convenient.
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
      `DELETE FROM reports WHERE org_id = '${orgId}';
       DELETE FROM order_items WHERE org_id = '${orgId}';
       DELETE FROM orders WHERE org_id = '${orgId}';
       DELETE FROM products WHERE org_id = '${orgId}';
       DELETE FROM customers WHERE org_id = '${orgId}';
       DELETE FROM categories WHERE org_id = '${orgId}';`
    );
  } finally {
    await client.end();
  }
}

describe("computeSummaries", () => {
  it("totals revenue, orders, and groups by month, product and customer", () => {
    const lines: YearOrderLine[] = [
      { orderId: "A", orderDate: "2026-02-10", customerId: 1, customerName: "Alice", productId: 1, productName: "Widget", unitPrice: "10.00", quantity: 3 },
      { orderId: "A", orderDate: "2026-02-10", customerId: 1, customerName: "Alice", productId: 2, productName: "Gadget", unitPrice: "5.00", quantity: 1 },
      { orderId: "B", orderDate: "2026-05-20", customerId: 2, customerName: "Bob", productId: 1, productName: "Widget", unitPrice: "10.00", quantity: 2 },
    ];
    const summary = computeSummaries(lines);
    expect(summary.totalOrders).toBe(2);
    expect(summary.totalRevenue).toBe("55.00"); // 30 + 5 + 20
    expect(summary.byMonth).toEqual([
      { month: "2026-02", revenue: "35.00" },
      { month: "2026-05", revenue: "20.00" },
    ]);
    expect(summary.byProduct.find((p) => p.productId === 1)).toEqual({ productId: 1, productName: "Widget", revenue: "50.00", units: 5 });
    expect(summary.byCustomer.find((c) => c.customerId === 1)!.revenue).toBe("35.00");
  });

  it("is a pure function: the same input always gives the same output, so a retried step.do is safe", () => {
    const lines: YearOrderLine[] = [
      { orderId: "A", orderDate: "2026-02-10", customerId: 1, customerName: "Alice", productId: 1, productName: "Widget", unitPrice: "10.00", quantity: 3 },
    ];
    expect(computeSummaries(lines)).toEqual(computeSummaries(lines));
  });
});

describe("the report workflow's business logic, direct-called (deterministic)", () => {
  const year = 2031; // a year no other test's fixtures touch

  beforeAll(async () => {
    await registerMembers(REPORT_ORG, [
      { userId: admin.userId, role: "admin" },
      { userId: member.userId, role: "member" },
    ]);
    await registerMembers(OTHER_ORG, [{ userId: "user-other-admin", role: "admin" }]);
    await seedSalesData(REPORT_ORG, year);
    await seedSalesData(OTHER_ORG, year);
  });

  afterAll(async () => {
    await cleanupOrg(REPORT_ORG);
    await cleanupOrg(OTHER_ORG);
  });

  it("startReport is idempotent: inserting the same report id twice doesn't reset it", async () => {
    const reportId = crypto.randomUUID();
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      startReport(client, REPORT_ORG, reportId, year, year, admin.userId)
    );
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      saveReportSummary(client, REPORT_ORG, reportId, { totalRevenue: "1.00", totalOrders: 1, byMonth: [], byProduct: [], byCustomer: [] })
    );
    // Re-running the "start" step, as a retry after a crash would.
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      startReport(client, REPORT_ORG, reportId, year, year, admin.userId)
    );
    const status = await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      getReportStatus(client, REPORT_ORG, reportId)
    );
    // Still awaiting_approval, not reset back to processing by the retried insert.
    expect(status!.status).toBe("awaiting_approval");
  });

  it("fetchYearRangeOrders reads only this company's rows for the given range", async () => {
    const lines = await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      fetchYearRangeOrders(client, REPORT_ORG, year, year)
    );
    expect(lines.length).toBe(2);
    expect(lines.every((l) => l.customerName === "Report Customer")).toBe(true);
    const otherLines = await forTenant(routedTestEnv, { orgId: OTHER_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      fetchYearRangeOrders(client, OTHER_ORG, year, year)
    );
    expect(otherLines.length).toBe(2);
  });

  it("fetchYearRangeOrders spans multiple years", async () => {
    await seedSalesData(REPORT_ORG, year + 1);
    const lines = await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      fetchYearRangeOrders(client, REPORT_ORG, year, year + 1)
    );
    expect(lines.length).toBe(4);
  });

  it("tenant isolation: a report seeded for one company is invisible to another", async () => {
    const reportId = crypto.randomUUID();
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      startReport(client, REPORT_ORG, reportId, year, year, admin.userId)
    );
    const fromOther = await forTenant(routedTestEnv, { orgId: OTHER_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      getReportStatus(client, OTHER_ORG, reportId)
    );
    expect(fromOther).toBeNull();
    const fromOwner = await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      getReportStatus(client, REPORT_ORG, reportId)
    );
    expect(fromOwner).not.toBeNull();
  });

  it("authority at run time: publishes when the approver is still admin and the starter is still a member", async () => {
    const reportId = crypto.randomUUID();
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      startReport(client, REPORT_ORG, reportId, year, year, member.userId)
    );
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      publishReport(client, env.AUTH_DB, REPORT_ORG, reportId, admin.userId, member.userId)
    );
    const status = await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      getReportStatus(client, REPORT_ORG, reportId)
    );
    expect(status!.status).toBe("published");
  });

  it("authority at run time: refuses when the approver has been demoted since approving", async () => {
    const reportId = crypto.randomUUID();
    const demotedAdmin = "user-report-demoted";
    await registerMembers(REPORT_ORG, [{ userId: demotedAdmin, role: "admin" }]);
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      startReport(client, REPORT_ORG, reportId, year, year, member.userId)
    );
    // Demoted to a plain member after approve_report would have sent the
    // event, but before the publish step actually re-checks — exactly the
    // race AGENTS.md's "Authority at run time" is written for.
    await registerMembers(REPORT_ORG, [{ userId: demotedAdmin, role: "member" }]);
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      publishReport(client, env.AUTH_DB, REPORT_ORG, reportId, demotedAdmin, member.userId)
    );
    const status = await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      getReportStatus(client, REPORT_ORG, reportId)
    );
    expect(status!.status).toBe("refused");
    expect(status!.error).toMatch(/no longer an admin/);
  });

  it("authority at run time: refuses when the run's starter is no longer a member", async () => {
    const reportId = crypto.randomUUID();
    const leavingMember = "user-report-leaving";
    await registerMembers(REPORT_ORG, [{ userId: leavingMember, role: "member" }]);
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      startReport(client, REPORT_ORG, reportId, year, year, leavingMember)
    );
    await removeMember(REPORT_ORG, leavingMember);
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      publishReport(client, env.AUTH_DB, REPORT_ORG, reportId, admin.userId, leavingMember)
    );
    const status = await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      getReportStatus(client, REPORT_ORG, reportId)
    );
    expect(status!.status).toBe("refused");
    expect(status!.error).toMatch(/no longer a member/);
  });

  it("refuses when no approval arrives (a timed-out waitForEvent)", async () => {
    const reportId = crypto.randomUUID();
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      startReport(client, REPORT_ORG, reportId, year, year, admin.userId)
    );
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      publishReport(client, env.AUTH_DB, REPORT_ORG, reportId, null, admin.userId)
    );
    const status = await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      getReportStatus(client, REPORT_ORG, reportId)
    );
    expect(status!.status).toBe("refused");
    expect(status!.error).toMatch(/no approval/i);
  });

  it("cancelReport only touches a report still running or awaiting approval", async () => {
    const running = crypto.randomUUID();
    const published = crypto.randomUUID();
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      startReport(client, REPORT_ORG, running, year, year, admin.userId)
    );
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      startReport(client, REPORT_ORG, published, year, year, admin.userId)
    );
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      publishReport(client, env.AUTH_DB, REPORT_ORG, published, admin.userId, admin.userId)
    );

    const cancelledRunning = await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      cancelReport(client, REPORT_ORG, running)
    );
    const cancelledPublished = await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      cancelReport(client, REPORT_ORG, published)
    );
    expect(cancelledRunning).toBe(true);
    expect(cancelledPublished).toBe(false);

    const runningStatus = await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      getReportStatus(client, REPORT_ORG, running)
    );
    const publishedStatus = await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      getReportStatus(client, REPORT_ORG, published)
    );
    expect(runningStatus!.status).toBe("cancelled");
    expect(publishedStatus!.status).toBe("published"); // untouched
  });
});

describe("start_sales_report, get_report_status, approve_report and cancel_report tools", () => {
  const year = 2032;
  // A separate admin from the shared `admin` constant: the multi-year
  // confirmation suite below makes several write-tool calls per test
  // (ask, then confirm, sometimes a replay), which would otherwise share
  // UserState's 20-calls-per-minute budget (step 11) with every other
  // test in this file that calls a write tool as `admin` — including the
  // real-engine end-to-end test below, which needs its own two calls to
  // actually succeed.
  const confirmAdmin: Identity = { userId: "user-report-admin-confirm", orgId: REPORT_ORG, role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" };

  beforeAll(async () => {
    await registerMembers(REPORT_ORG, [
      { userId: admin.userId, role: "admin" },
      { userId: member.userId, role: "member" },
      { userId: confirmAdmin.userId, role: "admin" },
    ]);
    await seedSalesData(REPORT_ORG, year);
  });

  afterAll(async () => {
    await cleanupOrg(REPORT_ORG);
  });

  it("start_sales_report answers immediately with a report id for a single-year range", async () => {
    const res = await callTool(admin, "start_sales_report", { fromYear: year, toYear: year });
    expect(res.result?.isError).toBeFalsy();
    expect(res.result?.structuredContent?.reportId).toBeTruthy();
  });

  it("start_sales_report rejects toYear before fromYear", async () => {
    const res = await callTool(admin, "start_sales_report", { fromYear: year, toYear: year - 1 });
    expect(res.result?.isError).toBe(true);
  });

  it("get_report_status reports 404 for an unknown report id", async () => {
    const res = await callTool(admin, "get_report_status", { reportId: crypto.randomUUID() });
    expect(res.result?.isError).toBe(true);
  });

  it("get_report_status refuses another company's report id (seeded directly, no race with the real engine)", async () => {
    const reportId = crypto.randomUUID();
    await forTenant(routedTestEnv, { orgId: OTHER_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      startReport(client, OTHER_ORG, reportId, year, year, "user-other-admin")
    );
    const res = await callTool(admin, "get_report_status", { reportId });
    expect(res.result?.isError).toBe(true);
    // No cleanup here: app_connector has no DELETE on reports (by design —
    // no tool or Workflow step ever deletes one). This leaves one orphan
    // row for OTHER_ORG, the same acceptable test-data leak as the stray
    // rows cleaned up by hand after step 12's debugging runs — harmless,
    // since real org ids never collide with it.
  });

  it("get_report_status shows progress and the published summary for a seeded report", async () => {
    const reportId = crypto.randomUUID();
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      startReport(client, REPORT_ORG, reportId, year, year, admin.userId)
    );
    const processing = await callTool(admin, "get_report_status", { reportId });
    expect(processing.result?.structuredContent?.status).toBe("processing");

    const lines = await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      fetchYearRangeOrders(client, REPORT_ORG, year, year)
    );
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      saveReportSummary(client, REPORT_ORG, reportId, computeSummaries(lines))
    );
    const awaiting = await callTool(admin, "get_report_status", { reportId });
    expect(awaiting.result?.structuredContent?.status).toBe("awaiting_approval");
    expect(awaiting.result?.structuredContent?.fromYear).toBe(year);
    expect(awaiting.result?.structuredContent?.toYear).toBe(year);
  });

  it("approve_report refuses a non-admin", async () => {
    const reportId = crypto.randomUUID();
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      startReport(client, REPORT_ORG, reportId, year, year, admin.userId)
    );
    const res = await callTool(member, "approve_report", { reportId });
    expect(res.result?.isError).toBe(true);
    expect(res.result?.content?.[0]?.text).toMatch(/admin/);
  });

  it("approve_report refuses a report that isn't awaiting approval yet", async () => {
    const reportId = crypto.randomUUID();
    await forTenant(routedTestEnv, { orgId: REPORT_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      startReport(client, REPORT_ORG, reportId, year, year, admin.userId)
    );
    const res = await callTool(admin, "approve_report", { reportId });
    expect(res.result?.isError).toBe(true);
    expect(res.result?.content?.[0]?.text).toMatch(/not awaiting approval/);
  });

  it("approve_report refuses another company's report id, awaiting approval or not", async () => {
    const reportId = crypto.randomUUID();
    await forTenant(routedTestEnv, { orgId: OTHER_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      startReport(client, OTHER_ORG, reportId, year, year, "user-other-admin")
    );
    const res = await callTool(admin, "approve_report", { reportId });
    expect(res.result?.isError).toBe(true);
    expect(res.result?.content?.[0]?.text).toMatch(/No report/);
  });

  it("cancel_report refuses another company's report id", async () => {
    const reportId = crypto.randomUUID();
    await forTenant(routedTestEnv, { orgId: OTHER_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      startReport(client, OTHER_ORG, reportId, year, year, "user-other-admin")
    );
    const res = await callTool(admin, "cancel_report", { reportId });
    expect(res.result?.isError).toBe(true);
  });

  it("cancel_report terminates a real running Workflow instance and marks it cancelled", { timeout: 60000 }, async () => {
    const start = await callTool(admin, "start_sales_report", { fromYear: year, toYear: year });
    const reportId = start.result!.structuredContent!.reportId as string;

    // The real local Workflow engine runs its first step (inserting the
    // `reports` row) asynchronously in the background — the same race
    // test/imports.test.ts (step 12) hit with its real queue consumer —
    // so cancel_report must wait for that row to exist before it has
    // anything to cancel.
    let found = false;
    for (let i = 0; i < 40 && !found; i++) {
      const status = await callTool(admin, "get_report_status", { reportId });
      found = !status.result?.isError;
      if (!found) await new Promise((r) => setTimeout(r, 250));
    }
    expect(found).toBe(true);

    const asked = await callTool(admin, "cancel_report", { reportId });
    expect(asked.result?.resultType).toBe("input_required");
    const requestState = asked.result!.requestState!;
    const cancel = await callTool(admin, "cancel_report", { reportId }, { requestState, inputResponses: { confirm: { action: "accept", content: { confirm: reportId } } } });
    expect(cancel.result?.isError).toBeFalsy();
    expect(cancel.result?.structuredContent?.cancelled).toBe(true);
    const status = await callTool(admin, "get_report_status", { reportId });
    expect(status.result?.structuredContent?.status).toBe("cancelled");
  });

  describe("the multi-year confirmation (input_required multi-round-trip)", () => {
    it("a single-year range never asks for confirmation", async () => {
      const res = await callTool(confirmAdmin, "start_sales_report", { fromYear: year, toYear: year });
      expect(res.result?.resultType).not.toBe("input_required");
      expect(res.result?.structuredContent?.reportId).toBeTruthy();
    });

    it("a multi-year range returns input_required with a requestState, and no Workflow is created yet", async () => {
      const res = await callTool(confirmAdmin, "start_sales_report", { fromYear: year, toYear: year + 2 });
      expect(res.result?.resultType).toBe("input_required");
      expect(res.result?.inputRequests?.confirm).toBeTruthy();
      expect(res.result?.requestState).toBeTruthy();
      expect(res.result?.structuredContent).toBeUndefined();
    });

    it("confirming with the right requestState and the span typed back starts the report", async () => {
      const first = await callTool(confirmAdmin, "start_sales_report", { fromYear: year, toYear: year + 2 });
      const requestState = first.result!.requestState!;
      const second = await callTool(
        confirmAdmin,
        "start_sales_report",
        { fromYear: year, toYear: year + 2 },
        { requestState, inputResponses: { confirm: { action: "accept", content: { confirm: "3" } } } }
      );
      expect(second.result?.isError).toBeFalsy();
      expect(second.result?.structuredContent?.reportId).toBeTruthy();
    });

    it("typing the wrong value does not start the report", async () => {
      const first = await callTool(confirmAdmin, "start_sales_report", { fromYear: year, toYear: year + 2 });
      const requestState = first.result!.requestState!;
      const second = await callTool(
        confirmAdmin,
        "start_sales_report",
        { fromYear: year, toYear: year + 2 },
        { requestState, inputResponses: { confirm: { action: "accept", content: { confirm: "no" } } } }
      );
      expect(second.result?.isError).toBe(true);
      expect(second.result?.content?.[0]?.text).toMatch(/Not confirmed/);
    });

    it("a requestState minted for a different range is rejected (asks again rather than starting)", async () => {
      const first = await callTool(confirmAdmin, "start_sales_report", { fromYear: year, toYear: year + 2 });
      const requestState = first.result!.requestState!;
      // Retried, but with a different range than the one the state was minted for.
      const second = await callTool(
        confirmAdmin,
        "start_sales_report",
        { fromYear: year, toYear: year + 3 },
        { requestState, inputResponses: { confirm: { action: "accept", content: { confirm: "3" } } } }
      );
      expect(second.result?.resultType).toBe("input_required");
    });

    it("authority at run time: a requestState minted for a user later removed from the company is refused, not honored", async () => {
      const leavingUser = "user-report-confirm-leaving";
      await registerMembers(REPORT_ORG, [{ userId: leavingUser, role: "member" }]);
      const leaving: Identity = { userId: leavingUser, orgId: REPORT_ORG, role: "member", tier: "shared", databaseBinding: "HYPERDRIVE" };

      const first = await callTool(leaving, "start_sales_report", { fromYear: year, toYear: year + 2 });
      const requestState = first.result!.requestState!;

      // Removed between asking for confirmation and answering it — the
      // same race AGENTS.md's "Authority at run time" covers for the
      // Workflow's own waits, exercised here for this round trip instead.
      await removeMember(REPORT_ORG, leavingUser);

      const second = await callTool(
        leaving,
        "start_sales_report",
        { fromYear: year, toYear: year + 2 },
        { requestState, inputResponses: { confirm: { action: "accept", content: { confirm: "3" } } } }
      );
      expect(second.result?.isError).toBe(true);
      expect(second.result?.content?.[0]?.text).toMatch(/no longer a member/);
    });

    it("a confirmed retry can't be replayed a second time (single-use)", async () => {
      const first = await callTool(confirmAdmin, "start_sales_report", { fromYear: year, toYear: year + 2 });
      const requestState = first.result!.requestState!;
      const inputResponses = { confirm: { action: "accept" as const, content: { confirm: "3" } } };
      const second = await callTool(confirmAdmin, "start_sales_report", { fromYear: year, toYear: year + 2 }, { requestState, inputResponses });
      expect(second.result?.isError).toBeFalsy();
      // Same requestState and inputResponses sent again, as a replay would.
      const third = await callTool(confirmAdmin, "start_sales_report", { fromYear: year, toYear: year + 2 }, { requestState, inputResponses });
      expect(third.result?.isError).toBe(true);
      expect(third.result?.content?.[0]?.text).toMatch(/already used/);
    });

    it("a client without the elicitation capability is given a fallback confirmation token, not refused with a protocol error", async () => {
      const res = await callTool(confirmAdmin, "start_sales_report", { fromYear: year, toYear: year + 2 }, undefined, {});
      expect(res.result?.resultType).not.toBe("input_required");
      expect(res.result?.isError).toBe(true);
      expect(res.result?.content?.[0]?.text).toMatch(/confirmToken/);
    });

    it("the plain two-call fallback starts the report once the token and typed span are both sent back", async () => {
      const first = await callTool(confirmAdmin, "start_sales_report", { fromYear: year, toYear: year + 2 }, undefined, {});
      const match = first.result!.content![0].text.match(/confirmToken: "([^"]+)"/);
      const confirmToken = match![1];
      const res = await callTool(
        confirmAdmin,
        "start_sales_report",
        { fromYear: year, toYear: year + 2, confirmToken, confirm: "3" },
        undefined,
        {}
      );
      expect(res.result?.resultType).not.toBe("input_required");
      expect(res.result?.isError).toBeFalsy();
      expect(res.result?.structuredContent?.reportId).toBeTruthy();
    });

    it("authority at run time also applies to the fallback path", async () => {
      const leavingUser = "user-report-confirm-fallback-leaving";
      await registerMembers(REPORT_ORG, [{ userId: leavingUser, role: "member" }]);
      const leaving: Identity = { userId: leavingUser, orgId: REPORT_ORG, role: "member", tier: "shared", databaseBinding: "HYPERDRIVE" };

      const first = await callTool(leaving, "start_sales_report", { fromYear: year, toYear: year + 2 }, undefined, {});
      const match = first.result!.content![0].text.match(/confirmToken: "([^"]+)"/);
      const confirmToken = match![1];

      await removeMember(REPORT_ORG, leavingUser);

      const res = await callTool(
        leaving,
        "start_sales_report",
        { fromYear: year, toYear: year + 2, confirmToken, confirm: "3" },
        undefined,
        {}
      );
      expect(res.result?.isError).toBe(true);
      expect(res.result?.content?.[0]?.text).toMatch(/no longer a member/);
    });
  });

  // The one true end-to-end test: starts a real Workflow instance and
  // polls get_report_status until it reaches awaiting_approval, then
  // approves it and polls until it's published — exercising step.do,
  // step.waitForEvent and the full tool chain together, with no assumption
  // about exactly how long the background engine takes.
  it(
    "runs end to end through the real Workflow engine: start, await approval, approve, publish",
    { timeout: 160000 },
    async () => {
      const start = await callTool(admin, "start_sales_report", { fromYear: year, toYear: year });
      const reportId = start.result!.structuredContent!.reportId as string;

      let status = "processing";
      for (let i = 0; i < 60 && status !== "awaiting_approval"; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const res = await callTool(admin, "get_report_status", { reportId });
        status = res.result?.structuredContent?.status;
      }
      expect(status).toBe("awaiting_approval");

      const approve = await callTool(admin, "approve_report", { reportId });
      expect(approve.result?.isError).toBeFalsy();

      for (let i = 0; i < 60 && status !== "published"; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const res = await callTool(admin, "get_report_status", { reportId });
        status = res.result?.structuredContent?.status ?? status;
      }
      expect(status).toBe("published");
    }
  );
});
