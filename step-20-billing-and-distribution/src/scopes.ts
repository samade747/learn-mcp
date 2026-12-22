import { requireScopes } from "@modelcontextprotocol/server";
import type { ScopeChallengeHandler } from "@modelcontextprotocol/server";

/**
 * This server's own OAuth scopes, grouped by risk rather than one per tool
 * (SECURITY.md risk #3): a token that can only read never even reaches a
 * tool that writes, invites, imports or changes company-wide settings,
 * regardless of what the caller's database role turns out to be.
 */
export const APP_SCOPES = [
  "sales:read",
  "orders:write",
  "reports:write",
  "events:subscribe",
  "company:admin",
  "members:admin",
  "billing:admin",
] as const;
export type AppScope = (typeof APP_SCOPES)[number];

/** Shown on the consent page (src/pages.ts), so a user approves what a
 * scope actually lets a connected client do, in plain words. */
export const SCOPE_DESCRIPTIONS: Record<AppScope, string> = {
  "sales:read": "Read your company's orders, products, customers, sales summaries, reports and events.",
  "orders:write": "Create orders, manage your draft order, and bulk-import historical orders.",
  "reports:write": "Start, cancel and approve sales reports.",
  "events:subscribe": "Subscribe to order and sales-threshold events, including registering a webhook URL.",
  "company:admin": "Change company settings, the company playbook and sales policy documents.",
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
  describe_schema: "sales:read",
  answer_business_question: "sales:read",
  compare_designs: "sales:read",
  list_orders: "sales:read",
  get_sales_summary: "sales:read",
  get_dashboard_overview: "sales:read",
  create_order: "orders:write",
  new_order_form: "sales:read",
  add_to_draft: "orders:write",
  view_draft: "sales:read",
  clear_draft: "orders:write",
  submit_draft: "orders:write",
  subscribe_events: "events:subscribe",
  list_recent_events: "sales:read",
  bulk_import_orders: "orders:write",
  get_import_status: "sales:read",
  start_sales_report: "reports:write",
  get_report_status: "sales:read",
  approve_report: "reports:write",
  cancel_report: "reports:write",
  search_sales_policy: "sales:read",
  find_products: "sales:read",
  add_policy_document: "company:admin",
  list_company_members: "members:admin",
  list_my_companies: "sales:read",
  get_company_settings: "sales:read",
  update_company_settings: "company:admin",
  update_company_playbook: "company:admin",
  invite_member: "members:admin",
  remove_member: "members:admin",
  upgrade_plan: "billing:admin",
  get_my_plan: "sales:read",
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
