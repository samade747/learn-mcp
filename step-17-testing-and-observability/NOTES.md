Live `/mcp` URL: https://learn-mcp-step-17.aicodeshub.workers.dev/mcp

## Prompt 6: the architecture check, caught failing on purpose

`scripts/check-architecture.sh` enforces `ARCHITECTURE.md`'s rules. To
prove Rule 4 ("tools never import the database driver") actually fails
when violated, I added `import { Client } from "pg";` to `src/index.ts`
and ran `npm run check-architecture`. It printed:

```
FAIL Rule 4 (no driver import in tools): src/index.ts imports "pg" directly — tools must go through db.ts
  55:import { Client } from "pg"; // TEMPORARY: deliberate architecture violation for prompt 6's demonstration

Architecture check failed. See ARCHITECTURE.md for what each rule means and why.
```

I then removed that import and reran the check, which passed again
("Architecture check passed: all 6 rules hold."). The violation was never
committed.

One of the six rules (`ARCHITECTURE.md`'s Rule 1, "only `db.ts` constructs
a database connection") turned out **not** to match this codebase's own
AGENTS.md wording ("only the tenant module opens a transaction or sets the
tenant") — `tenant.ts`'s `getTierAndBinding` and `imports.ts`'s per-row
batches both legitimately open their own short transactions, on a client
`withDb` already handed them. The rule I actually wrote and enforce is
narrower and still true everywhere: only `db.ts` ever constructs a `pg.Client`
in the first place. `ARCHITECTURE.md`'s Rule 1 section explains why the
AGENTS.md example doesn't hold here and what the real invariant is instead.

## Prompt 7: CI

`.github/workflows/step-17.yml` runs on every push/PR touching this step's
folder: `npm ci`, `npm run typecheck`, `npm test` (the real Vitest suite
against this step's Neon branch), and `npm run check-architecture`. A
second job deploys to Cloudflare on a push to `main`, after the test job
passes.

**To make this job actually pass in your own fork**, add these repository
secrets (GitHub → your fork → Settings → Secrets and variables → Actions →
New repository secret), copying each value straight out of your own
`.dev.vars` (never commit that file):

| Secret name | From `.dev.vars` |
| --- | --- |
| `STEP17_BETTER_AUTH_SECRET` | `BETTER_AUTH_SECRET` |
| `STEP17_REQUEST_STATE_SECRET` | `REQUEST_STATE_SECRET` |
| `STEP17_TEST_DATABASE_URL` | `TEST_DATABASE_URL` |
| `STEP17_TEST_CONNECTOR_DATABASE_URL` | `TEST_CONNECTOR_DATABASE_URL` |
| `STEP17_TEST_DATABASE_URL_ENTERPRISE` | `TEST_DATABASE_URL_ENTERPRISE` |
| `STEP17_TEST_CONNECTOR_DATABASE_URL_ENTERPRISE` | `TEST_CONNECTOR_DATABASE_URL_ENTERPRISE` |
| `CLOUDFLARE_API_TOKEN` | a Workers-scoped Cloudflare API token (not in `.dev.vars` — create one at the Cloudflare dashboard) |
| `CLOUDFLARE_ACCOUNT_ID` | `CLOUDFLARE_ACCOUNT_ID` |

These are a student's own test-account credentials, never shared outside
their own fork's secret store, and GitHub masks them in every log line.
