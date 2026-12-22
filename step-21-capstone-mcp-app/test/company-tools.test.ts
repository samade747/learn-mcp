import { env } from "cloudflare:workers";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import { buildServer, type Identity } from "../src/index";
import { forTenant, type DbEnv } from "../src/db";
import { ALL_SCOPES_AUTH_INFO } from "./test-auth-info";

/**
 * Prompt 5's company tools: settings (cached in KV, backed by Neon),
 * membership (list_my_companies, invite_member, remove_member). Same
 * direct-buildServer() pattern as stateless.test.ts, with its own D1
 * fixtures so these tests don't depend on load order with that file.
 */
const testEnv = { ...(env as any), HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL } };

function callTool(name: string, identity: Identity, args: Record<string, unknown>) {
  const handler = createMcpHandler(() => buildServer(testEnv, identity));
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
    .then((res) => res.json<{ result?: { isError?: boolean; structuredContent?: any; content?: Array<{ text?: string }> } }>());
}

beforeAll(async () => {
  // Unlike D1 (recreated fresh every run, above), KV and Neon are real,
  // persistent remote resources — a previous run's update_company_settings
  // leaves a real row and a real cache entry behind. Clear both so "the
  // default before anyone has written anything" test actually starts from
  // that state instead of whatever an earlier run left.
  await env.SETTINGS_KV.delete("org:org-company-tools:settings");
  // app_connector has no DELETE on company_settings (by design — the
  // deployed server only ever upserts), so reset to the defaults with an
  // UPDATE instead of removing the row.
  await forTenant(testEnv as DbEnv, { orgId: "org-company-tools", databaseBinding: "HYPERDRIVE" }, (client) =>
    client.query(
      `INSERT INTO company_settings (org_id, currency, low_stock_alert_pct, approval_required_above_cents)
       VALUES ('org-company-tools', 'USD', 20, 0)
       ON CONFLICT (org_id) DO UPDATE SET currency = 'USD', low_stock_alert_pct = 20, approval_required_above_cents = 0`
    )
  );

  await env.AUTH_DB.exec(
    `CREATE TABLE IF NOT EXISTS "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
     CREATE TABLE IF NOT EXISTS "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
     CREATE TABLE IF NOT EXISTS "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);
     CREATE TABLE IF NOT EXISTS "invitation" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "email" text not null, "role" text, "status" text not null, "expiresAt" date not null, "createdAt" date not null, "inviterId" text not null references "user" ("id") on delete cascade);`
  );
  const now = new Date().toISOString();
  await env.AUTH_DB.batch([
    env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org-company-tools', 'Company Tools Co', 'org-company-tools', ?)`
    ).bind(now),
    env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org-other', 'Other Co', 'org-other', ?)`
    ).bind(now),
    env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-ct-admin', 'CT Admin', 'ct-admin@example.com', 1, ?, ?)`
    ).bind(now, now),
    env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-ct-member', 'CT Member', 'ct-member@example.com', 1, ?, ?)`
    ).bind(now, now),
    env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-ct-admin', 'org-company-tools', 'user-ct-admin', 'admin', ?)`
    ).bind(now),
    env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-ct-member', 'org-company-tools', 'user-ct-member', 'member', ?)`
    ).bind(now),
    env.AUTH_DB.prepare(
      `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-ct-admin-other', 'org-other', 'user-ct-admin', 'member', ?)`
    ).bind(now),
  ]);
});

const admin: Identity = {
  userId: "user-ct-admin",
  orgId: "org-company-tools",
  role: "admin",
  databaseBinding: "HYPERDRIVE",
};
const member: Identity = {
  userId: "user-ct-member",
  orgId: "org-company-tools",
  role: "member",
  databaseBinding: "HYPERDRIVE",
};

describe("list_my_companies", () => {
  it("lists every company the caller belongs to, with their role in each", async () => {
    const result = await callTool("list_my_companies", admin, {});
    const companies = result.result!.structuredContent.companies as Array<{ orgId: string; role: string }>;
    expect(companies).toEqual(
      expect.arrayContaining([
        { orgId: "org-company-tools", name: "Company Tools Co", role: "admin" },
        { orgId: "org-other", name: "Other Co", role: "member" },
      ])
    );
  });
});

describe("get_company_settings and update_company_settings", () => {
  it("returns the default settings before anyone has written any", async () => {
    const result = await callTool("get_company_settings", member, {});
    expect(result.result!.structuredContent).toEqual({ currency: "USD", lowStockAlertPct: "20", approvalRequiredAboveCents: 0 });
  });

  it("a member cannot update settings", async () => {
    const result = await callTool("update_company_settings", member, { currency: "EUR" });
    expect(result.result!.isError).toBe(true);
  });

  it("an admin can update settings, and the change is immediately visible to a read", async () => {
    const updated = await callTool("update_company_settings", admin, { currency: "EUR", approvalRequiredAboveCents: 50000 });
    expect(updated.result!.structuredContent).toEqual({ currency: "EUR", lowStockAlertPct: "20", approvalRequiredAboveCents: 50000 });

    const read = await callTool("get_company_settings", member, {});
    expect(read.result!.structuredContent).toEqual({ currency: "EUR", lowStockAlertPct: "20", approvalRequiredAboveCents: 50000 });
  });
});

describe("invite_member", () => {
  it("a member cannot invite anyone", async () => {
    const result = await callTool("invite_member", member, { email: "new-hire@example.com" });
    expect(result.result!.isError).toBe(true);
  });

  it("an admin creates a pending invitation with an accept link", async () => {
    const result = await callTool("invite_member", admin, { email: "new-hire@example.com", role: "member" });
    expect(result.result!.isError).toBeFalsy();
    const { invitationId, acceptUrl } = result.result!.structuredContent as { invitationId: string; acceptUrl: string };
    expect(acceptUrl).toContain(invitationId);

    const row = await env.AUTH_DB.prepare(`SELECT email, role, status, organizationId FROM invitation WHERE id = ?`)
      .bind(invitationId)
      .first<{ email: string; role: string; status: string; organizationId: string }>();
    expect(row).toEqual({ email: "new-hire@example.com", role: "member", status: "pending", organizationId: "org-company-tools" });
  });
});

describe("remove_member", () => {
  it("a member cannot remove anyone", async () => {
    const result = await callTool("remove_member", member, { email: "ct-admin@example.com" });
    expect(result.result!.isError).toBe(true);
  });

  it("an admin cannot remove themselves", async () => {
    const result = await callTool("remove_member", admin, { email: "ct-admin@example.com" });
    expect(result.result!.isError).toBe(true);
  });

  it("an admin removes a member, who then has no membership row left", async () => {
    // remove_member always confirms (src/confirm.ts, SECURITY.md risk #4);
    // this file's callTool never declares elicitation support, so this is
    // the two-call fallback: the first call returns a sealed token, never
    // structuredContent.
    const first = await callTool("remove_member", admin, { email: "ct-member@example.com" });
    expect(first.result!.isError).toBe(true);
    const match = first.result!.content![0].text!.match(/confirmToken: "([^"]+)"/);
    const confirmToken = match![1];
    const result = await callTool("remove_member", admin, {
      email: "ct-member@example.com",
      confirmToken,
      confirm: "ct-member@example.com",
    });
    expect(result.result!.structuredContent).toEqual({ removed: true });

    const row = await env.AUTH_DB.prepare(`SELECT 1 FROM member WHERE organizationId = 'org-company-tools' AND userId = 'user-ct-member'`).first();
    expect(row).toBeNull();
  });

  it("removing an email with no account in your company reports nothing removed", async () => {
    const result = await callTool("remove_member", admin, { email: "nobody@example.com" });
    expect(result.result!.structuredContent).toEqual({ removed: false });
  });
});
