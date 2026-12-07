import { Client } from "pg";

export interface DbEnv {
  DATABASE_URL: string;
}

/**
 * Opens one Postgres connection for this request, hands it to `fn`, and
 * always closes it afterwards. Workers give no reliable module-scope state
 * across requests (the same reason buildServer() and createAuth() are built
 * fresh each call), so this is a plain Client per call rather than a
 * long-lived Pool.
 *
 * The error listener matters: without it, Postgres/Neon dropping the
 * connection mid-request throws as an *unhandled* error event instead of a
 * normal rejection the caller can catch and turn into a clean tool error.
 */
export async function withDb<T>(env: DbEnv, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: env.DATABASE_URL });
  client.on("error", (err) => console.error("Postgres connection error:", err));
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}
