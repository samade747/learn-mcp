import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), "migrations");

/**
 * Applies every migration this folder hasn't already recorded in
 * schema_migrations, to one database. Shared by migrate.mjs (one database)
 * and migrate-all.mjs (every tenant database) so there's exactly one place
 * that decides what "apply the migrations" means.
 */
export async function migrateDatabase(label, databaseUrl) {
  const files = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();

  const client = new Client({ connectionString: databaseUrl });
  client.on("error", (err) => console.error(`[${label}] Postgres connection error:`, err));
  await client.connect();

  try {
    await client.query(
      `CREATE TABLE IF NOT EXISTS schema_migrations (
         filename text PRIMARY KEY,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`
    );

    const { rows } = await client.query("SELECT filename FROM schema_migrations");
    const applied = new Set(rows.map((row) => row.filename));

    for (const file of files) {
      if (applied.has(file)) {
        console.log(`[${label}] skip  ${file} (already applied)`);
        continue;
      }
      const sql = await readFile(join(migrationsDir, file), "utf8");
      console.log(`[${label}] apply ${file}`);
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [file]);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
  } finally {
    await client.end();
  }
}
