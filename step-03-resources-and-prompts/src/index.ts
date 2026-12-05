import { McpServer, createMcpHandler, ResourceTemplate } from "@modelcontextprotocol/server";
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

async function listAllNotes(env: Env): Promise<Note[]> {
  const list = await env.NOTES.list({ prefix: "note:" });
  const notes = await Promise.all(
    list.keys.map(async (key) => {
      const raw = await env.NOTES.get(key.name);
      return raw ? (JSON.parse(raw) as Note) : null;
    })
  );
  return notes.filter((n): n is Note => n !== null);
}

/**
 * Cloudflare may run many copies of this Worker at once, and the 2026-07-28
 * MCP spec carries no session between requests. The handler below is created
 * once at module load, but it only wires up routing: the factory it's given
 * runs again on every single request, building a brand-new McpServer and
 * registering the tools, resources and prompt fresh each time. The notes
 * themselves live in Workers KV (bound as NOTES), not in module scope,
 * because an in-memory store would vanish between requests and wouldn't be
 * shared across copies of the Worker.
 */
function buildServer(env: Env) {
  const server = new McpServer({ name: "learn-mcp-step-03", version: "1.0.0" });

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
      const notes = await listAllNotes(env);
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
        "Create a new account note with a title and a body, and return its id. Use this when the user wants to save new information to a customer's account.",
      inputSchema: z.object({
        title: z.string().min(1).max(120).describe("A short title for the note"),
        body: z.string().min(1).max(4000).describe("The note's content"),
      }),
      outputSchema: z.object({ id: z.string(), title: z.string(), createdAt: z.string() }),
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ title, body }) => {
      const note: Note = { id: crypto.randomUUID(), title, body, createdAt: new Date().toISOString() };
      await env.NOTES.put(noteKey(note.id), JSON.stringify(note));
      // Tell any client with an open subscriptions/listen stream that the
      // resource list changed, so note://{id} resources stay in sync with
      // the notes tools. Only clients listening on *this* request's stream
      // ever see it, which is fine here: the next resources/list call from
      // any other client will simply see the new note already included.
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
            { type: "text", text: `No note with id "${id}" to delete. Call list_notes to see which ids exist.` },
          ],
        };
      }
      await env.NOTES.delete(noteKey(id));
      server.sendResourceListChanged();
      return {
        content: [{ type: "text", text: `Deleted note ${id}.` }],
        structuredContent: { id, deleted: true },
      };
    }
  );

  // Resources are application-controlled: the host (not the model) decides
  // whether to list and attach one to the conversation. Unlike the tools
  // above, resources/read never changes data, so there's no create/delete
  // resource — only the notes tools write.
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      list: async () => {
        const notes = await listAllNotes(env);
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
      const raw = await env.NOTES.get(noteKey(String(id)));
      if (!raw) {
        throw new Error(`No note with id "${id}"`);
      }
      const note = JSON.parse(raw) as Note;
      return {
        contents: [{ uri: uri.href, mimeType: "text/plain", text: `${note.title}\n\n${note.body}` }],
      };
    }
  );

  // Prompts are user-controlled: a person picks "summarize_notes" from a
  // slash menu, rather than the model deciding to call it. The prompt only
  // builds a message telling the model to use the notes tools/resources;
  // it has no side effects of its own.
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize my notes",
      description: "Ask the model to summarize all account notes, optionally filtered by a tag in the title.",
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
              : `Use the list_notes and get_note tools (or the note:// resources) to read every account note, then summarize them in a few sentences.`,
          },
        },
      ],
    })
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
