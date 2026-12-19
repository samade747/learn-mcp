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

## Prompt 4: cross-client manual pass — findings

All 30 prompts were run against the real deployed server in both claude.ai
and ChatGPT, against a real signed-up test company ("Member's company"),
seeded with `db/seed-company.mjs`. Full results: `evals/manual-pass.md`.
Three real findings came out of it, beyond the expected rejections of
`prompts.json`'s hardcoded demo-seed ids (E06, E14, E15, E17–E19 — those are
the tenant-isolation boundary working correctly, not failures):

1. **`db/seed-company.mjs` never populates `description_embedding`** — a
   freshly seeded company's `find_products` (E21) always returned `[]`,
   confirmed directly in Postgres (all 10 products had
   `description_embedding IS NULL`). Fixed for this company by running
   `db/embed-products.mjs <org_id>`; the seed script itself should call it
   automatically so this doesn't happen for the next company.

2. **`SIMILARITY_THRESHOLD = 0.6` (src/search.ts) produces false
   abstentions for generic question phrasing** (E22). Tested directly
   against the stored returns-policy passages: "What is our returns
   policy?" scores 0.55 (below the cutoff — wrongly abstains) while "Can a
   customer return a damaged item?" scores 0.73 and "How many days do
   customers have to return something?" scores 0.72 (both correctly
   answer). bge-m3 embeds a meta-level "what is our X policy" question
   less closely to specific rule text than a concrete question does. Not
   fixed here — lowering the threshold risks more false *positives*
   elsewhere, and re-tuning it needs the same kind of retrieval-question-set
   process `evals/run-retrieval.mjs` already does for pgvector search, just
   applied to policy search too.

3. **`describeSchema`'s foreign-key query (`src/sales.ts`) doesn't pair
   `key_column_usage` and `constraint_column_usage` rows by ordinal
   position** for composite foreign keys (every table here uses
   `(org_id, x)` keys). It returns real rows, not the empty array one eval
   report guessed at, but a cross-product of column pairings for any
   multi-column FK — e.g. claiming `order_items.org_id` references
   `orders.order_id`, which is nonsensical. Pre-existing from whichever
   earlier step wrote `describe_schema`, not introduced here; not fixed in
   this step, since it's a schema-introspection correctness issue outside
   step 17's own scope (tests/evals/observability), but worth a follow-up.

## Reflection

What I learned: that "all tests pass" and "the tests are actually trustworthy"
are two different claims. My own `cleanupOrg` test helpers were silently
failing every DELETE because of row-level security — they never set
`app.tenant_id`, so FORCE ROW LEVEL SECURITY quietly filtered them down to
zero rows, and the first clean CI run only looked clean because the database
started empty. I also learned that cross-client testing isn't just "does the
tool respond" — running the same 30 prompts against a real signed-up company
turned up two genuine product gaps (missing product embeddings, a too-strict
similarity threshold) that no unit test would have ever caught, because unit
tests don't ask the questions a real sales manager would actually ask.

What was hard, and how I got past it: chasing the duplicate-key test failure
took a long time, because every hypothesis I tried (leftover rows, resource
contention, a connection-replay race) was plausible but wrong until I
actually checked with RLS deliberately bypassed and found the real rows were
there all along, just invisible to my own diagnostic queries for the same
RLS reason as the original bug. The other hard moment was a cross-client
test that returned completely unfamiliar data (a different schema, demo
orders I'd never created) — it took a `wrangler tail` session with zero
incoming requests to prove that connector wasn't even reaching my worker,
rather than assuming it was a tenant-isolation bug in my own code.

What I'll learn next on my own: how to write test fixtures that fail loudly
instead of silently when they can't clean up after themselves (so a RLS-blind
DELETE throws instead of quietly affecting zero rows), and how to properly
re-tune a similarity threshold with a real question set instead of eyeballing
a couple of example scores.
