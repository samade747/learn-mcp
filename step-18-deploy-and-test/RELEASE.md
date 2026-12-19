# Release checklist

## Before every release

1. `git status` is clean, branch is up to date with `origin/main`.
2. CI's `test` job is green on the commit you're releasing (typecheck,
   `npm test`, `npm run check-architecture`).
3. Update the changelog below with what's in this release.
4. Confirm `eval-staging` (the automated eval job) passed against the
   staging deployment that `deploy-staging` just produced. If you have no
   Anthropic API credits, run `TEST-PLAN.md`'s manual pass against staging
   instead and record it in `NOTES.md` (Quratulain Zero-Cost AI Workflow).

## The release itself

5. The `deploy-production` job pauses on the `production` GitHub
   Environment's required-reviewer gate — approve it from the Actions tab
   only after step 4 above is actually done, not on reflex.
6. After it deploys, note the **Version ID** Wrangler prints (also visible
   in the Cloudflare dashboard → Workers & Pages → `learn-mcp-step-18` →
   Deployments) in the changelog below.

## Watch for 10–15 minutes after every release

7. Workers Logs (dashboard → Logs, or `wrangler tail`) for a burst of new
   errors right after the deploy.
8. Workers metrics (dashboard → Metrics) for a spike in error rate, CPU
   time or request latency compared to just before the release.
9. Trigger one real tool call yourself (claude.ai or ChatGPT) and confirm
   its audit log line shows `"result":"ok"`.

## Rollback

If anything above looks wrong:

10. Cloudflare dashboard → Workers & Pages → `learn-mcp-step-18` →
    **Deployments** → find the previous, known-good **Version ID** →
    **Rollback to this version**. This takes effect immediately, with no
    rebuild or redeploy needed — Cloudflare just repoints traffic at the
    version that's already stored.
11. Record the rollback in the changelog below: which version you rolled
    back from, which you rolled back to, and why.
12. Fix the underlying issue, test it again from scratch (steps 1–9 above),
    and only then re-release — a rollback is not itself a fix.

## Changelog

| Date | Version ID | What changed | Rollback? |
| --- | --- | --- | --- |
| 2026-12-19 | `73cbde9d-22f6-4d2a-ba85-e047ac90cb02` | Initial step-18 production deploy | |
| 2026-12-19 | `73cbde9d-22f6-4d2a-ba85-e047ac90cb02` | Practice rollback (this checklist's own step 10) — rolled back from `73ac1079` to the initial deploy to confirm `wrangler rollback` actually repoints traffic with no rebuild | Yes — practice only |
| 2026-12-19 | `73ac1079-4fe8-4407-aa33-d88f6a806795` | Rolled forward again to restore the current, correct version after the practice rollback above | Yes — practice only |
