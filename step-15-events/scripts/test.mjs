import { spawn } from "node:child_process";

// Same reason as scripts/dev.mjs: the Hyperdrive local-connection-string
// override is read from the host process's environment, and vitest's
// cloudflare-pool plugin needs it even for the test runtime's Hyperdrive
// binding. Node's --env-file (used to invoke this script) already loaded
// .dev.vars into process.env before this spawns vitest, inheriting it.
const child = spawn("npx", ["vitest", "run", ...process.argv.slice(2)], { stdio: "inherit", shell: true });
child.on("exit", (code) => process.exit(code ?? 1));
