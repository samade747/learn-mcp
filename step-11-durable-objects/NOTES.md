Live `/mcp` URL: https://learn-mcp-step-11.samad-t747-82f.workers.dev/mcp

## Tenant isolation

Each signed-in user gets their own `UserState` Durable Object, named with `tenantObjectName` from step 7: `org:<orgId>:user:<userId>`. That name is built only from the verified token's claims (`TenantContext`/`Identity`), never from anything a tool argument supplies, so a company can't reach another company's user's draft or rate-limit counter just by guessing an ID. `test/user-state.test.ts` proves this directly: the same `userId` in two different `orgId`s resolves to two different Durable Object IDs, and a write in one is never visible from the other.

The rate limit (20 write-tool calls per user per minute) is enforced inside the same object, so it's exact rather than approximate: Durable Objects serialize every request to the same object around storage access (the "input gate"), so `checkRateLimit`'s read-then-write of the counter is safe even when 25 calls arrive truly simultaneously (`Promise.all` in the test) — no separate locking needed. `enforceRateLimit` is called first in every write tool, old and new, so the limit applies uniformly across `create_order`, the draft tools, and the admin tools (`add_policy_document`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`).

## Client support

Tested manually in both Claude (claude.ai, via a custom connector) and ChatGPT (custom MCP connector, developer mode):

- Built a draft order over several separate messages (`add_to_draft` called repeatedly, quantities accumulating correctly) in both clients.
- Viewed the draft mid-build with `view_draft`.
- Submitted a draft successfully in both clients — Claude placed ORD-0025 (Desk Lamp × 2), ChatGPT placed ORD-0026 (A4 Paper Ream × 2). Screenshots: `claude.png`, `chatgpt.png`.
- Triggered the rate limit for real: asking Claude to call `add_to_draft` in a tight loop got a `429: rate limit exceeded (20 write calls per minute per user)` response after enough calls landed inside one minute. Screenshot: `claude-ratelimit.png`.
- Confirmed the draft is per-user, not per-client: writes made from ChatGPT showed up when viewing the draft from Claude and vice versa, since both sessions were the same signed-in user and therefore the same Durable Object.
- The automated proof (`test/user-state.test.ts`) additionally covers the harder case the manual test can't reliably force: 25 truly simultaneous `checkRateLimit()` calls via `Promise.all`, asserting exactly 20 allowed and 5 denied.
