# Architecture

When coding agents write most of a server's code, nobody reads every line —
so the shape of the server is the control instead (book lesson 15.10).
These rules were proposed from what the code already does, and decided one
at a time with a maintainer; `scripts/check-architecture.sh` enforces the
ones a plain-text search can check, on every push (see `.github/workflows/`).

Never change a rule here and the code it governs in the same commit: a rule
change is reviewed on its own, separately from whatever code it allows or
forbids afterward.

## Rule 1 — only `db.ts`'s `withDb` constructs a database connection

`new Client(` appears exactly once in `src/`, inside `withDb`
(`src/db.ts`). Every other module that needs a transaction — `tenant.ts`'s
`getTierAndBinding`, `imports.ts`'s per-row batches — gets its client from
`withDb`, `forTenant` or `withTenantConnection`, never by constructing its
own.

This is **not** "only one module may open a transaction or call
`set_config`" — that version doesn't hold for this codebase.
`imports.ts`'s queue consumer legitimately opens several short
transactions of its own (one per CSV row, so one bad row's rollback
doesn't undo the rows around it — see its own doc comment), and
`tenant.ts`'s `getTierAndBinding` opens one to read the `tenants` table.
Both do it on a client `withDb` handed them, which is the actual
invariant worth protecting: nothing outside `db.ts` ever holds a raw
connection string or decides how a `pg.Client` is constructed.

**Checked by:** `scripts/check-architecture.sh` greps every file in `src/`
other than `db.ts` for `new Client(`.

## Rule 2 — KV keys and Durable Object names are built only by `tenant.ts`'s helpers

Every KV key and Durable Object name starts with the company
(`org:<orgId>:...`, AGENTS.md's multi-tenancy section), built by calling
`tenantKey()` or `tenantObjectName()` (`src/tenant.ts`) — never by
hand-concatenating `orgId`/`userId` into a string elsewhere. Any module
may *call* these helpers (`index.ts` and `company-events.ts` both do), but
none may reimplement what they do.

**Checked by:** `scripts/check-architecture.sh` greps for a hand-built
`org:` template literal or string concatenation outside `tenant.ts` —
a weak proxy (it can't prove a file that imports `tenantKey` always uses
it), so the comment at the top of the check says so.

## Rule 3 — each secret has exactly one reader

- `env.BETTER_AUTH_SECRET` is read only in `src/auth.ts`, passed straight
  into Better Auth's own config.
- `env.REQUEST_STATE_SECRET` is read only once, in `src/index.ts`'s
  `buildServer()`, to construct `confirmationCodec`
  (`createConfirmationCodec`, `src/confirm.ts`). From that point on, only
  the constructed codec object is passed around — the raw secret string
  never appears in a second place.

Neither secret crosses into a tool handler, a widget, or a log line. This
is deliberately a narrower rule than "env is only read in two files" —
other `env` fields (`env.AI`, `env.HYPERDRIVE`, `env.AUTH_DB`, ...) are
bindings, not secrets, and are used wherever the matching capability is
needed.

**Checked by:** `scripts/check-architecture.sh` greps for
`env.BETTER_AUTH_SECRET` outside `auth.ts` and for `env.REQUEST_STATE_SECRET`
outside `index.ts`.

## Rule 4 — tools never import the database driver

No file that registers a tool (`src/index.ts`) imports `"pg"` directly.
Business-logic modules (`sales.ts`, `imports.ts`, `reports.ts`, ...)
import `pg` only for the `Client` type on an already-open connection a
caller handed them — they never construct one themselves (Rule 1 covers
that). A tool handler that needs data calls `forTenant`/`withTenantConnection`
and passes the client down; it never reaches for the driver itself.

**Checked by:** `scripts/check-architecture.sh` greps `index.ts` for
`from "pg"`.

## Rule 5 — no tool input schema carries a company or user id

AGENTS.md's multi-tenancy section: "No tool, resource or prompt ever
takes a company or user ID as input" — the company and user come only
from the verified token (`identity`, resolved once per request), never
from anything a caller can type into an argument. `test/tenant.test.ts`'s
"no tool accepts a company or user id as input" already proves this at
the Zod-schema level for every registered tool; this rule puts the same
invariant in `ARCHITECTURE.md` and `scripts/check-architecture.sh` runs
that specific test rather than re-implementing the schema walk as a
second, parallel check.

**Checked by:** `scripts/check-architecture.sh` runs
`npx vitest run test/tenant.test.ts -t "no tool accepts"`.

## Rule 6 — widgets import nothing server-side

Every file under `widgets/` is a self-contained React bundle: no import of
`pg`, no `env`, no fetch to anything but the MCP host's own bridge. A
widget that needs data gets it from the tool's own `structuredContent`,
never by reaching back into the server's modules.

**Checked by:** `scripts/check-architecture.sh` greps `widgets/` for
`from "pg"`, `from "../src/`, or a literal `env.`.

## What `scripts/check-architecture.sh` cannot catch

A plain-text search proves a pattern is *absent*, not that the invariant
holds in general — see each rule's own "Checked by" note above for its
specific blind spot. In particular: it cannot see a new file that
reimplements `new Client(` under a different local name, a `tenantKey`
caller that ignores the returned string and builds its own anyway, or a
secret smuggled through an intermediate variable before reaching a
forbidden file. Architecture review at code-review time still matters;
this script only catches the common, literal version of each mistake.
