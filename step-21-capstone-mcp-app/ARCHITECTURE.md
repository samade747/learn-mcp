# Architecture

When coding agents write most of a server's code, nobody reads every line —
so the shape of the server is the control instead (book lesson 15.10).
`scripts/check-architecture.sh` enforces the rules below that a plain-text
search can check, on every push (`.github/workflows/`).

Never change a rule here and the code it governs in the same commit: a rule
change is reviewed on its own, separately from whatever code it allows or
forbids afterward.

## Rule 1 — only `db.ts`'s `withDb` constructs a database connection

`new Client(` appears exactly once in `src/`, inside `withDb`
(`src/db.ts`). Every other module that needs a transaction —
`stock-imports.ts`'s per-row batches, every test file's own setup — gets
its client from `withDb`, `forTenant` or `withTenantConnection`, never by
constructing its own.

This isn't "only one module may open a transaction or call `set_config`" —
`stock-imports.ts`'s queue consumer legitimately opens several short
transactions of its own (one per CSV row, so one bad row's rollback
doesn't undo the rows around it — see its own doc comment), on a client
`withDb` handed it. The actual invariant: nothing outside `db.ts` ever
holds a raw connection string or decides how a `pg.Client` is constructed.

**Checked by:** `scripts/check-architecture.sh` greps every file in `src/`
other than `db.ts` for `new Client(`.

## Rule 2 — KV keys and Durable Object names are built only by `tenant.ts`'s helpers

Every KV key and Durable Object name starts with the company
(`org:<orgId>:...`, AGENTS.md's multi-tenancy section), built by calling
`tenantKey()` or `tenantObjectName()` (`src/tenant.ts`) — never by
hand-concatenating `orgId`/`userId` into a string elsewhere.

**Checked by:** `scripts/check-architecture.sh` greps for a hand-built
`org:` template literal or string concatenation outside `tenant.ts` — a
weak proxy (it can't prove a file that imports the helper always uses it),
so the check's own comment says so.

## Rule 3 — each secret has exactly one reader

- `env.BETTER_AUTH_SECRET` is read only in `src/auth.ts`, passed straight
  into Better Auth's own config.
- `env.REQUEST_STATE_SECRET` is read only once, in `src/index.ts`'s
  `buildServer()`, to construct `confirmationCodec`
  (`createConfirmationCodec`, `src/confirm.ts`). From that point on, only
  the constructed codec object is passed around — the raw secret string
  never appears in a second place.

Neither secret crosses into a tool handler, a widget, or a log line.

**Checked by:** `scripts/check-architecture.sh` greps for `env.BETTER_AUTH_SECRET`
outside `src/auth.ts` and `env.REQUEST_STATE_SECRET` outside `src/index.ts`.

## Rule 4 — tools never import the database driver directly

`src/index.ts` (every tool's handler lives here) never writes
`from "pg"`. Every query goes through `db.ts`'s helpers via the inventory,
settings, billing and stock-imports modules — `index.ts` calls those
modules, never `pg` itself.

**Checked by:** `scripts/check-architecture.sh` greps `src/index.ts` for
`from "pg"`.

## Rule 5 — no tool input schema carries a company or user id

AGENTS.md: "no tool, resource or prompt ever takes a company or user ID as
input." The company and user always come from the verified access token
(`resolveTenant`, `src/tenant.ts`), never from an argument a caller
supplies.

**Checked by:** `scripts/check-architecture.sh` runs
`test/tenant.test.ts`'s "no tool accepts a company or user id as input"
test, which lists every registered tool's input schema and asserts none of
them declare `orgId`, `org_id`, `userId`, `user_id`, `companyId` or
`company_id`.

## Rule 6 — widgets are presentational only

Nothing in `widgets/` imports the database driver, reads `src/`, or
touches `env`. A widget only ever reads the `structuredContent` its bound
tool returned (`useWidgetResult`, `widgets/shared/`) and calls back into
the server through `app.callServerTool` — it never reaches Neon, D1, KV or
a secret directly.

**Checked by:** `scripts/check-architecture.sh` greps `widgets/` for
`from "pg"`, an import from `../src/`, or `env.<NAME>`.

## What this capstone left out of the carried-over architecture

Step 20's own `ARCHITECTURE.md` had a seventh concern this one doesn't:
a tenant router (`getTierAndBinding`, a `tenants` table) choosing between
a shared and a dedicated Hyperdrive binding per company. This capstone
left the enterprise tier out entirely (NOTES.md: no current customer
needs isolation beyond shared-tier row-level security), so
`src/tenant.ts`'s `TenantContext.databaseBinding` is now a literal
`"HYPERDRIVE"`, not a value looked up per request. If an enterprise
customer is ever onboarded, that lookup (and a second Hyperdrive binding)
comes back — until then, there is no router to keep correct, and no rule
needed for one.
