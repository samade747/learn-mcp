/**
 * Prompt 6's audit log, extended by prompt 5 (observability) with timing
 * and a coarse error type: one structured line per authenticated tool
 * call, written with console.log so it lands in `wrangler tail` and the
 * dashboard's Workers Logs — no new storage to provision for this step.
 * Deliberately minimal: who, which tool, when, how long it took, whether
 * it succeeded, and (on failure) a coarse category — never the tool's
 * arguments, its result content, or a raw error message, which is exactly
 * where a secret, a full email, or another person's data would end up if
 * this logged more than it needs to. See OBSERVABILITY.md.
 */
export interface AuditEntry {
  orgId: string;
  userId: string;
  tool: string;
  at: string;
  durationMs: number;
  result: "ok" | "error";
  errorType?: string;
}

export function logAudit(
  orgId: string,
  userId: string,
  tool: string,
  durationMs: number,
  result: "ok" | "error",
  errorType?: string
): void {
  const entry: AuditEntry = {
    orgId,
    userId,
    tool,
    at: new Date().toISOString(),
    durationMs: Math.round(durationMs),
    result,
    ...(errorType ? { errorType } : {}),
  };
  console.log(JSON.stringify({ audit: entry }));
}

/**
 * A coarse, non-sensitive category for a thrown error or a tool's own
 * `isError` result — enough to group failures in a Workers Logs query
 * ("show me every rate_limit this week") without the raw message, which
 * can carry a SQL fragment, a file path, or other detail not meant for a
 * log line. Tool handlers that return a controlled error prefix their
 * text with an HTTP-style code (see AGENTS.md's "clear, recoverable
 * errors" convention); everything else is classified by the thrown
 * value's own constructor name.
 */
export function classifyError(thrown: unknown, resultText?: string): string {
  if (resultText) {
    const match = /^(\d{3}):/.exec(resultText);
    if (match) {
      const code = match[1];
      if (code === "403") return "forbidden";
      if (code === "429") return "rate_limited";
      if (code === "400") return "invalid_input";
      return `http_${code}`;
    }
    if (/\bconfirm\b/i.test(resultText) || /\btype .* to confirm\b/i.test(resultText)) return "confirmation_required";
    return "tool_error";
  }
  if (thrown instanceof Error) return thrown.name || "Error";
  return "unknown_error";
}
