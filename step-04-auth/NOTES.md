Live /mcp URL: https://learn-mcp-step-04-v2.samad-stockroom.workers.dev/mcp

(Renamed from `learn-mcp-step-04` to `learn-mcp-step-04-v2` after the
original Worker was deleted from the Cloudflare dashboard partway through
testing; `wrangler.jsonc`'s `name` and `BETTER_AUTH_URL` were updated to
match, and `BETTER_AUTH_SECRET` was regenerated for the new Worker.)

## Run

```bash
cd step-04-auth
npm install
npm run dev
```

## Test

```bash
npm run typecheck
npm test
```

## Deploy

```bash
npx wrangler secret put BETTER_AUTH_SECRET   # once, or when rotating
npm run deploy
```

## What's in here

- `src/auth.ts` — the Better Auth instance: D1 as the database, the
  `organization()` plugin (every sign-up gets a personal company, creator
  role `admin`), `jwt()` + `mcp()` (the OAuth provider) + `cimd()` (Client
  ID Metadata Documents). The user's company id is stamped onto every
  issued access token as a custom `orgId` claim; their *role* is
  deliberately **not** stamped on the token — `index.ts` looks it up fresh
  from the `member` table on every request, so a removal or demotion takes
  effect on the user's very next call, not just their next sign-in.
- `src/auth.cli.ts` — a config used only by Better Auth's CLI
  (`npx auth generate` / `migrate`), pointed at a throwaway local SQLite
  file instead of the real D1 binding, which only exists inside a Worker
  request. Shares the same plugin config as `auth.ts` via
  `buildAuthOptions()`, so the generated schema always matches what the
  deployed server actually runs.
- `src/cimd-fetch.ts` — the fetch transport cimd() uses to retrieve a
  client's metadata document. Refuses redirects (301/302/303/307/308),
  lets 304 Not Modified through. Does **not** yet pin the resolved IP or
  reject RFC 6890 special-use addresses the way Better Auth's own docs
  describe as the full guarantee — flagged for the step 8/16 security
  review.
- `src/pages.ts` — plain HTML + vanilla JS sign-in and consent pages (no
  React yet; that starts at step 9). Both pages forward the page's own
  query string back as `oauth_query`, the same thing Better Auth's own
  client plugin does, just without pulling in the full auth-client bundle.
- `src/index.ts` — the step 3 notes tools, now:
  - `/mcp` is wrapped in `requireMcpAuth()`: no token → 401 with
    `WWW-Authenticate`; valid token but no `orgId` claim, or the user is no
    longer a member of that company → 403.
  - Every KV key is `org:<orgId>:user:<userId>:note:<id>`, so one user's
    notes are invisible to another even though they're all in the same KV
    namespace.
  - New `list_company_members` tool, admin-only (checked against
    `identity.role`, looked up fresh from D1 on every call).
- `migrations/0001_create_auth_schema.sql` — Better Auth's generated
  schema (user, session, account, organization, member, jwks, oauth*
  tables), applied with `wrangler d1 migrations apply --local`/`--remote`.

## Bugs hit while building this, and how they were found

- **`ZodLazy is not a constructor` at Worker startup.** Better Auth's
  dependency tree pulls in both the `zod` and `zod/v4` subpaths; esbuild
  bundled two separate Zod module instances, and an internal `z.lazy()`
  call built with one copy failed an `instanceof` check against the other.
  Fixed with `"alias": { "zod/v4": "zod" }` in `wrangler.jsonc` — exactly
  the gotcha this step's README calls out in advance.
- **`.well-known/*` discovery requests returned 404.** The first version of
  `index.ts` only forwarded `/api/auth/*` to Better Auth's handler, but
  `mcp()`/`cimd()` serve `.well-known/oauth-protected-resource`,
  `.well-known/oauth-authorization-server` and the `/oauth2/*` endpoints
  at the bare root, not under `/api/auth`. Fixed by making Better Auth's
  handler the catch-all for anything that isn't `/sign-in`, `/consent` or
  `/mcp`, and confirmed with `curl` against both paths before and after.
- **Sign-in/consent pages redirected to the wrong path.** `pages.ts`
  redirected to `/oauth2/authorize` and posted to `/oauth2/consent`,
  missing the `/api/auth` prefix Better Auth actually serves them under.
  The browser landed on a 404, losing the OAuth query string, which showed
  up later as a confusing `client_id is required` error. Found by watching
  `wrangler tail` during a real sign-in attempt and comparing the request
  path against the route registered in `index.ts`.
- **Error pages showed "Something went wrong." for every failure.**
  `pages.ts` only read `body.message`, but Better Auth's error responses
  are shaped `{ error, error_description }`. Fixed to fall back through
  `message`, then `error_description`, then `error`.
- **`Worker exceeded CPU time limit` on every sign-up/sign-in.** Better
  Auth's default password hash (scrypt) is deliberately slow, which blew
  the Workers per-request CPU budget. Replaced with PBKDF2-SHA256 via Web
  Crypto (`src/password.ts`) — native code in the isolate, not interpreted
  JS, so a six-figure iteration count still finishes in low single-digit
  milliseconds.
- **Reaching `/sign-in` directly (bookmark, browser history, a typed URL)
  produced a cryptic `client_id is required` error.** A real OAuth
  redirect from Claude/ChatGPT always carries `client_id` (and the rest of
  the signed `oauth_query`) in the query string; a bare `/sign-in` has
  none, so the client-side redirect to `/api/auth/oauth2/authorize` after
  signing up or in went out with no query at all. Fixed by having
  `renderSignInPage` check for `client_id` and show a plain explanation —
  "start sign-in from Claude or ChatGPT's Connect button" — instead of a
  broken form, when it's missing.
- **Multiple sign-up/sign-in requests from one click.** The form's `click`
  listener had no re-entrancy guard, so a fast double-click (or
  frustration-driven repeat clicking after a slow response) fired the same
  request two or three times, visible in `wrangler tail` as several
  identical `POST /api/auth/sign-up/email` calls a few hundred
  milliseconds apart. Fixed with a `submitting` flag that ignores clicks
  until the current request settles.

- **`BetterAuthError: Failed to decrypt private key` after renaming the
  Worker.** The `jwt()` plugin stores its signing key in D1, encrypted
  with `BETTER_AUTH_SECRET`. Renaming the Worker (after the original was
  deleted from the dashboard) created a fresh `BETTER_AUTH_SECRET`, but
  the same D1 database still held the *old* key encrypted under the *old*
  secret — so every `/token` call failed trying to decrypt it with the
  new one. Fixed by clearing the stale row (`DELETE FROM jwks;` via
  `wrangler d1 execute --remote`) so Better Auth generated a new key pair
  under the new secret on the next request.

## Cross-client testing

Both target clients were tested against the deployed Worker and both work:

- **Claude.ai**: connected, created and listed notes, and an admin-only
  `list_company_members` call, all through a real browser OAuth sign-in.
- **ChatGPT**: connected (via its own CIMD client document, which uses
  `private_key_jwt` + `jwks_uri` rather than Claude's `none`), created a
  note and listed notes — both showing up correctly for the same signed-in
  account used from Claude moments earlier, confirming the two clients
  share one identity rather than silently creating separate ones.

ChatGPT's first few connection attempts returned `503`/`Worker exceeded
CPU time limit` — its client document's extra `private_key_jwt`/JWKS
validation pushes the already CPU-heavy OAuth + CIMD path close to the
Workers free plan's CPU ceiling (confirmed `limits.cpu_ms` cannot be
raised on the free plan: `wrangler deploy` rejects it outright). Retrying
after the Worker's isolate had already warmed up on recent requests let
it complete within budget. A production deployment serving ChatGPT
clients regularly would want the Workers Paid plan for a reliable CPU
ceiling instead of relying on a warm isolate.

## How end-to-end OAuth + tenant isolation were verified

Besides the five Vitest cases in `test/stateless.test.ts` (which call
`buildServer()` directly, bypassing HTTP), the full OAuth dance was driven
by hand with `curl` against the deployed Worker: registered a test client
via Dynamic Client Registration, generated a PKCE pair, signed up a brand
new user, drove that user through `/authorize` → `/consent` → `/token`,
and called `/mcp`'s `list_notes` with the resulting access token. It
correctly came back empty — proving a second user's token can't see an
existing user's notes — without needing a second browser profile.

## What couldn't be tested locally

Client ID Metadata Document URLs must be `https://` — Better Auth's own
`isCimdClientIdUrlCandidate()` rejects loopback outright, even with a real
JSON document served there. So the sign-in/consent page flow (and the
full OAuth dance) could only be verified end to end once deployed, against
Claude and ChatGPT's own https client metadata documents — confirmed by
hand, this step's `/mcp`, `.well-known/oauth-protected-resource/mcp` and
401 behavior locally, then re-verified against the deployed URL before
testing real sign-in.

## Security review (step prompt 8)

- **Token validation**: `requireMcpAuth()` rejects any request to `/mcp`
  without a valid bearer token, and checks the token's audience against
  `resource` (this server's own `/mcp` URL), so a token minted for a
  different resource is refused. The `orgId` claim is stamped at token
  issuance, but the *role* never is — `index.ts` re-reads it from the
  `member` table on every call, so a removal or demotion takes effect
  immediately rather than only at the token's next refresh.
- **Redirect URIs**: validated by Better Auth itself, not our code — it
  rejects non-`https` redirect URIs on non-loopback hosts (confirmed by
  hand: `http://localhost:9999/callback` was rejected until the client
  was registered with `application_type: "native"`, which is exactly the
  RFC 8252 behaviour for native/loopback clients).
- **Secret handling**: `BETTER_AUTH_SECRET` only ever exists as a
  `wrangler secret put` value and a git-ignored `.dev.vars` entry, never
  in committed code. One real incident during this step: renaming the
  Worker created a *new* `BETTER_AUTH_SECRET`, but the same D1 database
  still held a JWT signing key encrypted under the *old* one, so every
  token exchange failed with `Failed to decrypt private key` until the
  stale `jwks` row was cleared.
- **CORS**: no custom CORS code was added; Better Auth's own
  origin-check middleware (confirmed in `node_modules/better-auth/dist/auth/trusted-origins.mjs`)
  already rejects state-changing requests with a missing or mismatched
  `Origin` header, which is what produced the `MISSING_OR_NULL_ORIGIN`
  error during manual `curl` testing until an `Origin` header matching
  `BETTER_AUTH_URL` was added.
- **CIMD redirect-refusal fetcher** (`src/cimd-fetch.ts`): added
  `test/cimd-fetch.test.ts`, covering all five redirect statuses the
  prompt names (301, 302, 303, 307, 308 — all rejected), 304 Not Modified
  (passed through unchanged, since `cimd()` revalidates with
  `If-None-Match` and expects 304 to mean "use the cache"), a plain 200,
  and that `redirect: "manual"` is always passed to the underlying
  `fetch()` regardless of what the caller requested. All 5 new cases plus
  3 supporting ones pass.
- **SSRF on the CIMD fetch** (the one real finding): the fetcher's own
  comment overstated what was missing. Reading `@better-auth/cimd`'s
  source showed `validateClientIdUrl` already calls
  `isPublicRoutableHost()` (from `@better-auth/core`) *before* our fetcher
  ever runs, rejecting RFC 6890 loopback/private/link-local addresses and
  known cloud-metadata hostnames by hostname literal. Fixed the outdated
  comment to say so, rather than leave a gap that doesn't exist. The one
  gap that genuinely remains — DNS rebinding, where a hostname resolves
  to a public IP when checked and a private one when fetched — has no fix
  available through the Workers `fetch()` API (no way to pin or re-verify
  the resolved address), so it's left as a documented, inherent
  limitation rather than something half-fixed in this file.

## Reflection

- What I learned: an OAuth-protected MCP server has three different
  parties trusting different things — Claude/ChatGPT trust discovery
  metadata to find the auth server, the auth server trusts a signed
  `oauth_query` round-trip to resume an interrupted sign-in, and our own
  tools trust neither the client nor the token for a role, only a fresh
  database lookup.
- What was hard and how I got past it: the exact wiring between Better
  Auth's `loginPage`/`consentPage` options and what those pages are
  supposed to post back wasn't fully documented in one place. Installing
  `better-auth` and its companion packages locally and reading their
  shipped `.d.mts` files and compiled `.mjs` source directly (not just the
  public docs) settled the `customAccessTokenClaims` shape, the `member`
  table's real column names, and the `oauth_query` round-trip.
- What I will learn next on my own: how Durable Objects (step 11) give
  per-user state that's strongly consistent, compared to the
  read-then-write KV pattern this step still uses for notes.
