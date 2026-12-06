/**
 * A config just for Better Auth's CLI (`npx auth generate` / `migrate`).
 * The CLI runs under Node, outside the Workers runtime, so there is no real
 * D1 binding to hand it — `env.AUTH_DB` only exists inside a request (see
 * createAuth() in auth.ts). This points the *same* plugin config at a
 * throwaway local SQLite file instead (D1 is SQLite-compatible, so the
 * generated schema is the same either way), purely so the CLI has
 * something to introspect. Delete `cli.sqlite` any time; it's git-ignored
 * and nothing reads it outside this file.
 */
import Database from "better-sqlite3";
import { buildAuthOptions } from "./auth";

export const auth = buildAuthOptions({
  database: new Database("./cli.sqlite"),
  baseURL: "http://127.0.0.1:8787",
  secret: "cli-only-placeholder-secret-not-used-for-anything-real",
  waitUntil: () => {},
  // Never called during `generate`/`migrate`: those only read the schema,
  // not real rows.
  getOrgIdForUser: async () => null,
});
