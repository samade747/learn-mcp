Live /mcp URL: https://learn-mcp-step-01.samad-stockroom.workers.dev/mcp

## Run

```bash
cd step-01-hello-world
npm install
npm run dev
```

The server serves `/mcp` on `http://127.0.0.1:8787/mcp`.

## Test

```bash
npm run typecheck
npm test
```

`test/stateless.test.ts` fires 20 concurrent `greet` calls and checks each
response carries its own name back, proving the server keeps no state
between requests.

## Deploy

```bash
npx wrangler login   # once, per machine
npm run deploy
```

Wrangler prints the public URL; append `/mcp` to get the MCP endpoint to use
in Claude, Claude Desktop and ChatGPT.

## What's in here

- `src/index.ts` — the Worker. `createMcpHandler` (from
  `@modelcontextprotocol/server`) is built once at module load, but its
  factory function runs again on every request, building a brand-new
  `McpServer` with the `greet` and `get_time` tools registered fresh each
  time. Nothing is kept in module scope, so any copy of the Worker can
  answer any request.
- `test/stateless.test.ts` — the concurrency proof, using
  `@cloudflare/vitest-plugin` to run tests inside the real Workers runtime.
- `wrangler.jsonc` — Worker config: name `learn-mcp-step-01`, entry
  `src/index.ts`, no bindings yet.
