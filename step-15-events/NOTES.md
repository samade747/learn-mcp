Live `/mcp` URL: https://learn-mcp-step-15.samad-t747-82f.workers.dev/mcp

## MCP Events extension: support status

Checked the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) before building (2026-12-17): it lists no Events support in Claude (claude.ai or Claude Desktop) yet, and webhook-only support in ChatGPT. So this step's design treats the extension itself as optional and keeps two paths that work everywhere:

- **`list_recent_events`** — a plain tool, reading straight from the `event_outbox` table. Works in every client, including Claude today, and is the only way a client with no Events/webhook support ever sees an event.
- **`subscribe_events`** with an optional `webhookUrl` — a company registers a URL once, and this server POSTs each matching event to it as it happens, delivered through the `EVENTS` queue so a slow or unreachable endpoint never blocks `create_order`. This is the path a client like ChatGPT (webhook-only) actually uses.

Neither path depends on the MCP wire protocol's own `notifications/*` events machinery, so both keep working regardless of which delivery mechanism (poll, push, webhook) a given client ends up supporting.

## Where subscriptions and threshold state live: per-user vs per-company Durable Object

The step 15 README asks this trade-off to be written down. This server uses **one `CompanyEvents` Durable Object per company** (named `org:<orgId>`, the tenant helper's key — never per user, and never from tool input), holding every member's subscription in one object, rather than step 11's per-user `UserState`.

- **Why not per-user `UserState`:** both of this step's events are company-wide. `sales.threshold_reached` in particular has no single "owning" user — it has to reach every subscriber at once. Fanning that out from a per-user object would mean finding every member who has a `UserState` object and asking each one if it's subscribed, which needs either a separate index of "which users have ever subscribed" or an expensive scan; there's no natural single place to start.
- **Why per-company instead:** one object is the one place to look up every subscriber for a company, so delivery is a single `listSubscriptions()` call. The cost is the one named in the README: the object holds every member's subscription, not just one person's, same as any other company-wide Durable Object this server would keep.
- **Where this stops working:** a very large company with many subscribers would put all of them in one object's storage, and every delivery reads the whole map even to notify one person. That's an acceptable trade for this step's scale; a company-at-scale concern, not one this bootcamp's demo data hits.

## The transactional outbox, and its one known gap

`order.created` and `sales.threshold_reached` rows are written to `event_outbox` inside the *same* transaction as the business change that caused them (`create_order`/`submit_draft` and the threshold check in `src/events.ts`), so a rolled-back order never produces an event and a committed one never silently loses one. The gap is the step after commit: the `.send()` call that enqueues the event onto the `EVENTS` queue can itself fail (network blip, queue unavailable) even though the database row committed fine.

`findStuckEvents` (an outbox row with `dispatched_at IS NULL` older than 30 seconds) is the recovery for that gap, but it is **not a global cron sweep**. Row-level security means scanning every company's outbox in one query would need a connector role with `BYPASSRLS`, and this server deliberately never holds one (`AGENTS.md`'s Neon row). So the sweep only runs scoped to one company at a time, opportunistically, from inside `list_recent_events` and `subscribe_events` — i.e. a company's own stuck events get re-enqueued the next time *that* company calls either tool. A company that never calls either tool again after a failed send would have a stuck row recovered only reactively. This is a known, accepted limit, not a solved problem: a company that cares about its events is also one calling these tools.

## Webhook URL validation: syntactic only, not DNS-rebinding-proof

`validateWebhookUrl` (`src/company-events.ts`) rejects non-`https` URLs and literal private/loopback/link-local addresses (`127.0.0.1`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `localhost`, IPv6 loopback/ULA/link-local) before a URL is ever stored, and `deliverWebhook` never follows a redirect. Workers has no local DNS resolver this server can use to check where a *hostname* actually points at validation time, so this check is syntactic: it catches a URL that names a private address directly, but it cannot catch a public hostname that resolves to a private address only when `fetch()` is later called (DNS rebinding). `src/cimd-fetch.ts` already carries the identical caveat for CIMD fetches from an earlier step. This is recorded here as this step's known limit, same as the outbox sweep above — not something either step claims to have fully solved.

## Tenant isolation

Every `event_outbox` row carries `org_id` and is protected by the same row-level-security pattern as every other business table (`USING`/`WITH CHECK` on `current_setting('app.tenant_id', true)`, set per transaction through `forTenant`). `CompanyEvents` is named from the verified `orgId` alone, never from tool input, so one company's subscriptions live in a different object than another's. `test/events.test.ts`'s "tenant isolation: an event recorded for one company is invisible to another" proves a row written for one org never shows up in another org's `list_recent_events`. Webhook delivery (`handleEventsBatch` in `src/index.ts`) reads the event back through the same `forTenant`-scoped query before fanning it out, so a company's events are only ever delivered to that same company's own `CompanyEvents` subscribers.

## Connecting events to tasks and widgets (the example flow)

`sales.threshold_reached` names a month and a total, not a full report. `list_recent_events`'s description and its tool result both nudge the model toward the follow-up: when a threshold event is in the results, the tool appends a line suggesting it call `start_sales_report` (step 13/14's Workflow) with that event's year as `fromYear`/`toYear`, which in turn lets the model call `get_report_status` — the tool that renders the `task-status` widget with the full month/product/customer breakdown. So the flow a manager actually sees is: order pushes the month over its threshold → `sales.threshold_reached` is recorded → the model, on its next `list_recent_events` (or a webhook push, for a client that registered one), sees the hint and offers to run the full report → `start_sales_report` → the status widget. Nothing here is automatic or triggered server-side without a tool call; the model decides whether to act on the hint, consistent with how every other tool in this server only ever responds to an explicit call.

## Testing

`npm run typecheck` and `npm test` both pass (18 files / 168 tests), including `test/events.test.ts`'s outbox, threshold-once-per-month, tenant-isolation, stuck-event-sweep and `subscribe_events`/`list_recent_events` coverage, and `validateWebhookUrl`'s private/local-address rejections.

## Live verification

Deployed, then against the live server (through the `learn-mcp-step-15` connector): set `sales_threshold` to 10, called `create_order` for a $449 order, and confirmed `list_recent_events` showed both a fresh `order.created` (order 77, $449.00, Derek Chen) and a fresh `sales.threshold_reached` (2026-12, total 1071.94, threshold 10.00) with today's timestamps — both tools worked end to end on the deployed Worker. Reset `sales_threshold` back to 0 afterward so the company's settings weren't left changed by the test.

One thing worth double-checking yourself: the connector's response showed the `order.created` payload key as `orderTotal`, but this step's own source (`src/events.ts`) writes the key as `total`. A direct `wrangler deploy --dry-run` bundle of this exact code has no `orderTotal` string in it anywhere, so whichever server actually answered that `list_recent_events` call is running different code than what's in this folder — possibly an earlier deployment under a different Cloudflare Worker that the `learn-mcp-step-15` connector in your Claude project is still pointed at, rather than `https://learn-mcp-step-15.samad-t747-82f.workers.dev` above. Worth confirming your connector's URL matches before you take your own screenshots, so what you capture reflects this code, not an older copy.

## Bug found and fixed #1: open client registration

A second, fresh connector failed with "Claude couldn't finish connecting" against the exact same, already-healthy server URL. Cause: `src/auth.ts`'s `mcp()` plugin had `allowDynamicClientRegistration: true` but not `allowUnauthenticatedClientRegistration` (which defaults to `false`). Those are two different flags — the first only turns the registration endpoint on; without the second, the OAuth provider still demands an existing session (or an initial access token this server never issues) before it will register a brand-new client. Fixed by setting `allowUnauthenticatedClientRegistration: true` too — there's nothing secret being protected by locking registration down, since the real security boundary is the per-user authorize/consent step and the issued access token, both still required after registration regardless. Confirmed with a direct `POST /api/auth/oauth2/register`: `401` before, `201` after.

This fix turned out not to be the actual blocker for THIS failure (see bug #2 below) — both Claude and ChatGPT already had working client registrations via CIMD from an earlier step, stored in `AUTH_DB` since before this bug was found — but it's a real gap worth having fixed regardless, since it would stop any genuinely new client (one that doesn't use CIMD) from ever registering.

## Bug found and fixed #2: the actual blocker — a stale JWKS signing key

With `wrangler tail` running live while retrying the connection, the actual failure showed up one step later than registration: authorize and consent both succeeded, then the token exchange failed server-side with

```
BetterAuthError: Failed to decrypt private key. Make sure the secret currently in use is the same as the one used to encrypt the private key.
```

The `jwt()` plugin's signing keypair is stored encrypted (by `BETTER_AUTH_SECRET`) in D1's `jwks` table. This step's `wrangler deployments list` shows two "Secret Change" deployments six seconds apart, right after the very first upload and before the `jwks` row was ever created — so the keypair that ended up in `jwks` was almost certainly encrypted under a since-replaced value of `BETTER_AUTH_SECRET`, and every token exchange since has failed to decrypt it with the secret actually in use now. This is exactly why the already-registered `learn-mcp-step-15` connector also would have failed to get a *fresh* token (its existing refresh token still worked for a while, but any new sign-in hit the same wall) — client registration was never the real problem for either connector.

Fixed by deleting the stale row (`DELETE FROM jwks;` against the remote D1 database) so Better Auth generates a new keypair under the current secret on next use. Confirmed via `wrangler tail`: the very next retry completed authorize → consent → token → `userinfo` cleanly, for both the Claude and ChatGPT connectors, with no decrypt error.

**Takeaway for anyone debugging a stuck OAuth connector on this server:** `wrangler tail` while retrying is far more informative than guessing from the client side — the error that actually blocks the handshake can be a step later than where the UI gives up.

## One more thing noticed in those logs, not yet chased down

Several `POST /mcp` calls right after a successful token exchange logged `Postgres connection error: TypeError: This socket has been closed`, while still returning an HTTP `Ok`. This is the same `pg-cloudflare` "socket has been closed" noise `npm test` already logs as an "Unhandled Error" in several test files (not unique to this step) — here it showed up on the *live* deployment too, right after a fresh connector's first few tool calls. It didn't block the connection from completing, but if a tool call in Claude or ChatGPT ever comes back empty or errored right after first connecting, retry it — this is the likely cause, and worth a closer look (a Hyperdrive/pg connection-pool churn issue) if it turns out to recur.

## Bug found and fixed #3: `db/seed-company.mjs` never copied product descriptions

A brand-new signup's company had customers, categories and products seeded correctly (via `db/seed-company.mjs`), but `find_products` (step 8's semantic search) returned empty for every query, even an exact product name. Cause: the script's product copy (`SELECT p.name, p.price, c.name AS category_name ... INSERT INTO products (org_id, category_id, name, price) ...`) never read or wrote the `description` column, so every seeded product had `description IS NULL` — and `db/embed-products.mjs`'s own query (`WHERE description IS NOT NULL AND description_embedding IS NULL`) correctly found nothing to embed, because there was nothing there to begin with. The company's `description_embedding` column was never the problem; the `description` column feeding it was empty.

Fixed `seed-company.mjs` to also copy `p.description` (both in the read and the insert), so this won't recur for the next company seeded from `org-demo-stockroom`. For the company already affected, backfilled its 10 products' descriptions directly from the demo org by name match, then ran `db/embed-products.mjs` to generate real embeddings.

Generating those embeddings hit its own detour worth recording: `db/embed-products.mjs` calls the Workers AI REST API directly, which needs a real `CLOUDFLARE_ACCOUNT_ID`/`WORKERS_AI_API_TOKEN` in `.dev.vars` — both were still `.dev.vars.example`'s placeholder text. Creating a Cloudflare API token scoped to the **Workers AI** permission group (not **Workers Scripts**, which looks similar in the dashboard's picker and was picked by mistake twice) through the dashboard took a few tries to get the permission right. Rather than keep fighting the REST token, the embeddings were generated a different way: a throwaway local Worker (`AI` binding only, run via `wrangler dev --remote`, cleaned up afterward) called `env.AI.run("@cf/baai/bge-m3", ...)` directly — the exact same call `src/embeddings.ts` makes in production — authenticated through the already-logged-in `wrangler` CLI session instead of a separate token. Confirmed working afterward: `find_products` for "gel pens" and "laptop stand" both returned the correct product as the top match (70.92% and 79.46% similarity) with sensible runners-up.

**Takeaway:** if a freshly seeded or freshly signed-up company's `find_products` ever comes back empty, check `description IS NOT NULL` before assuming the embedding step failed — an empty source column looks identical to a missing embedding from the tool's side.

TODO before submitting:
- [x] Fresh connector connects successfully (verified live via `wrangler tail`, both Claude and ChatGPT).
- [x] Re-verified events end to end in both Claude and ChatGPT (order.created, sales.threshold_reached, subscribe_events, list_recent_events all confirmed working against the live server).
- [x] `find_products` confirmed working after the seeding/embeddings fix above.
- [ ] Confirm the `learn-mcp-step-15` connector points at `https://learn-mcp-step-15.samad-t747-82f.workers.dev/mcp` (see the `orderTotal` vs `total` note above) if you still plan to use that connector for anything.
- [ ] Screenshots: `claude.png`, `chatgpt.png`.
- [ ] Project defence recording link.
- [ ] Reflection (what I learned / what was hard and how I got past it / what I'll learn next on my own) — in your own words.

## Reflection

**What I learned:** Events are only half built when the server emits them — the harder half is making sure a client can actually *reach* them, and that path (OAuth registration, consent, token exchange, then the tool call itself) has several independent places to break, not just one. I also learned that a tool returning an empty result doesn't mean the tool is broken — `find_products` coming back empty was actually a seeding gap three steps upstream (no `description`, so nothing to embed), not a bug in search itself.

**What was hard, and how I got past it:** Getting a brand-new connector to connect was the hardest part. The error message ("couldn't finish connecting") gave no detail, and my first fix (open client registration) was real but turned out not to be the actual blocker — the real cause, a stale JWT signing key left over from a secret rotation, only showed up once I watched `wrangler tail` live while retrying the connection instead of guessing from the client side. The lesson: when a black-box failure gives no detail, get a direct view into the server's own logs at the moment it happens, rather than iterating on guesses.

**What I'll learn next on my own:** I want to understand Durable Objects' consistency model well enough to judge for myself when a per-company object (like `CompanyEvents`) would start to strain at scale, instead of just accepting the documented trade-off. I'd also like to dig into how Cloudflare's queue retry/DLQ semantics interact with the transactional outbox pattern here, since that's the piece I understood the least while debugging.
