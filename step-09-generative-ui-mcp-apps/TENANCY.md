# Tenancy decision record

## The three isolation models

| | Shared schema + RLS | Schema per tenant | Database (Neon branch/project) per tenant |
| --- | --- | --- | --- |
| **Isolation** | Weakest: every tenant's rows share the same tables, policy, and connection pool. A bug in one policy or one missing filter (see step 6's three planted bugs) can leak across *every* tenant at once. | Stronger: a tenant's tables are physically separate, so a missing `WHERE org_id = ...` can't leak rows — but a bug in how schemas are selected still can. | Strongest: a bug can't cross a connection boundary at all. Even a dropped RLS policy only ever affects that one tenant's own database. |
| **Cost** | Cheapest — one compute, one set of tables, shared by every tenant. | One compute, but N sets of tables; storage scales with tenant count but compute doesn't. | Most expensive — one compute (and one Hyperdrive config) per tenant, even for tenants with almost no traffic. |
| **Migrations** | Run once. | Run once per schema — N times for N tenants, and a failed migration partway through leaves tenants on different schema versions. | Run once per tenant database. Same N-times problem as schema-per-tenant, but now across separate Neon projects/branches, not just separate schemas in one database. |
| **Noisy neighbours** | Worst — one tenant's heavy query load shares the same compute as everyone else's. | Same as shared schema — still one compute underneath. | Solved — each tenant has its own compute, so one tenant's load never slows another's. |
| **Compliance** | Hardest to satisfy a tenant who contractually requires their data physically separated or their own backup/retention policy. | Better, but still one underlying database cluster and one set of credentials that can see every schema. | Easiest — a tenant's data genuinely lives in its own database, with its own access controls, backups, and region if needed. |

Schema-per-tenant sits awkwardly in the middle: it costs the migration pain
of a database-per-tenant model without actually buying the noisy-neighbour
or compliance guarantees that justify that pain. Neon's own multitenancy
guide steers toward shared tables or a database per tenant for this reason,
and this bootcamp follows that advice — schema-per-tenant isn't built here.

## The decision

**Shared schema with row-level security is the default** for every company
on Stockroom's shared plan. It's what steps 5 and 6 already built: every
business table carries `org_id`, RLS is forced on all five tables, and
every tool runs through `forTenant()`, which sets `app.tenant_id` for one
transaction and lets Postgres do the filtering. This is the cheapest option
and the one that scales to many small distributors without any new Neon
project per signup — exactly Stockroom's situation.

**A dedicated Neon database is the option for an "enterprise" tier.** One
large retailer insisting on its own database and its own sign-in (this
step's Stockroom's-ask) gets a separate Neon database with the same
migrations applied, reached through its own Hyperdrive config. The tenant
router (prompt 4) is the one place that decides, per request, which
database a company's queries go to — no tool ever knows or needs to know
which tier it's talking to.

This matches the step's own framing: most customers don't pay enough, or
ask, for the cost and operational overhead of their own database. The
tenant router makes offering that upgrade to the few who do a routing
decision, not a rewrite.

## Audit: where company data is touched today, and how tenant context reaches it

| Tool / path | Data store | How tenant context reaches it today | Changes coming in prompts 3–5 |
| --- | --- | --- | --- |
| `describe_schema`, `answer_business_question`, `compare_designs`, `list_orders`, `get_sales_summary`, `create_order` | Neon, shared tables (`src/sales.ts`) | `orgId` comes from the verified token's claims in `requireMcpAuth` (`src/index.ts:334-354`), never from tool input. Every call runs through `forTenant(env, identity.orgId, ...)` (`src/db.ts`), which sets `app.tenant_id` for one transaction; RLS (step 6) enforces it. | Prompt 4 adds a tenant router in front of `forTenant` so an enterprise-tier company's call reaches its own Hyperdrive binding instead of the shared one — the tool code itself doesn't change. |
| `list_company_members` | D1 (`AUTH_DB`), `member`/`user` tables | `identity.orgId` and `identity.role` (same token-derived `Identity`), checked inline (`src/index.ts:286-297`) before querying. | No change planned, besides the same "put the data in the text, not just a count" fix already applied to the Neon tools in step 6 — this tool still only returns a count in its `content` text. |
| Role/membership check | D1, `member` table | `getRole(env, orgId, userId)` (`src/index.ts:43-48`) re-reads the caller's current role from D1 on *every* request — already closes the "removed member's token keeps working" gap book lesson 18.14 warns about. | Prompt 3 extracts this into a dedicated `tenant` module, adds a `tier` field to what it resolves, and adds the two negative tests the prompt names (a removed member's token, a demoted admin) — `test/stateless.test.ts` currently tests the tool-level role gate but never exercises `getRole` itself end to end. |
| (none yet) Per-company settings | Would be Neon (source of truth) + Workers KV (cache) | Doesn't exist yet. | Prompt 5 adds `get_company_settings`/`update_company_settings`, stored in Neon with RLS and cached in KV under a `tenantKey(ctx, "settings")`-shaped key, cleared on update. Needs a new KV namespace binding — none exists in this server today. |
| (none yet) Company membership changes | D1, via Better Auth's organization plugin | Doesn't exist yet. | Prompt 5 adds admin-only `invite_member`/`remove_member`, writing through Better Auth's database adapter inside the tenant context (the plugin's own endpoints expect a browser session, not the connector's OAuth token). |
| (none yet) `list_my_companies` | D1 | Doesn't exist yet. | Prompt 5. Tells the user to reconnect to switch companies — no tool ever changes which company a token speaks for. |
| Background work (Durable Objects, queues, Workflows, tasks, events) | N/A yet | N/A — none of these exist before step 11+. | `tenantObjectName(ctx)` and the `TenantEnvelope` type (prompt 3) are built now, with unit tests, so every later step that adds background work has a tenant-scoped name/envelope ready to reuse rather than inventing its own. |

## Known gaps going into prompt 3

- `Identity` has no `tier` field yet — needed before the tenant router
  (prompt 4) can decide shared vs. dedicated per company.
- No `tenantKey()`, `tenantObjectName()`, or `TenantEnvelope` helpers exist
  yet — nothing currently needs them, but every later step will.
- `getRole()`'s live re-check (a removed member's token, a demoted admin)
  has no direct test — only the tool-level role gate (`list_company_members`)
  is tested, with hand-built `Identity` objects that bypass `getRole`
  entirely.
- `list_company_members`'s `content` text still returns a bare count
  ("3 member(s) in your company.") instead of the actual member list — the
  same bug step 6's testing caught and fixed in every Neon-backed tool, just
  missed in this D1-backed one. Worth fixing alongside prompt 3.

## What got built (prompts 3–7)

**Prompt 3 — the tenant module (`src/tenant.ts`).** Extracted the token
resolution and `getRole()` re-check already living inline in `src/index.ts`
into `resolveTenant(env, claims)`, which now also resolves a `tier` and
`databaseBinding` (see prompt 4) and returns `null` for a company the user
no longer belongs to. Added `tenantKey(ctx, ...parts)` and
`tenantObjectName(ctx)`, and the `TenantEnvelope` type for later steps.
Fixed `list_company_members`'s text-content bug along the way.
`test/tenant.test.ts` adds the two negative tests the prompt names (a
removed member's token, a demoted admin's very next call) plus a static
check that no registered tool's input schema accepts `orgId`, `userId`, or
similar.

**Prompt 4 — the tenant router (`src/db.ts`, `db/migrations/0008_create_tenants_table.sql`).**
A `tenants` table in the shared database (`org_id`, `tier`,
`database_binding`), RLS'd like every other table, read by `resolveTenant`
on every request. A company with no row defaults to the shared tier — no
one has to provision a row before a new company can be created.
`forTenant()` now takes `{ orgId, databaseBinding }` instead of a bare
`orgId`, and looks up the named Hyperdrive binding from `env` at call time.
Set up one real dedicated tenant to prove this end to end: a second Neon
branch (`step-07-enterprise`, forked from `step-07`), its own Hyperdrive
config (`HYPERDRIVE_ENTERPRISE`, caching disabled, same as the shared one),
and a `tenants` row for a demo company `org-enterprise-acme` seeded with
its own copy of the demo sales data. `db/migrate-all.mjs` runs the same
numbered migrations against every `DATABASE_URL`/`DATABASE_URL_<NAME>` env
var at once, so onboarding a new dedicated tenant is one more env var, not
a code change. `test/tenant-router.test.ts` proves the router reads the
real row (`org-enterprise-acme` → `enterprise` / `HYPERDRIVE_ENTERPRISE`)
and that `forTenant` actually reaches the *different* database that names,
not just a different `org_id` on the same connection — a row written
through the enterprise binding is invisible from the shared one and vice
versa, and an unknown binding name fails loudly instead of silently
falling back to shared.

**A real bug this caught:** the first version of `getTierAndBinding()` ran
`set_config('app.tenant_id', ..., true)` and the following `SELECT`
outside an explicit transaction. Each statement auto-committed on its own,
so the "for this transaction only" setting from the first statement was
already gone before the second one ran — every company resolved to the
shared tier regardless of its real row. Caught by `npm test`, not
`npm run typecheck`. Fixed by wrapping both statements in `BEGIN`/`COMMIT`,
the same way `forTenant` already does.

**Prompt 5 — company tools (`src/settings.ts`, `src/pages.ts`, `db/migrations/0009_create_company_settings.sql`).**
`get_company_settings`/`update_company_settings` (admin-only), backed by a
new RLS'd `company_settings` table and cached in KV under
`tenantKey(ctx, "settings")`, cleared (overwritten, not deleted — the
connector role has no `DELETE` grant on this table by design) on every
update. `list_my_companies` tells the user which companies they belong to
and to reconnect to switch — no tool ever changes which company a token
speaks for. `invite_member`/`remove_member` (admin-only) write directly to
Better Auth's own `invitation`/`member` tables in D1. There's no email
sending, so `invite_member` returns an accept link
(`/accept-invitation?id=...`) for the admin to share by hand; the invitee
visits it, signs in or signs up with that exact email (checked
case-insensitively against their verified session), and only then does a
`member` row get created. `remove_member` refuses to let an admin remove
themselves (a one-line guard against an easy accidental lockout).

**Prompt 7 — the cross-tenant suite (`test/tenancy/cross-tenant.test.ts`).**
Runs every tool as a real shared-tier company (`org-demo-stockroom`) and a
real dedicated-tier company (`org-enterprise-acme`), plus the named attack
shapes: a query with a guessed order id scoped to the wrong tenant, an
unfiltered `JOIN` proven safe by RLS alone in *both* databases (not just
the shared one — see `test/data-matrix.test.ts`'s bug 3 for the original,
shared-only version), `resolveTenant` refusing to switch a user into a
company they don't belong to, and a removed member losing access on their
very next call. No MCP *resources* exist in this server (steps 2–4's notes
resources were replaced by tools once business data moved to Neon in step
5), so "note and resource URIs" from the prompt's checklist doesn't apply
here — there's nothing of that shape to guess a URI for.

**Two real bugs this caught, both test-design flaws rather than
isolation bugs, and both informative about what *doesn't* prove
isolation:**
1. `org-enterprise-acme` was seeded as an exact copy of `org-demo-stockroom`'s
   demo data, so comparing `describe_schema` row counts or unfiltered-join
   revenue totals between the two companies found them *equal* — not
   because of a leak, but because the two companies' data is genuinely
   identical by construction. Comparing values across tenants only proves
   isolation when the tenants' data actually differs; otherwise it proves
   nothing either way. Fixed by writing a *new*, distinguishing row into
   one company and checking it by name, not by comparing pre-existing
   values.
2. The first version of that same fix wrote the new order into
   `org-demo-stockroom` itself, which `test/stateless.test.ts` and
   `test/data-matrix.test.ts` read concurrently as a fixed known total —
   running `npm test` surfaced an intermittent ~2,800 revenue discrepancy
   from the two suites racing against the same mutable row. Fixed by using
   a dedicated, disposable company (`org-cross-write`) for the one test
   that needs to write anything, leaving the shared demo data read-only
   for everyone else.

All of the above, plus every earlier suite, pass together:
`npm run typecheck` clean, `npm test` green at 76/76 (run twice in a row to
confirm the race fix actually held).
