Live `/mcp` URL (production): https://learn-mcp-step-20.aibazarad.workers.dev/mcp
Staging `/mcp` URL: https://learn-mcp-step-20-staging.aibazarad.workers.dev/mcp

## Resources: same Cloudflare account, same Neon project pair as step 19

Unlike the jump at step 19 (new Cloudflare account, new Neon project pair,
after both free-plan limits were hit), step 20 stays on the same
`aibazarad` Cloudflare account and the same `learn-mcp-2` /
`learn-mcp-enterprise-2` Neon project pair — there was room left (step 19
used 2 of 10 D1 databases and 4 of 10 Hyperdrive configs on the new
account; 3 of 10 branches in each Neon project), so no new account was
needed.

New per step 20: a `step-20` Neon branch forked from step 19's own
`step-19` branch in each project (shared and enterprise), then a
`step-20-staging` branch forked from that — same shape as every step since
5, just continuing the existing lineage. 2 new D1 auth databases, 2 new KV
namespaces, 4 new Hyperdrive configs, and 6 new Cloudflare Queues
(`order-imports`, its `-dlq`, and `events`, times production and staging) —
queues don't auto-create themselves on `wrangler deploy` the way D1/KV/
Hyperdrive resources attached as bindings do, so each had to be created
explicitly first (`wrangler queues create`) before the first deploy would
succeed.

Learned from step 19's own notes: created all 4 new Neon branches with
`compute: { min_cu: 0.25, max_cu: 2 }` explicitly at creation time, instead
of taking whatever the project's own default endpoint settings happen to
be — step 19 hit a silent 0.25 CU ceiling by not doing this, and a direct
check this time confirmed all 4 new computes came up at 2 CU from the
start, no repeat of that 88-minute test run.

The `app_connector` role gets a freshly generated password on each of the
4 new branches (not the one copied in from the fork's parent), same reason
as every earlier step: least-privilege secrets shouldn't carry forward
unchanged just because a branch fork happens to copy the roles table too.

`compatibility_date` is `2026-12-20`, not today's actual date
(`2026-12-21`) — the installed `wrangler`/`workerd` version in this step's
own `node_modules` doesn't yet recognize `2026-12-21` as a valid
compatibility date (`ERR_FUTURE_COMPATIBILITY_DATE` from Miniflare),
confirmed by `check-architecture`'s own test run failing with that exact
code until the date was set back one day. AGENTS.md's "set it to the day
you create the step" assumes the installed tooling already supports that
day; when it doesn't yet, the most recent date it does support is the
right call, not today's literal date.

## Environments

Same shape as steps 18-19: `dev` (local only), `staging`
(`learn-mcp-step-20-staging`, its own D1/KV/Hyperdrive×2/queues×3/Neon
branches×2), `production` (`learn-mcp-step-20`, same). CI:
`.github/workflows/step-20.yml`, same four-job shape as step 19's
(`test` → `deploy-staging` → `eval-staging` → `deploy-production`, the
last gated on the shared `production` GitHub Environment's
required-reviewer rule) — reusing step 19's own `CLOUDFLARE_API_TOKEN_STEP19`
/ `CLOUDFLARE_ACCOUNT_ID_STEP19` secrets rather than new ones, since this
step stays on that same account.

`evals/prompts.json` is still step 19's own 20 dashboard prompts
(D01-D20), unchanged — this step hasn't added, renamed or changed the
behavior of any tool yet (that's prompts 3-4's job), so there is nothing
new to eval. The same reuse step 18 made of step 17's own 30-prompt set.

### GitHub Actions secrets still needed on your fork

Add these before `test` can pass in CI (values are in your own
`.dev.vars`, generated during setup — never commit that file):

- `STEP20_BETTER_AUTH_SECRET`
- `STEP20_REQUEST_STATE_SECRET`
- `STEP20_TEST_DATABASE_URL`
- `STEP20_TEST_CONNECTOR_DATABASE_URL`
- `STEP20_TEST_DATABASE_URL_ENTERPRISE`
- `STEP20_TEST_CONNECTOR_DATABASE_URL_ENTERPRISE`

## Billing (prompt 3): Stripe, `company_plan`, and the webhook

Three plans (Starter $0 / Growth $29 / Scale $99 per month), designed in
plan mode before any code — the full pricing table, limits and the "where
does the plan check happen" architecture are in the prompt-2 plan, not
repeated here. Prompt 3 builds the pieces that plan depends on:

- `db/migrations/0019_create_company_plan.sql`: `company_plan`, one row
  per company, RLS-isolated like `company_settings` — but migrated into
  every tenant database the same way `0008_create_tenants_table.sql`'s
  `tenants` table is, and queried only through the shared `HYPERDRIVE`
  binding regardless of a company's own tier, since Stripe charges a
  company, not a dedicated database. A company with no row is Starter by
  default (book lesson 17.9: never a hard failure for not having paid).
  Also adds two extra PERMISSIVE `SELECT`-only policies (Postgres ORs
  permissive policies together) that expose exactly the one row whose
  `pending_checkout_session_id` or `stripe_customer_id` matches a
  session-local setting the webhook sets right before this one lookup —
  ordinary RLS, not a bypass, so it holds even though `test/roles.test.ts`
  already asserts no `SECURITY DEFINER` function and no `BYPASSRLS`
  anywhere in this schema (book lesson 19.10). First draft of this
  migration used a `SECURITY DEFINER` function instead and failed that
  exact test — caught by running the full suite, not by re-reading the
  lesson closely enough the first time.
- `src/billing.ts`: `startPlanCheckout` (finds or creates the company's
  Stripe customer, looks up the right Price by `lookup_key` rather than a
  hard-coded id, creates a Checkout Session, and records its id against
  the company) and `handleStripeWebhook` (verifies the signature first —
  nothing after that line runs on an unverified body — then resolves the
  company from the checkout session id or Stripe customer id, never from
  anything the request merely claims).
- `upgrade_plan` tool (`src/index.ts`, admin-only): starts a checkout and
  hands the model a URL-mode `input_required` elicitation
  (`inputRequired.elicitUrl`) pointing at Stripe's own page — falls back
  to a plain text link for a client with no elicitation capability. This
  tool only *starts* a checkout; it never changes the plan itself.
- `/webhooks/stripe` route (`src/index.ts`'s `fetch`): Stripe's own
  delivery, checked before the `/mcp` route since it carries no bearer
  token at all.
- `db/stripe-setup.mjs` (`npm run stripe:setup`): one-off, run by hand
  against your own Stripe test-mode account — creates the two payable
  plans' products/prices (idempotent by `lookup_key`) and, given one or
  more webhook URLs, a webhook endpoint for each, printing its signing
  secret to set as `STRIPE_WEBHOOK_SECRET`.

**A same-account mistake worth recording**: the local machine's `wrangler`
OAuth session had drifted back to the original `aicodeshub` account
between sessions. Running `wrangler secret put` before noticing created
two harmless placeholder Workers on the *wrong* account (`aicodeshub`'s
`learn-mcp-step-20` / `-staging`, each holding nothing but the two Stripe
secrets, never deployed to, never serving traffic) before `wrangler login`
switched back to `aibazarad` and the real deploy succeeded. Left alone
rather than cleaned up mid-session — they're inert, but worth deleting by
hand in the `aicodeshub` dashboard if you want the account tidy.

Not in this prompt (prompt 4's own job): the `CompanyBilling` Durable
Object that actually counts and gates usage, the `get_my_plan` tool and
widget, and wiring a plan check into `buildServer()`'s `registerTool`
wrapper. Until then, `upgrade_plan` can start a checkout and the webhook
can record the result, but nothing yet reads `company_plan` back to
enforce a limit.

### Running the full suite caught three real problems, not just noise

Asked to actually check everything rather than accept "3 failed, probably
flaky" at face value — worth recording, since none of the three were what
the first glance suggested:

- **The `SECURITY DEFINER` function was a real regression.** `test/roles.test.ts`
  already asserts zero `SECURITY DEFINER` functions and zero `BYPASSRLS`
  roles exist anywhere in this schema (book lesson 19.10) — a safety net
  against exactly the kind of RLS bypass the first draft of
  `find_org_by_checkout_session` was. Fixed by replacing it with two extra
  `FOR SELECT`-only permissive policies on `company_plan` (Postgres ORs
  permissive policies together), matched on `pending_checkout_session_id`
  or `stripe_customer_id` against a session-local setting instead of a
  function that ran as a privileged role. Same end result for the
  webhook, no bypass anywhere, test passes.
- **The enterprise-tier demo company was never actually seeded on this
  step's own Neon branches.** `test/tenant-router.test.ts` and
  `test/tenancy/cross-tenant.test.ts` both depend on `org-enterprise-acme`
  having a `tenants` row (tier `enterprise`, binding `HYPERDRIVE_ENTERPRISE`)
  and its own copy of the demo sales data in the dedicated database — both
  "seeded by hand," per their own comments, not by any script that runs
  automatically when a step is copied. Checking step-19's own branches
  showed the same gap there too, so this was never actually proven for
  *any* step in this lineage, not something this step broke. Fixed by
  inserting the `tenants` row and running `db/seed-company.mjs
  org-enterprise-acme` against the dedicated database's owner connection,
  on all four affected branches (`step-20` and `step-20-staging`, each
  project).
- **The corrected migration had also never reached the staging branches
  at all.** `db/migrate-all.mjs` only touches `DATABASE_URL`/`DATABASE_URL_*`
  (the `step-20` branches) — nothing applies a new migration to
  `step-20-staging`'s own two branches automatically. Both staging deploys
  had been running with code that expected a `company_plan` table that
  didn't exist there yet. Applied by hand (same statements migrate-all
  would run) before redeploying.

After all three fixes: `npm test` is 195/195, `npm run check-architecture`
passes, both staging and production redeployed, and the `/webhooks/stripe`
route on each still correctly rejects an unsigned request with 400 rather
than crashing.

## Usage checks and `get_my_plan` (prompt 4)

- `src/company-billing.ts`'s `CompanyBilling` Durable Object: one per
  company (`tenantKey(ctx)`, same company-wide-not-per-user reasoning as
  `CompanyEvents`), a single `usage: {month, count}` key in its own
  storage, reset the moment a read or write lands in a new month. Its
  `checkAndIncrement` is the one place a company's count ever goes up —
  the Durable Object's own input gate (the same guarantee `UserState`'s
  rate limiter already relies on) is what makes many concurrent calls
  resolve to "exactly the limit, never more," not any locking this code
  writes itself.
- `checkPlanAndUsage` (`src/billing.ts`) runs inside `buildServer()`'s
  `registerTool` wrapper, before every tool's own handler — including the
  ones `registerAppTool` registers, since that calls the same wrapped
  `registerTool` underneath. `get_my_plan` is the one exception
  (`UNMETERED_TOOLS`): checking your own plan can't cost against the plan
  it's checking. A company on Starter gets a hard, tool-level refusal
  (never an HTTP code) for `find_products`, `search_sales_policy` and
  `bulk_import_orders` regardless of how much of its call budget is left
  — those three aren't "slow to use up," they're not included at all.
- The plan itself is cached in `SETTINGS_KV` (`tenantKey(ctx, "plan")`),
  the same "cache the read, invalidate on the write" shape
  `get_company_settings` already uses — the one write that can change a
  plan is `handleStripeWebhook`, which deletes the cache key itself right
  after its own commit.
- `get_my_plan`'s widget started life named `plan-usage` and tripped a
  genuine Miniflare bug: `@cloudflare/vitest-plugin`'s Text-module
  resolution failed to import a file at the path
  `dist/widgets/plan-usage.html` specifically — confirmed by swapping in
  byte-identical content under a different filename (passed) and the
  real file under a fresh, unrelated name (also passed). Never
  root-caused beyond that; renamed the widget to `billing-status` and
  moved on rather than chase a third-party module-resolution bug further.
- Prompt 4 also asks for a cost-aware confirmation before a large-share
  action. `start_sales_report`'s existing multi-year confirmation
  (step 14) now states the company's usage against its plan's limit in
  the same message, read-only (`getUsage`, never `checkAndIncrement` —
  asking the question can't itself cost against the limit).
- Prompt 5's own "a cancellation while a report or import is queued stops
  the work at its next run-time check" needed one more re-check, not just
  a test: `report-workflow.ts`'s `run()` now reads `company_plan.status`
  (always through the shared `HYPERDRIVE` binding specifically, never
  `route` — company_plan lives only in the shared database regardless of
  a company's own tier) right before the publish step, and the queue
  consumer's import handler (`src/index.ts`) does the same right before
  `processImportBatch`. Both reuse the exact "Authority at run time"
  shape the membership re-check next to each of them already has.
- `CHATGPT_LISTING_MODE` (prompt 6, see `DISTRIBUTION.md`): an env var
  that drops `upgrade_plan`'s Checkout link/elicitation for a deployment
  actually listed in ChatGPT's plugin directory, confirmed against
  OpenAI's own plugin guidelines (section 5.1: a listed plugin "must not
  display subscription plans, initiate new subscriptions, or promote
  upgrades," and must not "link directly to a checkout... page"). The
  plan-and-usage check itself never reads this flag — only the one tool's
  own link does.

## A sandbox network issue blocked local testing — found three real bugs anyway

Partway through verifying prompts 4-5, every test that opens a real
Postgres connection (`npm test`, `npm run check-architecture`'s Rule 5 on
some runs, a plain `pg.Client` script with no Workers runtime involved at
all) started hanging until timeout, from this one machine only. Ruled out
one at a time:

- Not Neon: `mcp__claude_ai_Neon__run_sql` (owner role) and a second check
  against `app_connector` specifically both answered `SELECT 1` instantly,
  for the same branch the hanging connection was aimed at.
- Not the network path broadly: a raw TCP connect (`/dev/tcp/...`) to the
  same host on port 5432 succeeded immediately; HTTPS to the same host and
  to `neon.tech` both worked.
- Not the compute: confirmed `max_cu: 2` (not step 19's old 0.25 bug) and
  `current_state: "idle"` (normal scale-to-zero, not stuck).
- Specific to this one machine's TLS/Postgres-protocol handshake over a
  connection that otherwise connects fine — never resolved further than
  that; it was still present at the end of this session.

Rather than block on it, correctness was checked a different way: deploy
to staging (`wrangler deploy` goes through Cloudflare's API, not a raw
Postgres connection from this machine, so it was never affected) and send
real, HMAC-signed Stripe webhook payloads straight at the deployed
`/webhooks/stripe` route with `curl`, reading the result back from Neon
through the MCP tool (also unaffected) instead of through vitest. That
caught a real bug `test/billing.test.ts`'s own "duplicate event" case
would also have caught, had it run: `checkout.session.completed`'s own
`UPDATE` cleared `pending_checkout_session_id` but never wrote
`stripe_customer_id`, so a *second* delivery of the exact same event (or
any later `customer.subscription.*` event for that customer) couldn't
find the company any more — the dedup table was never even reached.
Fixed by having that `UPDATE` persist `stripe_customer_id` too, then
re-verified live: apply, duplicate-deliver (now correctly "already
processed"), and a deliberately out-of-order `canceled` event after a
newer `active` one (correctly ignored, status stayed `active`) — all
three against the real deployed staging Worker and real Neon rows,
cleaned up afterward. `test/billing.test.ts` itself is still in the repo,
typechecks cleanly, and is the real automated version of these same
checks — it just couldn't be run to completion on this machine this
session. Re-run it (and the rest of `npm test`) once this machine's own
network is cooperative, or rely on CI's own environment, before trusting
this step as fully proven.

## Two real bugs found while testing the submission screenshots (prompt 7)

Both Claude and ChatGPT's connector kept failing to connect, over many
retries, in both clients. First read of `wrangler tail` seemed to show
every request succeeding ("Ok" on every line, no exceptions) — that
reading was wrong, and only a manual end-to-end OAuth replay (sign-up,
DCR register, PKCE authorize, consent, token exchange, then a raw
`initialize` call with `curl`) against the real deployed Worker, outside
either chat client, showed the actual HTTP status: 500.

- **`wrangler tail`'s "Ok"/"Error" label is the Worker's own execution
  outcome (did it throw uncaught), not the HTTP status it returned to the
  client.** A library can catch its own internal error and hand back a
  500 without the Worker itself ever throwing — exactly what happened
  here, so every tail session looked clean while the client was getting a
  real failure on every single call.
- **Root cause: `REQUEST_STATE_SECRET` was never set as a production
  secret** (`wrangler secret list` showed only `BETTER_AUTH_SECRET`,
  `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`). `buildServer()` calls
  `createConfirmationCodec(env.REQUEST_STATE_SECRET)` unconditionally at
  its very top, on every `/mcp` request — with the secret undefined, that
  threw on every call, before even `initialize` could complete. Staging
  was worse: both `BETTER_AUTH_SECRET` and `REQUEST_STATE_SECRET` were
  missing there. Neither gap was something this session introduced; the
  connector could never have worked for any client, ever, until now.
  Fixed with `wrangler secret put` for each missing secret, on both
  environments, values sourced from `.dev.vars`.
- The MCP SDK's `createMcpHandler` catches this kind of internal error
  itself and never rethrows or logs it — the only hook that surfaces it
  is its own `onerror` option, now wired up permanently in `src/index.ts`
  (`onerror: (error) => console.error("MCP handler error:", ...)`).
  Without it, a bug like this one is completely invisible: no console
  output, no stack trace, nothing in `wrangler tail` — just a generic
  `-32603 Internal server error` on the client's end. Worth keeping wired
  in any step built on `createMcpHandler`.
- Resetting `BETTER_AUTH_SECRET` back to `.dev.vars`'s value (to rule out
  a drifted secret) surfaced a second, self-contained issue: production's
  already-deployed secret had in fact differed from `.dev.vars`, so the
  existing JWKS signing key (encrypted under the old secret) could no
  longer be decrypted (`BetterAuthError: Failed to decrypt private key`).
  Fixed by clearing the `jwks` table in the D1 auth database — Better
  Auth generates a fresh key, correctly encrypted under the current
  secret, on the next request.
- **Separate bug, found by Claude itself while testing the upgrade flow**:
  `upgrade_plan` was not in `UNMETERED_TOOLS` — only `get_my_plan` was.
  So a company that reached its monthly limit also lost the ability to
  call the one tool that lifts that limit: `upgrade_plan` itself got
  refused by the same gate it exists to raise, with no way out except
  waiting for the monthly reset. Fixed by adding `"upgrade_plan"` to
  `UNMETERED_TOOLS` (`src/billing.ts`) — safe to exempt from metering
  because the tool already checks `identity.role !== "admin"` on its own,
  so this doesn't loosen who can call it, only when.
- `PLAN_LIMITS.starter`'s temporary value (3, lowered only so this
  screenshot's refusal could be triggered by hand instead of 300 real
  calls) is restored to the real 300 and redeployed to both environments
  after the screenshots were taken.

## Reflection

What I learned: how to turn a server into something actually sellable --
Stripe test-mode plans, a per-call usage gate that can't be raced by
concurrent calls, and why the plan check has to live behind a webhook
(a Neon row no chat message or widget can set directly) rather than
anything the model itself could influence.

What was hard, and how I got past it: both Claude and ChatGPT's
connectors kept failing to connect, over and over, and every `wrangler
tail` session looked clean ("Ok" on every line), which made it look like
a platform-side problem outside my control. I kept pushing to have the
whole server checked again from scratch instead of accepting that
explanation, and that was the right call -- a real bug was hiding the
whole time: `REQUEST_STATE_SECRET` had never actually been set as a
production secret, so every single `/mcp` request was failing with a 500
that `wrangler tail`'s own "Ok" label doesn't show. Insisting on a full
recheck, rather than retrying the same thing in the client UI, is what
actually found it.

What I'll learn next on my own: more about observability for a deployed
Worker -- specifically how to tell execution outcome apart from the HTTP
status actually sent to a client, so a bug like this one would surface
immediately next time instead of needing a manual end-to-end replay to
catch.
