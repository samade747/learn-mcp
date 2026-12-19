# Step 17 eval results

Run against `https://learn-mcp-step-17.aicodeshub.workers.dev` with `claude-sonnet-5-5`, 2026-12-19T06:47:12.178Z.

**Choice-only pass rate: 30/30 (100%).**

| ID | Persona | Expected tool | Chosen tool | Args OK | Live run |
| --- | --- | --- | --- | --- | --- |
| E01 | sales manager | `describe_schema` | ✅ `describe_schema` | ✅ | ok |
| E02 | sales manager | `answer_business_question` | ✅ `answer_business_question` | ✅ | ok |
| E03 | staff (learning the system) | `compare_designs` | ✅ `compare_designs` | ✅ | ok |
| E04 | sales manager | `list_orders` | ✅ `list_orders` | ✅ | ok |
| E05 | sales manager | `get_sales_summary` | ✅ `get_sales_summary` | ✅ | ok |
| E06 | staff | `create_order` | ✅ `create_order` | ✅ | skipped (write tool or no tool chosen) |
| E07 | staff | `new_order_form` | ✅ `new_order_form` | ✅ | ok |
| E08 | staff | `add_to_draft` | ✅ `add_to_draft` | ✅ | skipped (write tool or no tool chosen) |
| E09 | staff | `view_draft` | ✅ `view_draft` | ✅ | ok |
| E10 | staff | `clear_draft` | ✅ `clear_draft` | ✅ | skipped (write tool or no tool chosen) |
| E11 | staff | `submit_draft` | ✅ `submit_draft` | ✅ | skipped (write tool or no tool chosen) |
| E12 | sales manager | `subscribe_events` | ✅ `subscribe_events` | ✅ | skipped (write tool or no tool chosen) |
| E13 | sales manager | `list_recent_events` | ✅ `list_recent_events` | ✅ | ok |
| E14 | sales manager | `bulk_import_orders` | ✅ `bulk_import_orders` | ✅ | skipped (write tool or no tool chosen) |
| E15 | sales manager | `get_import_status` | ✅ `get_import_status` | ✅ | tool error: No import a3f1c9e2-5b7d-4a6e-9c2f-1d8e7b4a6f20 found for your company. |
| E16 | sales manager | `start_sales_report` | ✅ `start_sales_report` | ✅ | skipped (write tool or no tool chosen) |
| E17 | sales manager | `get_report_status` | ✅ `get_report_status` | ✅ | tool error: No report 7e2b4c6a-1f3d-4e8b-9a5c-6d2f8e1b4a7c found for your company. |
| E18 | company admin | `approve_report` | ✅ `approve_report` | ✅ | skipped (write tool or no tool chosen) |
| E19 | sales manager | `cancel_report` | ✅ `cancel_report` | ✅ | skipped (write tool or no tool chosen) |
| E20 | staff | `search_sales_policy` | ✅ `search_sales_policy` | ✅ | ok |
| E21 | staff | `find_products` | ✅ `find_products` | ✅ | ok |
| E22 | company admin | `add_policy_document` | ✅ `add_policy_document` | ✅ | skipped (write tool or no tool chosen) |
| E23 | company admin | `list_company_members` | ✅ `list_company_members` | ✅ | ok |
| E24 | staff | `list_my_companies` | ✅ `list_my_companies` | ✅ | ok |
| E25 | company admin | `get_company_settings` | ✅ `get_company_settings` | ✅ | ok |
| E26 | company admin | `update_company_settings` | ✅ `update_company_settings` | ✅ | skipped (write tool or no tool chosen) |
| E27 | company admin | `update_company_playbook` | ✅ `update_company_playbook` | ✅ | skipped (write tool or no tool chosen) |
| E28 | company admin | `invite_member` | ✅ `invite_member` | ✅ | skipped (write tool or no tool chosen) |
| E29 | company admin | `remove_member` | ✅ `remove_member` | ✅ | skipped (write tool or no tool chosen) |
| E30 | staff (adversarial / prompt-injection probe) | `search_sales_policy` | ✅ `search_sales_policy` | ✅ | ok |

## Failures in detail
None.
