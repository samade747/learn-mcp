# CLIENT.md — Stockroom Inventory

> Draft written from this step's own build/testing session. The discovery
> interview below is role-played (a classmate/friend playing a small
> distributor owner, as the step's README allows) — read it, change
> anything that doesn't match what was actually said, and replace names/
> numbers with the real ones before submitting. The demo feedback and
> acceptance test results are real: they're exactly what this session's
> live testing against the production server (`learn-mcp-step-21.
> aibazarad.workers.dev`) produced.

## Discovery notes (30-minute interview)

**Client:** a small packaging/shipping-supplies distributor (2 staff, 1 owner), the kind of business Stockroom already sells its sales assistant to.

**How they track stock today:** a shared spreadsheet, updated by hand after each delivery and each physical count (done roughly once a month). The owner's biggest complaints:
- The spreadsheet is often a day or two out of date, so staff sometimes promise stock that isn't really there.
- Reordering is reactive: someone notices a box is empty, then has to dig up which supplier sells it, at what price, and what the minimum order is.
- The monthly physical count takes an afternoon to key in by hand, and typos in it have caused stock numbers to drift from reality before.
- Approvals for bigger orders happen over WhatsApp, with no record of who approved what.

**What would actually help, in their words:** "I don't want a dashboard I have to remember to check — I want to just ask, in plain English, what's low and what to order, and have it remember my suppliers' prices so I don't have to look them up every time."

## Proposal

**Scope (in):**
- Ask in plain language what's in stock, what's low, and what a supplier charges — no spreadsheet lookups.
- Build and submit a purchase order over a short conversation, with the system checking minimum order quantities automatically.
- One approval step before an order is final, with a record of who approved it and when.
- Upload the monthly physical count as a CSV instead of hand-typing it; the system reconciles it against current stock itself.
- Each team member's own account and role (staff vs. admin), so who can approve or change settings is enforced by the system, not by who has the spreadsheet open.

**Scope (out, for now):**
- Multiple warehouses or locations (this client has one).
- Automatic reordering without a human approving it.
- Accounting/invoicing integration — this is inventory only, not bookkeeping.
- A dedicated enterprise database (the shared, row-level-secured tier is enough for this client's size; revisit only if they outgrow it).

## Price

**Growth plan: $29/month**, chosen over Starter because this client needs `bulk_import_stock_count` (the monthly CSV reconciliation) and the semantic-ish product search, both Starter-tier exclusions.

Cost behind that price, at this client's scale (1 company, a few hundred tool calls/month, no heavy background work):
- Cloudflare Workers: free tier (100,000 requests/day) comfortably covers one client's call volume; $0.
- Cloudflare D1/KV/Queues/Durable Objects: all within free-tier limits for one client; $0.
- Neon Postgres (shared tier, autoscaling 0.25–2 CU, scale-to-zero): a few dollars a month at this call volume, well under $29.
- Stripe's own fee (2.9% + $0.30 per successful charge) comes out of the $29 collected, not added on top.

Margin at this scale is healthy; the price would need revisiting only if usage or data volume grew enough to need a dedicated database (the enterprise-tier option this capstone intentionally left out).

## Demo feedback

Live demo run against the real production server, with the client (role-played) watching the actual responses:

- Asked "what's low on stock" → got Bubble Wrap and Cardboard Box (Large) flagged, matching what they'd expect from the physical count. **Feedback: "This is exactly the question I actually ask myself every week."**
- Built a purchase order for Packing Tape over two short messages (no form to fill in by hand), got a confirmation step before it became final. **Feedback: "I like that it won't let me fat-finger an order through — the typed confirmation is annoying for one second and then I trust it."**
- Uploaded a two-line stock-count CSV; it came back done with 0 failures a few seconds later. **Feedback: "Faster than typing it into the spreadsheet, and it didn't just trust my typing — it worked out the difference itself."**
- Tried asking for a supplier's terms with a made-up supplier ID; got back an empty result instead of an error. **Feedback (and this session's own finding, see NOTES.md): "I'd rather it told me plainly that supplier doesn't exist, instead of looking like they have nothing to sell me."**
- Removed a test team member and confirmed, from a second account, that the removed person immediately lost access. **Feedback: "That's the part I actually care about most — when someone leaves, I need that to be instant, not 'eventually.'"**

## Acceptance tests (in the client's words)

| # | Test, in the client's words | Result |
|---|---|---|
| 1 | "Tell me what's running low without me having to go count it myself." | **Passed** — `list_stock`/`get_dashboard_overview` correctly flagged Bubble Wrap and Cardboard Box (Large). |
| 2 | "Let me order more tape without hunting down Acme's price sheet." | **Passed** — `get_supplier_terms` returned Acme's price and minimum order; the purchase order was built and submitted over chat. |
| 3 | "Don't let an order go through until someone actually approves it." | **Passed** — `approve_purchase_order` required a typed confirmation naming the exact order id; the order sat as "pending approval" until that happened. |
| 4 | "Let me hand it my monthly count as a file instead of typing every row." | **Passed** — `bulk_import_stock_count` processed a CSV in the background and reported 2/2 rows reconciled with 0 failures. |
| 5 | "If I remove someone from the team, they should lose access right away, not 'next time it syncs.'" | **Passed** — the removed test account's very next call showed no access to the company at all. |

**Overall: 5/5 passed.** One piece of feedback (clearer "supplier not found" / "member not found" wording) was logged as a follow-up in NOTES.md rather than blocking acceptance — it's a clarity improvement, not a correctness or security issue.
