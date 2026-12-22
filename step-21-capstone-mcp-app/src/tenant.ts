export interface TenantEnv {
  AUTH_DB: D1Database;
  HYPERDRIVE: Hyperdrive;
}

/**
 * Everything a request needs to know about who it's for: the company and
 * user from the verified access token (never from tool input — see
 * AGENTS.md's "Where the tenant comes from"), and the caller's current
 * role, looked up fresh on every request. Every tool, resource and prompt
 * handler receives one of these, built once per request.
 *
 * databaseBinding is always "HYPERDRIVE": NOTES.md records the enterprise
 * tier (a dedicated database behind a tenant router, step 7) as an extra
 * considered and left out for this product's current customer set. The
 * field stays here, rather than being removed, only so db.ts's forTenant
 * doesn't need two different call shapes — every company this step serves
 * resolves to the one shared database.
 */
export interface TenantContext {
  orgId: string;
  userId: string;
  role: string;
  databaseBinding: "HYPERDRIVE";
}

/**
 * The company and user carried with a background message, so the handler
 * that eventually processes it — possibly long after this request ends —
 * can re-check authority against the database at that later time
 * (AGENTS.md's "Authority at run time") instead of trusting a role
 * captured when the work began.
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
 */
export async function getRole(env: Pick<TenantEnv, "AUTH_DB">, orgId: string, userId: string): Promise<string | null> {
  const row = await env.AUTH_DB.prepare(`SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1`)
    .bind(orgId, userId)
    .first<{ role: string }>();
  return row?.role ?? null;
}

/**
 * Resolves one request's tenant context from the verified token's claims.
 * The company and user ids come only from the token — this never accepts
 * them as tool arguments. Returns null if the token's company no longer
 * has this user as a member, the only way the server currently says "you
 * don't have access to this company anymore."
 */
export async function resolveTenant(env: TenantEnv, claims: { userId: string; orgId: string }): Promise<TenantContext | null> {
  const role = await getRole(env, claims.orgId, claims.userId);
  if (!role) return null;
  return { orgId: claims.orgId, userId: claims.userId, role, databaseBinding: "HYPERDRIVE" };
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
