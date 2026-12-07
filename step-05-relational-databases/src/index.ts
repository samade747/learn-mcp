import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireMcpAuth } from "@better-auth/mcp";
import { createAuth, type AuthEnv } from "./auth";
import { renderConsentPage, renderSignInPage } from "./pages";
import { withDb, type DbEnv } from "./db";
import {
  BUSINESS_QUESTION_IDS,
  BUSINESS_QUESTIONS,
  COMPARABLE_QUESTION_IDS,
  answerBusinessQuestion,
  compareDesigns,
  describeSchema,
  type BusinessQuestionId,
  type ComparableQuestionId,
} from "./sales";

interface Env extends AuthEnv, DbEnv {}

/**
 * The signed-in user's identity for one request: who they are, which
 * company they connected as (read from the verified access token, never
 * from a tool argument), and their current role in that company (looked up
 * in the membership table fresh on every request, never cached in the
 * token — see AGENTS.md's "Authority at run time").
 */
export interface Identity {
  userId: string;
  orgId: string;
  role: string;
}

/**
 * Looks up a user's current role in a company, straight from the
 * membership table, every time it's called. Never trust a role read off
 * the access token: if an admin removes or demotes someone mid-session,
 * this makes that take effect on their very next tool call, not just their
 * next sign-in (AGENTS.md: "Authority at run time").
 */
async function getRole(env: Env, orgId: string, userId: string): Promise<string | null> {
  const row = await env.AUTH_DB.prepare(`SELECT role FROM member WHERE organizationId = ? AND userId = ? LIMIT 1`)
    .bind(orgId, userId)
    .first<{ role: string }>();
  return row?.role ?? null;
}

/**
 * Cloudflare may run many copies of this Worker at once, and the 2026-07-28
 * MCP spec carries no session between requests, so this factory runs again
 * on every single request, building a brand-new McpServer each time.
 */
export function buildServer(env: Env, identity: Identity) {
  const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });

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
      const tables = await withDb(env, (client) => describeSchema(client, identity.orgId));
      return {
        content: [{ type: "text", text: `${tables.length} tables in the sales schema.` }],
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
      const rows = await withDb(env, (client) => answerBusinessQuestion(client, identity.orgId, question));
      return {
        content: [{ type: "text", text: `${rows.length} row(s) for "${question}".` }],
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
      const { flat, normalized } = await withDb(env, (client) => compareDesigns(client, identity.orgId, question));
      const matches = JSON.stringify(flat) === JSON.stringify(normalized);
      return {
        content: [
          {
            type: "text",
            text: matches
              ? `The flat spreadsheet and the normalized tables agree on "${question}".`
              : `The flat spreadsheet and the normalized tables disagree on "${question}" — the flat version has no stable customer identity, so it miscounts.`,
          },
        ],
        structuredContent: { question, flat, normalized, matches },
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
      return {
        content: [{ type: "text", text: `${results.length} member(s) in your company.` }],
        structuredContent: { members: results },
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
          const role = await getRole(env, orgId, userId);
          if (!role) {
            return Response.json(
              { jsonrpc: "2.0", id: null, error: { code: -32001, message: "You are no longer a member of this company." } },
              { status: 403 }
            );
          }
          const handler = createMcpHandler(() => buildServer(env, { userId, orgId, role }));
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
};
