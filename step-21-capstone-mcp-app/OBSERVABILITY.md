# Observability

## Workers Logs (the first place to look)

Every request and every `console.log`/`console.error` this Worker emits
is visible in the Cloudflare dashboard (Workers & Pages → the Worker →
Logs) or by running `wrangler tail` from this folder. Structured
`console.log` calls below print one JSON object per line, so Workers Logs'
own filter can match on a field (`span`, `audit.tool`, `audit.result`)
rather than free text.

## The three kinds of structured JSON log line

1. **`{"audit": {...}}`** — one line per tool call (`src/audit.ts`'s
   `logAudit`, called from `buildServer()`'s `registerTool` wrapper in
   `src/index.ts`): `orgId`, `userId`, `tool`, `at` (ISO timestamp),
   `durationMs`, `result` (`"ok"` or `"error"` — never a free-text reason),
   and `errorType` only on failure (`classifyError`'s coarse
   classification: `forbidden`, `rate_limited`, `invalid_input`,
   `confirmation_required`, a thrown error's own `name`, or
   `unknown_error` — never the error's own message, which could carry a
   secret).
2. **`{"span": ...}`** — one line per traced operation (`src/observability.ts`'s
   `withSpan`), currently wrapping every database connection
   (`"db.connection"`, in `db.ts`'s `withDb`) and the queue consumer
   (`"queue.imports"`, in `index.ts`'s `queue()` handler), each with its
   own `durationMs` and `result`.
3. **`Postgres connection error: ...` / `MCP handler error: ...`** — plain
   `console.error` lines for failures that aren't a single tool call's own
   fault: a dropped Neon connection (harmless if it fires after the
   request already completed — an idle-socket-close race, `src/db.ts`'s
   own comment), or an internal error the MCP SDK itself caught before it
   ever reached a tool (`createMcpHandler`'s `onerror` option, wired in
   `index.ts`'s `/mcp` route — without it, a bug like a missing
   `REQUEST_STATE_SECRET` is completely invisible: no console output, no
   stack trace, just a generic `-32603` on the client's end).

## A worked example: "a tool call is slow"

Filter Workers Logs for `audit` and sort by `durationMs`. Every tool call
shows up here, including read tools (rate-limited separately from writes,
but still audited) — a consistently slow `list_stock` or
`get_dashboard_overview` points at the Neon round trip, not the Worker
itself; cross-check against the matching `db.connection` span's own
`durationMs` from the same request.

## A worked example: "an import silently never finished"

`get_import_status` is always available to check (`bulk_import_stock_count`
doesn't need to still be running) and reports `rowsDone`/`rowsFailed`
against `totalRows`, plus up to 20 failed rows with their reasons. If a
whole batch never even reached `processStockImportBatch` (stuck
`"processing"` with the total untouched), check Workers Logs for
`queue.imports` spans with `"result":"error"` — the consumer logs
`"Import batch failed, will retry:"` before Cloudflare's own retry/DLQ
mechanics take over.

## What this does not cover

- No distributed tracing across the queue boundary: a `span` for the tool
  call that enqueued a batch and the `span` for the consumer that
  processed it share no trace id, only an `importId` a human has to
  correlate by eye.
- No alerting: nothing pages anyone when `audit.result` is `"error"` at an
  unusual rate, or when a `db.connection` span's `durationMs` spikes —
  Workers Logs is read reactively, not watched automatically.
- No metrics on which tools or widgets the model actually chooses for a
  given kind of question — `scripts/evals.mjs`'s prompt set is the manual
  stand-in for that, run by hand before each release rather than
  continuously.
