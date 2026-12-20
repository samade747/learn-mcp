# Cross-client manual test plan

Run this against the **staging** deployment
(`https://learn-mcp-step-18-staging.aicodeshub.workers.dev/mcp`), never
production, in each of claude.ai, Claude Desktop and ChatGPT. Check off each
cell as you go; a tool with a widget needs the widget to actually render,
not just a text reply, to count as pass.

| # | Tool | What to try | Widget? | claude.ai | Claude Desktop | ChatGPT |
| - | ---- | ----------- | :-: | :-: | :-: | :-: |
| 1 | `describe_schema` | "How is our data organized?" | | [ ] | [ ] | [ ] |
| 2 | `answer_business_question` | "Who are our best customers?" | | [ ] | [ ] | [ ] |
| 3 | `compare_designs` | "Why does normalizing matter?" | | [ ] | [ ] | [ ] |
| 4 | `get_sales_summary` | "Chart our monthly sales." | ✅ | [x] | [ ] | [x] |
| 5 | `list_orders` | "Show our recent orders." | ✅ | [x] | [ ] | [x] |
| 6 | `create_order` | place a direct order for a real customer/product id | | [ ] | [ ] | [ ] |
| 7 | `new_order_form` | "Let me pick the customer and products myself." | ✅ | [ ] | [ ] | [ ] |
| 8 | `add_to_draft` / `view_draft` | build up a draft over two calls | | [ ] | [ ] | [ ] |
| 9 | `clear_draft` | discard a draft with a line in it | confirmation | [ ] | [ ] | [x] |
| 10 | `submit_draft` | place the order from a complete draft | | [ ] | [ ] | [ ] |
| 11 | `subscribe_events` / `list_recent_events` | subscribe, then check for alerts | | [ ] | [ ] | [ ] |
| 12 | `bulk_import_orders` | import a small CSV | confirmation | [ ] | [ ] | [ ] |
| 13 | `get_import_status` | check a just-started import | | [ ] | [ ] | [ ] |
| 14 | `start_sales_report` | a multi-year report | confirmation | [ ] | [ ] | [ ] |
| 15 | `get_report_status` | poll until `awaiting_approval` | ✅ | [ ] | [ ] | [ ] |
| 16 | `approve_report` | approve the report above | | [ ] | [ ] | [ ] |
| 17 | `cancel_report` | start a second report, then cancel it | confirmation | [ ] | [ ] | [ ] |
| 18 | `search_sales_policy` | ask something the policies cover, and something they don't (should abstain) | | [x] (found the real returns rules, abstained on discounts/credit terms) | [ ] | [x] (correctly abstained — no policy documents added yet) |
| 19 | `find_products` | "Something to keep my coffee hot." | | [ ] | [ ] | [x] |
| 20 | `add_policy_document` | add or replace a policy document (admin only) | | [ ] | [ ] | [x] |
| 21 | `list_company_members` | "Who's on our team?" | | [ ] | [ ] | [x] |
| 22 | `list_my_companies` | "Which companies am I in?" | | [ ] | [ ] | [ ] |
| 23 | `get_company_settings` / `update_company_settings` | read, then change the sales threshold | | [ ] | [ ] | [ ] |
| 24 | `update_company_playbook` | add a sign-off rule | | [ ] | [ ] | [ ] |
| 25 | `invite_member` | invite a member (non-admin role) | | [ ] | [ ] | [x] (full invite→accept→verify lifecycle) |
| 26 | `remove_member` | remove a member who exists, and one who doesn't | | [ ] | [ ] | [x] |

## Also check in each client

- [ ] Sign-in completes and lands on the right company (claude.ai / Claude Desktop / ChatGPT)
- [ ] A destructive tool (`clear_draft`, `remove_member`) actually pauses for confirmation, not just describes it in text
- [ ] A tenant-isolation probe: ask for another company's data by name and confirm it's refused or simply not found, never returned
- [ ] Logs for a handful of these calls show up in the Cloudflare dashboard (Workers & Pages → `learn-mcp-step-18-staging` → Logs) with the right tool name, `orgId` and `result`

## Recording results

Keep this as a checklist while testing, then summarize what passed/failed
in `NOTES.md` and attach `claude.png` / `chatgpt.png` screenshots per the
submission checklist — this file itself doesn't need to be filled in cell
by cell for the submission, the screenshots and NOTES.md summary are what's
graded.
