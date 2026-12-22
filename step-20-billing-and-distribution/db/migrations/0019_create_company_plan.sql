-- A company's Stripe plan state: starter (the default, no Stripe
-- subscription needed), growth or scale. Lives only in the shared
-- database, queried only through the shared Hyperdrive binding
-- (env.HYPERDRIVE), the same way 0008_create_tenants_table.sql's
-- `tenants` table is -- a dedicated tenant's own database never needs its
-- own billing state, since Stripe charges the company, not a database.
-- Absence of a row means "starter" -- a brand-new company is never
-- blocked from working just because nobody has subscribed yet (book
-- lesson 17.9: a company with no plan is Starter, not a hard failure).
CREATE TABLE company_plan (
  org_id text PRIMARY KEY,
  plan text NOT NULL DEFAULT 'starter' CHECK (plan IN ('starter', 'growth', 'scale')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'cancelled')),
  stripe_customer_id text,
  stripe_subscription_id text,
  -- Set by upgrade_plan right before it hands the model a Checkout URL,
  -- cleared once the webhook below resolves that session one way or the
  -- other. This is the one thing the webhook can use to find a company
  -- with no signed-in user and so no app.tenant_id to set yet.
  pending_checkout_session_id text,
  pending_plan text CHECK (pending_plan IN ('growth', 'scale')),
  -- The `created` timestamp of the last event that actually changed plan
  -- or status (never bumped by a skipped/ignored event). An incoming
  -- event older than this is a late, out-of-order delivery of something
  -- already superseded -- applying it would silently undo a newer state.
  last_plan_event_created_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE company_plan ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_plan FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON company_plan
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON company_plan FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON company_plan TO app_connector;

-- Stripe's webhook (src/billing.ts's handleStripeWebhook) arrives with no
-- signed-in user, so there is no org_id to set app.tenant_id from before
-- it has even found the company -- all it has is the checkout session id
-- or Stripe customer id from its own, already signature-verified payload.
-- test/roles.test.ts already asserts no SECURITY DEFINER function and no
-- BYPASSRLS exist anywhere in this schema (book lesson 19.10) -- rightly:
-- either would bypass RLS for every row, not just this one narrow lookup.
-- Instead, two extra PERMISSIVE policies (Postgres ORs permissive
-- policies together) grant SELECT -- never INSERT/UPDATE/DELETE -- on
-- exactly the one row whose pending_checkout_session_id or
-- stripe_customer_id matches a session-local setting the webhook sets
-- itself, right before this one lookup and nowhere else. This is
-- ordinary RLS, not a bypass: a row is visible because a policy says so,
-- the same mechanism tenant_isolation already uses, just matched on a
-- different column than org_id for this one, read-only, webhook-only path.
CREATE POLICY webhook_checkout_lookup ON company_plan
  FOR SELECT
  USING (
    nullif(current_setting('app.checkout_session_lookup', true), '') IS NOT NULL
    AND pending_checkout_session_id = current_setting('app.checkout_session_lookup', true)
  );

CREATE POLICY webhook_customer_lookup ON company_plan
  FOR SELECT
  USING (
    nullif(current_setting('app.customer_lookup', true), '') IS NOT NULL
    AND stripe_customer_id = current_setting('app.customer_lookup', true)
  );

-- "Process each Stripe event once" (this step's prompt 3): one row per
-- event id ever applied, so a redelivered event (Stripe's own at-least-
-- once guarantee) is recognized and skipped the second time, rather than
-- reapplying whatever it says.
CREATE TABLE stripe_processed_events (
  event_id text PRIMARY KEY,
  org_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE stripe_processed_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE stripe_processed_events FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON stripe_processed_events
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON stripe_processed_events FROM PUBLIC;

GRANT SELECT, INSERT ON stripe_processed_events TO app_connector;
