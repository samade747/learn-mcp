import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * Cloudflare may run many copies of this Worker at once, and the 2026-07-28
 * MCP spec carries no session between requests. The handler below is created
 * once at module load, but it only wires up routing: the factory it's given
 * runs again on every single request, building a brand-new McpServer and
 * registering the tools fresh each time. Nothing from one request's tool
 * calls can leak into the next, because nothing is kept in module scope.
 */
const handler = createMcpHandler(() => {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });

  server.registerTool(
    "greet",
    {
      title: "Greet",
      description:
        "Return a friendly, personalized greeting for the given name. Use this when the user wants a hello or greeting message.",
      inputSchema: z.object({
        name: z.string().min(1).max(100).describe("The name of the person to greet"),
      }),
      outputSchema: z.object({ greeting: z.string() }),
      annotations: { readOnlyHint: true },
    },
    async ({ name }) => {
      const greeting = `Hello, ${name}! Welcome to the Stockroom MCP server.`;
      return {
        content: [{ type: "text", text: greeting }],
        structuredContent: { greeting },
      };
    }
  );

  server.registerTool(
    "get_time",
    {
      title: "Get current time",
      description:
        "Return the current date and time, optionally in a given IANA timezone (e.g. 'Asia/Karachi'). Use this when the user asks what time or date it is.",
      inputSchema: z.object({
        timezone: z
          .string()
          .min(1)
          .max(64)
          .optional()
          .describe("An IANA timezone name, e.g. 'Asia/Karachi'. Defaults to UTC."),
      }),
      outputSchema: z.object({ iso: z.string(), timezone: z.string() }),
      annotations: { readOnlyHint: true },
    },
    async ({ timezone }) => {
      const tz = timezone ?? "UTC";
      let formatted: string;
      try {
        formatted = new Intl.DateTimeFormat("en-US", {
          dateStyle: "full",
          timeStyle: "long",
          timeZone: tz,
        }).format(new Date());
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `"${tz}" is not a valid IANA timezone (for example, use "Asia/Karachi" or "America/New_York"). Try again with a valid timezone, or omit it to use UTC.`,
            },
          ],
        };
      }
      const iso = new Date().toISOString();
      return {
        content: [{ type: "text", text: `It is currently ${formatted} (${tz}).` }],
        structuredContent: { iso, timezone: tz },
      };
    }
  );

  return server;
});

export default {
  fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") {
      return new Response("Not found", { status: 404 });
    }
    return handler.fetch(request);
  },
};
