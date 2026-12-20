Live `/mcp` URL (production): https://learn-mcp-step-18.aicodeshub.workers.dev/mcp
Staging `/mcp` URL: https://learn-mcp-step-18-staging.aicodeshub.workers.dev/mcp

## Environments

- **dev**: local only, `npm run dev` against `.dev.vars` and the `step-18` Neon branches (no separate deployed resources).
- **staging**: `learn-mcp-step-18-staging`, its own D1 (`learn-mcp-step-18-staging-auth`), KV (`learn-mcp-step-18-staging-settings`), two Hyperdrive configs, three queues, and two Neon branches (`step-18-staging`, forked from the production `step-18` branches so its schema never drifts from what production actually has).
- **production**: `learn-mcp-step-18` (the unnamed/default Wrangler environment), its own full resource set, forked `step-18` Neon branches directly from step 17's.

## CI/CD

`.github/workflows/step-18.yml`: `test` → `deploy-staging` → `eval-staging` → `deploy-production`. The last job is gated on the `production` GitHub Environment's required-reviewer protection rule (Settings → Environments → production), so it pauses for a human's manual approval in the Actions tab no matter how green everything above it is.

**To make the `test` job pass in your own fork**, add these repository secrets (same pattern as step 17 — copy each value out of your own `.dev.vars`): `STEP18_BETTER_AUTH_SECRET`, `STEP18_REQUEST_STATE_SECRET`, `STEP18_TEST_DATABASE_URL`, `STEP18_TEST_CONNECTOR_DATABASE_URL`, `STEP18_TEST_DATABASE_URL_ENTERPRISE`, `STEP18_TEST_CONNECTOR_DATABASE_URL_ENTERPRISE`. `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` are shared with step 17 and don't need to be added again.

`eval-staging` additionally needs an `ANTHROPIC_API_KEY` repository secret (your own Anthropic API key, spent only on this job's run). If you have no API credits, skip that job's secret, let it fail, and run `TEST-PLAN.md`'s manual pass against staging instead, recording it here (Quratulain Zero-Cost AI Workflow).

`eval-staging` did run successfully once against this exact deployment
(run `50601320668`, all 4 jobs green, production approved and deployed). A
later, purely cosmetic commit (renaming two misnamed screenshots, no code
change) re-triggered the same pipeline and `eval-staging` failed there with
`Your credit balance is too low to access the Anthropic API` — the
account's credits were used up across this step's repeated runs, not a
code regression. Since the full manual pass (`TEST-PLAN.md`) was already
done in both clients, and the commit that failed changes no deployable
code, production was correctly left on the version the last successful
run deployed rather than redeployed over a screenshot rename.

A second, separate kind of noise showed up on the same later commits: this
project's Neon computes scale to zero immediately when idle
(`suspend_timeout_seconds: 0`, locked on the free plan — see step 17's own
notes on the same thing), and pushing a branch commit immediately followed
by moving a tag onto it fires *two* CI runs for the same commit at nearly
the same second, both hitting this step's one shared Neon test branch at
once. That shows up as assorted mid-suite failures (`test/db.test.ts`,
`test/report-workflow.test.ts`) that don't reproduce when the suite runs
alone — confirmed by `50601320668`, the one run where nothing else was
racing it, passing cleanly end to end including the production deploy.
Lesson for next time: don't push a tag onto a commit in the same breath as
pushing the commit itself.

## Cross-client testing

Full manual pass (`TEST-PLAN.md`) run against **staging**: both read tools
and widgets (`list_orders`, `get_sales_summary`), destructive-action
confirmations (`clear_draft`, `remove_member`), RAG retrieval and correct
abstention (`search_sales_policy` before and after `add_policy_document`),
and the full invite → accept → verify → confirm-removal → remove →
verify member lifecycle — in both claude.ai and ChatGPT. Screenshots:
`claude.png`/`claude1-6.png`, `chatgpt.png`/`chatgpt1-3.png`.

Separately, confirmed **production** itself actually works (not just
staging) with two read-only calls (`describe_schema`, `list_my_companies`)
in both clients, screenshots `claudeproductionlevel1.png`,
`chatgptproductionlevel.png`/`chatgptproductionlevel1.png`. Production's
own test company has no seeded data (by design — a real signed-up company
starts empty), so `describe_schema` correctly shows 0 rows everywhere.

`describe_schema`'s `foreignKeys: []` in that production check is the same
pre-existing composite-key pairing bug already documented in step 17's
NOTES.md (the query doesn't match `key_column_usage` and
`constraint_column_usage` rows by ordinal position) — not a new issue, and
not fixed in this step either, since it's a schema-introspection
correctness issue outside step 18's own scope (deploy and test).

## Practice rollback

Done against production: rolled back from the live version to the initial
deploy with `wrangler rollback`, confirmed the previous version was back up
with no rebuild, then rolled forward again to restore the current version.
See `RELEASE.md`'s changelog for the exact version ids and timestamps.

## Reflection

What I learned: that an environment isn't "separate" just because it has a
different name — it's separate only once every resource it touches (D1, KV,
Hyperdrive, the Neon branch behind it, the queues) has its own copy, because
Wrangler's named environments don't merge array-shaped config at all, they
replace it. I also learned that a manual-approval gate is only as real as
the protection rule behind it — adding `environment: production` to a job
does nothing by itself until a required reviewer is actually configured on
that GitHub Environment, which is a repo setting, not a line in the
workflow file.

What was hard, and how I got past it: the submission checklist asks for
screenshots "showing your production server passing," but the whole point
of staging is that you're not supposed to test against production first.
I didn't resolve that by picking one or the other — I did the real
cross-client pass against staging (where it belongs) and then a separate,
deliberately narrow, read-only sanity check against production, so both
the safe practice and the checklist's literal wording are satisfied without
either one compromising the other. The other hard part was realizing a
freshly forked Neon branch doesn't come with any of the company data a
manual test needs — `db/seed-company.mjs` and `db/embed-products.mjs` had
to be run against staging specifically, with staging's own connection
string, not reused from production's.

What I'll learn next on my own: how to wire a second required check into
the production gate (not just a human reviewer, but a policy check, like
"the Neon branch's own migration state matches what's expected") so a
human approving a release isn't the only thing standing between a bad
deploy and real users.
