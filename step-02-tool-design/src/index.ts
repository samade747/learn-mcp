import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";

interface Env {
  NOTES: KVNamespace;
}

interface Note {
  id: string;
  title: string;
  body: string;
  createdAt: string;
}

const noteKey = (id: string) => `note:${id}`;

/**
 * Cloudflare may run many copies of this Worker at once, and the 2026-07-28
 * MCP spec carries no session between requests. The handler below is created
 * once at module load, but it only wires up routing: the factory it's given
 * runs again on every single request, building a brand-new McpServer and
 * registering the tools fresh each time. The notes themselves live in
 * Workers KV (bound as NOTES), not in module scope, because an in-memory
 * store would vanish between requests and wouldn't be shared across copies
 * of the Worker.
 */
function buildServer(env: Env) {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "1.0.0" });

  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List all account notes, showing each note's id, title and when it was created. Use this when the user wants an overview of their notes, or to find a note's id before getting or deleting it.",
      inputSchema: z.object({}),
      outputSchema: z.object({
        notes: z.array(z.object({ id: z.string(), title: z.string(), createdAt: z.string() })),
      }),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const list = await env.NOTES.list({ prefix: "note:" });
      const notes = await Promise.all(
        list.keys.map(async (key) => {
          const raw = await env.NOTES.get(key.name);
          const note = raw ? (JSON.parse(raw) as Note) : null;
          return note ? { id: note.id, title: note.title, createdAt: note.createdAt } : null;
        })
      );
      const found = notes.filter((n): n is { id: string; title: string; createdAt: string } => n !== null);
      return {
        content: [
          {
            type: "text",
            text: found.length === 0 ? "There are no notes yet." : `${found.length} note(s) found.`,
          },
        ],
        structuredContent: { notes: found },
      };
    }
  );

  server.registerTool(
    "get_note",
    {
      title: "Get note",
      description:
        "Get the full title and body of one note by its id. Use this after list_notes has given you the id, when the user wants to read a specific note.",
      inputSchema: z.object({
        id: z.string().min(1).describe("The note's id, from list_notes or create_note"),
      }),
      outputSchema: z.object({ id: z.string(), title: z.string(), body: z.string(), createdAt: z.string() }),
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const raw = await env.NOTES.get(noteKey(id));
      if (!raw) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `No note with id "${id}". Call list_notes to see which ids exist.`,
            },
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
        "Create a new account note with a title and a body, and return its id. Use this when the user wants to save new information to a customer's account.",
      inputSchema: z.object({
        title: z.string().min(1).max(120).describe("A short title for the note"),
        body: z.string().min(1).max(4000).describe("The note's content"),
      }),
      outputSchema: z.object({ id: z.string(), title: z.string(), createdAt: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ title, body }) => {
      const note: Note = {
        id: crypto.randomUUID(),
        title,
        body,
        createdAt: new Date().toISOString(),
      };
      await env.NOTES.put(noteKey(note.id), JSON.stringify(note));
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
      description:
        "Permanently delete one note by its id. This cannot be undone, so only call it when the user clearly asks to remove a note.",
      inputSchema: z.object({
        id: z.string().min(1).describe("The note's id, from list_notes"),
      }),
      outputSchema: z.object({ id: z.string(), deleted: z.boolean() }),
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ id }) => {
      const existing = await env.NOTES.get(noteKey(id));
      if (!existing) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `No note with id "${id}" to delete. Call list_notes to see which ids exist.`,
            },
          ],
        };
      }
      await env.NOTES.delete(noteKey(id));
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    }
  );

  return server;
}

export default {
  fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") {
      return new Response("Not found", { status: 404 });
    }
    const handler = createMcpHandler(() => buildServer(env));
    return handler.fetch(request);
  },
};
