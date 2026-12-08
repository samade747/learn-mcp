Live `/mcp` URL: https://learn-mcp-step-06.samad-stockroom.workers.dev/mcp

## Hyperdrive and roles

Two Postgres roles on the `step-06` and `step-06-dev` branches, both created
by plain SQL migration (`db/migrations/0005_create_connector_role.sql`),
never the Neon console or API — a role made there automatically joins
`neon_superuser`, which carries `BYPASSRLS` and would skip every row-level
security policy added later:

- **`neondb_owner`** (the project's existing owner role) runs migrations and
  `db/seed-company.mjs` — it can change the schema, which the deployed
  server never needs to do.
- **`app_connector`** (new) is what the deployed Worker connects as, through
  Hyperdrive. `CREATE ROLE app_connector WITH LOGIN NOBYPASSRLS NOCREATEDB
  NOCREATEROLE` plus `GRANT SELECT, INSERT, UPDATE, DELETE` on the five
  business tables (and, after a missed-grant bug below, `staging.flat_sales`
  for reads). It can't `ALTER`/`DROP` anything — only the owner that created
  a table can do that, and DML grants don't change that.

Verified (`test/roles.test.ts`): `rolbypassrls = false`,
`pg_has_role('app_connector', 'neon_superuser', 'member') = false`.

**Hyperdrive** sits in front of Neon, bound as `HYPERDRIVE` in
`wrangler.jsonc`, created with `app_connector`'s **direct** (non-pooled)
connection string — Cloudflare's guide is explicit that Hyperdrive does its
own pooling, so Neon's own pooler (the `-pooler` host) would just be pooling
in front of a pool — and `--caching-disabled`. Caching matters here because
every business query depends on `app.tenant_id`, a per-transaction setting
that isn't part of Hyperdrive's cache key: a cached read could hand one
company another company's rows, the same risk book lesson 19.9 flags for
pooled connections in general. `src/db.ts`'s `withDb` reads
`env.HYPERDRIVE.connectionString` instead of a `DATABASE_URL` secret now —
what pooling actually changes is that the Worker still opens one `pg.Client`
per request (Workers give no reliable state between requests), but the
*underlying* TCP/TLS connection to Neon that Hyperdrive maintains is reused
across requests instead of renegotiated every time, which is what makes
many short-lived tool calls fast instead of each paying a fresh handshake.

Local development can't use a Hyperdrive binding directly, so `wrangler dev`
reads a **local connection string** from the host process's own environment
(`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`, pointed at the
`step-06-dev` branch) rather than from `.dev.vars` the normal way Worker
bindings are — `.dev.vars` only reaches the *Worker's* env, not the host
process running `wrangler`/`vitest`. `npm run dev` and `npm test` both go
through a tiny wrapper (`scripts/dev.mjs`, `scripts/test.mjs`) so Node's own
`--env-file=.dev.vars` loads it into the host process first, then spawns
`wrangler`/`vitest` inheriting that environment.

**A real bug this caught:** the first version of `app_connector`'s grants
only covered the `public` schema, but `compare_designs` also reads
`staging.flat_sales` (the shared demo spreadsheet). Running the tool as
`app_connector` failed with `permission denied for schema staging` — caught
by `npm test`, not by `npm run typecheck`, exactly the kind of thing a real
database round-trip catches that a type checker can't. Fixed in
`db/migrations/0006_grant_connector_staging_access.sql`.

## Pagination, summaries and a transactional write (`src/sales.ts`, `src/index.ts`)

- **`list_orders`** — keyset pagination (a base64 `(order_date, order_id)`
  cursor), not `OFFSET`: offset pagination shifts under concurrent inserts
  (page 2 can repeat or skip rows once new orders land between calls), a
  keyset cursor can't. Filters: customer, product (via `EXISTS` against
  `order_items`, so the aggregate join isn't disturbed), date range.
- **`get_sales_summary`** — a thin wrapper over three of the ten existing
  `answer_business_question` queries (`monthly_revenue`, `top_products`,
  `best_customers`), per the prompt's "reuse the queries where they fit"
  rather than duplicating SQL for "group by month/product/customer."
- **`create_order`** — validates the customer and every product belong to
  the signed-in company before writing anything, then inserts the order and
  its lines in one `forTenant` transaction, copying each product's
  *current* price into `order_items.unit_price` (the step-5 "copy on
  purpose"). Returns a clear error ("Product 999 not found in your
  company") instead of a raw constraint violation.

**A real bug this caught:** `pg` returns a Postgres `date` column as a JS
`Date` object, not a string. The first version of `list_orders` built its
pagination cursor from that Date's default `toString()` and returned it as
`orderDate` directly, which broke the cursor (the follow-up page's query
compared a date column against a garbled string and failed) and would have
failed the `orderDate: z.string()` output schema. Caught by `npm test`
actually calling the tool twice to page through results — not by
`npm run typecheck`, which has no way to know what shape a driver hands
back at runtime. Fixed with a `formatDate()` helper in `src/sales.ts`.

## Row-level security (`db/migrations/0007_row_level_security.sql`, `src/db.ts`'s `forTenant`)

Every business table now has `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL
SECURITY`, and one policy with no `TO` clause (so it covers every role,
including the owner):

```sql
CREATE POLICY tenant_isolation ON orders
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
```

`current_setting(..., true)` returns null when nothing has set it, and
`org_id = null` is never true in SQL — so a connection with no company
configured sees zero rows, not an error and not every row. That's "failing
closed by construction": there's no `if` to forget.

Every tool now calls `forTenant(env, identity.orgId, fn)` instead of
`withDb` directly. It opens one transaction, runs
`set_config('app.tenant_id', $1, true)` (the trailing `true` means "for
this transaction only" — the Postgres equivalent of `SET LOCAL`, so a
Hyperdrive-pooled connection never carries one company's setting into the
next request), then the tool's queries, then commits.

**FORCE applying to the owner too** broke `db/seed-company.mjs`: its old
version read the demo company's rows and the target company's rows in the
same SQL statement (a cross-company `JOIN`), which can't work once only one
company is visible per transaction. Rewrote it as two scoped phases —
read everything while scoped to the demo company, then write it all while
scoped to the target company, matching rows by name/email instead of by
id. This is "one company per transaction" (book lesson 19.9) applied to a
script, not just to a request handler.

### The data matrix and its three planted bugs (`test/data-matrix.test.ts`)

Generalizes the tenant-isolation check across every read tool (`describe_schema`,
all ten `answer_business_question`s, `list_orders`, all three
`get_sales_summary` groupings): a company with no data always gets nothing,
the demo company never does.

Two bugs planted, verified, then removed:

1. **A `WITH CHECK (true)` policy.** Breaks the check, writes a row scoped
   to the empty company but claiming to be the demo company's — the write
   succeeds (should never happen), caught as a cross-tenant **write**
   leaking through. Restoring the real `WITH CHECK` makes the same write
   throw.
2. **A query that skips `forTenant` entirely** (plain `withDb`, no
   `set_config` at all). Rather than leaking another company's rows, it
   returns **zero** rows for a company that actually has 24 orders — a
   different symptom (fails closed, same as having no data at all) but
   still something the matrix's "the demo company never gets nothing"
   assertion catches.

A third bug the matrix **can't** catch: a query missing its own `org_id`
filter on a joined table (`JOIN orders o ON o.order_id = oi.order_id`
instead of `ON o.org_id = oi.org_id AND o.order_id = oi.order_id`), run
through `forTenant` so the company *is* set correctly. RLS still filters
every row to the right company regardless of the query's own join
condition — the result looks completely correct, same shape, right
company, nothing missing. No test built from data can tell this query
apart from a safe one, because from the data's perspective there's no
difference. What catches it instead is reading the query's own text: a
static check over every `JOIN` line in `BUSINESS_QUESTIONS`' SQL strings,
asserting each one mentions `org_id`. That check flags the broken query
immediately (it's missing `org_id` on its `orders` join) without ever
running it against the database.

### The other two gaps RLS doesn't cover (`test/roles.test.ts`)

Neither exists in this schema, but both are asserted as a safety net, not
left to "we checked once": a `SECURITY DEFINER` function would run as its
owner regardless of who calls it, bypassing RLS for that caller, and a view
that isn't `security_invoker` checks RLS against the view's own owner
rather than the querying role. `TRUNCATE` isn't RLS's job at all (confirmed
in the Postgres docs — "operations that apply to the whole table ... are
not subject to row security"), so it's closed by `REVOKE TRUNCATE` instead,
in the same migration as the policies.

## Testing in Claude and ChatGPT

Connected the deployed `/mcp` URL as a new connector, signed in, and seeded
the signed-in company with real orders so there was actually something to
page through. Asked for orders five at a time, a sales summary by product
and by customer, and then had it create a new order.

The paging one broke immediately. First page came back as "5 order(s), more
available." and nothing else — no order IDs, no customer names, no cursor to
ask for page 2. Turned out every read tool was doing the same thing under
the hood: a one-line count in the text reply, and the real data stuffed
into `structuredContent` instead. My tests never caught this because they
read `structuredContent` directly, but apparently the client I was testing
in doesn't hand that over to the model — it only passes along the plain text.
So the model genuinely had nothing to work with. Fixed it by putting the
actual rows (and the cursor) straight into the text itself for every tool,
not just a summary of them.

## Reflection

Honestly the SQL and schema stuff from step 5 was the easy half of this
step. Hyperdrive, the connector role, RLS — writing that part went fine
once I understood what each piece was for. What actually ate the time was
a string of small things that only broke once they hit the real database:
a missing grant on the staging schema, `pg` handing back dates as JS Date
objects instead of strings (which quietly wrecked my pagination cursor),
and FORCE RLS breaking my own seed script because even the owner role only
gets to see one company's rows per transaction now. None of that showed up
in typecheck. All of it showed up the moment I ran something for real.

The one that actually got me, though, happened after all the tests were
green — pasting the real prompts into Claude and watching `list_orders`
return basically nothing useful. I'd followed the "text summary +
structured content" pattern everywhere without really asking whether every
client reads both halves of that. Mine apparently doesn't, at least not for
the model. It's a little humbling that 45 passing tests and a clean
typecheck still shipped something that didn't actually work for a real
user, and it's exactly why this bootcamp keeps making us test through an
actual client instead of trusting the test suite alone.

For step 7 I want to actually get multi-tenancy — when sharing a table with
RLS stops being good enough and a company needs its own database, and how
a server routes a request to the right one without any tool ever having to
know or care which tier it's talking to.
