import type { Client } from "pg";

export interface CompanySettings {
  currency: string;
  fiscalYearStart: string;
  salesThreshold: string;
}

/**
 * What a company gets before it ever writes its own settings row — never
 * inserted on a plain read, so get_company_settings stays a read-only call
 * even for a company that has never configured anything.
 */
export const DEFAULT_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStart: "01-01",
  salesThreshold: "0",
};

export async function getCompanySettings(client: Client, orgId: string): Promise<CompanySettings> {
  const { rows } = await client.query<{ currency: string; fiscal_year_start: string; sales_threshold: string }>(
    "SELECT currency, fiscal_year_start, sales_threshold FROM company_settings WHERE org_id = $1",
    [orgId]
  );
  if (rows.length === 0) return DEFAULT_SETTINGS;
  return { currency: rows[0].currency, fiscalYearStart: rows[0].fiscal_year_start, salesThreshold: rows[0].sales_threshold };
}

export interface CompanySettingsPatch {
  currency?: string;
  fiscalYearStart?: string;
  salesThreshold?: number;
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
    fiscalYearStart: patch.fiscalYearStart ?? current.fiscalYearStart,
    salesThreshold: patch.salesThreshold !== undefined ? String(patch.salesThreshold) : current.salesThreshold,
  };
  await client.query(
    `INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id) DO UPDATE SET
       currency = EXCLUDED.currency,
       fiscal_year_start = EXCLUDED.fiscal_year_start,
       sales_threshold = EXCLUDED.sales_threshold,
       updated_at = now()`,
    [orgId, next.currency, next.fiscalYearStart, next.salesThreshold]
  );
  return next;
}
