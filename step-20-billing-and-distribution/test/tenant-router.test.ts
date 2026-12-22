import { env } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant, withDb, type DbEnv } from "../src/db";
import { resolveTenant, type TenantEnv } from "../src/tenant";

/**
 * Prompt 4's tenant router: a company's tier and database binding, read
 * from the `tenants` table, decide which Hyperdrive binding its queries
 * reach — not the tool code, which never sees a binding name at all. These
 * tests prove both halves: resolveTenant actually reads the real row for
 * the enterprise-tier demo company (seeded by hand in Neon, not by any
 * script here — see TENANCY.md), and forTenant actually routes to the
 * *different* database that tier names, never the shared one.
 */
const tenantEnv = env as unknown as TenantEnv;

// Two real Neon branches stand in for the shared and dedicated tiers,
// reached directly (bypassing an actual Hyperdrive binding, the same way
// every other test does) so the test proves routing, not Hyperdrive itself.
const routedEnv = {
  HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL },
  HYPERDRIVE_ENTERPRISE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL_ENTERPRISE },
} as unknown as DbEnv;

const ownerRoutedEnv = {
  HYPERDRIVE: { connectionString: (env as any).TEST_DATABASE_URL },
  HYPERDRIVE_ENTERPRISE: { connectionString: (env as any).TEST_DATABASE_URL_ENTERPRISE },
} as unknown as DbEnv;

const enterpriseOrgId = "org-enterprise-acme";

describe("resolveTenant reads the real tenants-table row", () => {
  beforeAll(async () => {
    await env.AUTH_DB.exec(
      `CREATE TABLE IF NOT EXISTS "organization" ("id" text not null primary key, "name" text not null, "slug" text not null unique, "logo" text, "createdAt" date not null, "metadata" text);
       CREATE TABLE IF NOT EXISTS "user" ("id" text not null primary key, "name" text not null, "email" text not null unique, "emailVerified" integer not null, "image" text, "createdAt" date not null, "updatedAt" date not null);
       CREATE TABLE IF NOT EXISTS "member" ("id" text not null primary key, "organizationId" text not null references "organization" ("id") on delete cascade, "userId" text not null references "user" ("id") on delete cascade, "role" text not null, "createdAt" date not null);`
    );
    const now = new Date().toISOString();
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES (?, 'Acme Enterprise', 'acme-enterprise', ?)`
      ).bind(enterpriseOrgId, now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO user (id, name, email, emailVerified, createdAt, updatedAt) VALUES ('user-acme-admin', 'Acme Admin', 'acme-admin@example.com', 1, ?, ?)`
      ).bind(now, now),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-acme-admin', ?, 'user-acme-admin', 'admin', ?)`
      ).bind(enterpriseOrgId, now),
    ]);
  });

  it("resolves the enterprise-tier company to its own Hyperdrive binding, not the shared one", async () => {
    const context = await resolveTenant(tenantEnv, { userId: "user-acme-admin", orgId: enterpriseOrgId });
    expect(context).toEqual({
      orgId: enterpriseOrgId,
      userId: "user-acme-admin",
      role: "admin",
      tier: "enterprise",
      databaseBinding: "HYPERDRIVE_ENTERPRISE",
    });
  });

  it("a company with no tenants-table row defaults to shared, not an error", async () => {
    await env.AUTH_DB.batch([
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO organization (id, name, slug, createdAt) VALUES ('org-unrouted', 'Unrouted Co', 'org-unrouted', ?)`
      ).bind(new Date().toISOString()),
      env.AUTH_DB.prepare(
        `INSERT OR IGNORE INTO member (id, organizationId, userId, role, createdAt) VALUES ('mem-unrouted', 'org-unrouted', 'user-acme-admin', 'member', ?)`
      ).bind(new Date().toISOString()),
    ]);
    const context = await resolveTenant(tenantEnv, { userId: "user-acme-admin", orgId: "org-unrouted" });
    expect(context?.tier).toBe("shared");
    expect(context?.databaseBinding).toBe("HYPERDRIVE");
  });
});

describe("forTenant actually reaches the database its route names", () => {
  const markerEmail = "router-proof@example.com";

  it("a row written through the enterprise route lands in the enterprise database, not the shared one", async () => {
    await forTenant(routedEnv, { orgId: enterpriseOrgId, databaseBinding: "HYPERDRIVE_ENTERPRISE" }, (client) =>
      client.query(`INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Router Proof', $2, 'Nowhere')`, [
        enterpriseOrgId,
        markerEmail,
      ])
    );

    try {
      const inEnterprise = await forTenant(
        routedEnv,
        { orgId: enterpriseOrgId, databaseBinding: "HYPERDRIVE_ENTERPRISE" },
        (client) => client.query(`SELECT 1 FROM customers WHERE email = $1`, [markerEmail])
      );
      expect(inEnterprise.rowCount).toBe(1);

      // Same org id, but asking for the shared database's connection
      // instead — proves the binding name decides the destination, not
      // the org id by itself.
      const sharedSide = await withDb({ HYPERDRIVE: routedEnv.HYPERDRIVE }, (client) =>
        client.query(`SELECT 1 FROM customers WHERE email = $1`, [markerEmail])
      );
      expect(sharedSide.rowCount).toBe(0);
    } finally {
      await forTenant(ownerRoutedEnv, { orgId: enterpriseOrgId, databaseBinding: "HYPERDRIVE_ENTERPRISE" }, (client) =>
        client.query(`DELETE FROM customers WHERE email = $1`, [markerEmail])
      );
    }
  });

  it("an unknown binding name fails clearly instead of silently falling back to shared", async () => {
    await expect(
      forTenant(routedEnv, { orgId: enterpriseOrgId, databaseBinding: "HYPERDRIVE_NONEXISTENT" }, (client) =>
        client.query("SELECT 1")
      )
    ).rejects.toThrow(/No Hyperdrive binding/);
  });
});
