import type { Client } from "pg";

export interface CompanySettings {
  currency: string;
  lowStockAlertPct: string;
  approvalRequiredAboveCents: number;
}

/**
 * What a company gets before it ever writes its own settings row — never
 * inserted on a plain read, so get_company_settings stays a read-only call
 * even for a company that has never configured anything.
 */
export const DEFAULT_SETTINGS: CompanySettings = {
  currency: "USD",
  lowStockAlertPct: "20",
  approvalRequiredAboveCents: 0,
};

export async function getCompanySettings(client: Client, orgId: string): Promise<CompanySettings> {
  const { rows } = await client.query<{ currency: string; low_stock_alert_pct: string; approval_required_above_cents: number }>(
    "SELECT currency, low_stock_alert_pct, approval_required_above_cents FROM company_settings WHERE org_id = $1",
    [orgId]
  );
  if (rows.length === 0) return DEFAULT_SETTINGS;
  return {
    currency: rows[0].currency,
    lowStockAlertPct: rows[0].low_stock_alert_pct,
    approvalRequiredAboveCents: rows[0].approval_required_above_cents,
  };
}

export interface CompanySettingsPatch {
  currency?: string;
  lowStockAlertPct?: number;
  approvalRequiredAboveCents?: number;
}

/**
 * Upserts a company's settings row, filling in whatever isn't being
 * changed with its current value (or the default, for a company's very
 * first write). One statement, so a concurrent read never sees a
 * half-written row.
 */
export async function updateCompanySettings(client: Client, orgId: string, patch: CompanySettingsPatch): Promise<CompanySettings> {
  const current = await getCompanySettings(client, orgId);
  const next: CompanySettings = {
    currency: patch.currency ?? current.currency,
    lowStockAlertPct: patch.lowStockAlertPct !== undefined ? String(patch.lowStockAlertPct) : current.lowStockAlertPct,
    approvalRequiredAboveCents: patch.approvalRequiredAboveCents ?? current.approvalRequiredAboveCents,
  };
  await client.query(
    `INSERT INTO company_settings (org_id, currency, low_stock_alert_pct, approval_required_above_cents, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id) DO UPDATE SET
       currency = EXCLUDED.currency,
       low_stock_alert_pct = EXCLUDED.low_stock_alert_pct,
       approval_required_above_cents = EXCLUDED.approval_required_above_cents,
       updated_at = now()`,
    [orgId, next.currency, next.lowStockAlertPct, next.approvalRequiredAboveCents]
  );
  return next;
}
