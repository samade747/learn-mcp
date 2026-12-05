Live /mcp URL: https://learn-mcp-step-03.samad-stockroom.workers.dev/mcp

## Run

```bash
cd step-03-resources-and-prompts
npm install
npm run dev
```

## Test

```bash
npm run typecheck
npm test
```

## Deploy

```bash
npx wrangler login   # once, per machine
npm run deploy
```

## What's in here

- `src/index.ts` — the step 2 notes tools (`list_notes`, `get_note`,
  `create_note`, `delete_note`), plus:
  - A **resource template** `note://{id}`, listed through `resources/list`
    and read through `resources/read`. `create_note` and `delete_note`
    call `server.sendResourceListChanged()` so clients know to refresh.
  - One **prompt**, `summarize_notes` (optional `tag` argument), which
    just builds a message telling the model to use the notes tools or
    resources — it has no side effects.
- `test/stateless.test.ts` — the concurrency proof from step 2, unchanged.
- `docs/` — the step 2 bad-tool-design comparison, carried over unchanged.

## Watching the list-changed notification

With `npm run dev` running, open a `subscriptions/listen` stream in one
terminal:

```bash
curl -N -X POST http://127.0.0.1:8790/mcp \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"subscriptions/listen","params":{}}'
```

Then, in a second terminal, create a note:

```bash
curl -s -X POST http://127.0.0.1:8790/mcp \
  -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"create_note","arguments":{"title":"Test","body":"Test"}}}'
```

The first terminal's open stream receives a
`notifications/resources/list_changed` message. A client without that
stream open never sees it, which is fine for notes: the next
`resources/list` call from any client already includes the new note,
because `resources/list` always reads the current KV data instead of
relying on a cached list.

## Tool, resource or prompt?

| Feature | Primitive | Why |
| --- | --- | --- |
| `list_notes`, `get_note`, `create_note`, `delete_note` | Tool | The model decides when to call these based on the conversation (e.g. a user says "save a note"), and `create_note`/`delete_note` change data, which only a tool can do |
| `note://{id}` | Resource | A note is reference data a person or the host app may want to attach to the conversation on purpose, without the model deciding to fetch it |
| `summarize_notes` | Prompt | A canned workflow a person picks from a menu, not something the model decides to run on its own |

Nothing needs to move: the tools have side effects or depend on
model-chosen input, the resource is read-only reference data, and the
prompt is a one-click workflow a person starts.

## Why MCP prompts are rarely used today, and how skills differ

Prompts need a client that renders a slash-command or menu UI for them,
and a person has to know the prompt exists and pick it by name — nothing
makes the model reach for a prompt on its own. A **skill** served over MCP
(step 10) is different: it's a resource (`skill://...`) with instructions
that the **model** loads itself, the moment it decides the task needs it,
without the user naming anything. That's why skills have mostly replaced
prompts for reusable procedures — they work across clients that don't ship
a prompt-picker UI, and they don't depend on the user remembering a
prompt's name.

## Testing in Claude and ChatGPT

Tested against the deployed server
(`https://learn-mcp-step-03.samad-stockroom.workers.dev/mcp`) in both
clients (screenshots: `claude.png`, `claude-prompt.png`, `chatgpt.png`).

- **Claude (claude.ai):** the connector's "+" attach menu only offers
  "Add files or photos", "Add folder", "Slash commands" and "Plugins"
  (connector on/off toggles) — there's no option there to browse or
  attach an individual MCP resource like `note://{id}`. So the resource
  was verified instead through the `get_note` tool, which returns the
  same note content, and through `resources/list`/`resources/read` in
  the MCP Inspector. The `summarize_notes` prompt, by contrast, showed up
  correctly as a slash command and ran as expected.
- **ChatGPT (custom connector):** only the four tools are usable
  (`list_notes`, `get_note`, `create_note`, `delete_note`). ChatGPT does
  not currently expose any UI for attaching MCP resources or for picking
  a prompt from a menu, so `note://{id}` and `summarize_notes` could only
  be exercised through Claude and the MCP Inspector, not ChatGPT itself.

## Reflection

- What I learned: tools, resources and prompts are controlled by three
  different parties (model, host/user, user), and matching a feature to
  the right one is a design decision, not just an implementation detail.
- What was hard and how I got past it: none this step — step 2 already
  solved the low-disk-space problem, and this step only added code on top
  of a working server.
- What I will learn next on my own: how resources become the basis for
  widgets (`ui://`) and skills (`skill://`) in later steps.
