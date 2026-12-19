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

## Practice rollback

Done against production: rolled back from the live version to the initial
deploy with `wrangler rollback`, confirmed the previous version was back up
with no rebuild, then rolled forward again to restore the current version.
See `RELEASE.md`'s changelog for the exact version ids and timestamps.
