import { Client } from "pg";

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
  const client = new Client({ connectionString: env.HYPERDRIVE.connectionString });
  client.on("error", (err) => console.error("Postgres connection error:", err));
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

/**
 * Every tool that touches a business table must go through this, not
 * withDb directly: it opens one transaction, tells Postgres which company
 * is calling with set_config('app.tenant_id', $1, true) — the `true` means
 * "for this transaction only", so a pooled connection never carries one
 * company's setting into the next request — and only then runs the tool's
 * queries. Row-level security policies (0006_row_level_security.sql) read
 * that setting to decide which rows exist for this transaction at all.
 */
export async function forTenant<T>(env: DbEnv, orgId: string, fn: (client: Client) => Promise<T>): Promise<T> {
  return withDb(env, async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  });
}
