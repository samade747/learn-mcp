import { requireScopes } from "@modelcontextprotocol/server";
import type { ScopeChallengeHandler } from "@modelcontextprotocol/server";

/**
 * This server's own OAuth scopes, grouped by risk rather than one per tool
 * (SECURITY.md risk #3): a token that can only read never even reaches a
 * tool that writes, approves, imports or changes company-wide settings,
 * regardless of what the caller's database role turns out to be.
 */
export const APP_SCOPES = ["inventory:read", "stock:write", "purchase_orders:write", "company:admin", "members:admin", "billing:admin"] as const;
export type AppScope = (typeof APP_SCOPES)[number];

/** Shown on the consent page (src/pages.ts), so a user approves what a
 * scope actually lets a connected client do, in plain words. */
export const SCOPE_DESCRIPTIONS: Record<AppScope, string> = {
  "inventory:read": "Read your company's products, stock levels, suppliers, purchase orders and plan.",
  "stock:write": "Record manual stock corrections and bulk-import a counted stock sheet.",
  "purchase_orders:write": "Build, submit and approve purchase orders.",
  "company:admin": "Change company settings.",
  "members:admin": "List, invite and remove company members.",
  "billing:admin": "Start a plan upgrade and see the company's current plan and usage.",
};

/**
 * Every tool this server registers, mapped to the one scope its token must
 * carry. `satisfies Record<string, AppScope>` means a typo'd scope name
 * fails typecheck; test/scopes.test.ts separately checks this table's keys
 * against the server's actual registered tool names, so a new tool that
 * ships with no entry here fails a test instead of running scope-free.
 */
export const TOOL_SCOPES = {
  find_products: "inventory:read",
  list_stock: "inventory:read",
  adjust_stock: "stock:write",
  list_suppliers: "inventory:read",
  get_supplier_terms: "inventory:read",
  get_dashboard_overview: "inventory:read",
  new_purchase_order_form: "inventory:read",
  add_to_draft: "purchase_orders:write",
  view_draft: "inventory:read",
  clear_draft: "purchase_orders:write",
  submit_draft: "purchase_orders:write",
  approve_purchase_order: "purchase_orders:write",
  list_purchase_orders: "inventory:read",
  bulk_import_stock_count: "stock:write",
  get_import_status: "inventory:read",
  list_company_members: "members:admin",
  list_my_companies: "inventory:read",
  get_company_settings: "inventory:read",
  update_company_settings: "company:admin",
  invite_member: "members:admin",
  remove_member: "members:admin",
  upgrade_plan: "billing:admin",
  get_my_plan: "inventory:read",
} as const satisfies Record<string, AppScope>;

export type ScopedToolName = keyof typeof TOOL_SCOPES;

/**
 * requireScopes() itself passes a request through when there's no AuthInfo
 * at all ("Requests without authentication are left to the server's
 * authentication gate" — its own doc comment, confirmed in the SDK source:
 * `if (authInfo === void 0) return;`). That's the right default for a
 * server that might not always build AuthInfo, but this one always does
 * (the `/mcp` handler in index.ts builds it from the verified token before
 * createMcpHandler ever runs a tool) — so AuthInfo being missing here would
 * mean that wiring broke, not that scopes don't apply. Fail closed instead:
 * refuse the call, naming the scope it would have needed.
 */
export function toolScopeChallenge(toolName: ScopedToolName): ScopeChallengeHandler {
  const scope = TOOL_SCOPES[toolName];
  const inner = requireScopes(scope);
  return (ctx) => {
    if (ctx.authInfo === undefined) return { scopes: [scope] };
    return inner(ctx);
  };
}
