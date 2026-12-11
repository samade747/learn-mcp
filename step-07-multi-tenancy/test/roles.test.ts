import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withDb, type DbEnv } from "../src/db";

/**
 * Row-level security only matters if the role the Worker connects as can't
 * skip it. A role made in the Neon console or API auto-joins
 * neon_superuser, which carries BYPASSRLS — this proves app_connector,
 * created by plain SQL in 0005_create_connector_role.sql, doesn't.
 */
describe("app_connector role", () => {
  it("has no BYPASSRLS and isn't a member of neon_superuser", async () => {
    const testEnv = { HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL } } as DbEnv;
    const { rolbypassrls, rolsuper, isNeonSuperuserMember } = await withDb(testEnv, async (client) => {
      const { rows } = await client.query<{ rolbypassrls: boolean; rolsuper: boolean; is_neon_superuser_member: boolean }>(
        `SELECT rolbypassrls, rolsuper, pg_has_role('app_connector', 'neon_superuser', 'member') AS is_neon_superuser_member
         FROM pg_roles WHERE rolname = 'app_connector'`
      );
      return {
        rolbypassrls: rows[0].rolbypassrls,
        rolsuper: rows[0].rolsuper,
        isNeonSuperuserMember: rows[0].is_neon_superuser_member,
      };
    });
    expect(rolbypassrls).toBe(false);
    expect(rolsuper).toBe(false);
    expect(isNeonSuperuserMember).toBe(false);
  });
});

/**
 * Two more gaps row-level security itself doesn't cover (book lesson
 * 19.10): a SECURITY DEFINER function runs as its owner, bypassing RLS for
 * whoever calls it, and a view that isn't security_invoker checks RLS
 * against the view's owner rather than the querying role. Neither exists
 * in this schema today — this is a safety net against one being added by
 * accident later, not a fix for a known bug.
 */
describe("no RLS-bypassing functions or views", () => {
  it("no SECURITY DEFINER function exists in the public schema", async () => {
    const testEnv = { HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL } } as DbEnv;
    const count = await withDb(testEnv, async (client) => {
      const { rows } = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM pg_proc p
         JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname = 'public' AND p.prosecdef = true`
      );
      return rows[0].count;
    });
    expect(count).toBe(0);
  });

  it("every view in the public schema is security_invoker", async () => {
    const testEnv = { HYPERDRIVE: { connectionString: (env as any).TEST_CONNECTOR_DATABASE_URL } } as DbEnv;
    const nonInvokerViews = await withDb(testEnv, async (client) => {
      const { rows } = await client.query<{ relname: string }>(
        `SELECT c.relname FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm')
           AND NOT coalesce((c.reloptions @> ARRAY['security_invoker=true']), false)`
      );
      return rows.map((r) => r.relname);
    });
    expect(nonInvokerViews).toEqual([]);
  });
});
