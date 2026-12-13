import type { Client } from "pg";

export interface CompanyPlaybook {
  salesTargets: string;
  productTerms: string;
  signoffSteps: string;
}

/** Tight length limits (prompt 5): this text is rendered straight into a
 * skill a model loads, so it stays short and bounded even once per-field
 * validation also applies at the tool's input schema. */
export const PLAYBOOK_FIELD_MAX_LENGTH = 2000;

export const DEFAULT_PLAYBOOK: CompanyPlaybook = {
  salesTargets: "",
  productTerms: "",
  signoffSteps: "",
};

export async function getCompanyPlaybook(client: Client, orgId: string): Promise<CompanyPlaybook> {
  const { rows } = await client.query<{ sales_targets: string; product_terms: string; signoff_steps: string }>(
    "SELECT sales_targets, product_terms, signoff_steps FROM company_playbook WHERE org_id = $1",
    [orgId]
  );
  if (rows.length === 0) return DEFAULT_PLAYBOOK;
  return { salesTargets: rows[0].sales_targets, productTerms: rows[0].product_terms, signoffSteps: rows[0].signoff_steps };
}

export interface CompanyPlaybookPatch {
  salesTargets?: string;
  productTerms?: string;
  signoffSteps?: string;
}

/**
 * Upserts a company's playbook row, filling in whatever isn't being changed
 * with its current value (or the default, for a company's first write).
 * Same one-statement shape as updateCompanySettings, for the same reason:
 * no concurrent read ever sees a half-written row.
 */
export async function updateCompanyPlaybook(client: Client, orgId: string, patch: CompanyPlaybookPatch): Promise<CompanyPlaybook> {
  const current = await getCompanyPlaybook(client, orgId);
  const next: CompanyPlaybook = {
    salesTargets: patch.salesTargets ?? current.salesTargets,
    productTerms: patch.productTerms ?? current.productTerms,
    signoffSteps: patch.signoffSteps ?? current.signoffSteps,
  };
  await client.query(
    `INSERT INTO company_playbook (org_id, sales_targets, product_terms, signoff_steps, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (org_id) DO UPDATE SET
       sales_targets = EXCLUDED.sales_targets,
       product_terms = EXCLUDED.product_terms,
       signoff_steps = EXCLUDED.signoff_steps,
       updated_at = now()`,
    [orgId, next.salesTargets, next.productTerms, next.signoffSteps]
  );
  return next;
}
