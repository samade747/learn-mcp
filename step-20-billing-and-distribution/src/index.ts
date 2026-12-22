import { McpServer, createMcpHandler, inputRequired } from "@modelcontextprotocol/server";
import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { z } from "zod";
import { requireMcpAuth } from "@better-auth/mcp";
import { registerAppTool, registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { createAuth, type AuthEnv } from "./auth";
import { renderAcceptInvitationPage, renderConsentPage, renderSignInPage } from "./pages";
import { forTenant, withTenantConnection, type DbEnv } from "./db";
import { getRole, getTierAndBinding, resolveTenant, tenantKey, tenantObjectName, type TenantContext, type TenantEnv } from "./tenant";
import { UserState } from "./user-state";
import { getCompanySettings, updateCompanySettings, type CompanySettings } from "./settings";
import { updateCompanyPlaybook, PLAYBOOK_FIELD_MAX_LENGTH } from "./playbook";
import { createSkillsSource } from "./skills";
import { embed } from "./embeddings";
import { parsePolicyDocument } from "./policy-parser";
import { SIMILARITY_THRESHOLD, findProducts, replacePolicyDocument, searchSalesPolicy } from "./search";
import {
  BUSINESS_QUESTION_IDS,
  BUSINESS_QUESTIONS,
  COMPARABLE_QUESTION_IDS,
  answerBusinessQuestion,
  compareDesigns,
  createOrder,
  describeSchema,
  DASHBOARD_PERIODS,
  getDashboardOverview,
  getSalesSummary,
  listOrderFormOptions,
  listOrders,
  type BusinessQuestionId,
  type ComparableQuestionId,
  type DashboardPeriod,
} from "./sales";
import {
  failImportBatch,
  getImportStatus,
  parseImportCsv,
  processImportBatch,
  refuseImport,
  startImport,
  type ImportBatchMessage,
} from "./imports";
import { cancelReport, getReportStatus } from "./reports";
import { SalesReportWorkflow, type SalesReportParams } from "./report-workflow";
import {
  checkAndRecordThresholdEvent,
  findStuckEvents,
  getOutboxEvent,
  listRecentEvents,
  markEventDispatched,
  recordOrderCreatedEvent,
  type EventType,
  type SalesThresholdReachedPayload,
} from "./events";
import { CompanyEvents, deliverWebhook, validateWebhookUrl, type EventSubscription } from "./company-events";
import { toolScopeChallenge } from "./scopes";
import { fenceUntrusted } from "./untrusted";
import { classifyError, logAudit } from "./audit";
import { withSpan } from "./observability";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { createConfirmationCodec, requireConfirmation, type ConfirmationState } from "./confirm";
import {
  PAYABLE_PLANS,
  PLAN_LIMITS,
  checkPlanAndUsage,
  getCachedCompanyPlan,
  handleStripeWebhook,
  startPlanCheckout,
  type BillingEnv,
  type PayablePlanId,
} from "./billing";
import { CompanyBilling } from "./company-billing";
import billingStatusWidget from "../dist/widgets/billing-status.html";

export { CompanyBilling };

export { CompanyEvents };

/** A queue message carries only enough to re-read the rest from the
 * company's own outbox (not the full payload) — the same "small message,
 * re-read the row" shape step 12's ImportBatchMessage uses. */
interface EventQueueMessage {
  orgId: string;
  eventId: string;
}

// Built by `npm run build:widgets` (predev/predeploy/pretest — scripts/build-widgets.mjs)
// from widgets/<name>/main.tsx into a self-contained HTML string; the "Text"
// rule in wrangler.jsonc is what lets this import pull in raw file content.
import ordersTableWidget from "../dist/widgets/orders-table.html";
import salesChartWidget from "../dist/widgets/sales-chart.html";
import orderFormWidget from "../dist/widgets/order-form.html";
import taskStatusWidget from "../dist/widgets/task-status.html";
import kpiRowWidget from "../dist/widgets/kpi-row.html";

// Wrangler requires a Durable Object class to be exported from the Worker's
// main module (this file, per wrangler.jsonc's "main") — re-exporting it
// from where it's actually defined (src/user-state.ts) satisfies that
// without moving the class itself here.
export { UserState };
// Same requirement as UserState above: Wrangler resolves a bound Workflow's
// class_name from this main module, not from src/report-workflow.ts
// directly.
export { SalesReportWorkflow };

interface Env extends AuthEnv, DbEnv, TenantEnv, BillingEnv {
  // The dedicated "enterprise" tier's own database — optional in the type
  // because only a server with at least one dedicated-tier company binds
  // it, but forTenant() looks it up by name, not by this field directly.
  HYPERDRIVE_ENTERPRISE?: Hyperdrive;
  // Per-company settings cache, keyed by tenantKey(ctx, "settings").
  SETTINGS_KV: KVNamespace;
  // Embeds text for search_sales_policy and find_products (src/embeddings.ts).
  AI: Ai;
  // One object per signed-in user (step 11), named by tenantObjectName —
  // never by tool input. Holds a draft order and this user's rate-limit
  // counter; see src/user-state.ts.
  USER_STATE: DurableObjectNamespace<UserState>;
  // "test" selects the deterministic embedder (no network); unset or any
  // other value uses the real bge-m3 model. Only scripts/test.mjs sets
  // this, so `npm run dev` and the deployed Worker always use the real
  // model — a passage embedded with one and searched with the other would
  // never match, since embeddings from different models aren't comparable.
  EMBEDDINGS_MODE?: string;
  // Set to "true" only on whichever deployment is actually listed in
  // ChatGPT's plugin directory (DISTRIBUTION.md): upgrade_plan drops its
  // Checkout link/elicitation there (OpenAI's plugin guidelines, section
  // 5.1), while every plan-and-usage check still applies identically.
  CHATGPT_LISTING_MODE?: string;
  // Producer and consumer binding (step 12) for bulk_import_orders: the
  // tool sends batches of CSV rows here and answers immediately with an
  // import id; the same Worker's queue() handler below consumes them.
  ORDER_IMPORTS: Queue<ImportBatchMessage>;
  // The generate_sales_report Workflow (step 13): start_sales_report
  // creates an instance here, and approve_report looks one up by id to
  // send it the "report-approved" event its final step waits for.
  SALES_REPORT: Workflow<SalesReportParams>;
  // HMAC key for start_sales_report's multi-round-trip requestState (step
  // 14's multi-year confirmation) — see the createRequestStateCodec call
  // below. Separate from BETTER_AUTH_SECRET so the two can rotate
  // independently.
  REQUEST_STATE_SECRET: string;
  // Producer and consumer binding (step 15) for the outbox's events:
  // create_order enqueues a {orgId, eventId} pointer here right after its
  // transaction commits; the queue() handler below reads the full event
  // back from event_outbox and delivers it to any webhook subscriber.
  EVENTS: Queue<EventQueueMessage>;
  // One object per company (never per user — see src/company-events.ts),
  // holding every member's event subscription: which event types, and an
  // optional webhook URL to deliver them to.
  COMPANY_EVENTS: DurableObjectNamespace<CompanyEvents>;
  // One object per company (never per user -- same reason CompanyEvents
  // isn't per user), counting this company's tool calls against its
  // plan's monthly limit (prompt 4). See src/company-billing.ts.
  COMPANY_BILLING: DurableObjectNamespace<CompanyBilling>;
}

/**
 * The step 6 name for a request's tenant context, kept so existing tests
 * and tool handlers don't all need renaming — see src/tenant.ts for what
 * it actually resolves and why.
 */
export type Identity = TenantContext;

/**
 * This user's own UserState object — named from the verified company and
 * user ids (tenantObjectName), never from anything a tool's caller could
 * pass in, so there's no argument a tool input could carry to reach
 * another user's draft or rate limit.
 */
function getUserState(env: Env, identity: Pick<Identity, "orgId" | "userId">) {
  return env.USER_STATE.get(env.USER_STATE.idFromName(tenantObjectName(identity)));
}

/**
 * This company's own CompanyEvents object — named from the verified
 * company id only (tenantKey with no extra parts), never per user, since
 * both this step's events are company-wide. Used by subscribe_events and
 * by the queue consumer below (looked up from the event's own orgId,
 * never from a queue message's own say-so about who to notify).
 */
function getCompanyEvents(env: Env, orgId: string) {
  return env.COMPANY_EVENTS.get(env.COMPANY_EVENTS.idFromName(tenantKey({ orgId })));
}

/**
 * This company's own CompanyBilling object -- named from the verified
 * company id only, exactly like getCompanyEvents above (billing is
 * company-wide, never per user: one member's calls count against the
 * same monthly limit as any other's).
 */
function getCompanyBilling(env: Env, orgId: string) {
  return env.COMPANY_BILLING.get(env.COMPANY_BILLING.idFromName(tenantKey({ orgId })));
}

/**
 * Best-effort: enqueues a pointer to this outbox event for the queue
 * consumer to deliver. If `.send()` itself throws (the one failure mode
 * the outbox pattern exists for — the DB commit already succeeded), the
 * event is NOT lost: it just stays undispatched in event_outbox until
 * findStuckEvents' sweep (called from list_recent_events and
 * subscribe_events) re-enqueues it on this company's next call.
 */
async function enqueueEvent(env: Env, orgId: string, eventId: string): Promise<void> {
  try {
    await env.EVENTS.send({ orgId, eventId });
  } catch {
    // Swallowed on purpose — see the doc comment above.
  }
}

/** Re-enqueues any of this company's own outbox events whose queue send
 * never went out (see findStuckEvents and enqueueEvent's doc comments).
 * Called opportunistically from list_recent_events and subscribe_events,
 * never from a background job, since there's no cross-tenant cron here. */
async function sweepStuckEvents(env: Env, orgId: string): Promise<void> {
  const route = await getTierAndBinding(env, orgId);
  const stuck = await forTenant(env, { orgId, ...route }, (client) => findStuckEvents(client, orgId));
  for (const eventId of stuck) await enqueueEvent(env, orgId, eventId);
}

/**
 * Checked at the start of every write tool (step 11 README, prompt 5):
 * at most 20 write-tool calls per signed-in user per minute, enforced by
 * that user's own UserState object. Returns a tool result to return
 * immediately when the limit is hit, or null to proceed.
 */
async function enforceRateLimit(env: Env, identity: Identity) {
  const result = await getUserState(env, identity).checkRateLimit();
  if (result.allowed) return null;
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: `429: rate limit exceeded (20 write calls per minute per user). Try again in ${result.retryAfterSeconds}s.`,
      },
    ],
  };
}

function draftToStructured(draft: { customerId: number | null; items: { productId: number; quantity: number }[]; updatedAt: number | null }) {
  return { ...draft, updatedAt: draft.updatedAt === null ? null : new Date(draft.updatedAt).toISOString() };
}

/**
 * Cloudflare may run many copies of this Worker at once, and the 2026-07-28
 * MCP spec carries no session between requests, so this factory runs again
 * on every single request, building a brand-new McpServer each time.
 */
export function buildServer(env: Env, identity: Identity) {
  // Seals every destructive or irreversible tool's confirmation (src/confirm.ts,
  // SECURITY.md risk #4) with HMAC-SHA256, per AGENTS.md's "Confirmations"
  // rule: requestState that influences business logic must be
  // integrity-protected and bound to the company, user, tool and exact
  // arguments of the call it was minted for. One codec, one shared shape
  // (ConfirmationState), for every tool below — not one per tool — so there
  // is a single global requestState.verify hook to configure here.
  const confirmationCodec = createConfirmationCodec(env.REQUEST_STATE_SECRET);

  const server = new McpServer(
    { name: "learn-mcp-step-20", version: "1.0.0" },
    { requestState: { verify: (state, ctx) => confirmationCodec.verify(state, ctx) } }
  );

  // Prompt 6: one interception point, not 29 — every tool call gets a
  // read-tool rate limit (write tools already call enforceRateLimit
  // themselves) and an audit log line, without editing each tool's own
  // handler. registerAppTool (used by the widget-linked tools) calls this
  // same server.registerTool under the hood, so wrapping it here before
  // any tool is registered covers both registration paths uniformly.
  const rawRegisterTool = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: { annotations?: { readOnlyHint?: boolean } }, cb: (...args: unknown[]) => unknown) =>
    rawRegisterTool(name, config as never, (async (...args: unknown[]) => {
      // Prompt 4: the plan-and-usage gate on every tool call, checked
      // before any other work this call would do -- a company over its
      // limit, or on a plan that doesn't include this tool, never reaches
      // the real handler at all. get_my_plan itself is excluded
      // (UNMETERED_TOOLS, src/billing.ts).
      const refusal = await checkPlanAndUsage(env, identity.orgId, name, getCompanyBilling(env, identity.orgId));
      if (refusal) {
        return { isError: true, content: [{ type: "text", text: refusal }] };
      }
      if (config.annotations?.readOnlyHint) {
        const limited = await getUserState(env, identity).checkReadRateLimit();
        if (!limited.allowed) {
          return {
            isError: true,
            content: [{ type: "text", text: `429: rate limit exceeded (60 read calls per minute per user). Try again in ${limited.retryAfterSeconds}s.` }],
          };
        }
      }
      const startedAt = performance.now();
      let result: unknown;
      try {
        result = await cb(...args);
      } catch (err) {
        logAudit(identity.orgId, identity.userId, name, performance.now() - startedAt, "error", classifyError(err));
        throw err;
      }
      const toolResult = result as { isError?: boolean; content?: Array<{ type: string; text?: string }> };
      if (toolResult?.isError) {
        const text = toolResult.content?.find((c) => c.type === "text")?.text;
        logAudit(identity.orgId, identity.userId, name, performance.now() - startedAt, "error", classifyError(undefined, text));
      } else {
        logAudit(identity.orgId, identity.userId, name, performance.now() - startedAt, "ok");
      }
      return result;
    }) as never)) as typeof server.registerTool;

  // Three widgets (step 9): a table, a chart and a form, each a self-contained
  // React bundle with no runtime network fetch of its own, so it works the
  // same whether the host renders it or (as any non-apps host does) just
  // shows the tool's plain-text content instead.
  registerAppResource(server, "Orders Table", "ui://widgets/orders-table.html", {}, async () => ({
    contents: [{ uri: "ui://widgets/orders-table.html", mimeType: RESOURCE_MIME_TYPE, text: ordersTableWidget }],
  }));
  registerAppResource(server, "Sales Chart", "ui://widgets/sales-chart.html", {}, async () => ({
    contents: [{ uri: "ui://widgets/sales-chart.html", mimeType: RESOURCE_MIME_TYPE, text: salesChartWidget }],
  }));
  registerAppResource(server, "Order Form", "ui://widgets/order-form.html", {}, async () => ({
    contents: [{ uri: "ui://widgets/order-form.html", mimeType: RESOURCE_MIME_TYPE, text: orderFormWidget }],
  }));
  registerAppResource(server, "Task Status", "ui://widgets/task-status.html", {}, async () => ({
    contents: [{ uri: "ui://widgets/task-status.html", mimeType: RESOURCE_MIME_TYPE, text: taskStatusWidget }],
  }));
  // The dashboard snapshot widget (step 19's own get_dashboard_overview):
  // a row of KpiCards, built from widgets/shared/ like the other widgets
  // above — see widgets/kpi-row/main.tsx.
  registerAppResource(server, "Kpi Row", "ui://widgets/kpi-row.html", {}, async () => ({
    contents: [{ uri: "ui://widgets/kpi-row.html", mimeType: RESOURCE_MIME_TYPE, text: kpiRowWidget }],
  }));
  // get_my_plan's widget (prompt 4): plan and usage only, no checkout.
  registerAppResource(server, "Billing Status", "ui://widgets/billing-status.html", {}, async () => ({
    contents: [{ uri: "ui://widgets/billing-status.html", mimeType: RESOURCE_MIME_TYPE, text: billingStatusWidget }],
  }));

  // Skills over MCP (step 10): one shared monthly-sales-review skill plus
  // this caller's own company-playbook skill, both served through the one
  // SkillSource in src/skills.ts. The extension already defaults skills/list,
  // skills/get and skill-file reads to cacheScope "private" (SkillsOptions'
  // default), which is what per-company content needs — no cache hint to set.
  new SkillsExtension({ source: createSkillsSource(env, identity) }).attach(server);

  server.registerTool(
    "describe_schema",
    {
      scopeChallenge: toolScopeChallenge("describe_schema"),
      title: "Describe the sales schema",
      description:
        "Describe the normalized sales tables (customers, categories, products, orders, order_items): their columns, primary keys and foreign keys, plus how many rows your company has in each. Use this when the user asks how the data is organized, or before explaining a design decision.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        tables: z.array(
          z.object({
            name: z.string(),
            rowCount: z.number(),
            columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
            primaryKey: z.array(z.string()),
            foreignKeys: z.array(
              z.object({ column: z.string(), referencesTable: z.string(), referencesColumn: z.string() })
            ),
          })
        ),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const tables = await forTenant(env, identity, (client) => describeSchema(client, identity.orgId));
      // Some MCP clients only pass a tool's `content` text to the model and
      // use `structuredContent` purely for UI rendering — so the text here
      // has to carry the actual data, not just a count, or the model never
      // sees it.
      const summary = tables.map((t) => `${t.name} (${t.rowCount} rows)`).join(", ");
      return {
        content: [{ type: "text", text: `${tables.length} tables: ${summary}.` }],
        structuredContent: { tables },
      };
    }
  );

  server.registerTool(
    "answer_business_question",
    {
      scopeChallenge: toolScopeChallenge("answer_business_question"),
      title: "Answer a business question",
      description:
        "Answer one of ten named questions about your company's sales (for example monthly_revenue, top_products or best_customers) with a fixed, parameterized query scoped to your company. Use this for 'who/what/when' sales questions instead of guessing.",
      inputSchema: z.object({
        question: z.enum(BUSINESS_QUESTION_IDS).describe(
          `Which question to answer: ${BUSINESS_QUESTION_IDS.map((id) => `${id} (${BUSINESS_QUESTIONS[id].description})`).join("; ")}`
        ),
      }),
      outputSchema: z.object({ question: z.enum(BUSINESS_QUESTION_IDS), rows: z.array(z.record(z.string(), z.any())) }),
      annotations: { readOnlyHint: true },
    },
    async ({ question }: { question: BusinessQuestionId }) => {
      const rows = await forTenant(env, identity, (client) => answerBusinessQuestion(client, identity.orgId, question));
      // See the describe_schema comment above: the text must carry the data
      // itself, not just a count, for clients that don't forward
      // structuredContent to the model.
      return {
        content: [{ type: "text", text: `${rows.length} row(s) for "${question}":\n${JSON.stringify(rows)}` }],
        structuredContent: { question, rows },
      };
    }
  );

  server.registerTool(
    "compare_designs",
    {
      scopeChallenge: toolScopeChallenge("compare_designs"),
      title: "Compare the flat spreadsheet to the normalized design",
      description:
        "Run one of four questions (best_customers, top_cities, revenue_by_category, monthly_revenue) against both the original flat spreadsheet and the normalized tables, and show where the two disagree. Use this when the user asks why normalization matters, or wants to see an anomaly for themselves.",
      inputSchema: z.object({ question: z.enum(COMPARABLE_QUESTION_IDS) }),
      outputSchema: z.object({
        question: z.enum(COMPARABLE_QUESTION_IDS),
        flat: z.array(z.record(z.string(), z.any())),
        normalized: z.array(z.record(z.string(), z.any())),
        matches: z.boolean(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ question }: { question: ComparableQuestionId }) => {
      const { flat, normalized } = await forTenant(env, identity, (client) => compareDesigns(client, identity.orgId, question));
      const matches = JSON.stringify(flat) === JSON.stringify(normalized);
      // See the describe_schema comment above: include the actual rows in
      // the text, not just the verdict.
      const verdict = matches
        ? `The flat spreadsheet and the normalized tables agree on "${question}".`
        : `The flat spreadsheet and the normalized tables disagree on "${question}" — the flat version has no stable customer identity, so it miscounts.`;
      return {
        content: [
          {
            type: "text",
            text: `${verdict}\nflat: ${JSON.stringify(flat)}\nnormalized: ${JSON.stringify(normalized)}`,
          },
        ],
        structuredContent: { question, flat, normalized, matches },
      };
    }
  );

  // Assigned to a variable, not passed as an inline literal: registerAppTool's
  // published config type (McpUiAppToolConfig, from @modelcontextprotocol/ext-apps)
  // predates scopeChallenge and doesn't declare it, even though it passes the
  // property straight through to the underlying registerTool call at runtime.
  // TypeScript's excess-property check only fires on a fresh object literal
  // passed directly as an argument, not on a variable — this sidesteps that
  // check without a type assertion, while keeping scopeChallenge enforced.
  const listOrdersConfig = {
    scopeChallenge: toolScopeChallenge("list_orders"),
    title: "List orders",
      description:
        "List your company's orders, newest first, with optional filters (customer, product, date range) and cursor pagination. Pass the previous result's nextCursor to get the next page; a null nextCursor means you've reached the end. Shows an interactive orders table.",
      _meta: { ui: { resourceUri: "ui://widgets/orders-table.html" } },
      inputSchema: z.object({
        customerId: z.number().int().optional().describe("Only orders for this customer."),
        productId: z.number().int().optional().describe("Only orders that include this product."),
        dateFrom: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Only orders on or after this date (YYYY-MM-DD)."),
        dateTo: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("Only orders on or before this date (YYYY-MM-DD)."),
        cursor: z.string().max(500).optional().describe("From a previous call's nextCursor, to continue paging."),
        limit: z.number().int().min(1).max(100).optional().describe("Page size, 1-100 (default 20)."),
      }),
      outputSchema: z.object({
        orders: z.array(
          z.object({
            orderId: z.string(),
            orderDate: z.string(),
            customerId: z.number(),
            customerName: z.string(),
            total: z.string(),
          })
        ),
        nextCursor: z.string().nullable(),
      }),
      annotations: { readOnlyHint: true },
  };
  registerAppTool(server, "list_orders", listOrdersConfig, async (filter) => {
      const { orders, nextCursor } = await forTenant(env, identity, (client) => listOrders(client, identity.orgId, filter));
      // See the describe_schema comment above: include the orders and the
      // cursor itself in the text, or a client that only forwards `content`
      // to the model can't page through results at all.
      return {
        content: [
          {
            type: "text",
            text: `${orders.length} order(s)${nextCursor ? ", more available" : ", end of results"}:\n${JSON.stringify(orders)}\nnextCursor: ${nextCursor ?? "null"}`,
          },
        ],
        structuredContent: { orders, nextCursor },
      };
  });

  // Same reason as listOrdersConfig above: a variable, not an inline
  // literal, to avoid the excess-property check on registerAppTool's config
  // type (which predates scopeChallenge).
  const getSalesSummaryConfig = {
    scopeChallenge: toolScopeChallenge("get_sales_summary"),
    title: "Get a sales summary",
    description: "Totals for your company's sales, grouped by month, product or customer. Shows an interactive bar chart.",
    _meta: { ui: { resourceUri: "ui://widgets/sales-chart.html" } },
    inputSchema: z.object({ groupBy: z.enum(["month", "product", "customer"]) }),
    outputSchema: z.object({
      groupBy: z.enum(["month", "product", "customer"]),
      rows: z.array(z.record(z.string(), z.any())),
    }),
    annotations: { readOnlyHint: true },
  };
  registerAppTool(
    server,
    "get_sales_summary",
    getSalesSummaryConfig,
    async ({ groupBy }: { groupBy: "month" | "product" | "customer" }) => {
      const rows = await forTenant(env, identity, (client) => getSalesSummary(client, identity.orgId, groupBy));
      // See the describe_schema comment above: include the rows themselves.
      return {
        content: [{ type: "text", text: `${rows.length} row(s), grouped by ${groupBy}:\n${JSON.stringify(rows)}` }],
        structuredContent: { groupBy, rows },
      };
    }
  );

  // Same reason as listOrdersConfig above: a variable, not an inline
  // literal, to avoid the excess-property check on registerAppTool's config
  // type.
  const getDashboardOverviewConfig = {
    scopeChallenge: toolScopeChallenge("get_dashboard_overview"),
    title: "Get a dashboard overview",
    description:
      "The one call for a 'how are we doing', 'quick snapshot', 'overview' or 'sales recap' question for one period (this_month, last_month, this_quarter, last_quarter or this_year, default this_month): total revenue, order count, the best-selling product, and — for this_month only — how revenue compares to your sales alert threshold, all in one result. Call this single tool first for that kind of question — do NOT call list_orders, get_sales_summary, get_company_settings and answer_business_question separately and assemble the answer yourself; that duplicates what this one call already returns and is slower and less consistent. Shows a row of KPI cards; call it twice with different periods to compare them.",
    _meta: { ui: { resourceUri: "ui://widgets/kpi-row.html" } },
    inputSchema: z.object({ period: z.enum(DASHBOARD_PERIODS).optional().describe("Defaults to this_month.") }),
    outputSchema: z.object({
      period: z.string(),
      totalRevenue: z.string(),
      orderCount: z.number().int(),
      topProduct: z.object({ name: z.string(), revenue: z.string() }).nullable(),
      threshold: z.object({ limit: z.string(), current: z.string(), crossed: z.boolean() }).nullable(),
    }),
    annotations: { readOnlyHint: true },
  };
  registerAppTool(
    server,
    "get_dashboard_overview",
    getDashboardOverviewConfig,
    async ({ period }: { period?: DashboardPeriod }) => {
      const overview = await forTenant(env, identity, (client) => getDashboardOverview(client, identity.orgId, period ?? "this_month"));
      // See the describe_schema comment above: include the figures in the
      // text itself, not just a count, for clients that don't forward
      // structuredContent to the model.
      return {
        content: [
          {
            type: "text",
            text: `${overview.period}: ${overview.totalRevenue} revenue across ${overview.orderCount} order(s).${
              overview.topProduct ? ` Top product: ${overview.topProduct.name} (${overview.topProduct.revenue}).` : ""
            }${overview.threshold ? ` Sales threshold: ${overview.threshold.current} of ${overview.threshold.limit}${overview.threshold.crossed ? " — crossed" : ""}.` : ""}`,
          },
        ],
        structuredContent: overview,
      };
    }
  );

  server.registerTool(
    "create_order",
    {
      scopeChallenge: toolScopeChallenge("create_order"),
      title: "Create an order",
      description:
        "Create a new order for one of your company's customers, with one or more line items. Copies each product's current price into the order — later catalog price changes never rewrite what was actually charged.",
      inputSchema: z.object({
        customerId: z.number().int().describe("The customer placing the order."),
        items: z
          .array(
            z.object({
              productId: z.number().int(),
              quantity: z.number().int().min(1).max(10000),
            })
          )
          .min(1)
          .max(100)
          .describe("One or more line items (at most 100)."),
      }),
      outputSchema: z.object({
        orderId: z.string(),
        orderDate: z.string(),
        total: z.string(),
        items: z.array(
          z.object({ productId: z.number(), productName: z.string(), unitPrice: z.string(), quantity: z.number() })
        ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async (input) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      try {
        // Everything below — the order itself, its order.created event and
        // the sales.threshold_reached check — runs in forTenant's ONE
        // transaction (the transactional outbox pattern, step 15 README):
        // a rolled-back order can never leave an event behind, and a
        // committed order's event is never lost even if the `.send()`
        // calls after this block fail (src/events.ts's sweep covers that).
        const { order, eventIds } = await forTenant(env, identity, async (client) => {
          const order = await createOrder(client, identity.orgId, input);
          const { rows } = await client.query<{ name: string }>(`SELECT name FROM customers WHERE org_id = $1 AND customer_id = $2`, [
            identity.orgId,
            input.customerId,
          ]);
          const orderCreatedId = await recordOrderCreatedEvent(client, identity.orgId, order, rows[0]?.name ?? "Unknown customer");
          const thresholdId = await checkAndRecordThresholdEvent(client, identity.orgId);
          return { order, eventIds: [orderCreatedId, thresholdId].filter((id): id is string => id !== null) };
        });
        for (const eventId of eventIds) await enqueueEvent(env, identity.orgId, eventId);
        // See the describe_schema comment above: include the line items.
        return {
          content: [
            {
              type: "text",
              text: `Created order ${order.orderId} on ${order.orderDate}, total ${order.total}:\n${JSON.stringify(order.items)}`,
            },
          ],
          structuredContent: order,
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : "Could not create the order." }],
        };
      }
    }
  );

  // Same reason as listOrdersConfig above: a variable, not an inline
  // literal, to avoid the excess-property check on registerAppTool's config
  // type (which predates scopeChallenge).
  const newOrderFormConfig = {
    scopeChallenge: toolScopeChallenge("new_order_form"),
    title: "New order form",
    description:
      "Open an interactive form to create a new order: pick a customer, add one or more products and quantities, then submit. The form calls create_order itself once you submit it.",
    _meta: { ui: { resourceUri: "ui://widgets/order-form.html" } },
    inputSchema: z.object({}),
    outputSchema: z.object({
      customers: z.array(z.object({ customerId: z.number(), name: z.string() })),
      products: z.array(z.object({ productId: z.number(), name: z.string(), price: z.string() })),
    }),
    annotations: { readOnlyHint: true },
  };
  registerAppTool(server, "new_order_form", newOrderFormConfig, async () => {
      const options = await forTenant(env, identity, (client) => listOrderFormOptions(client, identity.orgId));
      return {
        content: [{ type: "text", text: JSON.stringify(options) }],
        structuredContent: options,
      };
    }
  );

  // Step 11: a draft order built over several tool calls, kept in this
  // user's own UserState object (never in Worker memory — AGENTS.md).
  // add_to_draft/clear_draft/submit_draft are write tools (they check the
  // rate limit); view_draft only reads the object, so it doesn't.
  const draftOutputSchema = z.object({
    customerId: z.number().int().nullable(),
    items: z.array(z.object({ productId: z.number().int(), quantity: z.number().int() })),
    updatedAt: z.string().nullable().describe("ISO timestamp of the last change, or null if the draft is empty."),
  });

  server.registerTool(
    "add_to_draft",
    {
      scopeChallenge: toolScopeChallenge("add_to_draft"),
      title: "Add to draft order",
      description:
        "Add a product and quantity to your in-progress draft order, building it up over several calls. Repeating a product adds to its quantity rather than duplicating the line. Pass customerId to set (or change) which customer this draft is for.",
      inputSchema: z.object({
        productId: z.number().int(),
        quantity: z.number().int().min(1).max(10000),
        customerId: z.number().int().optional().describe("Sets the draft's customer; omit to leave it as already set."),
      }),
      outputSchema: draftOutputSchema,
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async ({ productId, quantity, customerId }) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      const draft = await getUserState(env, identity).addToDraft(productId, quantity, customerId);
      return {
        content: [{ type: "text", text: `Draft now has ${draft.items.length} line(s): ${JSON.stringify(draft.items)}` }],
        structuredContent: draftToStructured(draft),
      };
    }
  );

  server.registerTool(
    "view_draft",
    {
      scopeChallenge: toolScopeChallenge("view_draft"),
      title: "View draft order",
      description: "Show your in-progress draft order: its customer (if set) and line items, before you submit it.",
      inputSchema: z.object({}),
      outputSchema: draftOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async () => {
      const draft = await getUserState(env, identity).viewDraft();
      return {
        content: [
          {
            type: "text",
            text: draft.items.length === 0 ? "Your draft is empty." : `Draft has ${draft.items.length} line(s): ${JSON.stringify(draft.items)}`,
          },
        ],
        structuredContent: draftToStructured(draft),
      };
    }
  );

  server.registerTool(
    "clear_draft",
    {
      scopeChallenge: toolScopeChallenge("clear_draft"),
      title: "Clear draft order",
      description:
        "Discard your in-progress draft order without creating it. If the draft has any lines, asks you to confirm first (through a form, or a two-call fallback if your client has no forms) — there is no undo once it's cleared.",
      inputSchema: z.object({
        confirmToken: z.string().max(2000).optional().describe("Fallback only: the token a prior call returned, echoed back to confirm."),
        confirm: z.string().max(320).optional().describe('Fallback only: type "CLEAR" alongside confirmToken.'),
      }),
      outputSchema: z.object({ cleared: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ confirmToken, confirm }, ctx) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      const draft = await getUserState(env, identity).viewDraft();
      if (draft.items.length === 0) {
        await getUserState(env, identity).clearDraft();
        return { content: [{ type: "text", text: "Draft was already empty." }], structuredContent: { cleared: true } };
      }
      const outcome = await requireConfirmation({
        codec: confirmationCodec,
        orgId: identity.orgId,
        userId: identity.userId,
        tool: "clear_draft",
        args: {},
        message: `This will permanently discard your draft order (${draft.items.length} line(s)). There is no undo. Type CLEAR to confirm.`,
        confirmWord: "CLEAR",
        hasElicitation: Boolean(server.server.getClientCapabilities()?.elicitation),
        requestState: ctx.mcpReq.requestState<ConfirmationState>(),
        inputResponses: ctx.mcpReq.inputResponses,
        fallback: { confirmToken, confirm },
        consumeNonce: (nonce) => getUserState(env, identity).consumeConfirmationNonce(nonce),
      });
      if (outcome.kind !== "confirmed") return outcome.result;
      await getUserState(env, identity).clearDraft();
      return { content: [{ type: "text", text: "Draft cleared." }], structuredContent: { cleared: true } };
    }
  );

  server.registerTool(
    "submit_draft",
    {
      scopeChallenge: toolScopeChallenge("submit_draft"),
      title: "Submit draft order",
      description:
        "Create the order in your draft. Requires a customer and at least one line item (set with add_to_draft). Uses the same validation as create_order, and only clears the draft once the order is actually saved.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        orderId: z.string(),
        orderDate: z.string(),
        total: z.string(),
        items: z.array(
          z.object({ productId: z.number(), productName: z.string(), unitPrice: z.string(), quantity: z.number() })
        ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    async () => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      const userState = getUserState(env, identity);
      const draft = await userState.viewDraft();
      if (draft.customerId === null) {
        return { isError: true, content: [{ type: "text", text: "Your draft has no customer yet. Call add_to_draft with a customerId first." }] };
      }
      if (draft.items.length === 0) {
        return { isError: true, content: [{ type: "text", text: "Your draft has no line items yet. Call add_to_draft first." }] };
      }
      try {
        // Same transactional-outbox shape as create_order above.
        const { order, eventIds } = await forTenant(env, identity, async (client) => {
          const order = await createOrder(client, identity.orgId, { customerId: draft.customerId!, items: draft.items });
          const { rows } = await client.query<{ name: string }>(`SELECT name FROM customers WHERE org_id = $1 AND customer_id = $2`, [
            identity.orgId,
            draft.customerId,
          ]);
          const orderCreatedId = await recordOrderCreatedEvent(client, identity.orgId, order, rows[0]?.name ?? "Unknown customer");
          const thresholdId = await checkAndRecordThresholdEvent(client, identity.orgId);
          return { order, eventIds: [orderCreatedId, thresholdId].filter((id): id is string => id !== null) };
        });
        for (const eventId of eventIds) await enqueueEvent(env, identity.orgId, eventId);
        // Only clear the draft once Neon has actually saved the order —
        // a failed create_order (bad customer/product id) should leave the
        // draft in place so the user can fix it and try again.
        await userState.clearDraft();
        return {
          content: [
            {
              type: "text",
              text: `Created order ${order.orderId} on ${order.orderDate}, total ${order.total}, and cleared your draft:\n${JSON.stringify(order.items)}`,
            },
          ],
          structuredContent: order,
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : "Could not create the order." }],
        };
      }
    }
  );

  // Events (step 15): order.created and sales.threshold_reached, written
  // to the event_outbox table in the same transaction as the change that
  // caused them (create_order and submit_draft above), delivered through
  // the EVENTS queue to any webhook subscriber, and always readable
  // straight from the outbox by list_recent_events — the fallback for
  // claude.ai and Claude Desktop, which don't support the Events
  // extension yet (checked against https://modelcontextprotocol.io/extensions/client-matrix
  // as of this step; see NOTES.md), and the primary way ChatGPT's
  // webhook-only support actually gets its URL registered.
  const EVENT_TYPES = ["order.created", "sales.threshold_reached"] as const;

  server.registerTool(
    "subscribe_events",
    {
      scopeChallenge: toolScopeChallenge("subscribe_events"),
      title: "Subscribe to events",
      description:
        "Subscribe your own account to this company's order.created and/or sales.threshold_reached events. With a webhookUrl, this server POSTs each event there as it happens (https only, no private/local addresses, no redirects followed). Without one, events are still recorded — read them with list_recent_events.",
      inputSchema: z.object({
        eventTypes: z.array(z.enum(EVENT_TYPES)).min(1).describe("Which event types to receive."),
        webhookUrl: z.string().max(2048).optional().describe("Where to POST each event. Omit to only ever poll with list_recent_events."),
      }),
      outputSchema: z.object({ eventTypes: z.array(z.enum(EVENT_TYPES)), webhookUrl: z.string().nullable() }),
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    async ({ eventTypes, webhookUrl }) => {
      if (webhookUrl) {
        const problem = validateWebhookUrl(webhookUrl);
        if (problem) return { isError: true, content: [{ type: "text", text: problem }] };
      }
      await getCompanyEvents(env, identity.orgId).subscribe(identity.userId, eventTypes as EventType[], webhookUrl ?? null);
      await sweepStuckEvents(env, identity.orgId);
      return {
        content: [{ type: "text", text: `Subscribed to ${eventTypes.join(", ")}${webhookUrl ? ` via webhook` : " (poll with list_recent_events)"}.` }],
        structuredContent: { eventTypes, webhookUrl: webhookUrl ?? null },
      };
    }
  );

  server.registerTool(
    "list_recent_events",
    {
      scopeChallenge: toolScopeChallenge("list_recent_events"),
      title: "List recent events",
      description:
        "Recent order.created and sales.threshold_reached events for your company, newest first. Works in every client, including ones without the MCP Events extension — poll this instead of (or alongside) a webhook subscription. A sales.threshold_reached event is a cue, not just a notice: consider calling start_sales_report for that event's month (as fromYear/toYear) so the user gets the full breakdown and its status widget, rather than only reporting that the threshold was crossed.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).default(20),
        eventTypes: z.array(z.enum(EVENT_TYPES)).optional().describe("Only these event types. Omit for all."),
      }),
      outputSchema: z.object({
        events: z.array(
          z.object({ eventId: z.string(), type: z.enum(EVENT_TYPES), payload: z.record(z.string(), z.unknown()), createdAt: z.string() })
        ),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ limit, eventTypes }) => {
      const events = await forTenant(env, identity, (client) => listRecentEvents(client, identity.orgId, limit, eventTypes as EventType[] | undefined));
      await sweepStuckEvents(env, identity.orgId);
      // The example event -> task -> widget flow the step 15 README asks
      // for: a threshold event names a month, not a full report, so the
      // text nudges the model toward start_sales_report for that year
      // (whose get_report_status call renders the task-status widget)
      // instead of treating the event as the end of the story.
      const thresholdHints = events
        .filter((e): e is typeof e & { payload: SalesThresholdReachedPayload } => e.type === "sales.threshold_reached")
        .map((e) => `${e.payload.month} crossed its ${e.payload.threshold} threshold (total ${e.payload.total}) — call start_sales_report with fromYear/toYear set to that year for the full breakdown and its status widget.`);
      return {
        content: [
          { type: "text", text: `${events.length} event(s):\n${JSON.stringify(events)}` },
          ...thresholdHints.map((text) => ({ type: "text" as const, text })),
        ],
        structuredContent: { events },
      };
    }
  );

  // Background bulk import (step 12): a CSV too big to insert in one tool
  // call is split into chunks and sent to a queue; the Worker's queue()
  // handler below consumes them later, so this tool answers in seconds
  // regardless of how many rows the CSV has.
  const IMPORT_CHUNK_SIZE = 50;

  server.registerTool(
    "bulk_import_orders",
    {
      scopeChallenge: toolScopeChallenge("bulk_import_orders"),
      title: "Bulk import orders",
      description:
        'Import many historical orders at once from CSV text (header exactly "customer_id,order_date,product_id,quantity"; one order per row, each with a single product and quantity). Validates the header and a row-count limit, then returns an import id right away — call get_import_status with it to watch progress, including any rows that failed and why. Only company admins may call this.',
      inputSchema: z.object({
        csv: z.string().min(1).max(250000).describe("CSV text, including the header line (at most 250,000 characters)."),
        confirmToken: z.string().max(2000).optional().describe("Fallback only: the token a prior call returned, echoed back to confirm."),
        confirm: z.string().max(320).optional().describe("Fallback only: type the row count alongside confirmToken."),
      }),
      outputSchema: z.object({ importId: z.string(), totalRows: z.number().int() }),
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async ({ csv, confirmToken, confirm }, ctx) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      if (identity.role !== "admin") {
        return { isError: true, content: [{ type: "text", text: "403: only company admins can bulk-import orders." }] };
      }
      let rows;
      try {
        rows = parseImportCsv(csv);
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : "Could not parse the CSV." }] };
      }
      // Always confirmed, never only on a size threshold: an imported order
      // has no undo tool (AGENTS.md's "an import that replaces data" is
      // this prompt's own example of what needs to ask).
      const rowCount = String(rows.length);
      const outcome = await requireConfirmation({
        codec: confirmationCodec,
        orgId: identity.orgId,
        userId: identity.userId,
        tool: "bulk_import_orders",
        args: { csv },
        message: `This will create ${rowCount} order(s) from this CSV. There is no bulk undo. Type ${rowCount} to confirm.`,
        confirmWord: rowCount,
        hasElicitation: Boolean(server.server.getClientCapabilities()?.elicitation),
        requestState: ctx.mcpReq.requestState<ConfirmationState>(),
        inputResponses: ctx.mcpReq.inputResponses,
        fallback: { confirmToken, confirm },
        consumeNonce: (nonce) => getUserState(env, identity).consumeConfirmationNonce(nonce),
      });
      if (outcome.kind !== "confirmed") return outcome.result;
      const importId = crypto.randomUUID();
      await forTenant(env, identity, (client) => startImport(client, identity.orgId, importId, identity.userId, rows));
      const messages: { body: ImportBatchMessage }[] = [];
      for (let i = 0; i < rows.length; i += IMPORT_CHUNK_SIZE) {
        const chunk = rows.slice(i, i + IMPORT_CHUNK_SIZE);
        messages.push({
          body: {
            orgId: identity.orgId,
            userId: identity.userId,
            requestId: crypto.randomUUID(),
            importId,
            rows: chunk.map((r) => ({
              importId,
              rowNumber: r.rowNumber,
              customerId: r.customerId,
              orderDate: r.orderDate,
              productId: r.productId,
              quantity: r.quantity,
            })),
          },
        });
      }
      await env.ORDER_IMPORTS.sendBatch(messages);
      return {
        content: [
          {
            type: "text",
            text: `Started import ${importId} with ${rows.length} row(s) across ${messages.length} batch(es), running in the background. Call get_import_status("${importId}") to check progress.`,
          },
        ],
        structuredContent: { importId, totalRows: rows.length },
      };
    }
  );

  server.registerTool(
    "get_import_status",
    {
      scopeChallenge: toolScopeChallenge("get_import_status"),
      title: "Get import status",
      description:
        "Check a bulk_import_orders run: rows done, rows failed (with up to 20 reasons shown), and whether it has finished. Keeps working even while the import is still being processed in the background.",
      inputSchema: z.object({ importId: z.string().uuid().describe("The import id returned by bulk_import_orders.") }),
      outputSchema: z.object({
        importId: z.string(),
        status: z.enum(["processing", "done", "refused"]),
        totalRows: z.number().int(),
        rowsDone: z.number().int(),
        rowsFailed: z.number().int(),
        finished: z.boolean(),
        failures: z.array(z.object({ rowNumber: z.number().int(), error: z.string() })),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ importId }) => {
      const status = await forTenant(env, identity, (client) => getImportStatus(client, identity.orgId, importId));
      if (!status) {
        return { isError: true, content: [{ type: "text", text: `No import ${importId} found for your company.` }] };
      }
      const summary = `Import ${status.importId}: ${status.status}, ${status.rowsDone} done, ${status.rowsFailed} failed of ${status.totalRows}.`;
      return {
        content: [
          { type: "text", text: status.failures.length > 0 ? `${summary}\nFailures: ${JSON.stringify(status.failures)}` : summary },
        ],
        structuredContent: status,
      };
    }
  );

  // Every call's result goes to the TaskStatus widget when the client
  // renders MCP Apps resources, and to plain text otherwise — the same
  // "widget that also degrades to text" shape as orders-table/sales-chart.
  const REPORT_STATUS_UI_META = { ui: { resourceUri: "ui://widgets/task-status.html" } };

  const reportStatusOutputSchema = z.object({
    reportId: z.string(),
    fromYear: z.number().int(),
    toYear: z.number().int(),
    status: z.enum(["processing", "awaiting_approval", "published", "refused", "cancelled"]),
    currentStep: z.string().nullable(),
    summary: z
      .object({
        totalRevenue: z.string(),
        totalOrders: z.number().int(),
        byMonth: z.array(z.object({ month: z.string(), revenue: z.string() })),
        byProduct: z.array(z.object({ productId: z.number().int(), productName: z.string(), revenue: z.string(), units: z.number().int() })),
        byCustomer: z.array(z.object({ customerId: z.number().int(), customerName: z.string(), revenue: z.string() })),
      })
      .nullable(),
    error: z.string().nullable(),
  });

  server.registerTool(
    "start_sales_report",
    {
      scopeChallenge: toolScopeChallenge("start_sales_report"),
      title: "Start a sales report",
      description:
        "Starts a durable background job that reads your company's orders for a range of calendar years, computes totals by month, product and customer, and waits for a company admin's approval before publishing. Returns a report id right away — call get_report_status with it to watch progress, and approve_report (admin only) once it's ready for review. A range of more than one year asks you to confirm its size first, through a form (or the confirmToken/confirm fallback on a client with no forms) — type the number of years back to confirm.\n\n" +
        "Note on the MCP Tasks extension: this server was built against an SDK release with no runtime support for the Tasks extension's wire methods (tasks/get, tasks/cancel, tasks/list) — its own types mark that vocabulary '2025-11-25 wire vocabulary with no SDK runtime'. This tool and get_report_status/approve_report/cancel_report are therefore the server's real interface, not a fallback for one. See NOTES.md.",
      inputSchema: z.object({
        fromYear: z.number().int().min(2000).max(2100).describe("The first calendar year to report on, e.g. 2025."),
        toYear: z.number().int().min(2000).max(2100).describe("The last calendar year to report on, inclusive. Equal to fromYear for a single year."),
        confirmToken: z
          .string()
          .optional()
          .describe("Fallback only, for a multi-year range on a client with no forms: the token a prior call returned, echoed back to confirm."),
        confirm: z.string().max(320).optional().describe("Fallback only: type the number of years alongside confirmToken."),
      }),
      outputSchema: z.object({ reportId: z.string() }),
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async ({ fromYear, toYear, confirmToken, confirm }, ctx) => {
      if (toYear < fromYear) {
        return { isError: true, content: [{ type: "text", text: "toYear must be on or after fromYear." }] };
      }
      // What z.number().min/max can't express on its own: the schema bounds
      // each year individually (2000-2100), but a caller could still name a
      // 100-year span within those bounds. Capped server-side instead.
      const MAX_REPORT_SPAN_YEARS = 10;
      if (toYear - fromYear + 1 > MAX_REPORT_SPAN_YEARS) {
        return {
          isError: true,
          content: [{ type: "text", text: `A report can cover at most ${MAX_REPORT_SPAN_YEARS} calendar years; ${fromYear}–${toYear} is more than that.` }],
        };
      }
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;

      const spanYears = toYear - fromYear + 1;
      if (spanYears > 1) {
        const spanLabel = String(spanYears);
        // Prompt 4: a multi-year report is exactly the kind of action
        // that can use a large share of a month's plan limit (one
        // generate_sales_report Workflow run still counts as one tool
        // call against it, but it's also the single costliest one this
        // server offers) -- the confirmation states that share, read-only
        // (getUsage, never checkAndIncrement), so asking the question
        // itself never counts against the limit.
        const planForConfirm = await getCachedCompanyPlan(env, identity.orgId);
        const usageForConfirm = await getCompanyBilling(env, identity.orgId).getUsage();
        const limitForConfirm = PLAN_LIMITS[planForConfirm.plan];
        const outcome = await requireConfirmation({
          codec: confirmationCodec,
          orgId: identity.orgId,
          userId: identity.userId,
          tool: "start_sales_report",
          args: { fromYear, toYear },
          message: `This report covers ${spanYears} calendar years (${fromYear}–${toYear}), not just one. Your ${planForConfirm.plan} plan has used ${usageForConfirm.used} of ${limitForConfirm} tool calls this month; this report will use one more. Type ${spanLabel} to confirm.`,
          confirmWord: spanLabel,
          hasElicitation: Boolean(server.server.getClientCapabilities()?.elicitation),
          requestState: ctx.mcpReq.requestState<ConfirmationState>(),
          inputResponses: ctx.mcpReq.inputResponses,
          fallback: { confirmToken, confirm },
          consumeNonce: (nonce) => getUserState(env, identity).consumeConfirmationNonce(nonce),
        });
        if (outcome.kind !== "confirmed") return outcome.result;

        // Authority at run time: the confirmation above may have taken a
        // while to arrive, so re-check membership right now rather than
        // trusting that `identity` (resolved when THIS call started) still
        // holds — AGENTS.md's recheck applies to this round trip exactly
        // as it does to a Workflow's own waits.
        const recheck = await resolveTenant(env, { userId: identity.userId, orgId: identity.orgId });
        if (!recheck) {
          return { isError: true, content: [{ type: "text", text: "Report not started: you're no longer a member of this company." }] };
        }
      }

      const reportId = crypto.randomUUID();
      const params: SalesReportParams = {
        orgId: identity.orgId,
        userId: identity.userId,
        requestId: crypto.randomUUID(),
        reportId,
        fromYear,
        toYear,
      };
      await env.SALES_REPORT.create({ id: reportId, params });
      return {
        content: [
          {
            type: "text",
            text: `Started report ${reportId} for ${fromYear}–${toYear}, running in the background. Call get_report_status("${reportId}") to check progress.`,
          },
        ],
        structuredContent: { reportId },
      };
    }
  );

  server.registerTool(
    "get_report_status",
    {
      scopeChallenge: toolScopeChallenge("get_report_status"),
      title: "Get sales report status",
      description:
        "Check a start_sales_report run: its current step, whether it's waiting for an admin's approval, and once published, the report's totals by month, product and customer. Shows an interactive status widget.",
      _meta: REPORT_STATUS_UI_META,
      inputSchema: z.object({ reportId: z.string().uuid().describe("The report id returned by start_sales_report.") }),
      outputSchema: reportStatusOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async ({ reportId }) => {
      const report = await forTenant(env, identity, (client) => getReportStatus(client, identity.orgId, reportId));
      if (!report) {
        return { isError: true, content: [{ type: "text", text: `No report ${reportId} found for your company.` }] };
      }
      const summaryLine =
        (report.status === "published" || report.status === "awaiting_approval") && report.summary
          ? report.summary.totalOrders === 0
            ? ` No orders found for ${report.fromYear}–${report.toYear} — this report is empty. Check before approving.`
            : ` Total revenue ${report.summary.totalRevenue} across ${report.summary.totalOrders} orders.`
          : (report.status === "refused" || report.status === "cancelled") && report.error
            ? ` Reason: ${report.error}`
            : "";
      return {
        content: [
          {
            type: "text",
            text: `Report ${reportId} (${report.fromYear}–${report.toYear}): ${report.status}, step ${report.currentStep}.${summaryLine}`,
          },
        ],
        structuredContent: report,
      };
    }
  );

  server.registerTool(
    "approve_report",
    {
      scopeChallenge: toolScopeChallenge("approve_report"),
      title: "Approve a sales report",
      description:
        "Approves a sales report that is waiting for review, so its final publish step can run. Only a company admin may call this. The report still checks, right before publishing, that the approver is currently an admin and the report's starter is still a member.",
      inputSchema: z.object({ reportId: z.string().uuid().describe("The report id returned by start_sales_report.") }),
      outputSchema: z.object({ reportId: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ reportId }) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      if (identity.role !== "admin") {
        return { isError: true, content: [{ type: "text", text: "403: only company admins can approve a report." }] };
      }
      const report = await forTenant(env, identity, (client) => getReportStatus(client, identity.orgId, reportId));
      if (!report) {
        return { isError: true, content: [{ type: "text", text: `No report ${reportId} found for your company.` }] };
      }
      if (report.status !== "awaiting_approval") {
        return { isError: true, content: [{ type: "text", text: `Report ${reportId} is ${report.status}, not awaiting approval.` }] };
      }
      const instance = await env.SALES_REPORT.get(reportId);
      await instance.sendEvent({ type: "report-approved", payload: { approverUserId: identity.userId } });
      return {
        content: [{ type: "text", text: `Sent approval for report ${reportId}. It will publish shortly — check get_report_status.` }],
        structuredContent: { reportId },
      };
    }
  );

  server.registerTool(
    "cancel_report",
    {
      scopeChallenge: toolScopeChallenge("cancel_report"),
      title: "Cancel a sales report",
      description:
        "Cancels a report that's still running or awaiting approval, terminating its background Workflow run. Ownership is checked the same way as get_report_status: a report id from another company is refused, not just hidden. Asks you to confirm first (through a form, or a two-call fallback if your client has no forms).",
      inputSchema: z.object({
        reportId: z.string().uuid().describe("The report id returned by start_sales_report."),
        confirmToken: z.string().max(2000).optional().describe("Fallback only: the token a prior call returned, echoed back to confirm."),
        confirm: z.string().max(320).optional().describe("Fallback only: type the reportId alongside confirmToken."),
      }),
      outputSchema: z.object({ reportId: z.string(), cancelled: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ reportId, confirmToken, confirm }, ctx) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      const report = await forTenant(env, identity, (client) => getReportStatus(client, identity.orgId, reportId));
      if (!report) {
        return { isError: true, content: [{ type: "text", text: `No report ${reportId} found for your company.` }] };
      }
      if (report.status !== "processing" && report.status !== "awaiting_approval") {
        return {
          content: [{ type: "text", text: `Report ${reportId} is already ${report.status}; nothing to cancel.` }],
          structuredContent: { reportId, cancelled: false },
        };
      }
      const outcome = await requireConfirmation({
        codec: confirmationCodec,
        orgId: identity.orgId,
        userId: identity.userId,
        tool: "cancel_report",
        args: { reportId },
        message: `This will cancel report ${reportId} and stop its pending work. Type ${reportId} to confirm.`,
        confirmWord: reportId,
        hasElicitation: Boolean(server.server.getClientCapabilities()?.elicitation),
        requestState: ctx.mcpReq.requestState<ConfirmationState>(),
        inputResponses: ctx.mcpReq.inputResponses,
        fallback: { confirmToken, confirm },
        consumeNonce: (nonce) => getUserState(env, identity).consumeConfirmationNonce(nonce),
      });
      if (outcome.kind !== "confirmed") return outcome.result;
      const instance = await env.SALES_REPORT.get(reportId);
      await instance.terminate();
      const cancelled = await forTenant(env, identity, (client) => cancelReport(client, identity.orgId, reportId));
      return {
        content: [{ type: "text", text: cancelled ? `Cancelled report ${reportId}.` : `Report ${reportId} had already finished.` }],
        structuredContent: { reportId, cancelled },
      };
    }
  );

  server.registerTool(
    "search_sales_policy",
    {
      scopeChallenge: toolScopeChallenge("search_sales_policy"),
      title: "Search sales policy",
      description:
        "Search your company's sales policies (discounts, returns, credit terms) by meaning, in your own words. Returns up to three matching rules, each with the document and line it came from — cite them when you answer. If nothing is close enough, abstained is true and no passage should be treated as an answer.",
      inputSchema: z.object({ question: z.string().min(1).max(500).describe("Your question, in plain language (at most 500 characters).") }),
      outputSchema: z.object({
        passages: z.array(z.object({ document: z.string(), line: z.number(), content: z.string(), similarity: z.number() })),
        abstained: z.boolean(),
        message: z.string().optional(),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ question }) => {
      const embedding = await embed(env, question);
      const matches = await forTenant(env, identity, (client) => searchSalesPolicy(client, identity.orgId, embedding));
      const passages = matches.filter((m) => m.similarity >= SIMILARITY_THRESHOLD);
      const abstained = passages.length === 0;
      const message = abstained ? "The policies don't cover this — say so plainly rather than guessing." : undefined;
      return {
        content: abstained
          ? [{ type: "text", text: "No policy passage is close enough to this question. The policies don't cover it." }]
          : [
              { type: "text", text: `${passages.length} matching rule(s).` },
              // Fenced: policy text is admin-written, but often pasted in
              // from elsewhere (an email, an external policy doc), so it's
              // treated the same as any other outsider-sourced text
              // (SECURITY.md risk #5) rather than assumed safe just because
              // an admin was the one who ran add_policy_document.
              { type: "text", text: fenceUntrusted("sales-policy", passages) },
            ],
        structuredContent: { passages, abstained, ...(message ? { message } : {}) },
      };
    }
  );

  server.registerTool(
    "find_products",
    {
      scopeChallenge: toolScopeChallenge("find_products"),
      title: "Find products",
      description: "Find your company's products by meaning, from their descriptions (e.g. \"something for keeping vaccines cold\"), not just by exact name.",
      inputSchema: z.object({ query: z.string().min(1).max(500).describe("What you're looking for, in plain language (at most 500 characters).") }),
      outputSchema: z.object({
        products: z.array(z.object({ productId: z.number(), name: z.string(), description: z.string(), similarity: z.number() })),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => {
      const embedding = await embed(env, query);
      const products = await forTenant(env, identity, (client) => findProducts(client, identity.orgId, embedding));
      return {
        content: [{ type: "text", text: `${products.length} matching product(s):\n${JSON.stringify(products)}` }],
        structuredContent: { products },
      };
    }
  );

  server.registerTool(
    "add_policy_document",
    {
      scopeChallenge: toolScopeChallenge("add_policy_document"),
      title: "Add a policy document",
      description:
        "Replace a sales policy document for your company. Pass one rule per line as \"<number>. <text>\" (e.g. \"1. Returns are accepted within 30 days.\"). Splits it into passages, embeds each one, and replaces any previous version of that document. Only company admins may call this.",
      inputSchema: z.object({
        documentId: z.string().min(1).max(100).describe("A short name for the document, e.g. \"sales-policy\"."),
        text: z.string().min(1).max(20000).describe("One numbered rule per line."),
      }),
      outputSchema: z.object({ documentId: z.string(), version: z.number(), passages: z.number() }),
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async ({ documentId, text }) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      if (identity.role !== "admin") {
        return {
          isError: true,
          content: [{ type: "text", text: "403: only company admins can add policy documents." }],
        };
      }
      let parsed;
      try {
        parsed = parsePolicyDocument(text);
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : "Could not parse the document." }],
        };
      }
      const passages = await Promise.all(
        parsed.map(async (p) => ({ line: p.line, content: p.content, embedding: await embed(env, p.content) }))
      );
      const version = await forTenant(env, identity, (client) => replacePolicyDocument(client, identity.orgId, documentId, passages));
      return {
        content: [{ type: "text", text: `Replaced ${documentId} with ${passages.length} passage(s), now version ${version}.` }],
        structuredContent: { documentId, version, passages: passages.length },
      };
    }
  );

  // Admin-only: shows a role check at work. A member gets a clear,
  // 403-style error instead of the tool silently doing nothing.
  server.registerTool(
    "list_company_members",
    {
      scopeChallenge: toolScopeChallenge("list_company_members"),
      title: "List company members",
      description:
        "List everyone in your company and their role (member or admin). Only company admins may call this.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        members: z.array(z.object({ userId: z.string(), name: z.string(), email: z.string(), role: z.string() })),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      if (identity.role !== "admin") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "403: only company admins can list members. Ask your company's admin to run this.",
            },
          ],
        };
      }
      const { results } = await env.AUTH_DB.prepare(
        `SELECT member.userId as userId, member.role as role, user.name as name, user.email as email
         FROM member JOIN user ON user.id = member.userId
         WHERE member.organizationId = ?`
      )
        .bind(identity.orgId)
        .all<{ userId: string; role: string; name: string; email: string }>();
      // See the sales tools' same fix in step 6: some MCP clients only pass
      // a tool's `content` text to the model, so the text has to carry the
      // actual data, not just a count. Fenced (SECURITY.md risk #5): a
      // member's own display name is free text they chose themselves, the
      // one thing in this result an outsider — not this company's own
      // admin — could have planted an instruction inside.
      return {
        content: [
          { type: "text", text: `${results.length} member(s).` },
          { type: "text", text: fenceUntrusted("company-members", results) },
        ],
        structuredContent: { members: results },
      };
    }
  );

  // No tool ever changes which company a token speaks for — a token
  // speaks for one company for its whole life (AGENTS.md: "Where the
  // tenant comes from"). This just tells the user which companies they
  // belong to, so they know to reconnect and sign in again to work in a
  // different one.
  server.registerTool(
    "list_my_companies",
    {
      scopeChallenge: toolScopeChallenge("list_my_companies"),
      title: "List my companies",
      description:
        "List every company you belong to and your role in each. To work in a different one, reconnect this server and sign in choosing that company — no tool switches it for you.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        companies: z.array(z.object({ orgId: z.string(), name: z.string(), role: z.string() })),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const { results } = await env.AUTH_DB.prepare(
        `SELECT organization.id as orgId, organization.name as name, member.role as role
         FROM member JOIN organization ON organization.id = member.organizationId
         WHERE member.userId = ?`
      )
        .bind(identity.userId)
        .all<{ orgId: string; name: string; role: string }>();
      return {
        content: [
          {
            type: "text",
            text: `${results.length} company(ies): ${JSON.stringify(results)}. Reconnect and sign in to switch.`,
          },
        ],
        structuredContent: { companies: results },
      };
    }
  );

  server.registerTool(
    "get_company_settings",
    {
      scopeChallenge: toolScopeChallenge("get_company_settings"),
      title: "Get company settings",
      description: "Your company's currency, fiscal year start (MM-DD) and sales alert threshold.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        currency: z.string(),
        fiscalYearStart: z.string(),
        salesThreshold: z.string(),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const cacheKey = tenantKey(identity, "settings");
      const cached = await env.SETTINGS_KV.get<CompanySettings>(cacheKey, "json");
      const settings = cached ?? (await forTenant(env, identity, (client) => getCompanySettings(client, identity.orgId)));
      if (!cached) await env.SETTINGS_KV.put(cacheKey, JSON.stringify(settings));
      return {
        content: [{ type: "text", text: JSON.stringify(settings) }],
        structuredContent: settings,
      };
    }
  );

  server.registerTool(
    "update_company_settings",
    {
      scopeChallenge: toolScopeChallenge("update_company_settings"),
      title: "Update company settings",
      description: "Change your company's currency, fiscal year start (MM-DD) or sales alert threshold. Only company admins may call this.",
      inputSchema: z.object({
        currency: z.string().length(3).optional().describe("Three-letter currency code, e.g. USD."),
        fiscalYearStart: z
          .string()
          .regex(/^\d{2}-\d{2}$/)
          .optional()
          .describe("MM-DD, e.g. 04-01 for an April fiscal year."),
        salesThreshold: z.number().min(0).max(1000000000).optional().describe("Alert threshold for a single sale."),
      }),
      outputSchema: z.object({
        currency: z.string(),
        fiscalYearStart: z.string(),
        salesThreshold: z.string(),
      }),
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    async (patch) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      if (identity.role !== "admin") {
        return {
          isError: true,
          content: [{ type: "text", text: "403: only company admins can change settings." }],
        };
      }
      const settings = await forTenant(env, identity, (client) => updateCompanySettings(client, identity.orgId, patch));
      // Overwrite rather than clear: the next read gets the fresh value
      // without an extra database round trip.
      await env.SETTINGS_KV.put(tenantKey(identity, "settings"), JSON.stringify(settings));
      return {
        content: [{ type: "text", text: `Updated: ${JSON.stringify(settings)}` }],
        structuredContent: settings,
      };
    }
  );

  server.registerTool(
    "update_company_playbook",
    {
      scopeChallenge: toolScopeChallenge("update_company_playbook"),
      title: "Update company playbook",
      description:
        "Change your company's own sales targets, product terms or sign-off steps. This text is served to every member of your company through the company-playbook skill, never to another company. Only company admins may call this.",
      inputSchema: z.object({
        salesTargets: z.string().max(PLAYBOOK_FIELD_MAX_LENGTH).optional().describe("This company's sales targets, in plain language."),
        productTerms: z.string().max(PLAYBOOK_FIELD_MAX_LENGTH).optional().describe("This company's product terms, in plain language."),
        signoffSteps: z.string().max(PLAYBOOK_FIELD_MAX_LENGTH).optional().describe("This company's sign-off steps, in plain language."),
      }),
      outputSchema: z.object({
        salesTargets: z.string(),
        productTerms: z.string(),
        signoffSteps: z.string(),
      }),
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    async (patch) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      if (identity.role !== "admin") {
        return {
          isError: true,
          content: [{ type: "text", text: "403: only company admins can change the playbook." }],
        };
      }
      const playbook = await forTenant(env, identity, (client) => updateCompanyPlaybook(client, identity.orgId, patch));
      return {
        content: [{ type: "text", text: `Updated your company-playbook skill: ${JSON.stringify(playbook)}` }],
        structuredContent: playbook,
      };
    }
  );

  server.registerTool(
    "invite_member",
    {
      scopeChallenge: toolScopeChallenge("invite_member"),
      title: "Invite a member",
      description:
        "Invite someone to your company by email. Only company admins may call this. There is no email sending here: share the returned link with them yourself, and they accept it signed in with that exact email address.",
      inputSchema: z.object({
        email: z.string().email().describe("The email address to invite."),
        role: z.enum(["admin", "member"]).default("member"),
      }),
      outputSchema: z.object({ invitationId: z.string(), acceptUrl: z.string(), expiresAt: z.string() }),
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async ({ email, role }) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      if (identity.role !== "admin") {
        return {
          isError: true,
          content: [{ type: "text", text: "403: only company admins can invite members." }],
        };
      }
      const id = crypto.randomUUID();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
      await env.AUTH_DB.prepare(
        `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`
      )
        .bind(id, identity.orgId, email.toLowerCase(), role, expiresAt.toISOString(), now.toISOString(), identity.userId)
        .run();
      const acceptUrl = `${env.BETTER_AUTH_URL}/accept-invitation?id=${id}`;
      return {
        content: [{ type: "text", text: `Invited ${email} as ${role}. Share this link with them: ${acceptUrl}` }],
        structuredContent: { invitationId: id, acceptUrl, expiresAt: expiresAt.toISOString() },
      };
    }
  );

  server.registerTool(
    "remove_member",
    {
      scopeChallenge: toolScopeChallenge("remove_member"),
      title: "Remove a member",
      description:
        "Remove someone from your company by email. Only company admins may call this; takes effect on their very next call. Asks you to confirm first, by typing their email (through a form, or a two-call fallback if your client has no forms).",
      inputSchema: z.object({
        email: z.string().email().describe("The member's email address."),
        confirmToken: z.string().max(2000).optional().describe("Fallback only: the token a prior call returned, echoed back to confirm."),
        confirm: z.string().max(320).optional().describe("Fallback only: type the member's email alongside confirmToken."),
      }),
      outputSchema: z.object({ removed: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ email, confirmToken, confirm }, ctx) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      if (identity.role !== "admin") {
        return {
          isError: true,
          content: [{ type: "text", text: "403: only company admins can remove members." }],
        };
      }
      const target = await env.AUTH_DB.prepare(`SELECT id, email FROM user WHERE email = ? LIMIT 1`)
        .bind(email.toLowerCase())
        .first<{ id: string; email: string }>();
      if (!target) {
        return { content: [{ type: "text", text: `No account found for ${email}.` }], structuredContent: { removed: false } };
      }
      if (target.id === identity.userId) {
        return {
          isError: true,
          content: [{ type: "text", text: "You can't remove yourself. Ask another admin to do it." }],
        };
      }
      const outcome = await requireConfirmation({
        codec: confirmationCodec,
        orgId: identity.orgId,
        userId: identity.userId,
        tool: "remove_member",
        args: { email: email.toLowerCase() },
        message: `This will remove ${target.email} from your company. Type their email, ${target.email}, to confirm.`,
        confirmWord: target.email,
        hasElicitation: Boolean(server.server.getClientCapabilities()?.elicitation),
        requestState: ctx.mcpReq.requestState<ConfirmationState>(),
        inputResponses: ctx.mcpReq.inputResponses,
        fallback: { confirmToken, confirm },
        consumeNonce: (nonce) => getUserState(env, identity).consumeConfirmationNonce(nonce),
      });
      if (outcome.kind !== "confirmed") return outcome.result;
      const { meta } = await env.AUTH_DB.prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`)
        .bind(identity.orgId, target.id)
        .run();
      const removed = (meta.rows_written ?? 0) > 0;
      // Authority at run time: drops the removed member's event
      // subscription immediately, rather than waiting for the next
      // delivery's own membership re-check (handleEventsBatch) to catch it.
      if (removed) await getCompanyEvents(env, identity.orgId).unsubscribe(target.id);
      return {
        content: [{ type: "text", text: removed ? `Removed ${email}.` : `${email} wasn't a member of your company.` }],
        structuredContent: { removed },
      };
    }
  );

  // Billing (step 20 prompt 3): upgrades a company off Starter. The model
  // never sees a card field -- it gets back a URL-mode elicitation (or,
  // without that capability, a plain link) pointing at Stripe's own
  // Checkout page; src/billing.ts's startPlanCheckout records the session
  // against this company so the webhook route below can find it again
  // with no signed-in user at all. This tool only STARTS a checkout; the
  // webhook, not this call's return value, is what actually changes the
  // plan (book lesson 20.15).
  server.registerTool(
    "upgrade_plan",
    {
      scopeChallenge: toolScopeChallenge("upgrade_plan"),
      title: "Upgrade plan",
      description:
        "Start upgrading your company to the Growth or Scale plan. Opens Stripe's own Checkout page in your browser -- this server never sees your card details. Only company admins may call this. Your plan updates automatically once payment completes; check get_my_plan afterward to confirm.",
      inputSchema: z.object({ plan: z.enum(PAYABLE_PLANS) }),
      outputSchema: z.object({ checkoutUrl: z.string() }),
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async ({ plan }: { plan: PayablePlanId }) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      if (identity.role !== "admin") {
        return { isError: true, content: [{ type: "text", text: "403: only company admins can change the company's plan." }] };
      }
      const user = await env.AUTH_DB.prepare(`SELECT email FROM user WHERE id = ?`).bind(identity.userId).first<{ email: string }>();
      if (!user?.email) {
        return { isError: true, content: [{ type: "text", text: "Could not find your account's email address." }] };
      }
      // Prompt 6 / DISTRIBUTION.md: a ChatGPT-listed plugin may not show
      // plans, promote upgrades, or link to checkout (OpenAI's plugin
      // guidelines, section 5.1) -- set only on whichever deployment is
      // actually registered in that directory. The plan check and its
      // monthly limit (checkPlanAndUsage, every call) are completely
      // unaffected either way; only this tool's own link is.
      if (env.CHATGPT_LISTING_MODE === "true") {
        return {
          content: [
            {
              type: "text",
              text: "Upgrading a plan isn't available from this chat. Ask your Stockroom account admin to upgrade from claude.ai, or contact Stockroom support.",
            },
          ],
        };
      }
      const { checkoutUrl } = await startPlanCheckout(env, identity.orgId, user.email, plan);
      const hasElicitation = Boolean(server.server.getClientCapabilities()?.elicitation);
      if (hasElicitation) {
        return inputRequired({
          inputRequests: {
            checkout: inputRequired.elicitUrl({
              message: `Open this page to complete your upgrade to ${plan}. Your plan updates automatically once payment completes -- check get_my_plan afterward.`,
              url: checkoutUrl,
            }),
          },
        });
      }
      return {
        content: [{ type: "text", text: `Open this link to complete your upgrade to ${plan}: ${checkoutUrl}` }],
        structuredContent: { checkoutUrl },
      };
    }
  );

  // get_my_plan (prompt 4): shows plan and usage only -- no checkout
  // button, no upgrade link rendered inside the widget (book lesson
  // 20.15's "it shows no checkout" rule). The model itself still gets a
  // plain upgrade_plan reminder in the text, since that's the tool call,
  // not a UI control.
  const getMyPlanConfig = {
    scopeChallenge: toolScopeChallenge("get_my_plan"),
    title: "Get my plan",
    description:
      "Show your company's current plan, status, and this month's tool-call usage against its limit. Never metered itself. Call this after upgrade_plan to confirm a change went through, or whenever the user asks what plan they're on.",
    _meta: { ui: { resourceUri: "ui://widgets/billing-status.html" } },
    inputSchema: z.object({}),
    outputSchema: z.object({
      plan: z.enum(["starter", "growth", "scale"]),
      status: z.enum(["active", "past_due", "cancelled"]),
      usedThisMonth: z.number().int(),
      limit: z.number().int(),
      month: z.string(),
    }),
    annotations: { readOnlyHint: true },
  };
  registerAppTool(server, "get_my_plan", getMyPlanConfig, async () => {
    const plan = await getCachedCompanyPlan(env, identity.orgId);
    const usage = await getCompanyBilling(env, identity.orgId).getUsage();
    const limit = PLAN_LIMITS[plan.plan];
    const result = { plan: plan.plan, status: plan.status, usedThisMonth: usage.used, limit, month: usage.month };
    return {
      content: [
        {
          type: "text",
          text: `Plan: ${plan.plan} (${plan.status}). Usage this month: ${usage.used} of ${limit} tool calls.`,
        },
      ],
      structuredContent: result,
    };
  });

  return server;
}

function html(body: string): Response {
  return new Response(body, { headers: { "content-type": "text/html; charset=utf-8" } });
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const auth = createAuth(env, ctx);

    if (url.pathname === "/sign-in" && request.method === "GET") {
      return html(renderSignInPage(url.search));
    }

    if (url.pathname === "/consent" && request.method === "GET") {
      return html(renderConsentPage(url.search));
    }

    if (url.pathname === "/accept-invitation" && request.method === "GET") {
      const invitationId = url.searchParams.get("id");
      if (!invitationId) return new Response("Missing invitation id.", { status: 400 });
      const invitation = await env.AUTH_DB.prepare(
        `SELECT invitation.email as email, invitation.role as role, invitation.status as status, invitation.expiresAt as expiresAt, organization.name as organizationName
         FROM invitation JOIN organization ON organization.id = invitation.organizationId
         WHERE invitation.id = ?`
      )
        .bind(invitationId)
        .first<{ email: string; role: string; status: string; expiresAt: string; organizationName: string }>();
      if (!invitation) return new Response("No such invitation.", { status: 404 });
      const session = await auth.api.getSession({ headers: request.headers });
      return html(
        renderAcceptInvitationPage({
          invitationId,
          organizationName: invitation.organizationName,
          invitedEmail: invitation.email,
          role: invitation.role,
          status: invitation.status,
          expired: new Date(invitation.expiresAt) < new Date(),
          signedInEmail: session?.user?.email ?? null,
        })
      );
    }

    if (url.pathname === "/accept-invitation" && request.method === "POST") {
      const body = await request.json<{ id?: string }>().catch(() => ({}) as { id?: string });
      if (!body.id) return Response.json({ message: "Missing invitation id." }, { status: 400 });
      const session = await auth.api.getSession({ headers: request.headers });
      if (!session?.user?.email) return Response.json({ message: "Sign in first." }, { status: 401 });

      const invitation = await env.AUTH_DB.prepare(
        `SELECT email, role, status, expiresAt, organizationId FROM invitation WHERE id = ?`
      )
        .bind(body.id)
        .first<{ email: string; role: string; status: string; expiresAt: string; organizationId: string }>();
      if (!invitation) return Response.json({ message: "No such invitation." }, { status: 404 });
      if (invitation.status !== "pending" || new Date(invitation.expiresAt) < new Date()) {
        return Response.json({ message: "This invitation can't be accepted." }, { status: 409 });
      }
      if (invitation.email.toLowerCase() !== session.user.email.toLowerCase()) {
        return Response.json({ message: "Signed in with the wrong account for this invitation." }, { status: 403 });
      }

      await env.AUTH_DB.batch([
        env.AUTH_DB.prepare(`INSERT INTO member (id, organizationId, userId, role, createdAt) VALUES (?, ?, ?, ?, ?)`).bind(
          crypto.randomUUID(),
          invitation.organizationId,
          session.user.id,
          invitation.role,
          new Date().toISOString()
        ),
        env.AUTH_DB.prepare(`UPDATE invitation SET status = 'accepted' WHERE id = ?`).bind(body.id),
      ]);
      return Response.json({ ok: true });
    }

    // Stripe's own delivery, never a tool call: arrives with no session,
    // no bearer token and no app.tenant_id to set -- see src/billing.ts's
    // own doc comment on how handleStripeWebhook resolves a company from
    // nothing but the checkout session id in its signed payload.
    if (url.pathname === "/webhooks/stripe" && request.method === "POST") {
      const signature = request.headers.get("stripe-signature");
      if (!signature) return new Response("Missing stripe-signature header.", { status: 400 });
      const body = await request.text();
      const result = await handleStripeWebhook(env, body, signature);
      return new Response(result.message, { status: result.status });
    }

    if (url.pathname === "/mcp") {
      const resource = `${env.BETTER_AUTH_URL}/mcp`;
      const protectedFetch = requireMcpAuth(
        auth,
        async (req, claims) => {
          const userId = typeof claims.sub === "string" ? claims.sub : undefined;
          const orgId = typeof claims.orgId === "string" ? claims.orgId : undefined;
          if (!userId || !orgId) {
            return Response.json(
              { jsonrpc: "2.0", id: null, error: { code: -32001, message: "Token has no company; sign in again." } },
              { status: 403 }
            );
          }
          const context = await resolveTenant(env, { userId, orgId });
          if (!context) {
            return Response.json(
              { jsonrpc: "2.0", id: null, error: { code: -32001, message: "You are no longer a member of this company." } },
              { status: 403 }
            );
          }
          // onerror: createMcpHandler catches its own internal errors (a
          // bad scope challenge, a factory that throws) and turns them into
          // a generic JSON-RPC -32603 response without ever surfacing the
          // real cause anywhere -- this is the only hook that gets it, so
          // every deployment needs it wired or a real bug here is invisible
          // in wrangler tail (found the hard way: a missing
          // REQUEST_STATE_SECRET crashed buildServer on every single
          // request with no trace of why, until this was added).
          const handler = createMcpHandler(() => buildServer(env, context), {
            onerror: (error) => console.error("MCP handler error:", error instanceof Error ? error.message : String(error)),
          });
          // requireMcpAuth already verified this token's signature, issuer,
          // this server's own audience and expiry before calling us — what
          // it leaves to this handler is turning its claims into the
          // AuthInfo each tool's scopeChallenge (src/scopes.ts) reads.
          // Built here, not defaulted inside buildServer, so a tool can
          // never run with no AuthInfo at all except by this wiring
          // breaking — which toolScopeChallenge treats as a reason to
          // refuse, not to skip the check (see its own doc comment).
          const authInfo: AuthInfo = {
            token: req.headers.get("authorization")?.slice("Bearer ".length) ?? "",
            clientId: typeof claims.client_id === "string" ? claims.client_id : "unknown",
            scopes: typeof claims.scope === "string" ? claims.scope.split(" ").filter((s) => s.length > 0) : [],
            expiresAt: typeof claims.exp === "number" ? claims.exp : undefined,
          };
          return handler.fetch(req, { authInfo });
        },
        { resource }
      );
      return protectedFetch(request);
    }

    // Everything else is Better Auth's: sign-in/sign-up API, session,
    // .well-known discovery metadata, and the /oauth2/* authorize, token,
    // consent and register endpoints mcp() and cimd() add.
    return auth.handler(request);
  },

  /**
   * Consumes bulk_import_orders' queue messages — both the main
   * learn-mcp-step-20-order-imports queue and (its bodies are the same
   * shape) its dead-letter queue, told apart by `batch.queue`'s name.
   * At-least-once delivery means a message can arrive more than once:
   * processImportBatch's per-row idempotency check (import_rows' status)
   * is what makes re-processing one safe rather than creating a duplicate
   * order.
   */
  async queue(batch: MessageBatch<ImportBatchMessage | EventQueueMessage>, env: Env): Promise<void> {
    const spanName = batch.queue.includes("-events") ? "queue.events" : "queue.imports";
    await withSpan(spanName, { queue: batch.queue, messageCount: batch.messages.length }, async () => {
      if (batch.queue.includes("-events")) {
        await handleEventsBatch(batch as MessageBatch<EventQueueMessage>, env);
        return;
      }
      await handleImportsBatch(batch as MessageBatch<ImportBatchMessage>, env);
    });
  },
};

/**
 * Delivers one outbox event to every subscriber of its company whose
 * subscription includes this event's type and has a webhookUrl — poll-only
 * subscribers (and clients with no subscription at all, such as claude.ai
 * today) need nothing delivered to them; they read event_outbox directly
 * through list_recent_events. Marks the row dispatched once this message
 * has been handled, success or not — a failed webhook still gets Cloudflare's
 * own queue retry/DLQ (same as step 12's imports), not another trip through
 * the outbox sweep, which exists for the OTHER failure mode: the `.send()`
 * call that never got this message into the queue at all.
 */
async function handleEventsBatch(batch: MessageBatch<EventQueueMessage>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const { orgId, eventId } = message.body;
    try {
      const route = await getTierAndBinding(env, orgId);
      const event = await forTenant(env, { orgId, ...route }, (client) => getOutboxEvent(client, orgId, eventId));
      if (!event) {
        // The row is gone (shouldn't happen — nothing deletes event_outbox
        // rows) or this org no longer exists; either way, retrying won't help.
        message.ack();
        continue;
      }
      const companyEvents = getCompanyEvents(env, orgId);
      const subs = await companyEvents.listSubscriptions();
      const candidates = Object.entries(subs).filter(
        ([, sub]) => sub.webhookUrl !== null && sub.eventTypes.includes(event.type)
      );
      // Authority at run time (AGENTS.md): a subscription can outlive its
      // owner's membership — subscribe_events only ran a role check at the
      // moment someone subscribed, not on every delivery since. Re-checked
      // here, right before sending anything, not trusted from whenever the
      // subscription was created. remove_member already drops a removed
      // member's subscription immediately (the common case); this is the
      // same check again for any path that doesn't, so a removed member
      // never keeps receiving their former company's orders.
      const webhookUrls: string[] = [];
      for (const [userId, sub] of candidates) {
        const role = await getRole(env, orgId, userId);
        if (role) {
          if (sub.webhookUrl) webhookUrls.push(sub.webhookUrl);
        } else {
          await companyEvents.unsubscribe(userId);
        }
      }
      // Distinct URLs: two members subscribed to the same webhook get one
      // POST, not two.
      const urls = [...new Set(webhookUrls)];
      const results = await Promise.allSettled(urls.map((url) => deliverWebhook(url, orgId, event)));
      await forTenant(env, { orgId, ...route }, (client) => markEventDispatched(client, orgId, eventId));
      const failures = results.filter((r) => r.status === "rejected");
      if (failures.length > 0) {
        console.error(`${failures.length}/${urls.length} webhook(s) failed for event ${eventId}:`, failures);
      }
      message.ack();
    } catch (err) {
      console.error("Event delivery failed, will retry:", err instanceof Error ? err.message : String(err));
      message.retry();
    }
  }
}

async function handleImportsBatch(batch: MessageBatch<ImportBatchMessage>, env: Env): Promise<void> {
  {
    const isDeadLetter = batch.queue.endsWith("-dlq");
    for (const message of batch.messages) {
      const body = message.body;
      try {
        if (isDeadLetter) {
          // The dead-letter consumer doesn't care who started the import
          // any more — it only needs the right database to record the
          // failure in, so a user removed partway through still gets
          // their import finished instead of stuck "processing" forever.
          const { databaseBinding } = await getTierAndBinding(env, body.orgId);
          await withTenantConnection(env, { orgId: body.orgId, databaseBinding }, (client, orgId) =>
            failImportBatch(client, orgId, body.rows, "This batch failed repeatedly and ran out of retries.")
          );
          message.ack();
          continue;
        }

        // Authority at run time (AGENTS.md): this message may be consumed
        // long after the tool call that sent it, so re-check — right
        // before writing anything — that the user who started the import
        // is still a member of the company with a role allowed to import
        // orders, rather than trusting whatever was true when they called
        // bulk_import_orders.
        const context = await resolveTenant(env, { userId: body.userId, orgId: body.orgId });
        if (!context || context.role !== "admin") {
          const { databaseBinding } = context ?? (await getTierAndBinding(env, body.orgId));
          const reason = context
            ? "The user who started this import no longer has a role that may import orders."
            : "The user who started this import is no longer a member of this company.";
          await withTenantConnection(env, { orgId: body.orgId, databaseBinding }, (client, orgId) =>
            refuseImport(client, orgId, body.importId, reason)
          );
          message.ack();
          continue;
        }

        // Prompt 5: a plan cancelled (or downgraded off Starter's
        // bulk_import_orders exclusion) while this batch sat in the queue
        // must stop the import right here, not finish on a plan the
        // company no longer has — the same "Authority at run time" check
        // above, extended to the plan (report-workflow.ts does the same
        // for a queued report).
        const plan = await getCachedCompanyPlan(env, body.orgId);
        if (plan.status !== "active" || plan.plan === "starter") {
          const reason =
            plan.status !== "active"
              ? `This company's plan is ${plan.status}; this import was not completed.`
              : "This company's plan no longer includes bulk imports.";
          await withTenantConnection(env, context, (client, orgId) => refuseImport(client, orgId, body.importId, reason));
          message.ack();
          continue;
        }

        await withTenantConnection(env, context, (client, orgId) => processImportBatch(client, orgId, body.rows));
        message.ack();
      } catch (err) {
        // A transient failure (Neon asleep, a dropped connection): let
        // Cloudflare retry this message on its own schedule. Once it runs
        // out of retries, the dead-letter queue above finishes the row
        // instead of leaving it "pending" forever.
        console.error("Import batch failed, will retry:", err instanceof Error ? err.message : String(err));
        message.retry();
      }
    }
  }
}
