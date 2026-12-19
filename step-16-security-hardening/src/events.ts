import type { Client } from "pg";
import type { CreatedOrder } from "./sales";

/**
 * The two domain events this server emits (step 15 README). Payloads are
 * deliberately small and actionable, and never carry full personal data
 * (17.7 in the book, applied to a payload instead of a tool result): a
 * customer's name, not their email or address.
 */
export type EventType = "order.created" | "sales.threshold_reached";

export interface OrderCreatedPayload {
  orderId: string;
  total: string;
  customerName: string;
}

export interface SalesThresholdReachedPayload {
  month: string; // "YYYY-MM"
  total: string;
  threshold: string;
}

export interface OutboxEvent {
  eventId: string;
  type: EventType;
  payload: OrderCreatedPayload | SalesThresholdReachedPayload;
  createdAt: string;
}

/**
 * Writes one outbox row in the caller's current transaction (the same one
 * that made the business change the event describes — the transactional
 * outbox pattern). Returns the new event's id, or null when the row was
 * rejected by event_outbox_threshold_once_per_month's unique index (a
 * sales.threshold_reached for a month that already has one) — a silent
 * no-op, not an error, since "already notified" is the expected outcome
 * on the second order that crosses the same threshold.
 */
async function writeOutboxEvent(
  client: Client,
  orgId: string,
  type: EventType,
  payload: OrderCreatedPayload | SalesThresholdReachedPayload
): Promise<string | null> {
  const { rows } = await client.query<{ event_id: string }>(
    `INSERT INTO event_outbox (org_id, type, payload) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING
     RETURNING event_id`,
    [orgId, type, JSON.stringify(payload)]
  );
  return rows[0]?.event_id ?? null;
}

/** Called right after create_order inserts its rows, in the same transaction. */
export async function recordOrderCreatedEvent(client: Client, orgId: string, order: CreatedOrder, customerName: string): Promise<string | null> {
  return writeOutboxEvent(client, orgId, "order.created", { orderId: order.orderId, total: order.total, customerName });
}

/**
 * Checks this calendar month's total revenue against the company's
 * configured sales_threshold (company_settings, step 6) and, if it has
 * just been crossed, writes a sales.threshold_reached row. A threshold of
 * 0 (company_settings' default, meaning "not configured") never fires —
 * every order would otherwise "cross" it. Must run in the same
 * transaction as the order that might cross it, so the check always sees
 * that order's own total.
 */
export async function checkAndRecordThresholdEvent(client: Client, orgId: string): Promise<string | null> {
  const { rows: settingsRows } = await client.query<{ sales_threshold: string }>(
    `SELECT sales_threshold FROM company_settings WHERE org_id = $1`,
    [orgId]
  );
  const threshold = Number(settingsRows[0]?.sales_threshold ?? "0");
  if (threshold <= 0) return null;

  const month = new Date().toISOString().slice(0, 7); // "YYYY-MM", server (UTC) clock
  const { rows: totalRows } = await client.query<{ total: string }>(
    `SELECT COALESCE(SUM(oi.unit_price * oi.quantity), 0)::text AS total
     FROM orders o JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1 AND to_char(o.order_date, 'YYYY-MM') = $2`,
    [orgId, month]
  );
  const total = Number(totalRows[0].total);
  if (total < threshold) return null;

  return writeOutboxEvent(client, orgId, "sales.threshold_reached", { month, total: total.toFixed(2), threshold: threshold.toFixed(2) });
}

/** list_recent_events' own query, and also what the webhook delivery path
 * (src/index.ts's queue consumer) reads a specific event back with. */
export async function listRecentEvents(client: Client, orgId: string, limit: number, types?: EventType[]): Promise<OutboxEvent[]> {
  const { rows } = await client.query<{ event_id: string; type: EventType; payload: OutboxEvent["payload"]; created_at: Date }>(
    types && types.length > 0
      ? `SELECT event_id, type, payload, created_at FROM event_outbox WHERE org_id = $1 AND type = ANY($2) ORDER BY created_at DESC LIMIT $3`
      : `SELECT event_id, type, payload, created_at FROM event_outbox WHERE org_id = $1 ORDER BY created_at DESC LIMIT $2`,
    types && types.length > 0 ? [orgId, types, limit] : [orgId, limit]
  );
  // pg parses timestamptz into a JS Date, not a string — the output
  // schema (and the webhook payload's JSON) both need an actual string.
  return rows.map((r) => ({ eventId: r.event_id, type: r.type, payload: r.payload, createdAt: r.created_at.toISOString() }));
}

export async function getOutboxEvent(client: Client, orgId: string, eventId: string): Promise<OutboxEvent | null> {
  const { rows } = await client.query<{ event_id: string; type: EventType; payload: OutboxEvent["payload"]; created_at: Date }>(
    `SELECT event_id, type, payload, created_at FROM event_outbox WHERE org_id = $1 AND event_id = $2`,
    [orgId, eventId]
  );
  if (rows.length === 0) return null;
  return { eventId: rows[0].event_id, type: rows[0].type, payload: rows[0].payload, createdAt: rows[0].created_at.toISOString() };
}

export async function markEventDispatched(client: Client, orgId: string, eventId: string): Promise<void> {
  await client.query(`UPDATE event_outbox SET dispatched_at = now() WHERE org_id = $1 AND event_id = $2 AND dispatched_at IS NULL`, [
    orgId,
    eventId,
  ]);
}

/**
 * The outbox-sweep half of the transactional outbox pattern: finds this
 * company's own events whose queue send never went out (the `.send()`
 * call right after commit can fail even though the row committed fine),
 * so a later call from the SAME company can retry it. There is no global,
 * cross-tenant cron sweep here — row-level security means a service
 * identity would need to bypass it to scan every company's outbox in one
 * query, and this server never holds a role that can (NOTES.md). Scoping
 * the sweep to "whichever company happens to call list_recent_events or
 * subscribe_events next" is less complete than a real cron, but never
 * requires a privileged connection, and in practice a company that cares
 * about its events is also the company calling these tools.
 */
export async function findStuckEvents(client: Client, orgId: string, olderThanMs = 30_000): Promise<string[]> {
  const { rows } = await client.query<{ event_id: string }>(
    `SELECT event_id FROM event_outbox WHERE org_id = $1 AND dispatched_at IS NULL AND created_at < now() - ($2 || ' milliseconds')::interval`,
    [orgId, olderThanMs]
  );
  return rows.map((r) => r.event_id);
}
