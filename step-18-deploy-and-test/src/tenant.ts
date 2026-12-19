import { withDb } from "./db";

export interface TenantEnv {
  AUTH_DB: D1Database;
  // The shared-tier Hyperdrive binding, also used to look up a company's
  // own tier and database binding from the `tenants` table (prompt 4) —
  // that lookup table lives only in the shared database.
  HYPERDRIVE: Hyperdrive;
}

/**
 * Everything a request needs to know about who it's for: the company and
 * user from the verified access token (never from tool input — see
 * AGENTS.md's "Where the tenant comes from"), the caller's current role,
 * looked up fresh on every request, and which isolation tier the company
 * is on — and which Hyperdrive binding its business-table queries should
 * go through (prompt 4's tenant router reads this, not a hard-coded
 * binding name). Every tool, resource and prompt handler receives one of
 * these, built once per request.
 */
export interface TenantContext {
  orgId: string;
  userId: string;
  role: string;
  tier: "shared" | "enterprise";
  databaseBinding: string;
}

/**
 * The company and user carried with a background message, Workflow run,
 * task or event, so the handler that eventually processes it — possibly
 * long after this request ends — can re-check authority against the
 * database at that later time (AGENTS.md's "Authority at run time")
 * instead of trusting a role captured when the work began.
 */
export interface TenantEnvelope {
  orgId: string;
  userId: string;
  requestId: string;
}

/**
 * Looks up a user's current role in a company straight from the
 * membership table, every time it's called. Never trust a role read off
 * the access token: if an admin removes or demotes someone mid-session,
 * this makes that take effect on their very next tool call, not just their
 * next sign-in (AGENTS.md: "Authority at run time"). Returns null if the
 * user isn't currently a member — a removed member's token keeps
 * verifying fine (book lesson 18.14), but has no role here.
 *
 * Exported (like getTierAndBinding below) because the sales report
 * Workflow's publish step (prompt 5, src/reports.ts's publishReport) needs
 * this same fresh re-check for both the approver and the run's starter,
 * possibly long after resolveTenant last ran for either of them.
 */
export async function getRole(env: Pick<TenantEnv, "AUTH_DB">, orgId: string, userId: string): Promise<string | null> {
  const row = await env.AUTH_DB.prepare(`SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1`)
    .bind(orgId, userId)
    .first<{ role: string }>();
  return row?.role ?? null;
}

/**
 * Reads a company's tier and which Hyperdrive binding its queries should
 * go through, from the `tenants` table in the shared database — the one
 * place that decides shared vs. dedicated, so no tool ever has to. A
 * company with no row there is on the shared tier by default: onboarding
 * a brand-new company never requires inserting a row first.
 *
 * Exported (unlike resolveTenant's other private helper, getRole) because
 * the queue consumer's dead-letter path (prompt 5) needs to route to the
 * right database for a company even when the user who started the import
 * is no longer a member — resolveTenant would return null there, and
 * routing is still needed to record the failure in the right place.
 */
export async function getTierAndBinding(env: TenantEnv, orgId: string): Promise<{ tier: "shared" | "enterprise"; databaseBinding: string }> {
  return withDb({ HYPERDRIVE: env.HYPERDRIVE }, async (client) => {
    // set_config's `true` (is_local) only lasts for the current
    // transaction — without an explicit one, each statement here runs in
    // its own auto-committed transaction, and the setting would be gone
    // before the SELECT below ever saw it.
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const { rows } = await client.query<{ tier: "shared" | "enterprise"; database_binding: string }>(
        "SELECT tier, database_binding FROM tenants WHERE org_id = $1",
        [orgId]
      );
      await client.query("COMMIT");
      if (rows.length === 0) return { tier: "shared", databaseBinding: "HYPERDRIVE" };
      return { tier: rows[0].tier, databaseBinding: rows[0].database_binding };
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  });
}

/**
 * Resolves one request's tenant context from the verified token's claims.
 * The company and user ids come only from the token — this never accepts
 * them as tool arguments. Returns null if the token's company no longer
 * has this user as a member, the only way the server currently says "you
 * don't have access to this company anymore."
 */
export async function resolveTenant(
  env: TenantEnv,
  claims: { userId: string; orgId: string }
): Promise<TenantContext | null> {
  const role = await getRole(env, claims.orgId, claims.userId);
  if (!role) return null;
  const { tier, databaseBinding } = await getTierAndBinding(env, claims.orgId);
  return { orgId: claims.orgId, userId: claims.userId, role, tier, databaseBinding };
}

/**
 * A tenant-scoped key for Workers KV: every key starts with the company,
 * so two companies can never share an entry (AGENTS.md: "Names").
 */
export function tenantKey(ctx: Pick<TenantContext, "orgId">, ...parts: string[]): string {
  return ["org", ctx.orgId, ...parts].join(":");
}

/**
 * A tenant-scoped Durable Object name, built from the verified company and
 * user ids — never from tool input. Company-wide state (not per-user) uses
 * tenantKey(ctx) instead, with no extra parts.
 */
export function tenantObjectName(ctx: Pick<TenantContext, "orgId" | "userId">): string {
  return `org:${ctx.orgId}:user:${ctx.userId}`;
}
