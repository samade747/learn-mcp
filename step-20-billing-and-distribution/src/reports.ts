import type { Client } from "pg";
import { getRole } from "./tenant";

/** pg returns a `date` column as a JS Date, not a string — normalize to YYYY-MM-DD. */
function formatDate(value: unknown): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
}

/**
 * Creates the report row the very first time the Workflow runs this step.
 * ON CONFLICT DO NOTHING is what makes this step safe to retry: Cloudflare
 * re-runs a step.do whose result wasn't saved before a crash, and a second
 * INSERT of the same (org_id, report_id) would otherwise fail or reset
 * progress another step already made.
 */
export async function startReport(
  client: Client,
  orgId: string,
  reportId: string,
  fromYear: number,
  toYear: number,
  startedBy: string
): Promise<void> {
  await client.query(
    `INSERT INTO reports (org_id, report_id, from_year, to_year, started_by, status, current_step)
     VALUES ($1, $2, $3, $4, $5, 'processing', 'started')
     ON CONFLICT (org_id, report_id) DO NOTHING`,
    [orgId, reportId, fromYear, toYear, startedBy]
  );
}

/** Marks which step a report is currently on, purely for get_report_status
 * to show progress. A plain UPDATE to the same value is naturally safe to
 * retry. */
export async function markReportStep(client: Client, orgId: string, reportId: string, step: string): Promise<void> {
  await client.query(`UPDATE reports SET current_step = $3 WHERE org_id = $1 AND report_id = $2`, [orgId, reportId, step]);
}

export interface YearOrderLine {
  orderId: string;
  orderDate: string;
  customerId: number;
  customerName: string;
  productId: number;
  productName: string;
  unitPrice: string;
  quantity: number;
}

const PAGE_SIZE = 500;

/**
 * Reads every order line across the whole calendar-year range, a page at a
 * time with keyset pagination (step 6's pattern: the last-seen (order_date,
 * order_id), not an OFFSET that shifts under concurrent inserts) rather
 * than one unbounded query — so a company with a very large range of
 * orders never forces a single huge round trip to Neon. A plain SELECT, so
 * re-running this step after a crash just reads the same rows again:
 * naturally safe to retry.
 */
export async function fetchYearRangeOrders(client: Client, orgId: string, fromYear: number, toYear: number): Promise<YearOrderLine[]> {
  const lines: YearOrderLine[] = [];
  let cursor: { orderDate: string; orderId: string } | null = null;

  for (;;) {
    const params: unknown[] = [orgId, `${fromYear}-01-01`, `${toYear}-12-31`];
    let cursorClause = "";
    if (cursor) {
      params.push(cursor.orderDate, cursor.orderId);
      cursorClause = `AND (o.order_date, o.order_id) > ($${params.length - 1}, $${params.length})`;
    }
    params.push(PAGE_SIZE);
    const { rows: page } = await client.query<{
      order_id: string;
      order_date: unknown;
      customer_id: number;
      customer_name: string;
      product_id: number;
      product_name: string;
      unit_price: string;
      quantity: number;
    }>(
      `SELECT o.order_id, o.order_date, o.customer_id, c.name AS customer_name,
              oi.product_id, p.name AS product_name, oi.unit_price, oi.quantity
       FROM order_items oi
       JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
       JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
       JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
       WHERE o.org_id = $1 AND o.order_date BETWEEN $2 AND $3 ${cursorClause}
       ORDER BY o.order_date, o.order_id
       LIMIT $${params.length}`,
      params
    );

    for (const r of page) {
      lines.push({
        orderId: r.order_id,
        orderDate: formatDate(r.order_date),
        customerId: r.customer_id,
        customerName: r.customer_name,
        productId: r.product_id,
        productName: r.product_name,
        unitPrice: r.unit_price,
        quantity: r.quantity,
      });
    }

    if (page.length < PAGE_SIZE) break;
    const last = page[page.length - 1]!;
    cursor = { orderDate: formatDate(last.order_date), orderId: last.order_id };
  }

  return lines;
}

export interface ReportSummary {
  totalRevenue: string;
  totalOrders: number;
  byMonth: { month: string; revenue: string }[];
  byProduct: { productId: number; productName: string; revenue: string; units: number }[];
  byCustomer: { customerId: number; customerName: string; revenue: string }[];
}

/**
 * Pure computation over already-fetched rows, no database access — given
 * the same input it always produces the same output, so it's trivially
 * safe for the Workflow to retry.
 */
export function computeSummaries(lines: YearOrderLine[]): ReportSummary {
  const orderIds = new Set<string>();
  let totalRevenue = 0;
  const byMonth = new Map<string, number>();
  const byProduct = new Map<number, { productName: string; revenue: number; units: number }>();
  const byCustomer = new Map<number, { customerName: string; revenue: number }>();

  for (const line of lines) {
    orderIds.add(line.orderId);
    const lineTotal = Number(line.unitPrice) * line.quantity;
    totalRevenue += lineTotal;

    const month = line.orderDate.slice(0, 7);
    byMonth.set(month, (byMonth.get(month) ?? 0) + lineTotal);

    const product = byProduct.get(line.productId) ?? { productName: line.productName, revenue: 0, units: 0 };
    product.revenue += lineTotal;
    product.units += line.quantity;
    byProduct.set(line.productId, product);

    const customer = byCustomer.get(line.customerId) ?? { customerName: line.customerName, revenue: 0 };
    customer.revenue += lineTotal;
    byCustomer.set(line.customerId, customer);
  }

  return {
    totalRevenue: totalRevenue.toFixed(2),
    totalOrders: orderIds.size,
    byMonth: [...byMonth.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([month, revenue]) => ({ month, revenue: revenue.toFixed(2) })),
    byProduct: [...byProduct.entries()]
      .sort(([, a], [, b]) => b.revenue - a.revenue)
      .map(([productId, p]) => ({ productId, productName: p.productName, revenue: p.revenue.toFixed(2), units: p.units })),
    byCustomer: [...byCustomer.entries()]
      .sort(([, a], [, b]) => b.revenue - a.revenue)
      .map(([customerId, c]) => ({ customerId, customerName: c.customerName, revenue: c.revenue.toFixed(2) })),
  };
}

/** Saves the finished summary and moves the report into awaiting_approval.
 * A plain UPDATE to the same values is safe to retry. */
export async function saveReportSummary(client: Client, orgId: string, reportId: string, summary: ReportSummary): Promise<void> {
  await client.query(
    `UPDATE reports SET summary = $3, status = 'awaiting_approval', current_step = 'awaiting_approval'
     WHERE org_id = $1 AND report_id = $2`,
    [orgId, reportId, JSON.stringify(summary)]
  );
}

export interface ReportStatus {
  reportId: string;
  fromYear: number;
  toYear: number;
  status: "processing" | "awaiting_approval" | "published" | "refused" | "cancelled";
  currentStep: string | null;
  summary: ReportSummary | null;
  error: string | null;
}

export async function getReportStatus(client: Client, orgId: string, reportId: string): Promise<ReportStatus | null> {
  const { rows } = await client.query<{
    report_id: string;
    from_year: number;
    to_year: number;
    status: ReportStatus["status"];
    current_step: string | null;
    summary: ReportSummary | null;
    error: string | null;
  }>(`SELECT report_id, from_year, to_year, status, current_step, summary, error FROM reports WHERE org_id = $1 AND report_id = $2`, [
    orgId,
    reportId,
  ]);
  if (rows.length === 0) return null;
  const r = rows[0]!;
  return {
    reportId: r.report_id,
    fromYear: r.from_year,
    toYear: r.to_year,
    status: r.status,
    currentStep: r.current_step,
    summary: r.summary,
    error: r.error,
  };
}

/**
 * The Workflow's final step. Never trusts the role captured when
 * start_sales_report or approve_report ran — re-reads both the approver's
 * and the starter's *current* membership straight from D1, right before
 * writing anything (AGENTS.md: "Authority at run time"). If approval timed
 * out, `approverUserId` is null and this refuses outright without a lookup.
 */
export async function publishReport(
  pg: Client,
  authDb: D1Database,
  orgId: string,
  reportId: string,
  approverUserId: string | null,
  starterUserId: string
): Promise<void> {
  const refuse = (reason: string) =>
    pg.query(
      `UPDATE reports SET status = 'refused', current_step = 'refused', error = $3, finished_at = now()
       WHERE org_id = $1 AND report_id = $2`,
      [orgId, reportId, reason]
    );

  if (!approverUserId) {
    await refuse("No approval was received in time.");
    return;
  }

  const approverRole = await getRole({ AUTH_DB: authDb }, orgId, approverUserId);
  if (approverRole !== "admin") {
    await refuse("The approver is no longer an admin of this company.");
    return;
  }

  const starterRole = await getRole({ AUTH_DB: authDb }, orgId, starterUserId);
  if (!starterRole) {
    await refuse("The user who started this report is no longer a member of this company.");
    return;
  }

  await pg.query(
    `UPDATE reports SET status = 'published', current_step = 'published', finished_at = now()
     WHERE org_id = $1 AND report_id = $2`,
    [orgId, reportId]
  );
}

/**
 * Marks a report refused because the company's plan is no longer active
 * (prompt 5: "a cancellation while a report ... is queued stops the work
 * at its next run-time check instead of finishing on a plan the company
 * no longer has"), checked right before the publish step
 * (report-workflow.ts), never trusting the plan status captured when the
 * run started -- AGENTS.md's "Authority at run time" applies to a plan
 * exactly as it does to a role.
 */
export async function refuseReportForPlan(client: Client, orgId: string, reportId: string, planStatus: string): Promise<void> {
  await client.query(
    `UPDATE reports SET status = 'refused', current_step = 'refused', error = $3, finished_at = now()
     WHERE org_id = $1 AND report_id = $2`,
    [orgId, reportId, `Your company's plan is ${planStatus}; this report was not published.`]
  );
}

/**
 * Marks a report cancelled, called by cancel_report right after it
 * terminates the report's Workflow instance. Only touches a report that's
 * still running (not already published/refused/cancelled), so cancelling
 * twice — or cancelling a report that finished a moment earlier — is a
 * harmless no-op rather than overwriting a real result.
 */
export async function cancelReport(client: Client, orgId: string, reportId: string): Promise<boolean> {
  const { rowCount } = await client.query(
    `UPDATE reports SET status = 'cancelled', current_step = 'cancelled', finished_at = now()
     WHERE org_id = $1 AND report_id = $2 AND status IN ('processing', 'awaiting_approval')`,
    [orgId, reportId]
  );
  return (rowCount ?? 0) > 0;
}
