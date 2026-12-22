# Distribution: directory submission materials

Prompt 6. Covers Claude's Connectors Directory and ChatGPT's plugin
directory. **Nothing here has actually been submitted** — this is the
checklist, draft copy and test-account plan a submission needs, plus what's
still missing before either submission could really go out.

## Claude Connectors Directory checklist

Against `.claude/skills/build-mcp-app/references/directory-checklist.md`
and https://claude.com/docs/connectors/building/submission /
`review-criteria`:

| Area | Requirement | Status |
|---|---|---|
| Transport | Remote MCP server over `https://`, Streamable HTTP at `/mcp` | ✅ `learn-mcp-step-20.aibazarad.workers.dev/mcp` |
| Auth | OAuth (DCR/CIMD) or `none` | ✅ Better Auth OAuth, organization plugin (step 4) |
| Tool annotations | Every tool sets `title` plus `readOnlyHint` or `destructiveHint` | ✅ every `registerTool`/`registerAppTool` call in `src/index.ts` sets both |
| Split read/write, no catch-all | No single tool with a generic `method`/`action` parameter standing in for several operations | ✅ 32 distinct, narrowly-scoped tools; no catch-all |
| Tool names ≤ 64 chars, snake_case | | ✅ longest is `update_company_playbook` (24 chars) |
| Descriptions match behavior, never instruct the model to call other tools or act outside the tool's function | | ✅ reviewed; `get_dashboard_overview`'s description recommends it over three *other specific* tools for the same question, which is a legitimate tool-choice hint, not an instruction to behave differently — worth a reviewer's own read, flagged here rather than asserted clean |
| Every tool returns a successful response for valid input, no generic "Internal Server Error" | | ✅ every catch branch returns `isError: true` with a specific message (see SECURITY.md) |
| First-party/legitimately-proxied APIs only | | ✅ Neon (own data), Stripe (billing), Workers AI (embeddings) — no third-party data proxying |
| Not accepted: money transfer, crypto, AI media generation | | ✅ none of these — Stripe here is subscription billing for this server itself, not a money-transfer feature |
| Doesn't query Claude's memory/chat history/user files | | ✅ no such access exists in this server |
| Listing requires: doc URL, privacy policy URL, support contact, icon, slug, name ≤100 chars, one-liner ≤200, description ≤2000, 1–5 categories | | ⬜ **missing** — needs a maintainer to fill in the actual listing form; see "Still missing" below |
| Screenshots (MCP Apps only): PNG, ≥1000px wide, 3–5 images, cropped to the app response, one prompt per image | | ⬜ **missing** — this step's own submission checklist screenshots (`claude.png`, `chatgpt.png`) cover functional testing, not yet the directory's own 3–5-image set |
| Compliance: 7 policy acknowledgments | | ⬜ **missing** — a maintainer decision, not something to answer in a file |

## ChatGPT plugin directory checklist

Against https://developers.openai.com/plugins/plugin-guidelines
(sections 1.3, 5.1, 5.3):

| Rule | What it means here | Status |
|---|---|---|
| "Plugins must not display subscription plans, initiate new subscriptions, or promote upgrades." | `get_my_plan`'s widget already shows plan and usage only, no checkout (book lesson 20.15) — that part was already right for both directories. `upgrade_plan`'s own *link*, not its usage-limit enforcement, is the part this rule actually restricts. | ✅ gated by `CHATGPT_LISTING_MODE` (see below) |
| "Must not link directly to a checkout or other transactional page." / "must not link to a page that explicitly initiates the process to upgrade, subscribe, or complete a purchase." | `upgrade_plan` would otherwise hand back a Stripe Checkout URL via URL-mode elicitation | ✅ when `CHATGPT_LISTING_MODE=true`, `upgrade_plan` returns a plain "ask your admin" message instead, with **no URL at all** |
| "Explain that a feature isn't available with the user's current plan" and "link to an informational page describing available plans" — both *allowed* | | ⬜ **missing** — this server has no public-facing informational pricing page yet (only this bootcamp's own `NOTES.md`); a real listing needs one, and `upgrade_plan`'s ChatGPT-mode message should link to it once it exists |
| "Do not advertise pricing, subscriptions, free trials, discounts, or promotions." (1.3) | No tool description here advertises a price or promotes an upgrade — `upgrade_plan`'s description states what it does, not a sales pitch | ✅ |
| External checkout happens on the provider's own domain, never embedded (5.3) | Stripe Checkout is Stripe's own hosted page, reached by a URL, never embedded in a widget or iframe | ✅ (also true for the Claude-side listing) |

**The `CHATGPT_LISTING_MODE` setting (prompt 6's own ask).** This server is
one deployment reachable by both clients, so there is no way to show a
different *tool* to each client at connect time — only a way to change what
one tool's own output contains. `CHATGPT_LISTING_MODE=true`
(`src/index.ts`'s `upgrade_plan`, an env var, not a secret) makes
`upgrade_plan` return a plain text explanation with no Stripe URL and no
elicitation, while `checkPlanAndUsage`'s plan-and-usage gate (every tool
call, prompt 4) is completely unaffected either way — the limits apply
identically regardless of which client is asking. The real operational
trade-off this doesn't solve: if the *same* Worker URL is registered in both
directories, turning this on for a ChatGPT submission also removes the
upgrade link for every Claude user hitting that same deployment. A clean
split needs a second, otherwise-identical deployment (its own
`CLOUDFLARE_API_TOKEN`/Worker name, same Neon database) with only that one
env var different — not something to decide inside this file.

## Privacy policy (draft)

> **Stockroom Sales Assistant — Privacy Policy (draft)**
>
> This MCP server processes your company's own sales data (customers,
> products, orders) and your Stockroom account information (name, email,
> role) strictly to answer your questions and run the tools you call. Data
> is stored in Neon (PostgreSQL), isolated per company with row-level
> security, and in Cloudflare D1/KV/Durable Objects for sign-in and
> short-lived operational state (rate limits, draft orders, usage counts).
>
> **Payment.** Subscription payment is handled entirely by Stripe on
> Stripe's own pages. This server never receives or stores your card
> details — only a Stripe customer id, subscription id and plan status.
>
> **What we don't do.** We don't sell or share your data with third
> parties for marketing. We don't use your data to train any model. We
> don't access your conversation history in Claude or ChatGPT — only the
> arguments a tool call explicitly passes us.
>
> **Retention.** Business data persists until your company's account is
> closed. Audit log lines (tool name, timing, outcome — never your data's
> contents) are kept for operational debugging.
>
> **Contact.** [support email — fill in before submitting]
>
> *This is a draft for a student bootcamp project, not a reviewed legal
> document. A real submission needs an actual lawyer's or a template
> service's review before publishing.*

## Terms of service (draft)

> **Stockroom Sales Assistant — Terms of Service (draft)**
>
> By connecting this server, your company agrees to: (1) use it only
> through Claude or ChatGPT's own client, not by scripting the `/mcp`
> endpoint directly outside those agreements; (2) the plan and usage
> limits in `NOTES.md`'s "The three plans"; (3) that Starter is free and
> Growth/Scale are paid monthly subscriptions, billed and cancellable
> through Stripe; (4) that this is example/bootcamp software with no
> uptime SLA.
>
> *Draft only — same caveat as the privacy policy above.*

## Test account plan for reviewers

1. A reviewer signs in through the server's own `/sign-in` page (Better
   Auth), creating a fresh account and company — no credentials are ever
   shared through the submission portal (Claude's own guidance: "Don't put
   credentials in the portal").
2. The new company starts on Starter (no `company_plan` row). The reviewer
   can exercise every read tool and `create_order`/draft tools immediately.
3. To see a paid-tier tool (`find_products`, `search_sales_policy`,
   `bulk_import_orders`) or `upgrade_plan`'s own flow, the reviewer's
   account needs admin role (the first member of a new organization is
   admin by Better Auth's own default) and can call `upgrade_plan` — this
   is Stripe **test mode**, so Stripe's own test card
   (`4242 4242 4242 4242`, any future expiry/CVC) completes a real
   Checkout session with no real charge.
4. `get_my_plan` confirms the upgrade took effect once Stripe's webhook has
   run (seconds, not immediate — the plan changes on the webhook, never on
   `upgrade_plan`'s own return value, per book lesson 20.15).
5. If a listing goes to Anthropic's own Verified review, a maintainer
   grants that reviewer's email a company via `invite_member`, rather than
   sharing the demo company used for this step's own screenshots.

## Screenshots this step's own checklist already needs

(Separate from the directory's own 3–5-image requirement above — these are
this bootcamp's submission checklist, not the directory's.) `claude.png`
and `chatgpt.png`, each showing: a usage limit being reached (the
`checkPlanAndUsage` refusal text) and `get_my_plan`'s widget after a
test-mode upgrade, in Claude and ChatGPT respectively.

## What's still missing before either submission could actually go out

- A real support email/contact and an actual legal review of the privacy
  policy and terms drafts above — both are placeholders.
- A public informational pricing page for `upgrade_plan`'s ChatGPT-mode
  message to link to (OpenAI's guidelines explicitly allow linking to one,
  just not to checkout) — doesn't exist yet.
- The screenshots themselves (both this step's own two files and the
  directory's separate 3–5-image set) — not yet taken.
- A decision on whether both directories share one Worker deployment
  (accepting the `CHATGPT_LISTING_MODE` trade-off above) or get two.
- Claude's own 7 compliance-policy acknowledgments and the listing form's
  own fields (name, one-liner, description, categories, icon) — all
  maintainer decisions made in Anthropic's submission portal itself, not
  something this file can fill in.
- Nothing here has actually been submitted to either directory.
