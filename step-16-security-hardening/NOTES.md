Live `/mcp` URL: https://learn-mcp-step-16.aicodeshub.workers.dev/mcp

## What this step built

Seven prompts, each building on the last, all tracked in `SECURITY.md`:

1. **Threat model** — assets, attackers, entry points, 11 ranked risks (plus one found during the review itself: a committed database password).
2. **Tokens and scopes** — confirmed Better Auth's `requireMcpAuth` already checks signature/issuer/audience/expiry; added 6 OAuth scopes across all 29 tools with `requireScopes`, fail-closed when a token somehow carries no scope info at all.
3. **Elicitation confirmations** — a shared `src/confirm.ts` codec (HMAC-sealed, single-use, bound to company/user/tool/arguments) gates `clear_draft`, `cancel_report`, `remove_member`, `bulk_import_orders`, and `start_sales_report`'s multi-year range, through either a real form or a two-call fallback.
4. **Input validation, authority at run time, untrusted data** — bounded every previously-unbounded field; closed a gap where a removed member kept receiving their former company's webhook events; fenced the one real outsider-writable text in this schema (a member's own display name) as untrusted data wherever an admin's tool reads it back.
5. **Secrets, rate limits, audit log** — message-only error logging (never the raw error object), a documented rotation runbook, a 60/min read-tool limit, and a structured audit log line per tool call.
6. **Proving it** — closed two more gaps the review itself found (a missing cross-company test for `approve_report`/`get_import_status`, and three webhook-URL bypasses: userinfo, decimal-IP, IPv4-mapped IPv6), then wrote a final risk register in `SECURITY.md` covering every risk from the threat model.

## Bug found and fixed: the deployed server never had its own secrets

After step 6's deploy, every tool call — including `tools/list`, which touches nothing but the server's own in-memory registration — started failing with a generic `-32603 Internal server error`. `wrangler tail` showed the OAuth flow itself (authorize, consent, token) completing fine; only `/mcp` calls failed, and *every single one*, not intermittently.

The `(error) Postgres connection error: This socket has been closed.` lines in the log looked like the obvious suspect (and this exact message is documented elsewhere in this project as usually-benign noise from the pg driver), which sent the first round of debugging the wrong way. The real test was writing a small Node script that ran the *entire* OAuth dance by hand (dynamic client registration, sign-up, authorize, consent, token exchange) against the live deployed URL, then called `/mcp` directly and read the actual response body — something `wrangler tail` doesn't show. That response was a flat `500` for `tools/list` too, which doesn't touch Postgres, Hyperdrive, or anything outside the Worker's own request setup. That ruled Postgres out and pointed at `buildServer()` itself.

`buildServer()`'s very first line calls `createConfirmationCodec(env.REQUEST_STATE_SECRET)`, which throws if its key is missing or under 32 bytes. `.dev.vars` had a real value for `REQUEST_STATE_SECRET` — but `.dev.vars` is a **local-only** file; it's never read by the deployed Worker. The actual secret had to be pushed with `wrangler secret put`, and that step had never been done for this account's deployment: `wrangler secret list` on the live Worker returned `[]`. Every request's call to `buildServer()` was throwing on its first line, for every caller, which is exactly the "fails the same way every time, for everyone" signature that pointed away from a flaky Postgres connection and toward something wrong in server construction itself.

Fixed by running `wrangler secret put BETTER_AUTH_SECRET` and `wrangler secret put REQUEST_STATE_SECRET` with the same values already in `.dev.vars`, then clearing D1's `jwks` table (`DELETE FROM jwks;`) so Better Auth mints a fresh signing key under the now-real `BETTER_AUTH_SECRET` — the same JWKS-mismatch fix this project already hit once before, in step 15, for the same underlying reason (a secret changing after a key was created under the old one).

**Lesson for anyone copying this step**: `.dev.vars` and `wrangler secret put` are two different things, and only the second one reaches production. A step that passes every local test and even completes an OAuth handshake in production can still 500 on every tool call if a secret the Worker reads at construction time was never actually deployed.

## Testing summary

- `npx tsc`: clean.
- `npm test`: 192 tests across 21 files, all passing locally.
- Manual check in Claude: connect → sign up/sign in → consent screen lists all 6 scopes in plain English → tool calls succeed.

## TODO / known limits (see SECURITY.md's final risk register for the full list)

- DNS rebinding on webhook URLs — unsolved; Workers has no way to resolve a hostname itself to check where it actually points.
- Per-IP rate limiting on unauthenticated endpoints (`/sign-in`, OAuth token/register) — needs Cloudflare's rate-limiting binding, real infrastructure work.
- Invitation-flow abuse (no rate limit on `/accept-invitation` or on how many invitations one admin can send) — minor, not yet addressed.
- Background jobs share the one `app_connector` database role rather than each having its own narrower service identity.

## Reflection

**Maine kya seekha:** Security ek single fix nahi hai, ye ek review habit hai — server ke har tool ko, har background job ko check karna aur ye poochna "iska sabse bura result kya ho sakta hai, aur ye kaun trigger kar sakta hai." Sabse badi baat koi specific vulnerability nahi thi, balke ye thi ke threat model tabhi kaam ka hai jab aap usko baar baar **asal deployed server** ke against check karte rahein — sirf ye assume na karein ke code sahi lag raha hai to woh sahi hi chal raha hoga. Yahi gap neeche wale "server ke paas apne secrets hi nahi thay" bug ki wajah bana.

**Kya mushkil tha, aur kaise nikla:** OAuth khud successfully complete hone ke baad bhi har tool call `-32603 Internal server error` de raha tha — bohot confusing tha. Pehle lagta tha masla "Postgres connection error" wali repeated log hai, lekin wo asal mein benign noise nikli, unrelated. Jo cheez kaam aayi wo ye thi ke maine ek chhota sa script likha jo poora OAuth flow khud chalaye aur seedha `/mcp` ko call kare, taake sirf log line nahi balke asal response body dekh saku — usi se pata chala ke `tools/list` khud fail ho raha hai, jisne Postgres ko rule out kar diya aur seedha `buildServer()` ki taraf ishara kiya. Root cause mil jane ke baad simple tha: `.dev.vars` sirf local machine par kaam karti hai, aur maine is account ke deployment ke liye kabhi `wrangler secret put` chalaya hi nahi tha.

**Aage khud kya seekhunga:** Background jobs (import consumer, events consumer) ko apna khud ka, zyada narrow database role dena (abhi sab app ke ek hi `app_connector` role ko share karte hain), aur Cloudflare ka rate-limiting binding kaise kaam karta hai unauthenticated sign-in/OAuth endpoints ko protect karne ke liye — dono `SECURITY.md` mein open items ke tor par likhe hain, is step mein fix nahi kiye.
