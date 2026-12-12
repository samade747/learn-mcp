import { env } from "cloudflare:workers";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { withDb, type DbEnv } from "../src/db";

/**
 * Proves the Neon connection itself (and the migrate/withDb plumbing) with a
 * real round-trip against the `dev` Neon branch — never the `step-05`
 * branch later steps and grading depend on. A mock here couldn't catch a
 * wrong SQL statement, which is exactly what this step is teaching about.
 */
// The dev branch's connection string, read the same way stateless.test.ts
// reads env.AUTH_DB — never the production step-08 branch Hyperdrive binds
// to. Shaped like DbEnv so withDb works outside a real Worker request.
const testEnv = { HYPERDRIVE: { connectionString: (env as any).TEST_DATABASE_URL } } as DbEnv;

describe("withDb", () => {
  beforeAll(async () => {
    await withDb(testEnv, async (client) => {
      await client.query(
        "CREATE TABLE IF NOT EXISTS db_test_smoke (id serial PRIMARY KEY, label text NOT NULL)"
      );
      await client.query("TRUNCATE db_test_smoke");
    });
  });

  afterAll(async () => {
    await withDb(testEnv, async (client) => {
      await client.query("DROP TABLE IF EXISTS db_test_smoke");
    });
  });

  it("writes a row and reads it back", async () => {
    await withDb(testEnv, async (client) => {
      await client.query("INSERT INTO db_test_smoke (label) VALUES ($1)", ["hello from step-05"]);
    });

    const label = await withDb(testEnv, async (client) => {
      const { rows } = await client.query("SELECT label FROM db_test_smoke LIMIT 1");
      return rows[0]?.label;
    });

    expect(label).toBe("hello from step-05");
  });
});
