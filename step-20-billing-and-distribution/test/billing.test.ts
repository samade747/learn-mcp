import { env } from "cloudflare:workers";
import { Client } from "pg";
import Stripe from "stripe";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import worker, { buildServer, type Identity } from "../src/index";
import { forTenant, withTenantConnection, type DbEnv } from "../src/db";
import { getCompanyPlan, handleStripeWebhook, type BillingEnv } from "../src/billing";
import { tenantKey } from "../src/tenant";
import { refuseReportForPlan } from "../src/reports";
import { startImport, getImportStatus, type ImportBatchMessage } from "../src/imports";
import { ALL_SCOPES_AUTH_INFO } from "./test-auth-info";

/**
 * Prompt 5's billing attack tests, each proving one claim from the
 * submission checklist: a non-admin upgrade is refused; a Checkout
 * session recorded against one company can't change another's plan even
 * when its metadata lies about which company it's for; the same event
 * delivered twice changes the plan once; an older event arriving after a
 * newer one doesn't undo it; concurrent calls can't pass the usage limit;
 * and queued work (an import, a report) stops at its next run-time check
 * rather than finishing on a plan the company no longer has.
 */
const routedTestEnv = { ...(env as any), HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL } } as unknown as DbEnv;
const billingTestEnv = {
  ...(routedTestEnv as any),
  STRIPE_SECRET_KEY: (env as any).STRIPE_SECRET_KEY,
  STRIPE_WEBHOOK_SECRET: (env as any).STRIPE_WEBHOOK_SECRET,
  BETTER_AUTH_URL: (env as any).BETTER_AUTH_URL,
  SETTINGS_KV: (env as any).SETTINGS_KV,
} as unknown as BillingEnv;

function callTool(name: string, identity: Identity, args: Record<string, unknown>) {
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
            _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} },
          },
        }),
      }),
      { authInfo: ALL_SCOPES_AUTH_INFO }
    )
    .then((res) => res.json<{ result?: { isError?: boolean; structuredContent?: any; content?: Array<{ text?: string }> } }>());
}

/** A fake Cloudflare Queue message, just real enough for queue() to use (same shape as test/imports.test.ts's own fakeMessage). */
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

async function registerAdmin(orgId: string, userId: string, role: "admin" | "member" = "admin"): Promise<void> {
  await env.AUTH_DB.exec(
    `CREATE TABLE IF NOT EXISTS "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
     CREATE TABLE IF NOT EXISTS "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
     CREATE TABLE IF NOT EXISTS "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);`
  );
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(`INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, ?, ?, ?)`).bind(orgId, orgId, orgId, now),
    env.AUTH_DB.prepare(`INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, ?, ?, 1, ?, ?)`).bind(
      userId,
      userId,
      `${userId}@example.com`,
      now,
      now
    ),
    env.AUTH_DB.prepare(`INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`).bind(
      `mem-${userId}`,
      orgId,
      userId,
      role,
      now
    ),
  ]);
}

/** Signs a fake Stripe event body with this test env's own webhook secret
 * (whatever .dev.vars has it set to -- never the real Stripe signing
 * secret, and no network call: this is local HMAC, the same primitive
 * handleStripeWebhook verifies against). */
async function signedHeader(payload: string): Promise<string> {
  const stripe = new Stripe("sk_test_unused_for_signing", { httpClient: Stripe.createFetchHttpClient() });
  return stripe.webhooks.generateTestHeaderStringAsync({ payload, secret: (env as any).STRIPE_WEBHOOK_SECRET });
}

function checkoutCompletedEvent(id: string, created: number, sessionId: string, customerId: string, subscriptionId: string, metadata: Record<string, string>) {
  return JSON.stringify({
    id,
    object: "event",
    type: "checkout.session.completed",
    created,
    data: { object: { id: sessionId, object: "checkout.session", customer: customerId, subscription: subscriptionId, metadata } },
  });
}

function subscriptionUpdatedEvent(id: string, created: number, customerId: string, subscriptionId: string, status: string) {
  return JSON.stringify({
    id,
    object: "event",
    type: "customer.subscription.updated",
    created,
    data: { object: { id: subscriptionId, object: "subscription", customer: customerId, status } },
  });
}

async function seedPendingCheckout(orgId: string, sessionId: string, plan: "growth" | "scale"): Promise<void> {
  await forTenant(routedTestEnv, { orgId, databaseBinding: "HYPERDRIVE" }, (client) =>
    client.query(
      `INSERT INTO company_plan (org_id, pending_checkout_session_id, pending_plan, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (org_id) DO UPDATE SET pending_checkout_session_id = $2, pending_plan = $3, updated_at = now()`,
      [orgId, sessionId, plan]
    )
  );
}

async function seedCustomer(orgId: string, customerId: string, plan: "starter" | "growth" | "scale" = "growth"): Promise<void> {
  await forTenant(routedTestEnv, { orgId, databaseBinding: "HYPERDRIVE" }, (client) =>
    client.query(
      `INSERT INTO company_plan (org_id, plan, stripe_customer_id, updated_at)
       VALUES ($1, $2, $3, now())
       ON CONFLICT (org_id) DO UPDATE SET plan = $2, stripe_customer_id = $3, updated_at = now()`,
      [orgId, plan, customerId]
    )
  );
}

async function readPlan(orgId: string) {
  return forTenant(routedTestEnv, { orgId, databaseBinding: "HYPERDRIVE" }, (client) => getCompanyPlan(client, orgId));
}

/** app_connector has no DELETE on company_plan/stripe_processed_events
 * (by design, same reasoning as test/imports.test.ts's own cleanupOrg) --
 * cleanup goes through the owner role directly. */
async function cleanupBilling(orgId: string): Promise<void> {
  const client = new Client({ connectionString: (env as any).DATABASE_URL });
  await client.connect();
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, false)", [orgId]);
    await client.query(`DELETE FROM stripe_processed_events WHERE org_id = '${orgId}'; DELETE FROM company_plan WHERE org_id = '${orgId}';`);
  } finally {
    await client.end();
  }
}

describe("upgrade_plan: a non-admin can't upgrade the company", () => {
  const ORG = "org-billing-nonadmin";
  beforeAll(() => registerAdmin(ORG, "user-billing-nonadmin-member", "member"));
  afterAll(() => cleanupBilling(ORG));

  it("a member (not admin) calling upgrade_plan is refused, before any Stripe call", async () => {
    const member: Identity = { userId: "user-billing-nonadmin-member", orgId: ORG, role: "member", tier: "shared", databaseBinding: "HYPERDRIVE" };
    const result = await callTool("upgrade_plan", member, { plan: "growth" });
    expect(result.result?.isError).toBe(true);
    expect(result.result?.content?.[0]?.text).toMatch(/403.*admin/i);
  });
});

describe("a webhook can't be redirected to another company by its metadata", () => {
  const ORG_A = "org-billing-cross-a";
  const ORG_B = "org-billing-cross-b";
  const SESSION_ID = "cs_test_cross_tenant";

  beforeAll(async () => {
    await seedPendingCheckout(ORG_A, SESSION_ID, "growth");
    await seedCustomer(ORG_B, "cus_test_cross_b", "starter");
  });
  afterAll(async () => {
    await cleanupBilling(ORG_A);
    await cleanupBilling(ORG_B);
  });

  it("a checkout.session.completed event recorded against org A updates org A, even though its own metadata names org B", async () => {
    const body = checkoutCompletedEvent("evt_test_cross_tenant", Math.floor(Date.now() / 1000), SESSION_ID, "cus_test_cross_a", "sub_test_cross_a", {
      orgId: ORG_B, // lying -- the session id is what actually resolves the company, not this
      plan: "growth",
    });
    const signature = await signedHeader(body);
    const result = await handleStripeWebhook(billingTestEnv, body, signature);

    expect(result.status).toBe(200);
    expect(result.message).toContain(ORG_A);

    const planA = await readPlan(ORG_A);
    expect(planA.plan).toBe("growth");
    expect(planA.status).toBe("active");

    // Org B's plan, read independently, is completely untouched by an
    // event that merely claimed to be about it.
    const planB = await readPlan(ORG_B);
    expect(planB.plan).toBe("starter");
  });
});

describe("the same Stripe event delivered twice changes the plan once", () => {
  const ORG = "org-billing-dup";
  const SESSION_ID = "cs_test_dup";
  beforeAll(() => seedPendingCheckout(ORG, SESSION_ID, "scale"));
  afterAll(() => cleanupBilling(ORG));

  it("redelivering the identical event id is a no-op the second time", async () => {
    const body = checkoutCompletedEvent("evt_test_dup_fixed_id", Math.floor(Date.now() / 1000), SESSION_ID, "cus_test_dup", "sub_test_dup", {
      orgId: ORG,
      plan: "scale",
    });
    const signature = await signedHeader(body);

    const first = await handleStripeWebhook(billingTestEnv, body, signature);
    expect(first.message).toContain("Updated plan");

    const second = await handleStripeWebhook(billingTestEnv, body, signature);
    expect(second.message).toMatch(/already processed/);

    const processedCount = await forTenant(routedTestEnv, { orgId: ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      client.query(`SELECT count(*)::int AS count FROM stripe_processed_events WHERE event_id = 'evt_test_dup_fixed_id'`)
    );
    expect(processedCount.rows[0].count).toBe(1);
  });
});

describe("an older event arriving after a newer one doesn't undo it", () => {
  const ORG = "org-billing-order";
  const CUSTOMER_ID = "cus_test_order";
  const SUBSCRIPTION_ID = "sub_test_order";
  beforeAll(() => seedCustomer(ORG, CUSTOMER_ID, "growth"));
  afterAll(() => cleanupBilling(ORG));

  it("a late, out-of-order 'canceled' event can't revert a newer 'active' one", async () => {
    const now = Math.floor(Date.now() / 1000);
    const newer = subscriptionUpdatedEvent("evt_test_order_newer", now, CUSTOMER_ID, SUBSCRIPTION_ID, "active");
    const older = subscriptionUpdatedEvent("evt_test_order_older", now - 3600, CUSTOMER_ID, SUBSCRIPTION_ID, "canceled");

    await handleStripeWebhook(billingTestEnv, newer, await signedHeader(newer));
    const afterNewer = await readPlan(ORG);
    expect(afterNewer.status).toBe("active");

    const result = await handleStripeWebhook(billingTestEnv, older, await signedHeader(older));
    expect(result.message).toMatch(/older|ignored/i);

    const afterOlder = await readPlan(ORG);
    expect(afterOlder.status).toBe("active"); // not reverted to cancelled
  });
});

describe("twenty concurrent calls can't go past the usage limit", () => {
  const ORG = "org-billing-concurrent";
  const LIMIT = 5;

  it("the Durable Object's input gate serializes checkAndIncrement so exactly the limit, never more, is allowed", async () => {
    const stub = (env as any).COMPANY_BILLING.get((env as any).COMPANY_BILLING.idFromName(tenantKey({ orgId: ORG })));
    const results = await Promise.all(Array.from({ length: 20 }, () => stub.checkAndIncrement(LIMIT)));
    const allowedCount = results.filter((r: { allowed: boolean }) => r.allowed).length;
    expect(allowedCount).toBe(LIMIT);
    expect(results.length - allowedCount).toBe(20 - LIMIT);
  });
});

describe("a cancelled plan stops queued work at its next run-time check", () => {
  const ORG = "org-billing-cancelled-queue";
  const ADMIN_ID = "user-billing-cancelled-admin";

  beforeAll(async () => {
    await registerAdmin(ORG, ADMIN_ID, "admin");
    await forTenant(routedTestEnv, { orgId: ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      client.query(
        `INSERT INTO categories (org_id, category_id, name) VALUES ('${ORG}', 1, 'Test') ON CONFLICT DO NOTHING;
         INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('${ORG}', 1, 'Cancelled Plan Customer', 'cancelled-plan@example.com', 'Nowhere') ON CONFLICT DO NOTHING;
         INSERT INTO products (org_id, product_id, category_id, name, price) VALUES ('${ORG}', 1, 1, 'Cancelled Plan Product', 10.00) ON CONFLICT DO NOTHING;`
      )
    );
    await forTenant(routedTestEnv, { orgId: ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      client.query(`INSERT INTO company_plan (org_id, plan, status) VALUES ($1, 'growth', 'cancelled')`, [ORG])
    );
  });
  afterAll(() => cleanupBilling(ORG));

  it("an import batch queued before cancellation is refused, not written, when the consumer actually runs", async () => {
    const importId = crypto.randomUUID();
    const rowInputs = [{ rowNumber: 1, customerId: 1, orderDate: "2026-01-01", productId: 1, quantity: 1 }];
    await forTenant(routedTestEnv, { orgId: ORG, databaseBinding: "HYPERDRIVE" }, (client) => startImport(client, ORG, importId, ADMIN_ID, rowInputs));

    const message = fakeMessage({
      orgId: ORG,
      userId: ADMIN_ID,
      requestId: crypto.randomUUID(),
      importId,
      rows: rowInputs.map((r) => ({ ...r, importId })),
    });

    await worker.queue!({ queue: "learn-mcp-step-20-order-imports", messages: [message] } as any, routedTestEnv as any);

    expect(message.acked).toBe(true);
    expect(message.retried).toBe(false);

    const status = await withTenantConnection(routedTestEnv, { orgId: ORG, databaseBinding: "HYPERDRIVE" }, (client, orgId) =>
      getImportStatus(client, orgId, importId)
    );
    expect(status?.status).toBe("refused");
  });

  it("refuseReportForPlan marks a report refused with the plan's own status in the reason, the same check report-workflow.ts runs before publishing", async () => {
    const reportId = crypto.randomUUID();
    await forTenant(routedTestEnv, { orgId: ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      client.query(
        `INSERT INTO reports (org_id, report_id, from_year, to_year, started_by, status, current_step)
         VALUES ($1, $2, 2026, 2026, $3, 'awaiting_approval', 'computed_summary')`,
        [ORG, reportId, ADMIN_ID]
      )
    );
    await forTenant(routedTestEnv, { orgId: ORG, databaseBinding: "HYPERDRIVE" }, (client) => refuseReportForPlan(client, ORG, reportId, "cancelled"));

    const { rows } = await forTenant(routedTestEnv, { orgId: ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      client.query<{ status: string; error: string }>(`SELECT status, error FROM reports WHERE org_id = $1 AND report_id = $2`, [ORG, reportId])
    );
    expect(rows[0].status).toBe("refused");
    expect(rows[0].error).toMatch(/cancelled/);
  });
});
