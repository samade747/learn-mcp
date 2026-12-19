import type { Client } from "pg";

/** A CSV row that hasn't been validated against the database yet. */
export interface ImportRowInput {
  rowNumber: number;
  customerId: number;
  orderDate: string;
  productId: number;
  quantity: number;
}

const CSV_HEADER = "customer_id,order_date,product_id,quantity";
const MAX_ROWS = 2000;

/**
 * Parses and shape-checks (not yet database-checks) a bulk_import_orders
 * CSV: one header line, then one order per row (customer, date, a single
 * product and quantity — a real import with multi-line orders would need
 * an extra order-grouping column, left out here to keep the row ⇄ message
 * mapping in the queue consumer one-to-one). Throws with a message a model
 * can show the user as-is.
 */
// Caps how much of the file's own text an error message ever echoes back
// (SECURITY.md risk #5/#6): a CSV is "outsider-written" text the model
// will read the moment any row fails, same as any other untrusted source —
// a short preview is enough to show the mistake without handing back an
// unbounded (and potentially instruction-carrying) copy of the file.
const ECHO_PREVIEW_LENGTH = 100;
function preview(text: string): string {
  return text.length > ECHO_PREVIEW_LENGTH ? `${text.slice(0, ECHO_PREVIEW_LENGTH)}…` : text;
}

export function parseImportCsv(text: string): ImportRowInput[] {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) throw new Error("The CSV is empty.");
  if (lines[0] !== CSV_HEADER) {
    throw new Error(`The CSV's header must be exactly "${CSV_HEADER}", got "${preview(lines[0]!)}".`);
  }
  const dataLines = lines.slice(1);
  if (dataLines.length === 0) throw new Error("The CSV has a header but no data rows.");
  if (dataLines.length > MAX_ROWS) {
    throw new Error(`The CSV has ${dataLines.length} rows; bulk_import_orders accepts at most ${MAX_ROWS} at a time.`);
  }
  return dataLines.map((line, index) => {
    const rowNumber = index + 1;
    const parts = line.split(",").map((p) => p.trim());
    if (parts.length !== 4) {
      throw new Error(`Row ${rowNumber}: expected 4 columns (${CSV_HEADER}), got ${parts.length}.`);
    }
    const [customerIdRaw, orderDate, productIdRaw, quantityRaw] = parts;
    const customerId = Number(customerIdRaw);
    const productId = Number(productIdRaw);
    const quantity = Number(quantityRaw);
    if (!Number.isInteger(customerId) || !Number.isInteger(productId) || !Number.isInteger(quantity)) {
      throw new Error(`Row ${rowNumber}: customer_id, product_id and quantity must all be whole numbers.`);
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(orderDate)) {
      throw new Error(`Row ${rowNumber}: order_date must be YYYY-MM-DD, got "${preview(orderDate!)}".`);
    }
    return { rowNumber, customerId, orderDate, productId, quantity };
  });
}

/**
 * Records a new import and every one of its rows as "pending" in one
 * transaction, before any message is sent to the queue — so
 * get_import_status has something to report even before the first batch
 * is consumed, and so the consumer always finds a row already written
 * (never has to create one), which is what makes checking its status
 * before processing a safe way to detect a retried message.
 */
export async function startImport(
  client: Client,
  orgId: string,
  importId: string,
  startedBy: string,
  rows: ImportRowInput[]
): Promise<void> {
  await client.query(`INSERT INTO imports (org_id, import_id, started_by, total_rows) VALUES ($1, $2, $3, $4)`, [
    orgId,
    importId,
    startedBy,
    rows.length,
  ]);
  for (const row of rows) {
    await client.query(
      `INSERT INTO import_rows (org_id, import_id, row_number, customer_id, order_date, product_id, quantity)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [orgId, importId, row.rowNumber, row.customerId, row.orderDate, row.productId, row.quantity]
    );
  }
}

export interface ImportRowMessage {
  importId: string;
  rowNumber: number;
  customerId: number;
  orderDate: string;
  productId: number;
  quantity: number;
}

/** What the queue message for one chunk of an import looks like. */
export interface ImportBatchMessage {
  orgId: string;
  userId: string;
  requestId: string;
  importId: string;
  rows: ImportRowMessage[];
}

interface ProcessResult {
  rowNumber: number;
  outcome: "done" | "failed" | "skipped";
}

/**
 * Processes one already-validated row: looks up the customer and product,
 * creates the order (same shape as sales.ts's createOrder, inlined here so
 * a failed row can be recorded with its own reason instead of throwing),
 * and marks the row done or failed. Returns "skipped" without touching
 * anything if the row isn't "pending" any more — the idempotency check
 * that makes a redelivered message safe to process again.
 */
async function processRow(client: Client, orgId: string, row: ImportRowMessage): Promise<ProcessResult> {
  const { rows: existing } = await client.query<{ status: string }>(
    `SELECT status FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = $3 FOR UPDATE`,
    [orgId, row.importId, row.rowNumber]
  );
  if (existing.length === 0 || existing[0].status !== "pending") {
    return { rowNumber: row.rowNumber, outcome: "skipped" };
  }

  const fail = async (error: string) => {
    await client.query(`UPDATE import_rows SET status = 'failed', error = $4 WHERE org_id = $1 AND import_id = $2 AND row_number = $3`, [
      orgId,
      row.importId,
      row.rowNumber,
      error,
    ]);
    return { rowNumber: row.rowNumber, outcome: "failed" as const };
  };

  if (row.quantity < 1) return fail(`Quantity must be at least 1, got ${row.quantity}.`);

  const { rows: customerRows } = await client.query(`SELECT 1 FROM customers WHERE org_id = $1 AND customer_id = $2`, [
    orgId,
    row.customerId,
  ]);
  if (customerRows.length === 0) return fail(`Customer ${row.customerId} not found in this company.`);

  const { rows: productRows } = await client.query<{ price: string }>(
    `SELECT price FROM products WHERE org_id = $1 AND product_id = $2`,
    [orgId, row.productId]
  );
  if (productRows.length === 0) return fail(`Product ${row.productId} not found in this company.`);

  const { rows: orderIdRows } = await client.query<{ next_order_id: string }>(
    `SELECT 'ORD-' || lpad((count(*) + 1)::text, 4, '0') AS next_order_id FROM orders WHERE org_id = $1`,
    [orgId]
  );
  const orderId = orderIdRows[0].next_order_id;
  await client.query(`INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, $4)`, [
    orgId,
    orderId,
    row.customerId,
    row.orderDate,
  ]);
  await client.query(
    `INSERT INTO order_items (org_id, order_id, line_no, product_id, unit_price, quantity) VALUES ($1, $2, 1, $3, $4, $5)`,
    [orgId, orderId, row.productId, productRows[0].price, row.quantity]
  );
  await client.query(`UPDATE import_rows SET status = 'done', order_id = $4 WHERE org_id = $1 AND import_id = $2 AND row_number = $3`, [
    orgId,
    row.importId,
    row.rowNumber,
    orderId,
  ]);
  return { rowNumber: row.rowNumber, outcome: "done" };
}

/**
 * Processes every row of one queue message, each in its own transaction
 * (so one bad row can't roll back the rows around it), then updates the
 * import's running totals once for the whole batch. Returns the rows that
 * actually changed state, so the dead-letter consumer can tell how many of
 * a message's rows it still needs to mark failed after retries ran out.
 */
export async function processImportBatch(
  client: Client,
  orgId: string,
  rows: ImportRowMessage[]
): Promise<ProcessResult[]> {
  const results: ProcessResult[] = [];
  for (const row of rows) {
    await client.query("BEGIN");
    try {
      // Each row's own transaction, so set_config has to be repeated here
      // — it only lasts for the transaction it was set in (db.ts's
      // withTenantConnection comment explains why).
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const result = await processRow(client, orgId, row);
      await client.query("COMMIT");
      results.push(result);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  }
  const done = results.filter((r) => r.outcome === "done").length;
  const failed = results.filter((r) => r.outcome === "failed").length;
  if (done > 0 || failed > 0) {
    const importId = rows[0]?.importId;
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      await client.query(
        `UPDATE imports SET rows_done = rows_done + $3, rows_failed = rows_failed + $4,
           status = CASE WHEN rows_done + $3 + rows_failed + $4 >= total_rows THEN 'done' ELSE status END,
           finished_at = CASE WHEN rows_done + $3 + rows_failed + $4 >= total_rows THEN now() ELSE finished_at END
         WHERE org_id = $1 AND import_id = $2`,
        [orgId, importId, done, failed]
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  }
  return results;
}

/**
 * Marks every still-pending row of a message as failed, with the same
 * reason — used by the dead-letter queue consumer, so an import whose
 * messages ran out of retries still finishes instead of its rows sitting
 * as "pending" forever (a dead-letter queue with no consumer keeps
 * messages four days, then deletes them, which would otherwise be the
 * only thing that "finished" the import).
 */
export async function failImportBatch(client: Client, orgId: string, rows: ImportRowMessage[], reason: string): Promise<number> {
  let failed = 0;
  for (const row of rows) {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const { rows: existing } = await client.query<{ status: string }>(
        `SELECT status FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = $3 FOR UPDATE`,
        [orgId, row.importId, row.rowNumber]
      );
      if (existing.length > 0 && existing[0].status === "pending") {
        await client.query(
          `UPDATE import_rows SET status = 'failed', error = $4 WHERE org_id = $1 AND import_id = $2 AND row_number = $3`,
          [orgId, row.importId, row.rowNumber, reason]
        );
        failed += 1;
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  }
  if (failed > 0) {
    const importId = rows[0]?.importId;
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      await client.query(
        `UPDATE imports SET rows_failed = rows_failed + $3,
           status = CASE WHEN rows_done + rows_failed + $3 >= total_rows THEN 'done' ELSE status END,
           finished_at = CASE WHEN rows_done + rows_failed + $3 >= total_rows THEN now() ELSE finished_at END
         WHERE org_id = $1 AND import_id = $2`,
        [orgId, importId, failed]
      );
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  }
  return failed;
}

/**
 * Marks an import, and every row of it still pending, "refused" — called
 * when the queue consumer re-checks the user who started the import and
 * finds they're no longer a member who may import orders (AGENTS.md:
 * "Authority at run time"). The rows already done or failed are left as
 * they are: only the ones that hadn't run yet are stopped.
 */
export async function refuseImport(client: Client, orgId: string, importId: string, reason: string): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query(
      `UPDATE import_rows SET status = 'refused', error = $3 WHERE org_id = $1 AND import_id = $2 AND status = 'pending'`,
      [orgId, importId, reason]
    );
    await client.query(`UPDATE imports SET status = 'refused', finished_at = now() WHERE org_id = $1 AND import_id = $2`, [
      orgId,
      importId,
    ]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

export interface ImportStatus {
  importId: string;
  status: "processing" | "done" | "refused";
  totalRows: number;
  rowsDone: number;
  rowsFailed: number;
  finished: boolean;
  failures: { rowNumber: number; error: string }[];
}

const MAX_FAILURES_SHOWN = 20;

/**
 * Reads one import's progress for get_import_status: totals plus up to
 * MAX_FAILURES_SHOWN failed rows with their reasons, so the model can show
 * the user what to fix without the response growing with the import size.
 */
export async function getImportStatus(client: Client, orgId: string, importId: string): Promise<ImportStatus | null> {
  const { rows: importRows } = await client.query<{
    status: "processing" | "done" | "refused";
    total_rows: number;
    rows_done: number;
    rows_failed: number;
  }>(`SELECT status, total_rows, rows_done, rows_failed FROM imports WHERE org_id = $1 AND import_id = $2`, [orgId, importId]);
  if (importRows.length === 0) return null;
  const { rows: failureRows } = await client.query<{ row_number: number; error: string }>(
    `SELECT row_number, error FROM import_rows WHERE org_id = $1 AND import_id = $2 AND status IN ('failed', 'refused') AND error IS NOT NULL
     ORDER BY row_number LIMIT $3`,
    [orgId, importId, MAX_FAILURES_SHOWN]
  );
  const summary = importRows[0];
  return {
    importId,
    status: summary.status,
    totalRows: summary.total_rows,
    rowsDone: summary.rows_done,
    rowsFailed: summary.rows_failed,
    finished: summary.status !== "processing",
    failures: failureRows.map((r) => ({ rowNumber: r.row_number, error: r.error })),
  };
}
