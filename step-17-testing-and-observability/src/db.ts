import { Client } from "pg";
import { withSpan } from "./observability";

export interface DbEnv {
  HYPERDRIVE: Hyperdrive;
}

/**
 * Opens one Postgres connection for this request, hands it to `fn`, and
 * always closes it afterwards. Workers give no reliable module-scope state
 * across requests (the same reason buildServer() and createAuth() are built
 * fresh each call), so this is a plain Client per call rather than a
 * long-lived Pool. Hyperdrive pools and speeds up the actual connections to
 * Neon behind this; the Worker itself still just opens one per request.
 *
 * The error listener matters: without it, Postgres/Neon dropping the
 * connection mid-request throws as an *unhandled* error event instead of a
 * normal rejection the caller can catch and turn into a clean tool error.
 */
export async function withDb<T>(env: DbEnv, fn: (client: Client) => Promise<T>): Promise<T> {
  return withSpan("db.connection", {}, async () => {
    const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
    // Logs the message only, never the error object itself (SECURITY.md's
    // secret-hygiene check): some pg driver internals attach the resolved
    // connection config to thrown/emitted errors, which would otherwise put
    // the connector role's password straight into the Worker's logs.
    client.on("error", (err) => console.error("Postgres connection error:", err instanceof Error ? err.message : String(err)));
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  });
}

/**
 * What forTenant needs to know to pick a company's database: its id, and
 * which Hyperdrive binding its queries go through (resolveTenant in
 * src/tenant.ts fills this in from the `tenants` table — "HYPERDRIVE" for
 * shared-tier companies, "HYPERDRIVE_ENTERPRISE" and so on for dedicated
 * ones). A plain Pick<TenantContext, ...> so db.ts never has to import
 * tenant.ts and create a circular dependency.
 */
export interface TenantRoute {
  orgId: string;
  databaseBinding: string;
}

/**
 * Every tool that touches a business table must go through this, not
 * withDb directly: it looks up which Hyperdrive binding the company's
 * route names (the tenant router — shared by default, a dedicated one for
 * an enterprise-tier company, chosen once in resolveTenant, never by tool
 * code), opens one transaction on it, tells Postgres which company is
 * calling with set_config('app.tenant_id', $1, true) — the `true` means
 * "for this transaction only", so a pooled connection never carries one
 * company's setting into the next request — and only then runs the tool's
 * queries. Row-level security policies (0006_row_level_security.sql) read
 * that setting to decide which rows exist for this transaction at all.
 */
export async function forTenant<T>(env: DbEnv, route: TenantRoute, fn: (client: Client) => Promise<T>): Promise<T> {
  const hyperdrive = resolveHyperdrive(env, route);
  return withDb({ HYPERDRIVE: hyperdrive }, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [route.orgId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  });
}

function resolveHyperdrive(env: DbEnv, route: TenantRoute): Hyperdrive {
  const hyperdrive = (env as unknown as Record<string, Hyperdrive>)[route.databaseBinding];
  if (!hyperdrive) {
    throw new Error(`No Hyperdrive binding "${route.databaseBinding}" for org ${route.orgId}`);
  }
  return hyperdrive;
}

/**
 * Opens one connection to a company's database, like forTenant, but hands
 * over the bare client with no transaction started — for callers that
 * must manage several short transactions of their own on it (step 12's
 * queue consumer, which commits each CSV row separately so one bad row
 * doesn't roll back the rows around it). Each of those transactions must
 * still set app.tenant_id itself right after its own BEGIN: forTenant's
 * setting is transaction-local (the `true` in set_config), so it would
 * otherwise be gone the moment the first inner transaction commits.
 */
export async function withTenantConnection<T>(env: DbEnv, route: TenantRoute, fn: (client: Client, orgId: string) => Promise<T>): Promise<T> {
  const hyperdrive = resolveHyperdrive(env, route);
  return withDb({ HYPERDRIVE: hyperdrive }, (client) => fn(client, route.orgId));
}
