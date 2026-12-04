Live /mcp URL: https://learn-mcp-step-02.samad-stockroom.workers.dev/mcp

## Run

```bash
cd step-02-tool-design
npm install
npm run dev
```

## Test

```bash
npm run typecheck
npm test
```

`test/stateless.test.ts` fires 20 concurrent `create_note` calls with
different titles and checks each response carries its own title and a
unique id, proving the server keeps no state between requests and relies
on the shared `NOTES` KV namespace instead.

## Deploy

```bash
npx wrangler login   # once, per machine
npm run deploy
```

## What's in here

- `src/index.ts` — the notes toolset: `list_notes`, `get_note`,
  `create_note` and `delete_note`, stored in the `NOTES` Workers KV
  namespace (`learn-mcp-step-02-notes`), never in the Worker's memory.
  Each note is `{ id, title, body, createdAt }`, keyed as `note:<id>`.
- `test/stateless.test.ts` — the concurrency proof, using
  `@cloudflare/vitest-plugin`.
- `docs/bad-tool-example.ts` and `docs/tool-design-comparison.md` — a
  deliberately badly designed tool, compared against `list_notes`.
- `wrangler.jsonc` — Worker config: name `learn-mcp-step-02`, `NOTES` KV
  binding.

## Reflection

- What I learned: a tool's name, description and schema are read by the
  model instead of its code, so clear wording and a tight schema change
  whether it gets called correctly.
- What was hard and how I got past it: disk space and memory ran out
  mid-step; freed space with Disk Cleanup and closed other apps, then
  `npm install` and the deploy went through.
- What I will learn next on my own: how structured content and
  annotations (`readOnlyHint`, `destructiveHint`) change what a host like
  Claude or ChatGPT does before calling a tool.
