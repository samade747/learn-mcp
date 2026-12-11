import { env } from "cloudflare:workers";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/index";
import { resolveTenant, tenantKey, tenantObjectName, type TenantEnv } from "../src/tenant";

/**
 * resolveTenant() is the one place a request's company, user and role come
 * from the verified token and the membership table — never from tool
 * input. These tests exercise it directly, against D1, rather than
 * building an Identity by hand the way stateless.test.ts does: that proves
 * the tools' own authorization, this proves the re-check itself actually
 * re-checks (book lesson 18.14 — "a removed person's token keeps working
 * until it runs out" unless something closes that gap).
 */
const tenantEnv = env as unknown as TenantEnv;

describe("resolveTenant", () => {
  beforeAll(async () => {
    await env.AUTH_DB.exec(
      `CREATE TABLE IF NOT EXISTS "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
       CREATE TABLE IF NOT EXISTS "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
       CREATE TABLE IF NOT EXISTS "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);`
    );

    const now = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org-tenant-test', 'Tenant Test Co', 'org-tenant-test', ?)`
      ).bind(now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-active', 'Active', 'active@example.com', 1, ?, ?)`
      ).bind(now, now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-to-demote', 'ToDemote', 'demote@example.com', 1, ?, ?)`
      ).bind(now, now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-active', 'org-tenant-test', 'user-active', 'admin', ?)`
      ).bind(now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-to-demote', 'org-tenant-test', 'user-to-demote', 'admin', ?)`
      ).bind(now),
    ]);
  });

  it("resolves the caller's current role and a default shared tier", async () => {
    const context = await resolveTenant(tenantEnv, { userId: "user-active", orgId: "org-tenant-test" });
    expect(context).toEqual({
      orgId: "org-tenant-test",
      userId: "user-active",
      role: "admin",
      tier: "shared",
      databaseBinding: "HYPERDRIVE",
    });
  });

  it("a removed member's token resolves to no tenant context at all", async () => {
    await env.AUTH_DB.prepare(`DELETE FROM member WHERE id = 'mem-active'`).run();
    const context = await resolveTenant(tenantEnv, { userId: "user-active", orgId: "org-tenant-test" });
    expect(context).toBeNull();
  });

  it("a demoted admin's very next resolution already reflects the demotion", async () => {
    const before = await resolveTenant(tenantEnv, { userId: "user-to-demote", orgId: "org-tenant-test" });
    expect(before?.role).toBe("admin");

    await env.AUTH_DB.prepare(`UPDATE member SET role = 'member' WHERE id = 'mem-to-demote'`).run();

    const after = await resolveTenant(tenantEnv, { userId: "user-to-demote", orgId: "org-tenant-test" });
    expect(after?.role).toBe("member");
  });

  it("a user who was never a member resolves to no tenant context", async () => {
    const context = await resolveTenant(tenantEnv, { userId: "user-nobody", orgId: "org-tenant-test" });
    expect(context).toBeNull();
  });
});

describe("tenantKey and tenantObjectName", () => {
  const ctx = { orgId: "org-a", userId: "user-1" };

  it("tenantKey starts every key with the company", () => {
    expect(tenantKey(ctx, "settings")).toBe("org:org-a:settings");
    expect(tenantKey(ctx, "rate-limit", "orders")).toBe("org:org-a:rate-limit:orders");
  });

  it("two companies never produce the same key for the same parts", () => {
    expect(tenantKey({ orgId: "org-a" }, "settings")).not.toBe(tenantKey({ orgId: "org-b" }, "settings"));
  });

  it("tenantObjectName is scoped to both the company and the user", () => {
    expect(tenantObjectName(ctx)).toBe("org:org-a:user:user-1");
  });

  it("two users in the same company never produce the same object name", () => {
    expect(tenantObjectName({ orgId: "org-a", userId: "user-1" })).not.toBe(
      tenantObjectName({ orgId: "org-a", userId: "user-2" })
    );
  });
});

/**
 * No tool may accept a company or user id as an argument (AGENTS.md:
 * "Where the tenant comes from") — the only way a tool call could ever
 * name a company other than the caller's own. Checked once, over every
 * registered tool's input schema, instead of trusting that nobody adds
 * one later.
 */
describe("no tool accepts a company or user id as input", () => {
  it("every registered tool's input schema omits orgId, org_id, userId and user_id", async () => {
    const identity = { userId: "user-schema-check", orgId: "org-schema-check", role: "admin", tier: "shared" as const, databaseBinding: "HYPERDRIVE" };
    const handler = createMcpHandler(() => buildServer(env as any, identity));
    const res = await handler.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": "tools/list",
        } as Record<string, string>,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "list-tools",
          method: "tools/list",
          params: {
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      })
    );
    const body = await res.json<{ result?: { tools?: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }> } }>();
    const tools = body.result?.tools ?? [];
    expect(tools.length).toBeGreaterThan(0);

    const forbidden = ["orgId", "org_id", "userId", "user_id", "companyId", "company_id"];
    for (const tool of tools) {
      const fields = Object.keys(tool.inputSchema.properties ?? {});
      for (const field of forbidden) {
        expect(fields, `${tool.name} must not accept "${field}" as input`).not.toContain(field);
      }
    }
  });
});
