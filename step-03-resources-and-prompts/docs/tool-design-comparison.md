# Before/after: a badly designed tool vs. `list_notes`

`bad-tool-example.ts` in this folder is a deliberately bad version of
`list_notes` (see `src/index.ts`). It is never imported or registered; it
only exists to compare against.

| | `do_thing` (bad) | `list_notes` (actual) |
| --- | --- | --- |
| Name | `do_thing` — says nothing about notes | `list_notes` — matches the words a user and a model would both reach for |
| Description | None | "List all account notes... Use this when the user wants an overview of their notes, or to find a note's id before getting or deleting it." Tells the model *when* to pick it, not just what it does |
| Input schema | `data: z.any().optional()` — accepts anything, so a wrong call isn't caught until deep inside the handler | `z.object({})` — no input needed, so there's nothing to get wrong |
| Output | Whatever the handler happens to return | A typed `outputSchema` (`notes: { id, title, createdAt }[]`), so the model and any UI both know the shape in advance |
| Annotations | None — the host can't tell if this is safe to call without asking the user first | `readOnlyHint: true` — the host knows this never changes data |

**Why the good version gets called correctly more often.** The model never
reads the handler's code; it only sees the name, description and schema
before deciding to call a tool. `do_thing` gives it nothing to match
against a request like "what notes do I have on this account?", and even
if it does call it, `z.any()` lets a malformed request through to fail
later and more confusingly. `list_notes`'s name uses the same words a user
would, its description states exactly when to use it, and its empty input
schema means there's no way to call it wrong.
