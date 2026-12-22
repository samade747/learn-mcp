// Thin wrapper so `npm run check-architecture` (and CI) gets the same
// --env-file=.dev.vars loading scripts/test.mjs uses for Vitest's local
// Hyperdrive connection string — Rule 5 in check-architecture.sh runs a
// real Vitest test, which needs it.
import { spawnSync } from "node:child_process";

const result = spawnSync("bash", ["scripts/check-architecture.sh"], { stdio: "inherit", env: process.env, shell: true });
process.exit(result.status ?? 1);
