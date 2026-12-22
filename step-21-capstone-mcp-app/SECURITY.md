# Security: Threat Model

## 1. Assets — what we are protecting

- Each company's own business data: products, suppliers, supplier terms,
  the stock ledger, purchase orders and their lines.
- Each company's membership and settings (who belongs, who is an admin,
  currency, low-stock threshold, the approval-required cost ceiling).
- Each company's billing state (plan, Stripe customer id, usage).
- The ability to approve a purchase order or adjust stock — both
  consequential actions with a real cost if done by the wrong person or
  by mistake.

## 2. Attackers — who might try to break this

- A signed-in member of one company, trying to see or change another
  company's data (the cross-tenant case every step from 7 on tests for).
- A signed-in but non-admin member of their own company, trying to
  approve a purchase order, change settings, or upgrade the plan — all
  admin-only actions.
- Someone who can get free text in front of the model (a supplier's own
  display name, a CSV someone else prepared) trying to plant an
  instruction a later tool call would obey.
- A removed or demoted member, relying on their token still verifying
  (it does, until it expires) to keep acting with a role they no longer
  have.

## 3. Entry points

- Every MCP tool, through `/mcp` — the only path into business data.
- `/webhooks/stripe` — no session, no bearer token, only a signature.
- `/sign-in`, `/consent`, `/accept-invitation`, and Better Auth's own
  OAuth endpoints.
- `bulk_import_stock_count`'s CSV text, and any free text a company's own
  staff enter (a supplier's name, their own display name at sign-up).

## 4. Top risks, ranked

1. **Cross-tenant data access via a guessed or stale identifier.**
   `approve_purchase_order`, `get_import_status`, `get_supplier_terms` all
   take a bare id (`poId`, `importId`, `supplierId`) with no token-derived
   scoping visible at the call site beyond `forTenant(env, identity, ...)`
   — the real protection is that every query underneath is filtered by
   `identity.orgId` through row-level security. One missed `org_id` filter
   in a new query would be a silent leak, not a loud error. Covered by
   `test/tenancy/cross-tenant.test.ts`'s two-company suite.
2. **No per-tool scopes beyond role would have let a non-admin tool call
   even reach the role check.** Fixed by `src/scopes.ts`'s `toolScopeChallenge`:
   every tool carries one of six scopes (`inventory:read`, `stock:write`,
   `purchase_orders:write`, `company:admin`, `members:admin`,
   `billing:admin`), checked by the SDK before the handler runs at all —
   `test/scopes.test.ts` proves scope and role fail independently of each
   other.
3. **A direct write to the stock ledger (`adjust_stock`), or an action
   that commits the company to a cost (`approve_purchase_order`,
   `bulk_import_stock_count`), confirms first.** Every one of these asks
   the caller to type back a value (the delta, the order id, the row
   count) through a sealed, HMAC-bound `requestState` (`src/confirm.ts`) —
   bound to company, user, tool and the call's own arguments, so a
   confirmation minted for one company's admin can never be replayed by
   another company's admin for the same-shaped action.
   `test/tenancy/cross-tenant.test.ts`'s own confirmation-replay test
   proves this for `clear_draft`; the same codec and binding cover every
   other confirming tool identically.
4. **Prompt injection through data the model reads as trusted.**
   `list_company_members` fences a member's own display name as
   `untrusted-data` (`src/untrusted.ts`'s `fenceUntrusted`), the one piece
   of free text any member can set for themselves — proven by
   `test/injection.test.ts`'s planted-instruction test. A supplier's own
   name (entered by an admin, not an outsider) is lower risk but still
   free text; it is not currently fenced, since the admin who enters it
   already holds every scope that text could try to invoke.
5. **Authority at run time for queued work.** `bulk_import_stock_count`'s
   queue consumer re-checks, right before writing anything, that the user
   who started the import is still an admin (`src/index.ts`'s `queue()`
   handler) and that the company's plan still includes bulk imports —
   both checked fresh against the database, never trusted from when the
   tool call started. `approve_purchase_order` does the same re-check
   right before the confirmed approval actually runs, in case the
   confirmation round trip took a while.
6. **Webhook signature verification, not session, is Stripe's entire
   authentication.** `handleStripeWebhook` (`src/billing.ts`) verifies the
   signature before anything else runs, and resolves the company from the
   checkout session id or Stripe customer id in that signed payload —
   never from anything the request merely claims (its own metadata can
   lie about which company it's for; the session id is what actually
   resolves it). No `SECURITY DEFINER` function or `BYPASSRLS` role exists
   anywhere in this schema (`test/roles.test.ts`) — the webhook's one
   narrow lookup is two extra, read-only RLS policies, not a bypass.
7. **No audit log would have left a dispute ("who approved this order?",
   "who adjusted this stock count?") unanswerable.** Fixed: every tool
   call logs one JSON line (`src/audit.ts`) with who, what, when, how
   long, and whether it succeeded — never the error message itself, only
   a coarse classification, so a Postgres error's connection details can
   never reach a log line.

## 5. What is already in place (not re-litigated, just named)

- Row-level security, `FORCE`d, on every business table, with no
  `BYPASSRLS` role and no `SECURITY DEFINER` function anywhere in the
  schema (`test/roles.test.ts`).
- A write-tool rate limit (20/minute/user) and a read-tool rate limit
  (60/minute/user), both enforced by `UserState`'s own input gate, exact
  under truly concurrent calls (`test/user-state.test.ts`).
- `app_connector`'s password is a freshly generated secret, created
  through the Neon API and kept only in `.dev.vars`/Hyperdrive — never
  committed (the committed migration's `CREATE ROLE` statement carries an
  obvious placeholder, guarded by an `IF NOT EXISTS` check, never the real
  value).
- `REQUEST_STATE_SECRET` and `BETTER_AUTH_SECRET` are set as Worker
  secrets on both environments, confirmed deployed before this step's own
  submission (see NOTES.md for how a missing one looks from the outside
  if it ever isn't).

## 6. Tests proving each fixed risk

| Risk | Test |
| --- | --- |
| Cross-tenant data access | `test/tenancy/cross-tenant.test.ts` |
| Scope bypass | `test/scopes.test.ts` |
| Confirmation replay across companies | `test/tenancy/cross-tenant.test.ts` |
| Planted instruction in free text | `test/injection.test.ts` |
| A non-admin reaching an admin-only tool | `test/inventory-tools.test.ts`, `test/company-tools.test.ts`, `test/billing.test.ts` |
| Authority at run time (queued import, approval) | `test/billing.test.ts`, `test/inventory-tools.test.ts` |
| Webhook metadata lying about the company | `test/billing.test.ts` |
| RLS-bypassing function or role | `test/roles.test.ts` |
