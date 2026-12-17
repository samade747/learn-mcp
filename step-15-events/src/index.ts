import { McpServer, createMcpHandler, acceptedContent, createRequestStateCodec, inputRequired } from "@modelcontextprotocol/server";
import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { z } from "zod";
import { requireMcpAuth } from "@better-auth/mcp";
import { registerAppTool, registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { createAuth, type AuthEnv } from "./auth";
import { renderAcceptInvitationPage, renderConsentPage, renderSignInPage } from "./pages";
import { forTenant, withTenantConnection, type DbEnv } from "./db";
import { getTierAndBinding, resolveTenant, tenantKey, tenantObjectName, type TenantContext, type TenantEnv } from "./tenant";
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
  getSalesSummary,
  listOrderFormOptions,
  listOrders,
  type BusinessQuestionId,
  type ComparableQuestionId,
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

export { CompanyEvents };

/** A queue message carries only enough to re-read the rest from the
 * company's own outbox (not the full payload) — the same "small message,
 * re-read the row" shape step 12's ImportBatchMessage uses. */
interface EventQueueMessage {
  orgId: string;
  eventId: string;
}

/**
 * The payload sealed into start_sales_report's requestState while a
 * multi-year report (more than one calendar year) awaits the caller's
 * confirmation. Bound to the company and user who asked, and to the exact
 * range, so a confirmation can't be replayed for a different range or by
 * a different user (AGENTS.md: "Confirmations").
 */
interface MultiYearConfirmationState {
  orgId: string;
  userId: string;
  fromYear: number;
  toYear: number;
}
// Built by `npm run build:widgets` (predev/predeploy/pretest — scripts/build-widgets.mjs)
// from widgets/<name>/main.tsx into a self-contained HTML string; the "Text"
// rule in wrangler.jsonc is what lets this import pull in raw file content.
import ordersTableWidget from "../dist/widgets/orders-table.html";
import salesChartWidget from "../dist/widgets/sales-chart.html";
import orderFormWidget from "../dist/widgets/order-form.html";
import taskStatusWidget from "../dist/widgets/task-status.html";

// Wrangler requires a Durable Object class to be exported from the Worker's
// main module (this file, per wrangler.jsonc's "main") — re-exporting it
// from where it's actually defined (src/user-state.ts) satisfies that
// without moving the class itself here.
export { UserState };
// Same requirement as UserState above: Wrangler resolves a bound Workflow's
// class_name from this main module, not from src/report-workflow.ts
// directly.
export { SalesReportWorkflow };

interface Env extends AuthEnv, DbEnv, TenantEnv {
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
  // Seals start_sales_report's multi-round-trip confirmation (a report
  // spanning more than one year) with HMAC-SHA256, per AGENTS.md's
  // "Confirmations" rule: requestState that influences business logic
  // must be integrity-protected and bound to the company and user who
  // started the call. A short ttlSeconds (the confirmation should happen
  // in the same conversation, not resurface days later) rather than this
  // codec's 10-minute default.
  const requestStateCodec = createRequestStateCodec<MultiYearConfirmationState>({
    key: env.REQUEST_STATE_SECRET,
    ttlSeconds: 15 * 60,
  });

  const server = new McpServer(
    { name: "learn-mcp-step-15", version: "1.0.0" },
    { requestState: { verify: (state, ctx) => requestStateCodec.verify(state, ctx) } }
  );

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

  // Skills over MCP (step 10): one shared monthly-sales-review skill plus
  // this caller's own company-playbook skill, both served through the one
  // SkillSource in src/skills.ts. The extension already defaults skills/list,
  // skills/get and skill-file reads to cacheScope "private" (SkillsOptions'
  // default), which is what per-company content needs — no cache hint to set.
  new SkillsExtension({ source: createSkillsSource(env, identity) }).attach(server);

  server.registerTool(
    "describe_schema",
    {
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

  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "List your company's orders, newest first, with optional filters (customer, product, date range) and cursor pagination. Pass the previous result's nextCursor to get the next page; a null nextCursor means you've reached the end. Shows an interactive orders table.",
      _meta: { ui: { resourceUri: "ui://widgets/orders-table.html" } },
      inputSchema: z.object({
        customerId: z.number().int().optional().describe("Only orders for this customer."),
        productId: z.number().int().optional().describe("Only orders that include this product."),
        dateFrom: z.string().optional().describe("Only orders on or after this date (YYYY-MM-DD)."),
        dateTo: z.string().optional().describe("Only orders on or before this date (YYYY-MM-DD)."),
        cursor: z.string().optional().describe("From a previous call's nextCursor, to continue paging."),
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
    },
    async (filter) => {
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
    }
  );

  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Get a sales summary",
      description: "Totals for your company's sales, grouped by month, product or customer. Shows an interactive bar chart.",
      _meta: { ui: { resourceUri: "ui://widgets/sales-chart.html" } },
      inputSchema: z.object({ groupBy: z.enum(["month", "product", "customer"]) }),
      outputSchema: z.object({
        groupBy: z.enum(["month", "product", "customer"]),
        rows: z.array(z.record(z.string(), z.any())),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ groupBy }: { groupBy: "month" | "product" | "customer" }) => {
      const rows = await forTenant(env, identity, (client) => getSalesSummary(client, identity.orgId, groupBy));
      // See the describe_schema comment above: include the rows themselves.
      return {
        content: [{ type: "text", text: `${rows.length} row(s), grouped by ${groupBy}:\n${JSON.stringify(rows)}` }],
        structuredContent: { groupBy, rows },
      };
    }
  );

  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Create a new order for one of your company's customers, with one or more line items. Copies each product's current price into the order — later catalog price changes never rewrite what was actually charged.",
      inputSchema: z.object({
        customerId: z.number().int().describe("The customer placing the order."),
        items: z
          .array(
            z.object({
              productId: z.number().int(),
              quantity: z.number().int().min(1),
            })
          )
          .min(1)
          .describe("One or more line items."),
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

  registerAppTool(
    server,
    "new_order_form",
    {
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
    },
    async () => {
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
      title: "Add to draft order",
      description:
        "Add a product and quantity to your in-progress draft order, building it up over several calls. Repeating a product adds to its quantity rather than duplicating the line. Pass customerId to set (or change) which customer this draft is for.",
      inputSchema: z.object({
        productId: z.number().int(),
        quantity: z.number().int().min(1),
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
      title: "Clear draft order",
      description: "Discard your in-progress draft order without creating it.",
      inputSchema: z.object({}),
      outputSchema: z.object({ cleared: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async () => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      await getUserState(env, identity).clearDraft();
      return { content: [{ type: "text", text: "Draft cleared." }], structuredContent: { cleared: true } };
    }
  );

  server.registerTool(
    "submit_draft",
    {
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
      title: "Subscribe to events",
      description:
        "Subscribe your own account to this company's order.created and/or sales.threshold_reached events. With a webhookUrl, this server POSTs each event there as it happens (https only, no private/local addresses, no redirects followed). Without one, events are still recorded — read them with list_recent_events.",
      inputSchema: z.object({
        eventTypes: z.array(z.enum(EVENT_TYPES)).min(1).describe("Which event types to receive."),
        webhookUrl: z.string().optional().describe("Where to POST each event. Omit to only ever poll with list_recent_events."),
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
      title: "Bulk import orders",
      description:
        'Import many historical orders at once from CSV text (header exactly "customer_id,order_date,product_id,quantity"; one order per row, each with a single product and quantity). Validates the header and a row-count limit, then returns an import id right away — call get_import_status with it to watch progress, including any rows that failed and why. Only company admins may call this.',
      inputSchema: z.object({ csv: z.string().min(1).describe("CSV text, including the header line.") }),
      outputSchema: z.object({ importId: z.string(), totalRows: z.number().int() }),
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async ({ csv }) => {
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
      title: "Get import status",
      description:
        "Check a bulk_import_orders run: rows done, rows failed (with up to 20 reasons shown), and whether it has finished. Keeps working even while the import is still being processed in the background.",
      inputSchema: z.object({ importId: z.string().describe("The import id returned by bulk_import_orders.") }),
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

  const confirmMultiYearSchema = z.object({ confirm: z.boolean() });

  server.registerTool(
    "start_sales_report",
    {
      title: "Start a sales report",
      description:
        "Starts a durable background job that reads your company's orders for a range of calendar years, computes totals by month, product and customer, and waits for a company admin's approval before publishing. Returns a report id right away — call get_report_status with it to watch progress, and approve_report (admin only) once it's ready for review. A range of more than one year asks you to confirm its size first, normally through an elicitation form. If the user has already said yes in chat (for example because no form appeared, or the client declined on your behalf), skip the form and call this tool again with confirmed: true instead of retrying the same call.\n\n" +
        "Note on the MCP Tasks extension: this server was built against an SDK release with no runtime support for the Tasks extension's wire methods (tasks/get, tasks/cancel, tasks/list) — its own types mark that vocabulary '2025-11-25 wire vocabulary with no SDK runtime'. This tool and get_report_status/approve_report/cancel_report are therefore the server's real interface, not a fallback for one. See NOTES.md.",
      inputSchema: z.object({
        fromYear: z.number().int().min(2000).max(2100).describe("The first calendar year to report on, e.g. 2025."),
        toYear: z.number().int().min(2000).max(2100).describe("The last calendar year to report on, inclusive. Equal to fromYear for a single year."),
        confirmed: z
          .boolean()
          .optional()
          .describe(
            "Plain two-call fallback for clients without elicitation support (AGENTS.md's 'Confirmations' rule): omit on the first call for a multi-year range; if the tool asks you to confirm the range with the user in chat, call it again with confirmed: true once they agree."
          ),
      }),
      outputSchema: z.object({ reportId: z.string() }),
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async ({ fromYear, toYear, confirmed: confirmedArg }, ctx) => {
      if (toYear < fromYear) {
        return { isError: true, content: [{ type: "text", text: "toYear must be on or after fromYear." }] };
      }
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;

      const spanYears = toYear - fromYear + 1;
      if (spanYears > 1 && confirmedArg !== true) {
        // Only attempt the elicitation round trip when the client actually
        // declared the capability: the SDK turns an inputRequired() result
        // into a hard -32021 protocol error for a client that didn't, which
        // would leave a non-elicitation client with no way to ever start a
        // multi-year report. For those clients, the `confirmed` argument
        // above is the plain two-call fallback AGENTS.md's "Confirmations"
        // rule asks for.
        const caps = server.server.getClientCapabilities();
        if (!caps?.elicitation) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `This report covers ${spanYears} calendar years (${fromYear}–${toYear}), not just one. Ask the user to confirm that's intended, then call start_sales_report again with confirmed: true.`,
              },
            ],
          };
        }

        // acceptedContent reads a PRIOR call's answer; ctx.mcpReq.requestState
        // reads that same prior call's sealed state (already verified by the
        // requestState.verify hook configured on this McpServer, so this is
        // the decoded, trusted payload, not the raw wire string).
        const confirmed = acceptedContent(ctx.mcpReq.inputResponses, "confirm", confirmMultiYearSchema);
        const state = ctx.mcpReq.requestState<MultiYearConfirmationState>();
        const sameRequest =
          state !== undefined &&
          state.orgId === identity.orgId &&
          state.userId === identity.userId &&
          state.fromYear === fromYear &&
          state.toYear === toYear;

        if (!sameRequest || confirmed === undefined) {
          // First call for this range (or a mismatched/expired retry): ask.
          return inputRequired({
            inputRequests: {
              confirm: inputRequired.elicit({
                message: `This report covers ${spanYears} calendar years (${fromYear}–${toYear}), not just one. Build it anyway?`,
                requestedSchema: confirmMultiYearSchema,
              }),
            },
            requestState: await requestStateCodec.mint({ orgId: identity.orgId, userId: identity.userId, fromYear, toYear }),
          });
        }
        if (confirmed.confirm !== true) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: `Report not started: the ${spanYears}-year range was not confirmed. If the user has already agreed to this in chat (for example because the confirmation form wasn't shown or was submitted with a default value), call start_sales_report again with confirmed: true instead of retrying the same form.`,
              },
            ],
          };
        }
      }
      if (spanYears > 1) {
        // Authority at run time: the confirmation (either path above) may
        // have taken a while to arrive, so re-check membership right now
        // rather than trusting that `identity` (resolved when THIS call
        // started) still holds — AGENTS.md's recheck applies to this round
        // trip exactly as it does to a Workflow's own waits.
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
      title: "Get sales report status",
      description:
        "Check a start_sales_report run: its current step, whether it's waiting for an admin's approval, and once published, the report's totals by month, product and customer. Shows an interactive status widget.",
      _meta: REPORT_STATUS_UI_META,
      inputSchema: z.object({ reportId: z.string().describe("The report id returned by start_sales_report.") }),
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
      title: "Approve a sales report",
      description:
        "Approves a sales report that is waiting for review, so its final publish step can run. Only a company admin may call this. The report still checks, right before publishing, that the approver is currently an admin and the report's starter is still a member.",
      inputSchema: z.object({ reportId: z.string().describe("The report id returned by start_sales_report.") }),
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
      title: "Cancel a sales report",
      description:
        "Cancels a report that's still running or awaiting approval, terminating its background Workflow run. Ownership is checked the same way as get_report_status: a report id from another company is refused, not just hidden.",
      inputSchema: z.object({ reportId: z.string().describe("The report id returned by start_sales_report.") }),
      outputSchema: z.object({ reportId: z.string(), cancelled: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ reportId }) => {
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
      title: "Search sales policy",
      description:
        "Search your company's sales policies (discounts, returns, credit terms) by meaning, in your own words. Returns up to three matching rules, each with the document and line it came from — cite them when you answer. If nothing is close enough, abstained is true and no passage should be treated as an answer.",
      inputSchema: z.object({ question: z.string().min(1).describe("Your question, in plain language.") }),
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
        content: [
          {
            type: "text",
            text: abstained
              ? "No policy passage is close enough to this question. The policies don't cover it."
              : `${passages.length} matching rule(s):\n${JSON.stringify(passages)}`,
          },
        ],
        structuredContent: { passages, abstained, ...(message ? { message } : {}) },
      };
    }
  );

  server.registerTool(
    "find_products",
    {
      title: "Find products",
      description: "Find your company's products by meaning, from their descriptions (e.g. \"something for keeping vaccines cold\"), not just by exact name.",
      inputSchema: z.object({ query: z.string().min(1).describe("What you're looking for, in plain language.") }),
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
      title: "Add a policy document",
      description:
        "Replace a sales policy document for your company. Pass one rule per line as \"<number>. <text>\" (e.g. \"1. Returns are accepted within 30 days.\"). Splits it into passages, embeds each one, and replaces any previous version of that document. Only company admins may call this.",
      inputSchema: z.object({
        documentId: z.string().min(1).describe("A short name for the document, e.g. \"sales-policy\"."),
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
      // actual data, not just a count.
      return {
        content: [{ type: "text", text: `${results.length} member(s): ${JSON.stringify(results)}` }],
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
      title: "Update company settings",
      description: "Change your company's currency, fiscal year start (MM-DD) or sales alert threshold. Only company admins may call this.",
      inputSchema: z.object({
        currency: z.string().length(3).optional().describe("Three-letter currency code, e.g. USD."),
        fiscalYearStart: z
          .string()
          .regex(/^\d{2}-\d{2}$/)
          .optional()
          .describe("MM-DD, e.g. 04-01 for an April fiscal year."),
        salesThreshold: z.number().min(0).optional().describe("Alert threshold for a single sale."),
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
      title: "Remove a member",
      description: "Remove someone from your company by email. Only company admins may call this; takes effect on their very next call.",
      inputSchema: z.object({ email: z.string().email().describe("The member's email address.") }),
      outputSchema: z.object({ removed: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
    },
    async ({ email }) => {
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
      const { meta } = await env.AUTH_DB.prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`)
        .bind(identity.orgId, target.id)
        .run();
      const removed = (meta.rows_written ?? 0) > 0;
      return {
        content: [{ type: "text", text: removed ? `Removed ${email}.` : `${email} wasn't a member of your company.` }],
        structuredContent: { removed },
      };
    }
  );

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
          const handler = createMcpHandler(() => buildServer(env, context));
          return handler.fetch(req);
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
   * learn-mcp-step-15-order-imports queue and (its bodies are the same
   * shape) its dead-letter queue, told apart by `batch.queue`'s name.
   * At-least-once delivery means a message can arrive more than once:
   * processImportBatch's per-row idempotency check (import_rows' status)
   * is what makes re-processing one safe rather than creating a duplicate
   * order.
   */
  async queue(batch: MessageBatch<ImportBatchMessage | EventQueueMessage>, env: Env): Promise<void> {
    if (batch.queue.includes("-events")) {
      await handleEventsBatch(batch as MessageBatch<EventQueueMessage>, env);
      return;
    }
    await handleImportsBatch(batch as MessageBatch<ImportBatchMessage>, env);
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
      const subs = await getCompanyEvents(env, orgId).listSubscriptions();
      const targets = Object.values(subs).filter(
        (sub): sub is EventSubscription & { webhookUrl: string } => sub.webhookUrl !== null && sub.eventTypes.includes(event.type)
      );
      // Distinct URLs: two members subscribed to the same webhook get one
      // POST, not two.
      const urls = [...new Set(targets.map((t) => t.webhookUrl))];
      const results = await Promise.allSettled(urls.map((url) => deliverWebhook(url, orgId, event)));
      await forTenant(env, { orgId, ...route }, (client) => markEventDispatched(client, orgId, eventId));
      const failures = results.filter((r) => r.status === "rejected");
      if (failures.length > 0) {
        console.error(`${failures.length}/${urls.length} webhook(s) failed for event ${eventId}:`, failures);
      }
      message.ack();
    } catch (err) {
      console.error("Event delivery failed, will retry:", err);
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

        await withTenantConnection(env, context, (client, orgId) => processImportBatch(client, orgId, body.rows));
        message.ack();
      } catch (err) {
        // A transient failure (Neon asleep, a dropped connection): let
        // Cloudflare retry this message on its own schedule. Once it runs
        // out of retries, the dead-letter queue above finishes the row
        // instead of leaving it "pending" forever.
        console.error("Import batch failed, will retry:", err);
        message.retry();
      }
    }
  }
}
