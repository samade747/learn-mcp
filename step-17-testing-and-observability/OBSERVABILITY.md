# Observability

Where to look when something breaks on the deployed `learn-mcp-step-17`
Worker, and what each log line means.

## Workers Logs (the first place to look)

`wrangler.jsonc`'s `observability.enabled: true` turns on Workers Logs for
every invocation: in the Cloudflare dashboard, **Workers & Pages →
learn-mcp-step-17 → Logs**, or live from a terminal with:

```bash
npx wrangler tail --format pretty
```

Every invocation's dashboard entry already includes a sub-request timeline
(the platform's own request waterfall — its outbound fetches, D1/KV/Hyperdrive
calls, Durable Object calls), with no extra code needed. That timeline is the
right place to see where a single slow request actually spent its time; the
structured log lines below are for searching and grouping across many
requests instead.

## The three kinds of structured JSON log line

All three are plain `console.log(JSON.stringify(...))` lines — this step
doesn't add an OpenTelemetry SDK (see `src/observability.ts`'s own doc
comment for why: a real OTel exporter's context-propagation machinery is
more than a stateless, per-request Worker needs, and `span`/`durationMs`
are named to match OTel's own vocabulary so a later step could swap this
helper for a real exporter without renaming every call site). Workers Logs
lets you filter on a JSON field directly, so each kind below is searchable
on its own.

### 1. `audit` — one line per tool call

Written by `src/audit.ts`'s `logAudit`, from the single `registerTool`
wrapper in `src/index.ts` (prompt 6) that every one of the 29 tools goes
through:

```json
{"audit":{"orgId":"org-demo-stockroom","userId":"user_abc","tool":"create_order","at":"2026-12-19T06:00:00.000Z","durationMs":142,"result":"ok"}}
```

On failure, `result` is `"error"` and an `errorType` field is added — a
coarse category (`forbidden`, `rate_limited`, `invalid_input`,
`confirmation_required`, `http_<code>`, `tool_error`, or a thrown error's
own constructor name like `TypeError`), computed by `classifyError` in
`src/audit.ts`. **Never** the tool's arguments, its result content, or a
raw error message — those are exactly where a secret, a full email, or
another company's data would leak into a log line nobody meant to read
that closely. To find every failure of one kind this week:

```
audit.result:"error" audit.errorType:"forbidden"
```

### 2. `span` — one line per database connection, queue batch or workflow run

Written by `src/observability.ts`'s `withSpan`, wired into:

- `src/db.ts`'s `withDb` — every single Postgres connection this Worker
  opens, tool calls and background work alike (`forTenant` and
  `withTenantConnection` both go through it), as `db.connection`.
- the `queue()` handler in `src/index.ts` — one span per batch, named
  `queue.imports` or `queue.events`, with `queue` (the queue's name) and
  `messageCount` as attributes.
- `SalesReportWorkflow.run()` in `src/report-workflow.ts` — one span named
  `workflow.sales_report` per **invocation**, not per finished report. The
  Workflows engine re-runs `run()` from the top on every resume after a
  pause (`step.do`'s own memoization is what skips the steps already
  finished), so a report that waited for approval shows up as more than
  one short span. For a report's true end-to-end duration across that
  pause, use Cloudflare's own Workflows dashboard (**Workers & Pages →
  learn-mcp-step-17 → Workflows**) instead, which already tracks each named
  step (`resolve-tenant`, `start-report`, `fetch-orders`, ...) individually.

```json
{"span":"db.connection","durationMs":38,"result":"ok"}
{"span":"queue.imports","durationMs":612,"result":"ok","queue":"learn-mcp-step-17-order-imports","messageCount":10}
{"span":"workflow.sales_report","durationMs":890,"result":"error","reportId":"...","orgId":"org-demo-stockroom","errorMessage":"..."}
```

A span's `errorMessage` (present only on `result: "error"`) is the thrown
error's own `.message` — never the error object itself, the same rule
`withDb`'s connection-error listener already follows, because some `pg`
driver internals attach the resolved connection config (connector role,
password included) to a thrown or emitted error object.

### 3. Plain `console.error` lines — infrastructure noise, not failures

`Postgres connection error: <message>` lines come from `withDb`'s own
`client.on("error", ...)` listener. **A line like this by itself does not
mean a request failed** — Neon/Hyperdrive closing a socket after a
request's own connection already finished its work is common and benign
(see the recurring `pg-cloudflare` "This socket has been closed" noise in
this project's own test runs). Only trust `audit.result:"error"` or
`span.result:"error"` to mean something actually broke; use this line only
as a secondary signal when one of those is also present.

## A worked example: "a tool call is slow"

1. Search Workers Logs for `audit.tool:"get_sales_summary"` to see its
   `durationMs` history and spot the slow ones.
2. Open that request's own dashboard entry to see its sub-request
   waterfall — is the time in the database, or in building the response?
3. Cross-reference with `span.name:"db.connection"` around the same
   timestamp: a `db.connection` span taking far longer than the tool's own
   `audit` duration usually means Neon's compute was cold-starting (this
   project's own `vitest.config.ts` comment documents the same pattern for
   test runs against a freshly created branch).

## A worked example: "an import or report silently never finished"

1. `span.name:"queue.imports"` (or `workflow.sales_report`) around when it
   was started — did the span even run, and did it end in `ok` or `error`?
2. If a `queue.imports` span never appears at all, the message was never
   delivered — check the dead-letter queue
   (`learn-mcp-step-17-order-imports-dlq`) in the Cloudflare dashboard's
   Queues page.
3. For a report, check the Workflows dashboard directly: a run stuck on
   `wait-for-approval` is working as designed (it waits up to 24 hours for
   `approve_report`), not broken.

## What this does not cover

- No distributed trace ties a tool call's `audit` span to the `span` lines
  its own database call produced — they're correlated by timestamp and
  `orgId`/`reportId`, not a shared trace id, since that would mean adding a
  real tracing SDK's context propagation (see `src/observability.ts`'s own
  comment). Cloudflare's per-request sub-request waterfall already covers
  the common case (one request, in-process) without it.
- Durable Object (`UserState`, `CompanyEvents`) calls have no `span` of
  their own yet — they're small, in-memory/SQLite-backed operations with no
  external round trip, and are covered by the `audit` line of whichever
  tool called them.
