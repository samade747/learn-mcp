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

## Reflection

This step made Durable Objects click for me in a way the book chapter alone hadn't: before this, "per-user state" felt abstract, but seeing the same draft order show up whether I added to it from Claude or from ChatGPT made it obvious that the object belongs to the *user*, not to whichever client happens to be talking to the server. I also hadn't appreciated before why an exact rate limit needs its own dedicated storage instead of just counting in memory — a Worker doesn't keep memory between requests, so without the Durable Object there'd be nowhere safe to put that counter.

The hardest part wasn't the code, it was two separate real-world surprises once I actually tested it. First, my Cloudflare account hit its 10-Hyperdrive-config limit partway through setup, so I had to stand up a second Cloudflare account just for this step rather than delete any of my earlier, still-graded steps' resources. Second, when I actually tried to trigger the rate limit and submit a real order from Claude and ChatGPT, I ran into a string of data problems that had nothing to do with the Durable Object code itself: my real company had no customers or products seeded at all, and once I seeded it, the customer IDs and product IDs happened to overlap in range (both companies had IDs in the 30s), which caused a confusing round of "customer not found" / "product not found" errors until I was careful to look up the actual valid IDs instead of guessing. It was a good reminder that testing against your own real tenant data surfaces problems that testing against demo fixtures never would.

Next, I want to go deeper on exactly when Cloudflare decides to spin up versus reuse a Durable Object instance, and look more closely at how the input gate's serialization actually works under the hood — right now I trust that it keeps `checkRateLimit` safe because the tests prove it, but I'd like to be able to explain why in my own words without just citing the docs.
