/**
 * Prompt 6's audit log: one structured line per authenticated tool call,
 * written with console.log so it lands in `wrangler tail`/the dashboard's
 * live logs — no new storage to provision for this step. Deliberately
 * minimal: who, which tool, when, and whether it succeeded. Never the
 * tool's arguments or its result content, which is exactly where a
 * secret, a full email, or another person's data would end up if this
 * logged more than it needs to.
 */
export interface AuditEntry {
  orgId: string;
  userId: string;
  tool: string;
  at: string;
  result: "ok" | "error";
}

export function logAudit(orgId: string, userId: string, tool: string, result: "ok" | "error"): void {
  const entry: AuditEntry = { orgId, userId, tool, at: new Date().toISOString(), result };
  console.log(JSON.stringify({ audit: entry }));
}
