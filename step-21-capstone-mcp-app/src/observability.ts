/**
 * Prompt 5's custom spans: a single, dependency-free helper around the
 * three kinds of work this server does off the request's own call stack —
 * a database round trip, a queue batch, a Workflow run — logged the same
 * JSON-per-line way as audit.ts's tool-call log, so Workers Logs can filter
 * on `span` the same way it filters on `audit`. See OBSERVABILITY.md.
 *
 * This isn't a full OpenTelemetry SDK: Workers' own dashboard already draws
 * a request's sub-request waterfall from `observability.enabled` in
 * wrangler.jsonc, and adding the real @opentelemetry/api package would mean
 * carrying its context-propagation machinery through a stateless Worker
 * that forks a new object graph per request — more than this step's
 * `console.log`-based logging needs. `span` and `durationMs` here are named
 * to match an OTel span's own vocabulary, so a later step could swap this
 * helper for a real exporter without renaming every call site.
 */
export interface SpanAttributes {
  [key: string]: string | number | boolean | undefined;
}

export async function withSpan<T>(name: string, attributes: SpanAttributes, fn: () => Promise<T>): Promise<T> {
  const startedAt = performance.now();
  try {
    const result = await fn();
    logSpan(name, performance.now() - startedAt, "ok", attributes);
    return result;
  } catch (err) {
    logSpan(name, performance.now() - startedAt, "error", attributes, err);
    throw err;
  }
}

function logSpan(name: string, durationMs: number, result: "ok" | "error", attributes: SpanAttributes, err?: unknown): void {
  console.log(
    JSON.stringify({
      span: name,
      durationMs: Math.round(durationMs),
      result,
      ...attributes,
      // Message only, never the error object: the same secret-hygiene rule
      // db.ts's own connection-error listener follows (a driver's thrown
      // error can carry the resolved connection string, including the
      // connector role's password).
      ...(err ? { errorMessage: err instanceof Error ? err.message : String(err) } : {}),
    })
  );
}
