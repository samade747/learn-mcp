-- The transactional outbox for this step's two domain events
-- (order.created, sales.threshold_reached): a row is written here in the
-- SAME transaction as the business change that caused it, so a rolled-back
-- order never produces an event and a committed one never loses it, even
-- if the queue send that follows the commit fails outright (src/events.ts
-- and NOTES.md explain the sweep that covers that gap).
CREATE TABLE event_outbox (
  org_id text NOT NULL,
  event_id uuid NOT NULL DEFAULT gen_random_uuid(),
  type text NOT NULL CHECK (type IN ('order.created', 'sales.threshold_reached')),
  payload jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- Set once a queue message for this row has actually been sent (not once
  -- a subscriber has received it — delivery to a subscriber can still fail
  -- and is retried by the queue's own max_retries/DLQ, same as step 12).
  dispatched_at timestamptz,
  PRIMARY KEY (org_id, event_id)
);

CREATE INDEX event_outbox_org_created_idx ON event_outbox (org_id, created_at DESC);

-- Enforced in the database, not in application code, so a step that runs
-- twice (a retried queue message, a company that crosses the threshold on
-- two different orders in the same month) still fires sales.threshold_reached
-- at most once per company per month: the second INSERT's ON CONFLICT DO
-- NOTHING (src/events.ts) simply does nothing.
CREATE UNIQUE INDEX event_outbox_threshold_once_per_month
  ON event_outbox (org_id, (payload ->> 'month'))
  WHERE type = 'sales.threshold_reached';

ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON event_outbox
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON event_outbox FROM PUBLIC;

-- No DELETE: outbox rows are list_recent_events' own history, not a queue
-- to be drained. Nothing in this server ever needs to remove one.
GRANT SELECT, INSERT, UPDATE ON event_outbox TO app_connector;
