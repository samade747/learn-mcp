import { env } from "cloudflare:workers";
import { Client } from "pg";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer, type Identity } from "../src/index";
import { forTenant, type DbEnv } from "../src/db";
import {
  checkAndRecordThresholdEvent,
  findStuckEvents,
  listRecentEvents,
  markEventDispatched,
  recordOrderCreatedEvent,
} from "../src/events";
import { validateWebhookUrl } from "../src/company-events";
import { ALL_SCOPES_AUTH_INFO } from "./test-auth-info";

/**
 * order.created and sales.threshold_reached: the transactional outbox
 * (src/events.ts), tenant isolation of event_outbox, the
 * once-per-month unique index on sales.threshold_reached, the outbox
 * sweep, and the two new tools (subscribe_events, list_recent_events),
 * plus validateWebhookUrl's private/local-address checks (step 15
 * README: "check each URL yourself ... rather than relying on the
 * platform").
 */
const routedTestEnv = {
  ...(env as any),
  HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL },
} as unknown as DbEnv;

const EVENTS_ORG = "org-events-test";
const OTHER_ORG = "org-events-other";
const admin: Identity = { userId: "user-events-admin", orgId: EVENTS_ORG, role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" };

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

/** Customer + product fixture every test in this file needs, plus (for
 * the threshold tests) a configurable sales_threshold. */
async function seedCompany(orgId: string, salesThreshold = "0"): Promise<void> {
  await forTenant(routedTestEnv, { orgId, databaseBinding: "HYPERDRIVE" }, (client) =>
    client.query(
      `INSERT INTO categories (org_id, category_id, name) VALUES ('${orgId}', 1, 'Test') ON CONFLICT DO NOTHING;
       INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ('${orgId}', 1, 'Events Customer', '${orgId}@example.com', 'Nowhere') ON CONFLICT DO NOTHING;
       INSERT INTO products (org_id, product_id, category_id, name, price) VALUES ('${orgId}', 1, 1, 'Events Product', 100.00) ON CONFLICT DO NOTHING;
       INSERT INTO company_settings (org_id, sales_threshold) VALUES ('${orgId}', ${salesThreshold})
         ON CONFLICT (org_id) DO UPDATE SET sales_threshold = EXCLUDED.sales_threshold;`
    )
  );
}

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
      `DELETE FROM event_outbox WHERE org_id = '${orgId}';
       DELETE FROM order_items WHERE org_id = '${orgId}';
       DELETE FROM orders WHERE org_id = '${orgId}';
       DELETE FROM products WHERE org_id = '${orgId}';
       DELETE FROM customers WHERE org_id = '${orgId}';
       DELETE FROM categories WHERE org_id = '${orgId}';
       DELETE FROM company_settings WHERE org_id = '${orgId}';`
    );
  } finally {
    await client.end();
  }
}

describe("validateWebhookUrl", () => {
  it("accepts a plain https URL", () => {
    expect(validateWebhookUrl("https://example.com/hooks/events")).toBeNull();
  });
  it("rejects a non-https URL", () => {
    expect(validateWebhookUrl("http://example.com/hooks")).toMatch(/https/);
  });
  it("rejects localhost", () => {
    expect(validateWebhookUrl("https://localhost:3000/hooks")).toMatch(/local/);
  });
  it("rejects a loopback IP literal", () => {
    expect(validateWebhookUrl("https://127.0.0.1/hooks")).toMatch(/private|loopback/);
  });
  it("rejects a private 10.x IP literal", () => {
    expect(validateWebhookUrl("https://10.0.0.5/hooks")).toMatch(/private|loopback/);
  });
  it("rejects a private 192.168.x IP literal", () => {
    expect(validateWebhookUrl("https://192.168.1.1/hooks")).toMatch(/private|loopback/);
  });
  it("rejects garbage that isn't a URL at all", () => {
    expect(validateWebhookUrl("not a url")).toMatch(/valid URL/);
  });
  // Prompt 7's own risk review (SECURITY.md risk #7): three shapes the
  // earlier checks let through.
  it("rejects a URL carrying a username/password", () => {
    expect(validateWebhookUrl("https://attacker:secret@example.com/hooks")).toMatch(/username|password/);
  });
  it("rejects a decimal-IP obfuscation of a loopback address", () => {
    expect(validateWebhookUrl("https://2130706433/hooks")).toMatch(/private|loopback/);
  });
  it("rejects an IPv4-mapped IPv6 literal wrapping a loopback address", () => {
    expect(validateWebhookUrl("https://[::ffff:127.0.0.1]/hooks")).toMatch(/private|loopback/);
  });
});

describe("the event outbox, direct-called (deterministic)", () => {
  beforeAll(async () => {
    await registerMembers(EVENTS_ORG, [{ userId: admin.userId, role: "admin" }]);
    await registerMembers(OTHER_ORG, [{ userId: "user-other-admin", role: "admin" }]);
  });

  afterAll(async () => {
    await cleanupOrg(EVENTS_ORG);
    await cleanupOrg(OTHER_ORG);
  });

  it("recordOrderCreatedEvent writes a row with the given order and customer name, never the customer's email", async () => {
    await seedCompany(EVENTS_ORG);
    const eventId = await forTenant(routedTestEnv, { orgId: EVENTS_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      recordOrderCreatedEvent(client, EVENTS_ORG, { orderId: "ORD-EV-1", orderDate: "2026-01-01", total: "42.00", items: [] }, "Alice")
    );
    expect(eventId).toBeTruthy();
    const events = await forTenant(routedTestEnv, { orgId: EVENTS_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      listRecentEvents(client, EVENTS_ORG, 10, ["order.created"])
    );
    const found = events.find((e) => e.eventId === eventId)!;
    expect(found.payload).toEqual({ orderId: "ORD-EV-1", total: "42.00", customerName: "Alice" });
    expect(JSON.stringify(found.payload)).not.toMatch(/@/); // no email leaked into the payload
  });

  it("checkAndRecordThresholdEvent does nothing when the threshold is 0 (not configured)", async () => {
    const orgId = "org-events-threshold-off";
    await registerMembers(orgId, [{ userId: "user-threshold-off", role: "admin" }]);
    await seedCompany(orgId, "0");
    try {
      // ON CONFLICT DO NOTHING: this project's test compute scales to zero
      // the instant it's idle (suspend_timeout_seconds: 0, locked on the
      // free plan — vitest.config.ts's comment on the same cold-start
      // behavior), and a resume mid-query can leave the client unsure
      // whether its own INSERT landed before the socket dropped. Making the
      // insert idempotent means a harmless replay of an already-committed
      // row never turns into a spurious duplicate-key test failure.
      await forTenant(routedTestEnv, { orgId, databaseBinding: "HYPERDRIVE" }, (client) =>
        client.query(
          `INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, 'ORD-TH-1', 1, current_date) ON CONFLICT DO NOTHING`,
          [orgId]
        )
      );
      const fired = await forTenant(routedTestEnv, { orgId, databaseBinding: "HYPERDRIVE" }, (client) => checkAndRecordThresholdEvent(client, orgId));
      expect(fired).toBeNull();
    } finally {
      await cleanupOrg(orgId);
    }
  });

  it("checkAndRecordThresholdEvent fires once when this month's total crosses the threshold, and never fires again the same month", async () => {
    const orgId = "org-events-threshold-on";
    await registerMembers(orgId, [{ userId: "user-threshold-on", role: "admin" }]);
    await seedCompany(orgId, "100");
    try {
      // ON CONFLICT DO NOTHING on both inserts — see the comment on the
      // ORD-TH-1 insert above for why a replayed write must be harmless here.
      await forTenant(routedTestEnv, { orgId, databaseBinding: "HYPERDRIVE" }, (client) =>
        client.query(
          `INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ('${orgId}', 'ORD-TH-2', 1, current_date) ON CONFLICT DO NOTHING;
           INSERT INTO order_items (org_id, order_id, line_no, product_id, unit_price, quantity) VALUES ('${orgId}', 'ORD-TH-2', 1, 1, 100.00, 2) ON CONFLICT DO NOTHING;`
        )
      );
      // Not asserted directly: writeOutboxEvent's own ON CONFLICT DO NOTHING
      // means a connection that silently reconnects-and-resends this exact
      // INSERT (the cold-start risk documented above) can make the caller
      // observe the *replay's* empty result instead of the original
      // successful one, even though the row the test cares about was
      // written exactly once either way. The count check below, not this
      // return value, is what actually proves "fires once".
      await forTenant(routedTestEnv, { orgId, databaseBinding: "HYPERDRIVE" }, (client) => checkAndRecordThresholdEvent(client, orgId));

      // A second order the same month, still over the threshold: the
      // unique index on (org_id, month) for this event type means this
      // is a silent no-op, not a second event.
      await forTenant(routedTestEnv, { orgId, databaseBinding: "HYPERDRIVE" }, (client) =>
        client.query(
          `INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ('${orgId}', 'ORD-TH-3', 1, current_date) ON CONFLICT DO NOTHING;
           INSERT INTO order_items (org_id, order_id, line_no, product_id, unit_price, quantity) VALUES ('${orgId}', 'ORD-TH-3', 1, 1, 100.00, 1) ON CONFLICT DO NOTHING;`
        )
      );
      await forTenant(routedTestEnv, { orgId, databaseBinding: "HYPERDRIVE" }, (client) => checkAndRecordThresholdEvent(client, orgId));

      const events = await forTenant(routedTestEnv, { orgId, databaseBinding: "HYPERDRIVE" }, (client) =>
        listRecentEvents(client, orgId, 10, ["sales.threshold_reached"])
      );
      expect(events.length).toBe(1);
    } finally {
      await cleanupOrg(orgId);
    }
  });

  it("tenant isolation: an event recorded for one company is invisible to another", async () => {
    await seedCompany(EVENTS_ORG);
    await forTenant(routedTestEnv, { orgId: EVENTS_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      recordOrderCreatedEvent(client, EVENTS_ORG, { orderId: "ORD-EV-ISOLATED", orderDate: "2026-01-01", total: "9.00", items: [] }, "Alice")
    );
    const asOther = await forTenant(routedTestEnv, { orgId: OTHER_ORG, databaseBinding: "HYPERDRIVE" }, (client) => listRecentEvents(client, OTHER_ORG, 50));
    expect(asOther.find((e) => e.payload && "orderId" in e.payload && e.payload.orderId === "ORD-EV-ISOLATED")).toBeUndefined();
  });

  it("findStuckEvents finds only old, undispatched events, and markEventDispatched removes them from that list", async () => {
    await seedCompany(EVENTS_ORG);
    const eventId = await forTenant(routedTestEnv, { orgId: EVENTS_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      recordOrderCreatedEvent(client, EVENTS_ORG, { orderId: "ORD-EV-STUCK", orderDate: "2026-01-01", total: "1.00", items: [] }, "Alice")
    );
    // "older than 0ms" treats this just-written row as stuck, standing in
    // for the real 30-second window without the test having to wait one.
    const stuckImmediately = await forTenant(routedTestEnv, { orgId: EVENTS_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      findStuckEvents(client, EVENTS_ORG, 0)
    );
    expect(stuckImmediately).toContain(eventId);

    await forTenant(routedTestEnv, { orgId: EVENTS_ORG, databaseBinding: "HYPERDRIVE" }, (client) => markEventDispatched(client, EVENTS_ORG, eventId!));
    const stuckAfterDispatch = await forTenant(routedTestEnv, { orgId: EVENTS_ORG, databaseBinding: "HYPERDRIVE" }, (client) =>
      findStuckEvents(client, EVENTS_ORG, 0)
    );
    expect(stuckAfterDispatch).not.toContain(eventId);
  });
});

describe("create_order and submit_draft emit order.created (and sales.threshold_reached when crossed)", () => {
  beforeAll(async () => {
    await registerMembers(EVENTS_ORG, [{ userId: admin.userId, role: "admin" }]);
  });

  afterAll(async () => {
    await cleanupOrg(EVENTS_ORG);
  });

  it("create_order's new order shows up in list_recent_events", async () => {
    await seedCompany(EVENTS_ORG, "0");
    const created = await callTool(admin, "create_order", { customerId: 1, items: [{ productId: 1, quantity: 1 }] });
    expect(created.result?.isError).toBeFalsy();
    const orderId = created.result!.structuredContent.orderId;

    const listed = await callTool(admin, "list_recent_events", { limit: 10, eventTypes: ["order.created"] });
    expect(listed.result?.isError).toBeFalsy();
    const events = listed.result!.structuredContent.events as any[];
    expect(events.some((e) => e.payload.orderId === orderId)).toBe(true);
  });

  it("crossing the configured threshold also emits sales.threshold_reached", async () => {
    await seedCompany(EVENTS_ORG, "50");
    const created = await callTool(admin, "create_order", { customerId: 1, items: [{ productId: 1, quantity: 1 }] }); // 100.00, over the 50 threshold
    expect(created.result?.isError).toBeFalsy();

    const listed = await callTool(admin, "list_recent_events", { limit: 10, eventTypes: ["sales.threshold_reached"] });
    const events = listed.result!.structuredContent.events as any[];
    expect(events.length).toBeGreaterThan(0);
  });
});

describe("subscribe_events", () => {
  beforeAll(async () => {
    await registerMembers(EVENTS_ORG, [{ userId: admin.userId, role: "admin" }]);
    await seedCompany(EVENTS_ORG);
  });

  afterAll(async () => {
    await cleanupOrg(EVENTS_ORG);
  });

  it("rejects a non-https webhook URL before ever storing it", async () => {
    const res = await callTool(admin, "subscribe_events", { eventTypes: ["order.created"], webhookUrl: "http://example.com/hooks" });
    expect(res.result?.isError).toBe(true);
    expect(res.result?.content?.[0]?.text).toMatch(/https/);
  });

  it("rejects a webhook URL pointing at a private address", async () => {
    const res = await callTool(admin, "subscribe_events", { eventTypes: ["order.created"], webhookUrl: "https://192.168.0.1/hooks" });
    expect(res.result?.isError).toBe(true);
  });

  it("accepts a valid subscription with no webhook (poll-only)", async () => {
    const res = await callTool(admin, "subscribe_events", { eventTypes: ["order.created", "sales.threshold_reached"] });
    expect(res.result?.isError).toBeFalsy();
    expect(res.result?.structuredContent).toEqual({ eventTypes: ["order.created", "sales.threshold_reached"], webhookUrl: null });
  });
});

/**
 * SECURITY.md risk #6 (authority at run time): a webhook subscription
 * outlives the request that created it, so removing a member must drop
 * their subscription immediately — otherwise they'd keep receiving their
 * former company's order events through a channel no later request ever
 * re-checks on its own.
 */
describe("a removed member's event subscription is dropped immediately", () => {
  const WEBHOOK_ORG = "org-events-webhook-removal";
  const removedUser = "user-events-webhook-removed";
  const removed: Identity = { userId: removedUser, orgId: WEBHOOK_ORG, role: "member", tier: "shared", databaseBinding: "HYPERDRIVE" };
  const webhookAdmin: Identity = { userId: "user-events-webhook-admin", orgId: WEBHOOK_ORG, role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE" };

  beforeAll(async () => {
    await registerMembers(WEBHOOK_ORG, [
      { userId: webhookAdmin.userId, role: "admin" },
      { userId: removedUser, role: "member" },
    ]);
  });

  afterAll(async () => {
    await cleanupOrg(WEBHOOK_ORG);
  });

  it("remove_member drops the removed member's own webhook subscription", async () => {
    const subscribed = await callTool(removed, "subscribe_events", {
      eventTypes: ["order.created"],
      webhookUrl: "https://example.com/hooks/events",
    });
    expect(subscribed.result?.isError).toBeFalsy();

    const companyEvents = env.COMPANY_EVENTS.get(env.COMPANY_EVENTS.idFromName(`org:${WEBHOOK_ORG}`));
    const before = await companyEvents.listSubscriptions();
    expect(before[removedUser]?.webhookUrl).toBe("https://example.com/hooks/events");

    // This file's callTool never declares elicitation, so remove_member's
    // confirmation (prompt 4) is the two-call fallback here.
    const email = `${removedUser}@example.com`;
    const first = await callTool(webhookAdmin, "remove_member", { email });
    expect(first.result?.isError).toBe(true);
    const match = first.result!.content![0].text.match(/confirmToken: "([^"]+)"/);
    const confirmToken = match![1];
    const result = await callTool(webhookAdmin, "remove_member", { email, confirmToken, confirm: email });
    expect(result.result?.structuredContent).toEqual({ removed: true });

    const after = await companyEvents.listSubscriptions();
    expect(after[removedUser]).toBeUndefined();
  });
});
