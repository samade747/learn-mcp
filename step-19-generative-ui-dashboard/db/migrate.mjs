import { migrateDatabase } from "./migrate-lib.mjs";

async function main() {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error("DATABASE_URL is not set. Run with: node --env-file=.dev.vars db/migrate.mjs");
    process.exit(1);
  }
  await migrateDatabase("shared", databaseUrl);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
