Live `/mcp` URL (production): https://learn-mcp-step-21.aibazarad.workers.dev/mcp
Staging `/mcp` URL: https://learn-mcp-step-21-staging.aibazarad.workers.dev/mcp

## Product: Stockroom Inventory

Stockroom's second product (AGENTS.md default), built as a fresh capstone
rather than an extension of the sales assistant: an AI-native inventory
and purchasing app for the same small distributors and retailers.

## Architecture (prompt 2)

### Tenants and roles

Reused unchanged from step 7/20: Better Auth's organization plugin, one
company per Stockroom customer, two roles (`staff`, `manager` — renamed
from the sales assistant's `member`/`admin` since "who can approve a
purchase order" is the role boundary that matters in this product).
`manager` can approve purchase orders and change company settings;
`staff` can do everything else. Company, user and role are resolved once
per request by the same tenant module shape as every earlier step — no
tool ever takes a company or user ID as input.

### Data model (Neon, 3NF, RLS on every table)

- `products` (`id`, `org_id`, `sku`, `name`, `unit`, `reorder_point`,
  `reorder_qty`, `created_at`) — `sku` unique per `org_id`.
- `suppliers` (`id`, `org_id`, `name`, `contact_email`, `lead_time_days`).
- `supplier_products` (`supplier_id`, `product_id`, `unit_cost_cents`,
  `moq`) — a supplier's terms for one product; many-to-many, so this is
  its own table rather than columns bolted onto `products` (3NF: a
  product can have more than one supplier, each at a different cost).
- `stock_movements` (`id`, `org_id`, `product_id`, `delta_qty`, `reason`
  [`receipt` | `sale` | `adjustment` | `po_receipt`], `reference_id`,
  `created_by`, `created_at`) — an append-only ledger. Current stock is
  `SUM(delta_qty)` per product, never a stored running total: a stored
  total is redundant data that can drift from the ledger that justifies
  it (the same reasoning `stock_movements` exists at all, rather than a
  single mutable `quantity` column on `products`).
- `purchase_orders` (`id`, `org_id`, `supplier_id`, `status` [`draft` |
  `pending_approval` | `approved` | `sent` | `received` | `cancelled`],
  `created_by`, `approved_by`, `created_at`, `approved_at`).
- `purchase_order_lines` (`id`, `po_id`, `product_id`, `qty`,
  `unit_cost_cents`) — a PO's lines, priced at the terms in
  `supplier_products` at creation time (so a later price change doesn't
  silently alter an already-placed order).

RLS: every table forces `app.tenant_id` the same way step 6 onward does
(`USING`/`WITH CHECK`, set per transaction, no `BYPASSRLS` anywhere,
matching step 20's own `test/roles.test.ts` pattern).

### Core tools (with annotations)

- `find_products` (read-only) — search by name or SKU.
- `list_stock` (read-only) — current stock per product, computed from
  `stock_movements`, flags anything at or below its `reorder_point`.
- `adjust_stock` (destructive, idempotent: false) — manual correction to
  the ledger; confirms first (elicitation) since it's a direct write to
  the number everything else is computed from.
- `list_suppliers`, `get_supplier_terms` (read-only).
- `new_purchase_order_form` / `add_to_draft` / `view_draft` /
  `submit_draft` / `clear_draft` — a draft built over several messages in
  a per-user Durable Object (Extra: Consistent per-user state), the same
  shape step 11's draft order already used, so no new pattern to design.
- `approve_purchase_order` (manager only, destructive: false but
  consequential — confirms first) — moves `pending_approval` → `approved`
  and records `approved_by`/`approved_at`.
- `list_purchase_orders` (read-only, paginated).
- `bulk_import_stock_count` (Extra: Background work) — a CSV of counted
  quantities becomes one `stock_movements` row per line via the Queue,
  same `ORDER_IMPORTS`-shaped consumer as step 12, renamed
  `STOCK_IMPORTS`; failed rows are reported, not silently dropped.
- `get_import_status` (read-only).
- `get_dashboard_overview` (read-only) — KPI widget: products at/below
  reorder point, open purchase orders, total stock value.
- `get_company_settings` / `update_company_settings`,
  `invite_member` / `list_company_members` / `remove_member` — carried
  over from step 20/7 essentially unchanged (company-scoped settings and
  membership aren't product-specific).
- `get_my_plan` / `upgrade_plan` (Extra: self-serve billing) — step 20's
  own Stripe Checkout flow, plans and usage meter, reused directly: the
  entitlement question ("has this company paid, and how much have they
  used this month") doesn't change just because the product's tools do.

### Widgets

`stock-table` (current stock, flags low items), `po-form` (building a
draft purchase order), `purchase-order-card` (one PO's status and
lines), `kpi-dashboard` (the three numbers `get_dashboard_overview`
returns) — same MCP Apps + generative UI shape as steps 9/19, the model
picks the widget from intent rather than the user navigating to it.

### Extras chosen (at least two required; three chosen)

1. **Consistent per-user state (Durable Objects, step 11).** A purchase
   order is normally built over several turns ("add 20 units of SKU-104",
   "also add the usual from Acme", "looks good, submit it") before it's
   ever a database row — exactly the shape step 11's own draft-order
   Durable Object already solves, and Stockroom's own staff described
   building orders this way in step 19's dashboard work, so the need is
   already evidenced for this client, not assumed. Simpler alternative
   (passing the whole order in one tool call) was rejected because that's
   not how a stockroom clerk actually works through a reorder — they
   build it up, check it, change their mind, then submit.
2. **Background work (Queues, step 12).** A monthly physical stock count
   is normally a CSV of several hundred SKU/quantity pairs; doing that as
   several hundred individual tool calls would blow a single turn's
   context and the per-call usage meter alike. A queue consumer applies
   it as one audited batch of `stock_movements` rows, with per-row
   failures reported back rather than the whole import failing
   atomically on one bad row.
3. **Self-serve plans and billing (Stripe, step 20).** Reused close to
   as-is: Stockroom sells this product the same way it sells the sales
   assistant — self-serve, to many small companies, who expect to see a
   price and pay for it themselves rather than wait for an invoice.

### Extras considered and left out, with reasons

- **Company SSO** — no client in this product's target segment (small
  distributors/retailers) has asked for it; the same segment didn't need
  it for the sales assistant either. Revisit if a larger customer asks.
- **Enterprise tier (dedicated database)** — no company in this product's
  early customer set needs isolation beyond shared-tier RLS, and
  provisioning a second Neon project per enterprise customer is an
  operational cost with no current buyer. The tenant-router shape from
  step 7 still exists in the carried-over tenant module if one is needed
  later; it's just never exercised by this step's own test data.
- **Search by meaning (pgvector)** — this product's tools answer
  structured questions (how much stock, which supplier, what's the PO
  status), not open-ended questions against a document corpus the way
  the sales assistant's policy search does. There's no unstructured
  supplier-terms document to search yet; if one shows up later (a PDF
  supplier contract, say), this is the first extra to add back.
- **Multi-step job with waiting (Workflows) / Tasks / Events** — this
  product's longest-running thing is the CSV import, already covered by
  the Queues extra. A purchase order's own lifecycle (draft → pending →
  approved → sent → received) is a sequence of explicit tool calls a
  person makes, not something that needs to sleep and wait for an
  external event the way step 13's own multi-day Workflow does — adding
  one here would be technology without a need behind it.
- **Resources and prompts** — the sales assistant's "policy document as
  a resource" pattern doesn't have an inventory-product equivalent yet
  (no supplier-terms document corpus); `find_products` and
  `list_suppliers` already answer the reference-data need as tools.
- **Fast, slightly stale data (KV)** — step 20's `SETTINGS_KV` caching
  pattern carries over unchanged for `get_company_settings` and the plan
  cache; not counted as a new extra since it's not new work, just reused
  infrastructure.

### Infrastructure (new, not shared with any earlier step)

A new Neon project, `stockroom-inventory` (not another branch in the
sales assistant's `learn-mcp-2` lineage — AGENTS.md: "the capstone starts
a new Neon project or branch," and this is a genuinely different
product's schema, not a continuation of the sales assistant's own
migrations), with a `staging` branch forked from its `main`. New D1 auth
databases (`learn-mcp-step-21-auth`, `-staging-auth`), new KV namespaces,
new Hyperdrive configs (one per environment, no enterprise variant since
that extra was left out), new Queues (`stock-imports`, its `-dlq`), and a
fresh, newly generated `BETTER_AUTH_SECRET`/`REQUEST_STATE_SECRET` pair —
never carried over from step 20, same reasoning as every earlier step's
own resource provisioning.

## Build log (prompts 3-7)

- **A genuine BYPASSRLS bug, found by `test/roles.test.ts` the first time
  it ran against this capstone's own `app_connector` role.** The role was
  created through the Neon API (`create_postgres_role`), which — exactly
  as the test's own comment warns — joins the role to `neon_superuser`
  and grants it `BYPASSRLS` automatically, silently defeating every RLS
  policy this schema defines. Fixed by deleting that role
  (`delete_postgres_role`, the Neon API's own tool, since neither
  `DROP ROLE` nor `ALTER ROLE ... NOBYPASSRLS` run as the project owner
  were permitted against a role the management plane itself created) and
  recreating it with the exact plain-SQL statement migration
  `0001_create_connector_role.sql` already documents, on both the
  production and staging branches. A compute restart was needed
  immediately after for the fix to actually take effect against live
  connections — the compute's own catalog cache kept answering
  `permission denied` for a role that `information_schema` already showed
  as correctly granted, until `restart_postgres_endpoint` cleared it.
- Widgets: `stock-table`, `po-form`, `purchase-order-card` and
  `kpi-dashboard`, all built on the same `widgets/shared/` components
  (`DataTable`, `KpiCard`, `StatusBadge`, `useWidgetResult`) step 9's own
  orders-table/kpi-row widgets introduced — no new widget infrastructure
  needed, only new data shapes bound to new tools.
- `src/tenant.ts` was simplified, not just renamed: `getTierAndBinding`
  (step 7's tenant router, reading a `tenants` table) is gone entirely,
  since this capstone has no enterprise-tier company and never creates
  that table. `TenantContext.databaseBinding` is now the literal type
  `"HYPERDRIVE"` rather than a value resolved per request — see
  ARCHITECTURE.md's own note on what this capstone left out.
- Test suite: step 20's own sales-domain tests (`data-matrix`, `events`,
  `report-workflow`, `search`, `skills`, `embeddings`, `tenant-router`,
  `imports`, `widgets`) were removed rather than adapted — none of their
  underlying features exist in this product. `test/inventory-tools.test.ts`
  is new, covering `find_products`, `list_stock`, supplier terms, the
  draft-to-purchase-order path (including a below-minimum-order-quantity
  refusal), `approve_purchase_order`'s role check, and
  `get_dashboard_overview`. `test/tenancy/cross-tenant.test.ts`,
  `test/billing.test.ts`, `test/company-tools.test.ts` and
  `test/user-state.test.ts` were adapted in place (new schema, new tool
  names, `supplierId` instead of `customerId`), not rewritten from
  scratch — their actual assertions (role checks, confirmation binding,
  billing attack scenarios, rate limits) carry over unchanged. All 81
  tests pass against the real `stockroom-inventory` Neon project.
- Two test-writing mistakes worth naming, since they looked like product
  bugs at first: (1) `getStockImportStatus` is a plain read with no
  `set_config` of its own, so calling it through `withTenantConnection`
  (which deliberately does *not* set `app.tenant_id` — `db.ts`'s own doc
  comment) returns nothing at all, not an error; it needs `forTenant`, the
  same way the real `get_import_status` tool already calls it. (2) a
  second draft-purchase-order test reused the same user id as an earlier
  test whose own `submit_draft` call had failed (on purpose, to test the
  minimum-order-quantity refusal) and so never cleared its draft —
  `add_to_draft` on the same user then accumulated the old quantity into
  the new test's own total. Fixed by giving each test its own user id,
  the same way a fresh account would never share another account's draft.
- `db/stripe-setup.mjs` and `src/billing.ts`'s `PLAN_LOOKUP_KEYS` were
  renamed from step 20's `step20_*` lookup keys to `step21_*`, and the
  product name from "Stockroom sales assistant" to "Stockroom Inventory"
  — both run against this capstone's own Stripe test-mode account, two
  fresh webhook endpoints (one per environment), confirmed with a real
  `STRIPE_SECRET_KEY`/`STRIPE_WEBHOOK_SECRET` pair set on each deployed
  Worker before either was ever hit by a real client (unlike step 20's
  own first deploy, which went out with no secrets at all — see that
  step's NOTES.md).
- Live-client gotcha found while testing from Claude itself: the first
  staging connection in Claude showed a tool list (`list_products`,
  `search_supplier_terms`, `add_supplier_term_document`,
  `set_product_description`, `create_purchase_order`) that didn't match
  this file's `src/index.ts` at all (`list_stock`, `get_supplier_terms`,
  `find_products` by name/SKU, no `create_purchase_order`). The code
  itself was never wrong — an earlier, since-rewritten version of this
  capstone (with pgvector semantic search over products/supplier terms)
  had been deployed to staging at some point, and the later rewrite to
  the simpler, non-pgvector design was never redeployed before this
  session's Claude connection was made. Confirmed by grepping the current
  `src/index.ts` for the live tool names (no matches) and running
  `npm run deploy:staging` again, which fixed the server — but **the
  already-open Claude connector kept the stale tool list**, because an
  MCP client fetches `tools/list` once when a connection starts, not on
  every call. A server-side redeploy doesn't retroactively update a
  client that connected before it: the client has to reconnect (or start
  a new conversation) to see the new tools. Lesson: after any redeploy,
  reconnect the client before concluding a live test failed.
- A real bug found while live-testing from Claude, not a test artifact:
  `db/seed-demo.mjs` called `main().catch(...)` unconditionally at module
  scope, with no "only run if this is the entry module" guard. `db/
  seed-company.mjs` imports `DEMO_ORG_ID` from that same file — and
  because ES modules run their whole body on import, every
  `seed-company.mjs` run silently re-ran `seed-demo.mjs`'s full seeding
  logic as a side effect. `suppliers`/`products`/`supplier_products` have
  `ON CONFLICT ... DO NOTHING`, so those stayed correct, but
  `stock_movements` (an append-only ledger, correctly, by design — see
  this file's earlier note on `ON CONFLICT` not deduplicating it) has no
  such guard, so each re-run quietly added one more duplicate "receipt"
  row to the demo company's own stock. `seed-company.mjs`'s own copy step
  then summed whatever the demo company's stock happened to be at that
  moment, so two companies seeded a few minutes apart ended up with
  different totals for identical demo data — exactly what live testing
  surfaced (production's company showed the correct single-seed numbers;
  a staging company seeded after an earlier run had already doubled the
  demo company's stock showed exactly double). Fixed by adding the
  standard `import.meta.url === file://<entry script>` guard around
  `seed-demo.mjs`'s `main()` call, then cleaning up the now-duplicated
  `stock_movements` rows (both Neon branches' demo company, and the one
  real company whose copy had inherited the doubled total) back to one
  row per product. Lesson: an unguarded top-level side effect in a module
  written to also be run directly is invisible until something else
  imports it for an unrelated constant.
- Minor UX gap found during live purchase-order testing: `add_to_draft`
  and `view_draft`'s text summaries (`"Draft now has N line(s): ..."`)
  only ever mention item lines, never the draft's `supplierId` — even
  though both tools' `structuredContent` (built by `draftToStructured`)
  always includes it correctly, and `UserState.addToDraft` persists it
  correctly. A client or model reading only the text summary (not the
  structured result) could reasonably conclude the supplier "didn't
  save" when it did. Not fixed in this session (cosmetic, not a
  correctness or tenant-isolation issue), but worth a follow-up: both
  text summaries should say which supplier the draft is for, the same
  way `submit_draft`'s eventual purchase-order summary does.

## Live cross-client testing (production)

Run identically in both claude.ai and ChatGPT (custom MCP connector),
same results in both — satisfies this step's "works in claude.ai or
Claude Desktop" and "works in ChatGPT" checklist items. All 21 of the
server's tools were exercised against the real production server
(`https://learn-mcp-step-21.aibazarad.workers.dev/mcp`), one real
company (`mrhudh2emXuHjpTg3TXkQy2yPPr0Widz`):

- Core read tools (`list_my_companies`, `get_dashboard_overview`,
  `list_stock`, `find_products`, `list_suppliers`, `get_supplier_terms`):
  all pass. `get_supplier_terms` correctly returns an empty list for a
  non-existent supplier id rather than erroring — reasonable, though an
  explicit "not found" reason would read more clearly than a bare empty
  array; same shape as the `remove_member` finding below. Not changed
  this session.
- Full purchase-order lifecycle, live: `new_purchase_order_form` →
  `add_to_draft` → `view_draft` → `submit_draft` (created PO #21,
  `pending_approval`) → `approve_purchase_order` (typed-confirmation
  challenge: "Type 21 to confirm", not a plain "yes" — confirms the
  confirmation codec binds to the exact tool arguments, not just the
  tool name) → `list_purchase_orders` (shows `approved`). Also exercised
  `clear_draft`'s confirmation path mid-flow, on a draft left dirty by an
  earlier test (Durable Object state correctly persisted across calls;
  the confirm-then-clear path worked exactly as designed).
- `adjust_stock`: write-off of 2 units, confirmed (`"Type -2 to
  confirm"`), stock and dashboard stock value both updated correctly
  ($1,325.40 → $1,319.80, exactly 2 × $2.80).
- Billing gate: `bulk_import_stock_count` correctly refused on Starter
  with a clear plan-upgrade message, before even reaching its own
  CSV/role checks — proves `STARTER_BLOCKED_TOOLS` is checked first, as
  designed. `get_my_plan` showed real usage tracking (50/300 calls).
  `upgrade_plan` produced a real Stripe test-mode Checkout session
  (`cs_test_...`); plan correctly stayed Starter until the Checkout
  itself is completed by hand in a browser (the webhook, not the tool
  call, is the only thing allowed to change the stored plan) — not a
  bug, just the step not yet done by a human.
- `get_company_settings`/`update_company_settings`: read and write both
  confirmed (low-stock alert 20% → 25%).
- `list_company_members`, `invite_member` (real invitation id + accept
  URL + 7-day expiry): both pass. `remove_member` on an email that was
  invited but never accepted correctly returned `{"removed": false}`
  with no confirmation challenge (there's no member to confirm removing)
  — correct behavior, but a bare `false` with no reason is a similar
  clarity gap to `get_supplier_terms`'s empty array above; an explicit
  `"no such member"` reason in the text content would read more clearly
  in both cases. Neither changed this session (both are honest, safe
  answers — just not the clearest possible wording).
- Stripe Checkout was completed by hand with the test card: `get_my_plan`
  confirmed Growth activated (5,000 calls/month, usage counter still
  live and ticking). With Growth active, `bulk_import_stock_count`
  (previously refused by the Starter gate) ran for real: queued,
  processed by the `STOCK_IMPORTS` queue consumer, `get_import_status`
  showed `"status": "done"`, 2/2 rows, 0 failures.
- Tenant isolation, live, not just the cross-tenant test suite: signed
  up a brand-new account against production
  (`db/seed-company.mjs`/`evals/oauth-client.mjs`'s own OAuth flow,
  scripted directly rather than through a client) and got a fresh
  `orgId`, with `list_stock`, `list_suppliers` and
  `get_dashboard_overview` all correctly empty — no visibility into the
  real company's data at all.
- `remove_member`'s positive path: invited `step21-test@example.com`
  (already covered above), signed up as that exact email and called
  `/accept-invitation` directly (the same endpoint the emailed link
  points at) to become a real member, then had the company's real admin
  call `remove_member` from their own live Claude session —
  `{"removed": true}`, and `list_company_members` no longer lists them.
  Checked the "authority at run time" rule this implies (AGENTS.md) by
  signing back in as the removed user and calling `list_my_companies`
  again: it now shows only their own default company, not the one they
  were removed from — membership is re-checked fresh on every call, not
  cached from when they first connected.

## Required reading

> ✏️ Draft — read this and put it in your own words before submitting;
> it should sound like you, not like a summary.

Having read [Sell the work, not the software](https://agentfactory.panaversity.org/from-skills-to-income/sell-the-work-not-the-software/):
the service I'd sell first is **stock-count reconciliation as an
outcome**, not the inventory app itself. The pitch to a small
distributor isn't "here's software to track your stock" — they already
have a spreadsheet — it's "send me your monthly physical count, and
I'll hand back a reconciled stock position with every discrepancy
explained, or you don't pay." That's a defined result (a reconciled
count), clear acceptance criteria (every row either matches or has a
reason), evidence (the import's own pass/fail report this step already
produces), accountability (an admin approves before anything changes,
the same confirmation flow this step already builds), and economics
that compare against what they pay someone to do it by hand today,
not against a software subscription. I'd price it **per reconciliation
run** (e.g. $15 per monthly count, scaling with SKU count) rather than
a flat monthly fee, so the price is tied to the result delivered, the
same distinction the page draws between an AI Worker as a service and
an outcome as a service. The Growth-plan subscription this step already
builds would sit underneath that as the infrastructure it runs on, the
same way the page says SaaS becomes infrastructure rather than
disappearing.

## Reflection

> ✏️ Draft — rewrite this in your own words; it's supposed to be your
> honest reflection, not mine.

What I learned: building a second, independent product from the ground
up (not just extending step 20's sales assistant) made the multi-tenant
patterns — row-level security, tenant-scoped Durable Objects, the
confirmation codec — click as *reusable architecture* rather than
sales-assistant-specific code, because I had to re-derive which parts
carried over unchanged and which parts (the schema, the tools, the
extras) had to be designed fresh for a different business.

What was hard, and how I got past it: live-testing against real
deployed servers surfaced problems no unit test caught — a Neon-created
role silently keeping `BYPASSRLS`, a stale MCP client tool-list cache
after a redeploy, and a genuinely wrong seed script duplicating stock on
every run. Each looked like a different kind of failure at first
(a permissions bug, a deploy bug, a data bug), and the only way through
was the same method each time: stop guessing, go to the ground truth
(direct SQL, `wrangler tail`, a scripted OAuth call that bypasses the
client entirely) and isolate which layer was actually wrong before
touching any code.

What I'll learn next on my own: how to turn the "outcome as a service"
pricing model from the required reading into something this server
could actually measure and bill for automatically (not just a flat
monthly plan), since that's the gap between what this capstone charges
for today and what the book's own economics section argues a real
AI-native services firm should charge for.
