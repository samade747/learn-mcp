import type { Client } from "pg";

/** A CSV row that hasn't been validated against the database yet. */
export interface StockImportRowInput {
  rowNumber: number;
  sku: string;
  countedQty: number;
}

const CSV_HEADER = "sku,counted_qty";
const MAX_ROWS = 2000;

const ECHO_PREVIEW_LENGTH = 100;
function preview(text: string): string {
  return text.length > ECHO_PREVIEW_LENGTH ? `${text.slice(0, ECHO_PREVIEW_LENGTH)}…` : text;
}

/**
 * Parses and shape-checks (not yet database-checks) a
 * bulk_import_stock_count CSV: one header line, then one counted SKU per
 * row. Throws with a message a model can show the user as-is.
 */
export function parseStockImportCsv(text: string): StockImportRowInput[] {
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
    throw new Error(`The CSV has ${dataLines.length} rows; bulk_import_stock_count accepts at most ${MAX_ROWS} at a time.`);
  }
  return dataLines.map((line, index) => {
    const rowNumber = index + 1;
    const parts = line.split(",").map((p) => p.trim());
    if (parts.length !== 2) {
      throw new Error(`Row ${rowNumber}: expected 2 columns (${CSV_HEADER}), got ${parts.length}.`);
    }
    const [sku, countedQtyRaw] = parts;
    const countedQty = Number(countedQtyRaw);
    if (!Number.isInteger(countedQty) || countedQty < 0) {
      throw new Error(`Row ${rowNumber}: counted_qty must be a whole number >= 0, got "${preview(countedQtyRaw!)}".`);
    }
    return { rowNumber, sku: sku!, countedQty };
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
export async function startStockImport(
  client: Client,
  orgId: string,
  importId: string,
  startedBy: string,
  rows: StockImportRowInput[]
): Promise<void> {
  await client.query(`INSERT INTO stock_imports (org_id, import_id, started_by, total_rows) VALUES ($1, $2, $3, $4)`, [
    orgId,
    importId,
    startedBy,
    rows.length,
  ]);
  for (const row of rows) {
    await client.query(`INSERT INTO stock_import_rows (org_id, import_id, row_number, sku, counted_qty) VALUES ($1, $2, $3, $4, $5)`, [
      orgId,
      importId,
      row.rowNumber,
      row.sku,
      row.countedQty,
    ]);
  }
}

export interface StockImportRowMessage {
  importId: string;
  rowNumber: number;
  sku: string;
  countedQty: number;
}

/** What the queue message for one chunk of an import looks like. */
export interface StockImportBatchMessage {
  orgId: string;
  userId: string;
  requestId: string;
  importId: string;
  rows: StockImportRowMessage[];
}

interface ProcessResult {
  rowNumber: number;
  outcome: "done" | "failed" | "skipped";
}

/**
 * Processes one already-validated row: looks up the product by SKU, writes
 * the reconciling stock_movements adjustment (counted - current), and
 * marks the row done or failed. Returns "skipped" without touching
 * anything if the row isn't "pending" any more — the idempotency check
 * that makes a redelivered message safe to process again.
 */
async function processRow(client: Client, orgId: string, row: StockImportRowMessage): Promise<ProcessResult> {
  const { rows: existing } = await client.query<{ status: string }>(
    `SELECT status FROM stock_import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = $3 FOR UPDATE`,
    [orgId, row.importId, row.rowNumber]
  );
  if (existing.length === 0 || existing[0].status !== "pending") {
    return { rowNumber: row.rowNumber, outcome: "skipped" };
  }

  const fail = async (error: string) => {
    await client.query(`UPDATE stock_import_rows SET status = 'failed', error = $4 WHERE org_id = $1 AND import_id = $2 AND row_number = $3`, [
      orgId,
      row.importId,
      row.rowNumber,
      error,
    ]);
    return { rowNumber: row.rowNumber, outcome: "failed" as const };
  };

  const { rows: productRows } = await client.query<{ product_id: number }>(`SELECT product_id FROM products WHERE org_id = $1 AND sku = $2`, [
    orgId,
    row.sku,
  ]);
  if (productRows.length === 0) return fail(`SKU "${row.sku}" not found in this company.`);
  const productId = productRows[0].product_id;

  const { rows: currentRows } = await client.query<{ qty: string }>(
    `SELECT COALESCE(SUM(delta_qty), 0) AS qty FROM stock_movements WHERE org_id = $1 AND product_id = $2`,
    [orgId, productId]
  );
  const delta = row.countedQty - Number(currentRows[0].qty);
  if (delta !== 0) {
    await client.query(
      `INSERT INTO stock_movements (org_id, product_id, delta_qty, reason, reference_id, created_by) VALUES ($1, $2, $3, 'adjustment', $4, 'bulk_import_stock_count')`,
      [orgId, productId, delta, row.importId]
    );
  }
  await client.query(`UPDATE stock_import_rows SET status = 'done' WHERE org_id = $1 AND import_id = $2 AND row_number = $3`, [
    orgId,
    row.importId,
    row.rowNumber,
  ]);
  return { rowNumber: row.rowNumber, outcome: "done" };
}

/**
 * Processes every row of one queue message, each in its own transaction
 * (so one bad row can't roll back the rows around it), then updates the
 * import's running totals once for the whole batch.
 */
export async function processStockImportBatch(client: Client, orgId: string, rows: StockImportRowMessage[]): Promise<ProcessResult[]> {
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
        `UPDATE stock_imports SET rows_done = rows_done + $3, rows_failed = rows_failed + $4,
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
 * as "pending" forever.
 */
export async function failStockImportBatch(client: Client, orgId: string, rows: StockImportRowMessage[], reason: string): Promise<number> {
  let failed = 0;
  for (const row of rows) {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
      const { rows: existing } = await client.query<{ status: string }>(
        `SELECT status FROM stock_import_rows WHERE org_id = $1 AND import_id = $2 AND row_number = $3 FOR UPDATE`,
        [orgId, row.importId, row.rowNumber]
      );
      if (existing.length > 0 && existing[0].status === "pending") {
        await client.query(
          `UPDATE stock_import_rows SET status = 'failed', error = $4 WHERE org_id = $1 AND import_id = $2 AND row_number = $3`,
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
        `UPDATE stock_imports SET rows_failed = rows_failed + $3,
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
 * finds they're no longer a member with a role allowed to import stock
 * counts (AGENTS.md: "Authority at run time").
 */
export async function refuseStockImport(client: Client, orgId: string, importId: string, reason: string): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
    await client.query(
      `UPDATE stock_import_rows SET status = 'refused', error = $3 WHERE org_id = $1 AND import_id = $2 AND status = 'pending'`,
      [orgId, importId, reason]
    );
    await client.query(`UPDATE stock_imports SET status = 'refused', finished_at = now() WHERE org_id = $1 AND import_id = $2`, [
      orgId,
      importId,
    ]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

export interface StockImportStatus {
  importId: string;
  status: "processing" | "done" | "refused";
  totalRows: number;
  rowsDone: number;
  rowsFailed: number;
  finished: boolean;
  failures: { rowNumber: number; error: string }[];
}

const MAX_FAILURES_SHOWN = 20;

export async function getStockImportStatus(client: Client, orgId: string, importId: string): Promise<StockImportStatus | null> {
  const { rows: importRows } = await client.query<{
    status: "processing" | "done" | "refused";
    total_rows: number;
    rows_done: number;
    rows_failed: number;
  }>(`SELECT status, total_rows, rows_done, rows_failed FROM stock_imports WHERE org_id = $1 AND import_id = $2`, [orgId, importId]);
  if (importRows.length === 0) return null;
  const { rows: failureRows } = await client.query<{ row_number: number; error: string }>(
    `SELECT row_number, error FROM stock_import_rows WHERE org_id = $1 AND import_id = $2 AND status IN ('failed', 'refused') AND error IS NOT NULL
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
