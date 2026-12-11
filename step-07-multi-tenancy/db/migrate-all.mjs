import { migrateDatabase } from "./migrate-lib.mjs";

/**
 * Runs the same numbered migrations against every tenant database: the
 * shared database (DATABASE_URL) plus one DATABASE_URL_<NAME> per
 * dedicated tenant. Onboarding a new dedicated tenant means adding one
 * more env var here, never a code change — this script never hard-codes
 * which tenants exist.
 */
async function main() {
  const targets = Object.entries(process.env)
    .filter(([key, value]) => typeof value === "string" && (key === "DATABASE_URL" || key.startsWith("DATABASE_URL_")))
    .map(([key, value]) => ({
      label: key === "DATABASE_URL" ? "shared" : key.slice("DATABASE_URL_".length).toLowerCase(),
      url: value,
    }));

  if (targets.length === 0) {
    console.error("No DATABASE_URL or DATABASE_URL_<NAME> variables set. Run with: node --env-file=.dev.vars db/migrate-all.mjs");
    process.exit(1);
  }

  for (const { label, url } of targets) {
    console.log(`--- ${label} ---`);
    await migrateDatabase(label, url);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
