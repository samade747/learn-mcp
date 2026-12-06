import { McpServer, createMcpHandler, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";
import { requireMcpAuth } from "@better-auth/mcp";
import { createAuth, type AuthEnv } from "./auth";
import { renderConsentPage, renderSignInPage } from "./pages";

interface Env extends AuthEnv {
  NOTES: KVNamespace;
}

interface Note {
  id: string;
  title: string;
  body: string;
  createdAt: string;
}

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

const noteKey = (identity: Identity, id: string) => `org:${identity.orgId}:user:${identity.userId}:note:${id}`;
const notePrefix = (identity: Identity) => `org:${identity.orgId}:user:${identity.userId}:note:`;

async function listUserNotes(env: Env, identity: Identity): Promise<Note[]> {
  const prefix = notePrefix(identity);
  const list = await env.NOTES.list({ prefix });
  const notes = await Promise.all(
    list.keys.map(async (key) => {
      const raw = await env.NOTES.get(key.name);
      return raw ? (JSON.parse(raw) as Note) : null;
    })
  );
  return notes.filter((n): n is Note => n !== null);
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
 * on every single request, building a brand-new McpServer each time. The
 * notes live in Workers KV, keyed by company *and* user, so each user only
 * ever sees their own notes even though the Worker itself holds no state.
 */
export function buildServer(env: Env, identity: Identity) {
  const server = new McpServer({ name: "learn-mcp-step-04", version: "1.0.0" });

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List all of your notes, showing each note's id, title and when it was created. Use this when the user wants an overview of their notes, or to find a note's id before getting or deleting it.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        notes: z.array(z.object({ id: z.string(), title: z.string(), createdAt: z.string() })),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const notes = await listUserNotes(env, identity);
      return {
        content: [
          {
            type: "text",
            text: notes.length === 0 ? "There are no notes yet." : `${notes.length} note(s) found.`,
          },
        ],
        structuredContent: {
          notes: notes.map(({ id, title, createdAt }) => ({ id, title, createdAt })),
        },
      };
    }
  );

  server.registerTool(
    "get_note",
    {
      title: "Get note",
      description:
        "Get the full title and body of one of your notes by its id. Use this after list_notes has given you the id, when the user wants to read a specific note.",
      inputSchema: z.object({
        id: z.string().min(1).describe("The note's id, from list_notes or create_note"),
      }),
      outputSchema: z.object({ id: z.string(), title: z.string(), body: z.string(), createdAt: z.string() }),
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const raw = await env.NOTES.get(noteKey(identity, id));
      if (!raw) {
        return {
          isError: true,
          content: [
            { type: "text", text: `No note with id "${id}". Call list_notes to see which ids exist.` },
          ],
        };
      }
      const note = JSON.parse(raw) as Note;
      return {
        content: [{ type: "text", text: `${note.title}\n\n${note.body}` }],
        structuredContent: note,
      };
    }
  );

  server.registerTool(
    "create_note",
    {
      title: "Create note",
      description:
        "Create a new note for you with a title and a body, and return its id. Use this when the user wants to save new information.",
      inputSchema: z.object({
        title: z.string().min(1).max(120).describe("A short title for the note"),
        body: z.string().min(1).max(4000).describe("The note's content"),
      }),
      outputSchema: z.object({ id: z.string(), title: z.string(), createdAt: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ title, body }) => {
      const note: Note = { id: crypto.randomUUID(), title, body, createdAt: new Date().toISOString() };
      await env.NOTES.put(noteKey(identity, note.id), JSON.stringify(note));
      server.sendResourceListChanged();
      return {
        content: [{ type: "text", text: `Created note "${note.title}" with id ${note.id}.` }],
        structuredContent: { id: note.id, title: note.title, createdAt: note.createdAt },
      };
    }
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete note",
      description: "Permanently delete one of your notes by its id. This cannot be undone.",
      inputSchema: z.object({
        id: z.string().min(1).describe("The note's id, from list_notes"),
      }),
      outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ id }) => {
      const key = noteKey(identity, id);
      const existing = await env.NOTES.get(key);
      if (!existing) {
        return {
          isError: true,
          content: [
            { type: "text", text: `No note with id "${id}" to delete. Call list_notes to see which ids exist.` },
          ],
        };
      }
      await env.NOTES.delete(key);
      server.sendResourceListChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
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

  // Resources are application-controlled: the host (not the model) decides
  // whether to list and attach one to the conversation.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const notes = await listUserNotes(env, identity);
        return {
          resources: notes.map((note) => ({
            uri: `note://${note.id}`,
            name: note.title,
            mimeType: "text/plain",
          })),
        };
      },
    }),
    { title: "Account note", mimeType: "text/plain" },
    async (uri, { id }) => {
      const raw = await env.NOTES.get(noteKey(identity, String(id)));
      if (!raw) {
        throw new Error(`No note with id "${id}"`);
      }
      const note = JSON.parse(raw) as Note;
      return {
        contents: [{ uri: uri.href, mimeType: "text/plain", text: `${note.title}\n\n${note.body}` }],
      };
    }
  );

  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description: "Ask the model to summarize all of your notes, optionally filtered by a tag in the title.",
      argsSchema: z.object({
        tag: z.string().optional().describe("Only summarize notes whose title contains this word"),
      }),
    },
    ({ tag }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: tag
              ? `Use the list_notes and get_note tools (or the note:// resources) to find every note whose title mentions "${tag}", then summarize them in a few sentences.`
              : `Use the list_notes and get_note tools (or the note:// resources) to read every note, then summarize them in a few sentences.`,
          },
        },
      ],
    })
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
