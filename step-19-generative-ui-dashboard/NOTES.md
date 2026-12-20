Live `/mcp` URL (production): https://learn-mcp-step-19.aibazarad.workers.dev/mcp
Staging `/mcp` URL: https://learn-mcp-step-19-staging.aibazarad.workers.dev/mcp

## A different Cloudflare account, and a second Neon project pair

Steps 1-18 all lived on one Cloudflare account (`aicodeshub`) and one Neon
project pair (`learn-mcp` / `learn-mcp-enterprise`). Both hit a free-plan
resource cap at step 18 — Neon's 10-branches-per-project limit (step 18
alone needed 4 of the remaining slots: its own branch plus a staging
branch, times shared and enterprise) and Cloudflare's 10-Hyperdrive-
configs-per-account limit (step 18 already used 8; step 19's own
production+staging pair would have needed 2 more). Rather than delete any
earlier, still-gradeable step's resources (`docs/costs-and-cleanup.md`
explicitly says not to, and never by asking an agent to do it), step 19
onward uses:

- A second Cloudflare account (`aibazarad` subdomain) — its own
  `CLOUDFLARE_API_TOKEN_STEP19` / `CLOUDFLARE_ACCOUNT_ID_STEP19` secrets in
  `.github/workflows/step-19.yml`, instead of the shared
  `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` every earlier step uses.
- A second Neon project pair (`learn-mcp-2` / `learn-mcp-enterprise-2`),
  each with its `main` branch carrying every migration through 0018
  applied once, then `step-19` and `step-19-staging` forked from there —
  same shape as the original pair, just a fresh lineage.

A newly-created Neon project's default compute ceiling
(`autoscaling_limit_max_cu`) turned out to be 0.25 CU, not the 2 CU every
earlier step's project has — found the hard way when `npm test` took 88
minutes and failed 32 tests with "Network connection lost" errors instead
of its usual ~3 minutes, because the compute couldn't scale up under the
test suite's concurrent connection load. Fixed with
`update_postgres_endpoint` on all 4 new computes (step-19 and
step-19-staging, shared and enterprise) before testing again — back to the
normal ~3 minute run with the usual one or two cold-start-flaky tests, not
a real regression (see step 17's own notes on the same Neon
scale-to-zero behavior).

The `app_connector` role on a freshly-migrated database also still has
`0005_create_connector_role.sql`'s literal placeholder password
(`changeme-run-ALTER-ROLE-immediately-after-this-migration`) until you
rotate it — done here with `ALTER ROLE app_connector WITH PASSWORD
'<fresh secret>'` against all 4 new branches individually, since each
Neon branch has its own independent copy of the roles table once forked,
rotating it on `main` after the fork doesn't touch branches already split
off from it.

## Dashboard design: intents, widgets, and a shared widget library

`widgets/shared/` holds the library the five widgets are built from, not
just a conceptual grouping: `useWidgetResult.ts` (the useApp/useHostStyles/
ontoolresult wiring every widget needs), `DataTable.tsx` (columns inferred
from a row's own keys unless the caller supplies labels), `BarChart.tsx`,
`StatusBadge.tsx` and the new `KpiCard.tsx`. `orders-table`, `sales-chart`
and `task-status` were refactored to compose these instead of each
reimplementing a table or bar chart; `kpi-row` (new, bound to the new
`get_dashboard_overview` tool) is the first widget built entirely from
shared pieces. Since `scripts/build-widgets.mjs` bundles each
`widgets/<name>/main.tsx` independently with esbuild, a shared source
directory costs nothing at runtime — every widget still ships as one
self-contained `ui://` HTML file with no cross-widget dependency at
render time, just at build time.

`get_dashboard_overview(period?)` is one flexible snapshot tool (period:
`this_month` | `last_month` | `this_quarter` | `last_quarter` | `this_year`,
default `this_month`) rather than five narrow ones — AGENTS.md's tool-design
guidance favors fewer, parameterized tools. It returns total revenue, order
count, the best-selling product, and (only for `this_month`, the only
period `checkAndRecordThresholdEvent` in `src/events.ts` actually measures
against) how revenue compares to the company's sales-alert threshold.

Three book lessons from the dashboard's own design review are now concrete
code decisions, not just notes:

- **Lesson 20.10 ("fixed, approved parts vs. open screens"):** the widget
  library is fixed — the model picks among five known widgets
  (`registerAppResource`'s five `ui://widgets/*.html` entries), it never
  generates arbitrary HTML. `DataTable`'s column inference still only
  renders data the server already decided to send, not markup.
- **Lesson 20.4 ("who does a click act as"):** `OrderForm`'s submit button
  calls `create_order` through `app.callServerTool`, which runs server-side
  as the signed-in user via the verified token (AGENTS.md's tenant-context
  rule) — the widget never sends an org or user id of its own for the
  server to trust.
- **Lesson 20.7 ("what if the data holds page code"):** `DataTable` renders
  every cell through JSX text interpolation (`{String(value)}`), never
  `dangerouslySetInnerHTML` — grep confirms that string appears nowhere
  under `widgets/`. A policy document, customer name or playbook field that
  reads like an instruction (eval D20 in `evals/prompts.json`, mirroring
  `search_sales_policy`'s own fenced-untrusted-text handling) renders as
  inert text in every widget, the same way `fenceUntrusted` already keeps
  it inert in tool text.

`evals/prompts.json` replaces step 17/18's 30-prompt set (which tested this
server's non-widget tools) with this step's own 20 dashboard-focused
prompts (D01-D20, this step's README prompt 5), each with an
`expectedWidget` that `scripts/evals.mjs` now checks against the chosen
tool's actual bound widget (read back from `tools/list`'s own
`_meta.ui.resourceUri`, not re-declared) — so a run can fail on picking the
right tool with the wrong (or missing) widget, not just the wrong tool.

## Environments

Same shape as step 18: `dev` (local only), `staging`
(`learn-mcp-step-19-staging`, its own D1/KV/Hyperdrive×2/queues×3/Neon
branches×2), `production` (`learn-mcp-step-19`, same). CI:
`.github/workflows/step-19.yml`, same four-job shape as step 18's
(`test` → `deploy-staging` → `eval-staging` → `deploy-production`, the
last gated on the shared `production` GitHub Environment's
required-reviewer rule).

## Cross-client manual pass (staging)

`npm run evals` is blocked the same way step 18's was — the Anthropic
account's credits are exhausted — so the real evaluation of
`evals/prompts.json`'s 20 dashboard prompts (D01-D20) is the manual pass in
`evals/manual-pass.md`, run by hand in both claude.ai and ChatGPT against
`learn-mcp-step-19-staging`. Result: **20/20 pass in both clients**
(several of those are *correct rejections* — D11-D13 and D18 hardcode ids
from the old demo seed, which correctly don't exist in this real tenant;
see `manual-pass.md`'s own note on this).

Two real things came out of running it, not just a clean checklist:

- **A seeding gap, not a tool bug.** The very first D01 attempts
  (`"give me a quick snapshot"`) kept calling `get_sales_summary` +
  `list_orders` + `get_company_settings` separately instead of the new
  `get_dashboard_overview` — looked like a tool-choice failure at first,
  survived a description rewrite and even a full connector reconnect
  unchanged, and turned out to be something else entirely:
  `step-19-staging`'s setup had only ever seeded sales data into an
  unlinked placeholder org (`org-demo-stockroom`, from a seed script run
  with no real `org_id` argument), never into the actual signed-in test
  account's own company. A direct query against the business database
  (24 orders, all under `org-demo-stockroom`, zero under any real
  organization id from the auth database) confirmed it before chasing the
  tool description any further. Fixed with `node db/seed-company.mjs
  <real-org-id>`, after which `get_dashboard_overview` was chosen
  correctly on the very next attempt, in both clients. The lesson: a tool
  a model keeps avoiding isn't always a prompt-engineering problem — check
  that the data behind it actually exists for the account you're testing
  with before rewriting the description a third time.
- **One real cross-client tool-choice difference (D06).** Asked "what's
  selling best this year", ChatGPT chose `get_dashboard_overview`
  (`period: "this_year"`) over the eval's own expected
  `answer_business_question` (`top_products`) — still a correct answer
  (Office Chair, $112,500), just a single figure rather than
  `top_products`' ranked list of several. Not a bug, but a genuine
  difference worth knowing about: a tool description that says "use this
  instead of X" for one phrasing can still win over a more specific tool
  for an adjacent phrasing it wasn't written to rule out.

## Reflection: where generative UI helped, where a fixed UI would be better

**Helped.** The KpiRow/DataTable/BarChart library (see "Dashboard design"
above) turned out to matter most exactly where the ten-plus intents
genuinely differ in *shape*, not just content: a snapshot needs a handful
of big numbers side by side, a trend needs bars, a list needs rows and
columns, a form needs inputs. Building that as one shared library instead
of four unrelated widgets meant adding the fifth (KpiRow) was almost all
reuse — `useWidgetResult`, `DataTable` and `BarChart` already existed, I
only wrote `KpiCard` and the 25-line `main.tsx` that composes them. The
model choosing which of five known shapes fits a question, rather than one
fixed dashboard page trying to show everything at once, is the actual
point of this step: "most orders this month" and "compare Q3 to Q4" are
different questions with different right answers, and a single static
page can't be both a table and a side-by-side KPI comparison without
either being cluttered most of the time or missing detail some of the
time.

**A fixed UI would have been better for:** anything the model has to get
exactly right with no room for a wrong guess. `get_dashboard_overview`'s
`period` argument is a five-value enum precisely because a free-text date
range would let the model's phrasing-to-range mapping drift, and even so,
D06 shows a model can still reach for the *wrong tool* among several
reasonable ones for an ambiguous phrasing — a fixed "Top products this
year" button bound to exactly one tool call has no such ambiguity. The
member-removal flow (D18's `remove_member`) is the same point: a
destructive action behind a chat intent is only as safe as the model
correctly parsing which account the user meant, where a fixed admin page
with an actual dropdown of real members removes that whole class of
mistake by construction. Generative UI earns its place for *exploration*
("how are we doing", "show me X") and loses it for *precise, consequential
actions* ("remove this specific person") — which is exactly AGENTS.md's
own confirmation-and-elicitation rule for destructive tools, seen from the
UI side rather than the API side.

## Reflection

What I learned: a parameterized "snapshot" tool (`get_dashboard_overview`'s
`period` enum) is a better fit than several narrow tools when the same
question keeps coming back with only one thing changing — and that a
genuinely shared widget library (not four widgets that happen to look
similar) means a fifth widget costs almost nothing once the first four
exist.

What was hard, and how I got past it: `get_dashboard_overview` kept losing
to three older tools in ChatGPT no matter how I reworded its description,
even across a full connector reconnect — which looked like a prompt-
engineering problem I needed to keep tuning. It wasn't one. A direct SQL
query against the staging database showed the real cause: this step's own
demo data had only ever been seeded into an unlinked placeholder org, never
into the real signed-in account's company, so there was nothing for the
new tool to return in the first place. I stopped rewriting the description
and seeded the actual org instead (`db/seed-company.mjs <real-org-id>`),
and the very next attempt, in both clients, called it correctly. The
lesson was to check what the tool can actually see before assuming the
words describing it are the problem.

What I'll learn next on my own: how to make a multi-call comparison (D03's
"this quarter vs. last quarter", two separate `get_dashboard_overview`
calls rendering two separate Kpi Rows) read as one coherent side-by-side
view instead of two stacked cards, since MCP Apps ties one widget to one
tool call and has no built-in idea of "these two results belong together."
