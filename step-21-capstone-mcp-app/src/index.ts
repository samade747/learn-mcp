import { McpServer, createMcpHandler, inputRequired } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireMcpAuth } from "@better-auth/mcp";
import { registerAppTool, registerAppResource, RESOURCE_MIME_TYPE } from "@modelcontextprotocol/ext-apps/server";
import { createAuth, type AuthEnv } from "./auth";
import { renderAcceptInvitationPage, renderConsentPage, renderSignInPage } from "./pages";
import { forTenant, withTenantConnection, type DbEnv } from "./db";
import { getRole, resolveTenant, tenantKey, tenantObjectName, type TenantContext, type TenantEnv } from "./tenant";
import { UserState } from "./user-state";
import { getCompanySettings, updateCompanySettings, type CompanySettings } from "./settings";
import {
  findProducts,
  listStock,
  adjustStock,
  listSuppliers,
  getSupplierTerms,
  listPurchaseOrderFormOptions,
  createPurchaseOrder,
  approvePurchaseOrder,
  listPurchaseOrders,
  getDashboardOverview,
} from "./inventory";
import {
  failStockImportBatch,
  getStockImportStatus,
  parseStockImportCsv,
  processStockImportBatch,
  refuseStockImport,
  startStockImport,
  type StockImportBatchMessage,
} from "./stock-imports";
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
import stockTableWidget from "../dist/widgets/stock-table.html";
import poFormWidget from "../dist/widgets/po-form.html";
import purchaseOrderCardWidget from "../dist/widgets/purchase-order-card.html";
import kpiDashboardWidget from "../dist/widgets/kpi-dashboard.html";

export { CompanyBilling };
// Wrangler requires a Durable Object class to be exported from the Worker's
// main module (this file, per wrangler.jsonc's "main") — re-exporting it
// from where it's actually defined (src/user-state.ts) satisfies that
// without moving the class itself here.
export { UserState };

interface Env extends AuthEnv, DbEnv, TenantEnv, BillingEnv {
  // Per-company settings cache, keyed by tenantKey(ctx, "settings").
  SETTINGS_KV: KVNamespace;
  // One object per signed-in user (step 11), named by tenantObjectName —
  // never by tool input. Holds a draft purchase order and this user's
  // rate-limit counter; see src/user-state.ts.
  USER_STATE: DurableObjectNamespace<UserState>;
  // Set to "true" only on whichever deployment is actually listed in
  // ChatGPT's plugin directory: upgrade_plan drops its Checkout link/
  // elicitation there (OpenAI's plugin guidelines, section 5.1), while
  // every plan-and-usage check still applies identically.
  CHATGPT_LISTING_MODE?: string;
  // Producer and consumer binding (Extra: background work, NOTES.md) for
  // bulk_import_stock_count: the tool sends batches of CSV rows here and
  // answers immediately with an import id; the same Worker's queue()
  // handler below consumes them.
  STOCK_IMPORTS: Queue<StockImportBatchMessage>;
  // HMAC key for every destructive tool's multi-round-trip requestState
  // (src/confirm.ts) — separate from BETTER_AUTH_SECRET so the two can
  // rotate independently.
  REQUEST_STATE_SECRET: string;
  // One object per company (never per user — billing is company-wide),
  // counting this company's tool calls against its plan's monthly limit
  // (Extra: self-serve billing, NOTES.md). See src/company-billing.ts.
  COMPANY_BILLING: DurableObjectNamespace<CompanyBilling>;
}

/** The step 6 name for a request's tenant context — see src/tenant.ts for
 * what it actually resolves and why. */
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
 * This company's own CompanyBilling object -- named from the verified
 * company id only (billing is company-wide, never per user: one member's
 * calls count against the same monthly limit as any other's).
 */
function getCompanyBilling(env: Env, orgId: string) {
  return env.COMPANY_BILLING.get(env.COMPANY_BILLING.idFromName(tenantKey({ orgId })));
}

/**
 * Checked at the start of every write tool (step 11 README): at most 20
 * write-tool calls per signed-in user per minute, enforced by that user's
 * own UserState object. Returns a tool result to return immediately when
 * the limit is hit, or null to proceed.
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

function draftToStructured(draft: { supplierId: number | null; items: { productId: number; quantity: number }[]; updatedAt: number | null }) {
  return { ...draft, updatedAt: draft.updatedAt === null ? null : new Date(draft.updatedAt).toISOString() };
}

/**
 * Cloudflare may run many copies of this Worker at once, and the 2026-07-28
 * MCP spec carries no session between requests, so this factory runs again
 * on every single request, building a brand-new McpServer each time.
 */
export function buildServer(env: Env, identity: Identity) {
  // Seals every destructive or irreversible tool's confirmation (src/confirm.ts,
  // SECURITY.md risk #4) with HMAC-SHA256: requestState that influences
  // business logic must be integrity-protected and bound to the company,
  // user, tool and exact arguments of the call it was minted for. One
  // codec, one shared shape (ConfirmationState), for every tool below.
  const confirmationCodec = createConfirmationCodec(env.REQUEST_STATE_SECRET);

  const server = new McpServer(
    { name: "learn-mcp-step-21", version: "1.0.0" },
    { requestState: { verify: (state, ctx) => confirmationCodec.verify(state, ctx) } }
  );

  // One interception point, not 23 — every tool call gets a read-tool rate
  // limit (write tools already call enforceRateLimit themselves), an audit
  // log line, and the plan-and-usage billing gate, without editing each
  // tool's own handler. registerAppTool (used by the widget-linked tools)
  // calls this same server.registerTool under the hood, so wrapping it
  // here before any tool is registered covers both registration paths.
  const rawRegisterTool = server.registerTool.bind(server);
  server.registerTool = ((name: string, config: { annotations?: { readOnlyHint?: boolean } }, cb: (...args: unknown[]) => unknown) =>
    rawRegisterTool(name, config as never, (async (...args: unknown[]) => {
      // The plan-and-usage gate on every tool call, checked before any
      // other work this call would do -- a company over its limit, or on
      // a plan that doesn't include this tool, never reaches the real
      // handler at all. get_my_plan and upgrade_plan are excluded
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

  // Four widgets, each a self-contained React bundle with no runtime
  // network fetch of its own, so it works the same whether the host
  // renders it or (as any non-apps host does) just shows the tool's plain
  // text content instead.
  registerAppResource(server, "Stock Table", "ui://widgets/stock-table.html", {}, async () => ({
    contents: [{ uri: "ui://widgets/stock-table.html", mimeType: RESOURCE_MIME_TYPE, text: stockTableWidget }],
  }));
  registerAppResource(server, "Purchase Order Form", "ui://widgets/po-form.html", {}, async () => ({
    contents: [{ uri: "ui://widgets/po-form.html", mimeType: RESOURCE_MIME_TYPE, text: poFormWidget }],
  }));
  registerAppResource(server, "Purchase Order Card", "ui://widgets/purchase-order-card.html", {}, async () => ({
    contents: [{ uri: "ui://widgets/purchase-order-card.html", mimeType: RESOURCE_MIME_TYPE, text: purchaseOrderCardWidget }],
  }));
  registerAppResource(server, "Kpi Dashboard", "ui://widgets/kpi-dashboard.html", {}, async () => ({
    contents: [{ uri: "ui://widgets/kpi-dashboard.html", mimeType: RESOURCE_MIME_TYPE, text: kpiDashboardWidget }],
  }));
  // get_my_plan's widget: plan and usage only, no checkout (book lesson 20.15).
  registerAppResource(server, "Billing Status", "ui://widgets/billing-status.html", {}, async () => ({
    contents: [{ uri: "ui://widgets/billing-status.html", mimeType: RESOURCE_MIME_TYPE, text: billingStatusWidget }],
  }));

  server.registerTool(
    "find_products",
    {
      scopeChallenge: toolScopeChallenge("find_products"),
      title: "Find products",
      description: "Find your company's products by name or SKU, with their current stock on hand.",
      inputSchema: z.object({ query: z.string().min(1).max(200).describe("A name or SKU to search for.") }),
      outputSchema: z.object({
        products: z.array(z.object({ productId: z.number(), sku: z.string(), name: z.string(), unit: z.string(), currentQty: z.number() })),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => {
      const products = await forTenant(env, identity, (client) => findProducts(client, identity.orgId, query));
      return {
        content: [{ type: "text", text: `${products.length} matching product(s):\n${JSON.stringify(products)}` }],
        structuredContent: { products },
      };
    }
  );

  // A variable, not an inline literal: registerAppTool's published config
  // type (McpUiAppToolConfig) predates scopeChallenge and doesn't declare
  // it, even though it passes the property straight through to the
  // underlying registerTool call at runtime. TypeScript's excess-property
  // check only fires on a fresh object literal passed directly as an
  // argument, not on a variable — this sidesteps that check without a
  // type assertion, while keeping scopeChallenge enforced.
  const listStockConfig = {
    scopeChallenge: toolScopeChallenge("list_stock"),
    title: "List stock",
    description:
      "List every product's current stock, flagging anything at or below its reorder point. Shows an interactive stock table.",
    _meta: { ui: { resourceUri: "ui://widgets/stock-table.html" } },
    inputSchema: z.object({}),
    outputSchema: z.object({
      stock: z.array(
        z.object({
          productId: z.number(),
          sku: z.string(),
          name: z.string(),
          unit: z.string(),
          currentQty: z.number(),
          reorderPoint: z.number(),
          reorderQty: z.number(),
          low: z.boolean(),
        })
      ),
    }),
    annotations: { readOnlyHint: true },
  };
  registerAppTool(server, "list_stock", listStockConfig, async () => {
    const stock = await forTenant(env, identity, (client) => listStock(client, identity.orgId));
    return {
      content: [{ type: "text", text: `${stock.length} product(s), ${stock.filter((s) => s.low).length} at or below their reorder point:\n${JSON.stringify(stock)}` }],
      structuredContent: { stock },
    };
  });

  server.registerTool(
    "adjust_stock",
    {
      scopeChallenge: toolScopeChallenge("adjust_stock"),
      title: "Adjust stock",
      description:
        "Manually correct one product's stock count (for example after a damaged-goods write-off, not covered by a purchase order receipt or a bulk count). A positive delta adds stock, negative removes it. Asks you to confirm first — this writes directly to the ledger everything else (low-stock flags, the dashboard's stock value) is computed from.",
      inputSchema: z.object({
        productId: z.number().int(),
        deltaQty: z.number().int().refine((n) => n !== 0, "deltaQty can't be zero."),
        confirmToken: z.string().max(2000).optional().describe("Fallback only: the token a prior call returned, echoed back to confirm."),
        confirm: z.string().max(320).optional().describe("Fallback only: type the delta alongside confirmToken."),
      }),
      outputSchema: z.object({ productId: z.number(), previousQty: z.number(), newQty: z.number(), deltaQty: z.number() }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    },
    async ({ productId, deltaQty, confirmToken, confirm }, ctx) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      const confirmWord = String(deltaQty);
      const outcome = await requireConfirmation({
        codec: confirmationCodec,
        orgId: identity.orgId,
        userId: identity.userId,
        tool: "adjust_stock",
        args: { productId, deltaQty },
        message: `This will ${deltaQty > 0 ? "add" : "remove"} ${Math.abs(deltaQty)} unit(s) to product ${productId}'s stock. Type ${confirmWord} to confirm.`,
        confirmWord,
        hasElicitation: Boolean(server.server.getClientCapabilities()?.elicitation),
        requestState: ctx.mcpReq.requestState<ConfirmationState>(),
        inputResponses: ctx.mcpReq.inputResponses,
        fallback: { confirmToken, confirm },
        consumeNonce: (nonce) => getUserState(env, identity).consumeConfirmationNonce(nonce),
      });
      if (outcome.kind !== "confirmed") return outcome.result;
      try {
        const result = await forTenant(env, identity, (client) => adjustStock(client, identity.orgId, productId, deltaQty, identity.userId));
        return {
          content: [{ type: "text", text: `Product ${productId}: ${result.previousQty} -> ${result.newQty} (${deltaQty > 0 ? "+" : ""}${deltaQty}).` }],
          structuredContent: result,
        };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : "Could not adjust stock." }] };
      }
    }
  );

  server.registerTool(
    "list_suppliers",
    {
      scopeChallenge: toolScopeChallenge("list_suppliers"),
      title: "List suppliers",
      description: "List your company's suppliers, with their contact email and lead time.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        suppliers: z.array(z.object({ supplierId: z.number(), name: z.string(), contactEmail: z.string(), leadTimeDays: z.number() })),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const suppliers = await forTenant(env, identity, (client) => listSuppliers(client, identity.orgId));
      return {
        content: [{ type: "text", text: `${suppliers.length} supplier(s):\n${JSON.stringify(suppliers)}` }],
        structuredContent: { suppliers },
      };
    }
  );

  server.registerTool(
    "get_supplier_terms",
    {
      scopeChallenge: toolScopeChallenge("get_supplier_terms"),
      title: "Get supplier terms",
      description: "List the products one supplier offers, with their agreed unit cost and minimum order quantity.",
      inputSchema: z.object({ supplierId: z.number().int() }),
      outputSchema: z.object({
        terms: z.array(z.object({ productId: z.number(), sku: z.string(), productName: z.string(), unitCostCents: z.number(), moq: z.number() })),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ supplierId }) => {
      const terms = await forTenant(env, identity, (client) => getSupplierTerms(client, identity.orgId, supplierId));
      return {
        content: [{ type: "text", text: `${terms.length} product term(s) for supplier ${supplierId}:\n${JSON.stringify(terms)}` }],
        structuredContent: { terms },
      };
    }
  );

  const newPurchaseOrderFormConfig = {
    scopeChallenge: toolScopeChallenge("new_purchase_order_form"),
    title: "New purchase order form",
    description:
      "Open an interactive form to build a purchase order: pick a supplier, add one or more products and quantities, then submit. The form calls add_to_draft and submit_draft itself once you submit it.",
    _meta: { ui: { resourceUri: "ui://widgets/po-form.html" } },
    inputSchema: z.object({}),
    outputSchema: z.object({
      suppliers: z.array(z.object({ supplierId: z.number(), name: z.string() })),
      products: z.array(z.object({ productId: z.number(), sku: z.string(), name: z.string() })),
    }),
    annotations: { readOnlyHint: true },
  };
  registerAppTool(server, "new_purchase_order_form", newPurchaseOrderFormConfig, async () => {
    const options = await forTenant(env, identity, (client) => listPurchaseOrderFormOptions(client, identity.orgId));
    return { content: [{ type: "text", text: JSON.stringify(options) }], structuredContent: options };
  });

  // Step 11: a draft purchase order built over several tool calls, kept in
  // this user's own UserState object (never in Worker memory — AGENTS.md).
  // add_to_draft/clear_draft/submit_draft are write tools (they check the
  // rate limit); view_draft only reads the object, so it doesn't.
  const draftOutputSchema = z.object({
    supplierId: z.number().int().nullable(),
    items: z.array(z.object({ productId: z.number().int(), quantity: z.number().int() })),
    updatedAt: z.string().nullable().describe("ISO timestamp of the last change, or null if the draft is empty."),
  });

  server.registerTool(
    "add_to_draft",
    {
      scopeChallenge: toolScopeChallenge("add_to_draft"),
      title: "Add to draft purchase order",
      description:
        "Add a product and quantity to your in-progress draft purchase order, building it up over several calls. Repeating a product adds to its quantity rather than duplicating the line. Pass supplierId to set (or change) which supplier this draft is for.",
      inputSchema: z.object({
        productId: z.number().int(),
        quantity: z.number().int().min(1).max(100000),
        supplierId: z.number().int().optional().describe("Sets the draft's supplier; omit to leave it as already set."),
      }),
      outputSchema: draftOutputSchema,
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async ({ productId, quantity, supplierId }) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      const draft = await getUserState(env, identity).addToDraft(productId, quantity, supplierId);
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
      title: "View draft purchase order",
      description: "Show your in-progress draft purchase order: its supplier (if set) and line items, before you submit it.",
      inputSchema: z.object({}),
      outputSchema: draftOutputSchema,
      annotations: { readOnlyHint: true },
    },
    async () => {
      const draft = await getUserState(env, identity).viewDraft();
      return {
        content: [
          { type: "text", text: draft.items.length === 0 ? "Your draft is empty." : `Draft has ${draft.items.length} line(s): ${JSON.stringify(draft.items)}` },
        ],
        structuredContent: draftToStructured(draft),
      };
    }
  );

  server.registerTool(
    "clear_draft",
    {
      scopeChallenge: toolScopeChallenge("clear_draft"),
      title: "Clear draft purchase order",
      description:
        "Discard your in-progress draft purchase order without creating it. If the draft has any lines, asks you to confirm first — there is no undo once it's cleared.",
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
        message: `This will permanently discard your draft purchase order (${draft.items.length} line(s)). There is no undo. Type CLEAR to confirm.`,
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

  const submitDraftConfig = {
    scopeChallenge: toolScopeChallenge("submit_draft"),
    title: "Submit draft purchase order",
    description:
      "Create the purchase order from your draft (status pending_approval). Requires a supplier and at least one line item (set with add_to_draft). Only clears the draft once the order is actually saved. Shows the new purchase order's card.",
    _meta: { ui: { resourceUri: "ui://widgets/purchase-order-card.html" } },
    inputSchema: z.object({}),
    outputSchema: z.object({
      poId: z.number(),
      supplierId: z.number(),
      supplierName: z.string(),
      status: z.string(),
      totalCostCents: z.number(),
      lines: z.array(z.object({ productId: z.number(), productName: z.string(), qty: z.number(), unitCostCents: z.number() })),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  };
  registerAppTool(server, "submit_draft", submitDraftConfig, async () => {
    const limited = await enforceRateLimit(env, identity);
    if (limited) return limited;
    const userState = getUserState(env, identity);
    const draft = await userState.viewDraft();
    if (draft.supplierId === null) {
      return { isError: true, content: [{ type: "text", text: "Your draft has no supplier yet. Call add_to_draft with a supplierId first." }] };
    }
    if (draft.items.length === 0) {
      return { isError: true, content: [{ type: "text", text: "Your draft has no line items yet. Call add_to_draft first." }] };
    }
    try {
      const order = await forTenant(env, identity, (client) =>
        createPurchaseOrder(client, identity.orgId, { supplierId: draft.supplierId!, items: draft.items }, identity.userId)
      );
      // Only clear the draft once Neon has actually saved the order — a
      // failed creation (bad terms, below MOQ) should leave the draft in
      // place so the user can fix it and try again.
      await userState.clearDraft();
      return {
        content: [{ type: "text", text: `Created purchase order ${order.poId} for ${order.supplierName}, status ${order.status}, and cleared your draft.` }],
        structuredContent: order,
      };
    } catch (err) {
      return { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : "Could not create the purchase order." }] };
    }
  });

  server.registerTool(
    "approve_purchase_order",
    {
      scopeChallenge: toolScopeChallenge("approve_purchase_order"),
      title: "Approve a purchase order",
      description:
        "Approve a purchase order that is pending approval. Only company admins may call this. Asks you to confirm first by typing the order's id.",
      inputSchema: z.object({
        poId: z.number().int(),
        confirmToken: z.string().max(2000).optional().describe("Fallback only: the token a prior call returned, echoed back to confirm."),
        confirm: z.string().max(320).optional().describe("Fallback only: type the poId alongside confirmToken."),
      }),
      outputSchema: z.object({ poId: z.number(), approved: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    async ({ poId, confirmToken, confirm }, ctx) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      if (identity.role !== "admin") {
        return { isError: true, content: [{ type: "text", text: "403: only company admins can approve a purchase order." }] };
      }
      const confirmWord = String(poId);
      const outcome = await requireConfirmation({
        codec: confirmationCodec,
        orgId: identity.orgId,
        userId: identity.userId,
        tool: "approve_purchase_order",
        args: { poId },
        message: `This will approve purchase order ${poId}. Type ${confirmWord} to confirm.`,
        confirmWord,
        hasElicitation: Boolean(server.server.getClientCapabilities()?.elicitation),
        requestState: ctx.mcpReq.requestState<ConfirmationState>(),
        inputResponses: ctx.mcpReq.inputResponses,
        fallback: { confirmToken, confirm },
        consumeNonce: (nonce) => getUserState(env, identity).consumeConfirmationNonce(nonce),
      });
      if (outcome.kind !== "confirmed") return outcome.result;
      try {
        // Authority at run time: re-checks admin status right before
        // approving, not just at the start of this call — the
        // confirmation round trip may have taken a while, and the caller
        // could have been demoted in the meantime.
        const recheck = await resolveTenant(env, { userId: identity.userId, orgId: identity.orgId });
        if (!recheck || recheck.role !== "admin") {
          return { isError: true, content: [{ type: "text", text: "You're no longer an admin of this company; the order was not approved." }] };
        }
        const approved = await forTenant(env, identity, (client) => approvePurchaseOrder(client, identity.orgId, poId, identity.userId));
        return {
          content: [{ type: "text", text: approved ? `Approved purchase order ${poId}.` : `Purchase order ${poId} is not pending approval.` }],
          structuredContent: { poId, approved },
        };
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : "Could not approve the purchase order." }] };
      }
    }
  );

  server.registerTool(
    "list_purchase_orders",
    {
      scopeChallenge: toolScopeChallenge("list_purchase_orders"),
      title: "List purchase orders",
      description: "List your company's purchase orders, newest first, with their supplier, status and total cost.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(100).optional().describe("Page size, 1-100 (default 20).") }),
      outputSchema: z.object({
        orders: z.array(
          z.object({ poId: z.number(), supplierId: z.number(), supplierName: z.string(), status: z.string(), totalCostCents: z.number(), createdAt: z.string() })
        ),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ limit }) => {
      const orders = await forTenant(env, identity, (client) => listPurchaseOrders(client, identity.orgId, limit ?? 20));
      return {
        content: [{ type: "text", text: `${orders.length} purchase order(s):\n${JSON.stringify(orders)}` }],
        structuredContent: { orders },
      };
    }
  );

  // Background bulk import (Extra: background work, NOTES.md): a stock
  // count too big to insert in one tool call is split into chunks and
  // sent to a queue; the Worker's queue() handler below consumes them
  // later, so this tool answers in seconds regardless of CSV size.
  const IMPORT_CHUNK_SIZE = 50;

  server.registerTool(
    "bulk_import_stock_count",
    {
      scopeChallenge: toolScopeChallenge("bulk_import_stock_count"),
      title: "Bulk import a stock count",
      description:
        'Reconcile stock with a physical count from CSV text (header exactly "sku,counted_qty"; one product per row). Writes a stock_movements adjustment for every SKU whose counted quantity differs from the system quantity. Validates the header and a row-count limit, then returns an import id right away — call get_import_status with it to watch progress. Only company admins may call this.',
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
        return { isError: true, content: [{ type: "text", text: "403: only company admins can bulk-import a stock count." }] };
      }
      let rows;
      try {
        rows = parseStockImportCsv(csv);
      } catch (err) {
        return { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : "Could not parse the CSV." }] };
      }
      // Always confirmed, never only on a size threshold: an imported
      // stock adjustment has no undo tool.
      const rowCount = String(rows.length);
      const outcome = await requireConfirmation({
        codec: confirmationCodec,
        orgId: identity.orgId,
        userId: identity.userId,
        tool: "bulk_import_stock_count",
        args: { csv },
        message: `This will reconcile stock for ${rowCount} SKU(s) from this CSV. There is no bulk undo. Type ${rowCount} to confirm.`,
        confirmWord: rowCount,
        hasElicitation: Boolean(server.server.getClientCapabilities()?.elicitation),
        requestState: ctx.mcpReq.requestState<ConfirmationState>(),
        inputResponses: ctx.mcpReq.inputResponses,
        fallback: { confirmToken, confirm },
        consumeNonce: (nonce) => getUserState(env, identity).consumeConfirmationNonce(nonce),
      });
      if (outcome.kind !== "confirmed") return outcome.result;
      const importId = crypto.randomUUID();
      await forTenant(env, identity, (client) => startStockImport(client, identity.orgId, importId, identity.userId, rows));
      const messages: { body: StockImportBatchMessage }[] = [];
      for (let i = 0; i < rows.length; i += IMPORT_CHUNK_SIZE) {
        const chunk = rows.slice(i, i + IMPORT_CHUNK_SIZE);
        messages.push({
          body: {
            orgId: identity.orgId,
            userId: identity.userId,
            requestId: crypto.randomUUID(),
            importId,
            rows: chunk.map((r) => ({ importId, rowNumber: r.rowNumber, sku: r.sku, countedQty: r.countedQty })),
          },
        });
      }
      await env.STOCK_IMPORTS.sendBatch(messages);
      return {
        content: [
          { type: "text", text: `Started import ${importId} with ${rows.length} row(s) across ${messages.length} batch(es), running in the background. Call get_import_status("${importId}") to check progress.` },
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
        "Check a bulk_import_stock_count run: rows done, rows failed (with up to 20 reasons shown), and whether it has finished. Keeps working even while the import is still being processed in the background.",
      inputSchema: z.object({ importId: z.string().uuid().describe("The import id returned by bulk_import_stock_count.") }),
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
      const status = await forTenant(env, identity, (client) => getStockImportStatus(client, identity.orgId, importId));
      if (!status) {
        return { isError: true, content: [{ type: "text", text: `No import ${importId} found for your company.` }] };
      }
      const summary = `Import ${status.importId}: ${status.status}, ${status.rowsDone} done, ${status.rowsFailed} failed of ${status.totalRows}.`;
      return {
        content: [{ type: "text", text: status.failures.length > 0 ? `${summary}\nFailures: ${JSON.stringify(status.failures)}` : summary }],
        structuredContent: status,
      };
    }
  );

  const getDashboardOverviewConfig = {
    scopeChallenge: toolScopeChallenge("get_dashboard_overview"),
    title: "Get a dashboard overview",
    description:
      "The one call for a 'how's the stockroom doing' or 'quick snapshot' question: how many products are at or below their reorder point, how many purchase orders are open, and the total value of stock on hand, all in one result. Call this single tool first for that kind of question — do NOT call list_stock and list_purchase_orders separately and assemble the answer yourself. Shows a row of KPI cards.",
    _meta: { ui: { resourceUri: "ui://widgets/kpi-dashboard.html" } },
    inputSchema: z.object({}),
    outputSchema: z.object({ lowStockCount: z.number().int(), openPurchaseOrders: z.number().int(), stockValueCents: z.number().int() }),
    annotations: { readOnlyHint: true },
  };
  registerAppTool(server, "get_dashboard_overview", getDashboardOverviewConfig, async () => {
    const overview = await forTenant(env, identity, (client) => getDashboardOverview(client, identity.orgId));
    return {
      content: [
        {
          type: "text",
          text: `${overview.lowStockCount} product(s) at or below reorder point, ${overview.openPurchaseOrders} open purchase order(s), stock worth $${(overview.stockValueCents / 100).toFixed(2)}.`,
        },
      ],
      structuredContent: overview,
    };
  });

  // Admin-only: shows a role check at work. A member gets a clear,
  // 403-style error instead of the tool silently doing nothing.
  server.registerTool(
    "list_company_members",
    {
      scopeChallenge: toolScopeChallenge("list_company_members"),
      title: "List company members",
      description: "List everyone in your company and their role (member or admin). Only company admins may call this.",
      inputSchema: z.object({}),
      outputSchema: z.object({ members: z.array(z.object({ userId: z.string(), name: z.string(), email: z.string(), role: z.string() })) }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      if (identity.role !== "admin") {
        return { isError: true, content: [{ type: "text", text: "403: only company admins can list members. Ask your company's admin to run this." }] };
      }
      const { results } = await env.AUTH_DB.prepare(
        `SELECT member.userId as userId, member.role as role, user.name as name, user.email as email
         FROM member JOIN user ON user.id = member.userId
         WHERE member.organizationId = ?`
      )
        .bind(identity.orgId)
        .all<{ userId: string; role: string; name: string; email: string }>();
      // Fenced (SECURITY.md risk #5): a member's own display name is free
      // text they chose themselves, the one thing in this result an
      // outsider — not this company's own admin — could have planted an
      // instruction inside.
      return {
        content: [{ type: "text", text: `${results.length} member(s).` }, { type: "text", text: fenceUntrusted("company-members", results) }],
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
      description: "List every company you belong to and your role in each. To work in a different one, reconnect this server and sign in choosing that company — no tool switches it for you.",
      inputSchema: z.object({}),
      outputSchema: z.object({ companies: z.array(z.object({ orgId: z.string(), name: z.string(), role: z.string() })) }),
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
        content: [{ type: "text", text: `${results.length} company(ies): ${JSON.stringify(results)}. Reconnect and sign in to switch.` }],
        structuredContent: { companies: results },
      };
    }
  );

  server.registerTool(
    "get_company_settings",
    {
      scopeChallenge: toolScopeChallenge("get_company_settings"),
      title: "Get company settings",
      description: "Your company's currency, low-stock alert percentage, and the cost above which a purchase order needs approval.",
      inputSchema: z.object({}),
      outputSchema: z.object({ currency: z.string(), lowStockAlertPct: z.string(), approvalRequiredAboveCents: z.number() }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const cacheKey = tenantKey(identity, "settings");
      const cached = await env.SETTINGS_KV.get<CompanySettings>(cacheKey, "json");
      const settings = cached ?? (await forTenant(env, identity, (client) => getCompanySettings(client, identity.orgId)));
      if (!cached) await env.SETTINGS_KV.put(cacheKey, JSON.stringify(settings));
      return { content: [{ type: "text", text: JSON.stringify(settings) }], structuredContent: settings };
    }
  );

  server.registerTool(
    "update_company_settings",
    {
      scopeChallenge: toolScopeChallenge("update_company_settings"),
      title: "Update company settings",
      description: "Change your company's currency, low-stock alert percentage, or the cost above which a purchase order needs approval. Only company admins may call this.",
      inputSchema: z.object({
        currency: z.string().length(3).optional().describe("Three-letter currency code, e.g. USD."),
        lowStockAlertPct: z.number().min(0).max(100).optional(),
        approvalRequiredAboveCents: z.number().int().min(0).optional(),
      }),
      outputSchema: z.object({ currency: z.string(), lowStockAlertPct: z.string(), approvalRequiredAboveCents: z.number() }),
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    async (patch) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      if (identity.role !== "admin") {
        return { isError: true, content: [{ type: "text", text: "403: only company admins can change settings." }] };
      }
      const settings = await forTenant(env, identity, (client) => updateCompanySettings(client, identity.orgId, patch));
      await env.SETTINGS_KV.put(tenantKey(identity, "settings"), JSON.stringify(settings));
      return { content: [{ type: "text", text: `Updated: ${JSON.stringify(settings)}` }], structuredContent: settings };
    }
  );

  server.registerTool(
    "invite_member",
    {
      scopeChallenge: toolScopeChallenge("invite_member"),
      title: "Invite a member",
      description: "Invite someone to your company by email. Only company admins may call this. There is no email sending here: share the returned link with them yourself, and they accept it signed in with that exact email address.",
      inputSchema: z.object({ email: z.string().email().describe("The email address to invite."), role: z.enum(["admin", "member"]).default("member") }),
      outputSchema: z.object({ invitationId: z.string(), acceptUrl: z.string(), expiresAt: z.string() }),
      annotations: { readOnlyHint: false, idempotentHint: false },
    },
    async ({ email, role }) => {
      const limited = await enforceRateLimit(env, identity);
      if (limited) return limited;
      if (identity.role !== "admin") {
        return { isError: true, content: [{ type: "text", text: "403: only company admins can invite members." }] };
      }
      const id = crypto.randomUUID();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
      await env.AUTH_DB.prepare(
        `INSERT INTO invitation (id, organizationId, email, role, status, expiresAt, createdAt, inviterId) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`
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
      description: "Remove someone from your company by email. Only company admins may call this; takes effect on their very next call. Asks you to confirm first, by typing their email.",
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
        return { isError: true, content: [{ type: "text", text: "403: only company admins can remove members." }] };
      }
      const target = await env.AUTH_DB.prepare(`SELECT id, email FROM user WHERE email = ? LIMIT 1`).bind(email.toLowerCase()).first<{ id: string; email: string }>();
      if (!target) {
        return { content: [{ type: "text", text: `No account found for ${email}.` }], structuredContent: { removed: false } };
      }
      if (target.id === identity.userId) {
        return { isError: true, content: [{ type: "text", text: "You can't remove yourself. Ask another admin to do it." }] };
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
      const { meta } = await env.AUTH_DB.prepare(`DELETE FROM member WHERE organizationId = ? AND userId = ?`).bind(identity.orgId, target.id).run();
      const removed = (meta.rows_written ?? 0) > 0;
      return { content: [{ type: "text", text: removed ? `Removed ${email}.` : `${email} wasn't a member of your company.` }], structuredContent: { removed } };
    }
  );

  // Billing (Extra: self-serve billing, NOTES.md): upgrades a company off
  // Starter. The model never sees a card field -- it gets back a URL-mode
  // elicitation (or, without that capability, a plain link) pointing at
  // Stripe's own Checkout page; src/billing.ts's startPlanCheckout records
  // the session against this company so the webhook route below can find
  // it again with no signed-in user at all. This tool only STARTS a
  // checkout; the webhook, not this call's return value, is what actually
  // changes the plan (book lesson 20.15).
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
      if (env.CHATGPT_LISTING_MODE === "true") {
        return {
          content: [{ type: "text", text: "Upgrading a plan isn't available from this chat. Ask your Stockroom account admin to upgrade from claude.ai, or contact Stockroom support." }],
        };
      }
      const { checkoutUrl } = await startPlanCheckout(env, identity.orgId, user.email, plan);
      const hasElicitation = Boolean(server.server.getClientCapabilities()?.elicitation);
      if (hasElicitation) {
        return inputRequired({
          inputRequests: {
            checkout: inputRequired.elicitUrl({ message: `Open this page to complete your upgrade to ${plan}. Your plan updates automatically once payment completes -- check get_my_plan afterward.`, url: checkoutUrl }),
          },
        });
      }
      return { content: [{ type: "text", text: `Open this link to complete your upgrade to ${plan}: ${checkoutUrl}` }], structuredContent: { checkoutUrl } };
    }
  );

  // get_my_plan: shows plan and usage only -- no checkout button, no
  // upgrade link rendered inside the widget (book lesson 20.15's "it shows
  // no checkout" rule). The model itself still gets a plain upgrade_plan
  // reminder in the text, since that's the tool call, not a UI control.
  const getMyPlanConfig = {
    scopeChallenge: toolScopeChallenge("get_my_plan"),
    title: "Get my plan",
    description: "Show your company's current plan, status, and this month's tool-call usage against its limit. Never metered itself. Call this after upgrade_plan to confirm a change went through, or whenever the user asks what plan they're on.",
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
      content: [{ type: "text", text: `Plan: ${plan.plan} (${plan.status}). Usage this month: ${usage.used} of ${limit} tool calls.` }],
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

      const invitation = await env.AUTH_DB.prepare(`SELECT email, role, status, expiresAt, organizationId FROM invitation WHERE id = ?`)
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
            return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Token has no company; sign in again." } }, { status: 403 });
          }
          const context = await resolveTenant(env, { userId, orgId });
          if (!context) {
            return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "You are no longer a member of this company." } }, { status: 403 });
          }
          // onerror: createMcpHandler catches its own internal errors (a
          // bad scope challenge, a factory that throws) and turns them
          // into a generic JSON-RPC -32603 response without ever
          // surfacing the real cause anywhere -- this is the only hook
          // that gets it, so every deployment needs it wired or a real
          // bug here is invisible in wrangler tail (step 20 found this
          // the hard way: a missing REQUEST_STATE_SECRET crashed
          // buildServer on every single request with no trace of why).
          const handler = createMcpHandler(() => buildServer(env, context), {
            onerror: (error) => console.error("MCP handler error:", error instanceof Error ? error.message : String(error)),
          });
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
   * Consumes bulk_import_stock_count's queue messages — both the main
   * learn-mcp-step-21-stock-imports queue and (its bodies are the same
   * shape) its dead-letter queue, told apart by `batch.queue`'s name.
   * At-least-once delivery means a message can arrive more than once:
   * processStockImportBatch's per-row idempotency check (stock_import_rows'
   * status) is what makes re-processing one safe rather than double-
   * applying the same stock adjustment.
   */
  async queue(batch: MessageBatch<StockImportBatchMessage>, env: Env): Promise<void> {
    await withSpan("queue.imports", { queue: batch.queue, messageCount: batch.messages.length }, async () => {
      const isDeadLetter = batch.queue.endsWith("-dlq");
      for (const message of batch.messages) {
        const body = message.body;
        try {
          if (isDeadLetter) {
            // The dead-letter consumer doesn't care who started the
            // import any more — it only needs the right database to
            // record the failure in, so a user removed partway through
            // still gets their import finished instead of stuck
            // "processing" forever.
            await withTenantConnection(env, { orgId: body.orgId, databaseBinding: "HYPERDRIVE" }, (client, orgId) =>
              failStockImportBatch(client, orgId, body.rows, "This batch failed repeatedly and ran out of retries.")
            );
            message.ack();
            continue;
          }

          // Authority at run time (AGENTS.md): this message may be
          // consumed long after the tool call that sent it, so re-check —
          // right before writing anything — that the user who started
          // the import is still a member of the company with a role
          // allowed to import stock counts, rather than trusting whatever
          // was true when they called bulk_import_stock_count.
          const context = await resolveTenant(env, { userId: body.userId, orgId: body.orgId });
          if (!context || context.role !== "admin") {
            const reason = context
              ? "The user who started this import no longer has a role that may import a stock count."
              : "The user who started this import is no longer a member of this company.";
            await withTenantConnection(env, { orgId: body.orgId, databaseBinding: "HYPERDRIVE" }, (client, orgId) => refuseStockImport(client, orgId, body.importId, reason));
            message.ack();
            continue;
          }

          // A plan cancelled (or downgraded off Starter's
          // bulk_import_stock_count exclusion) while this batch sat in
          // the queue must stop the import right here, not finish on a
          // plan the company no longer has — the same "Authority at run
          // time" check above, extended to the plan.
          const plan = await getCachedCompanyPlan(env, body.orgId);
          if (plan.status !== "active" || plan.plan === "starter") {
            const reason = plan.status !== "active" ? `This company's plan is ${plan.status}; this import was not completed.` : "This company's plan no longer includes bulk imports.";
            await withTenantConnection(env, context, (client, orgId) => refuseStockImport(client, orgId, body.importId, reason));
            message.ack();
            continue;
          }

          await withTenantConnection(env, context, (client, orgId) => processStockImportBatch(client, orgId, body.rows));
          message.ack();
        } catch (err) {
          // A transient failure (Neon asleep, a dropped connection): let
          // Cloudflare retry this message on its own schedule. Once it
          // runs out of retries, the dead-letter queue above finishes the
          // row instead of leaving it "pending" forever.
          console.error("Import batch failed, will retry:", err instanceof Error ? err.message : String(err));
          message.retry();
        }
      }
    });
  },
};
