-- A company's Stripe plan state (Extra: self-serve billing, NOTES.md),
-- reused close to as-is from step 20: starter (the default, no Stripe
-- subscription needed), growth or scale. Absence of a row means "starter"
-- -- a brand-new company is never blocked from working just because
-- nobody has subscribed yet (book lesson 17.9).
CREATE TABLE company_plan (
  org_id text PRIMARY KEY,
  plan text NOT NULL DEFAULT 'starter' CHECK (plan IN ('starter', 'growth', 'scale')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'past_due', 'cancelled')),
  stripe_customer_id text,
  stripe_subscription_id text,
  pending_checkout_session_id text,
  pending_plan text CHECK (pending_plan IN ('growth', 'scale')),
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

-- Stripe's webhook arrives with no signed-in user, so there is no org_id
-- to set app.tenant_id from before it has even found the company -- all
-- it has is the checkout session id or Stripe customer id from its own,
-- already signature-verified payload. No SECURITY DEFINER function and no
-- BYPASSRLS anywhere in this schema (book lesson 19.10; test/roles.test.ts
-- asserts it) -- instead, two extra PERMISSIVE policies (Postgres ORs
-- permissive policies together) grant SELECT -- never INSERT/UPDATE/
-- DELETE -- on exactly the one row whose pending_checkout_session_id or
-- stripe_customer_id matches a session-local setting the webhook sets
-- itself, right before this one lookup and nowhere else.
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

-- One row per Stripe event id ever applied, so a redelivered event
-- (Stripe's own at-least-once guarantee) is recognized and skipped the
-- second time, rather than reapplying whatever it says.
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
