import { spawn } from "node:child_process";

// Wrangler reads .dev.vars into the Worker's own env bindings, but the
// Hyperdrive local-connection-string override is read from the *host*
// process's environment instead (CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_<binding>).
// Node's own --env-file flag (used to invoke this script) already loaded
// .dev.vars into process.env, so spawning wrangler here, inheriting that
// env, is what gets the override to it.
spawn("npx", ["wrangler", "dev", "--port", "8797"], { stdio: "inherit", shell: true });
