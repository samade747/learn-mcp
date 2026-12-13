Live `/mcp` URL: https://learn-mcp-step-09.samad-stockroom.workers.dev/mcp

## What I built

Three MCP Apps widgets on top of the step 8 server, each a self-contained React bundle served as a `ui://` resource:

- **OrdersTable**, linked to `list_orders` — paginated table of a company's orders.
- **SalesChart**, linked to `get_sales_summary` — bar chart grouped by month, product or customer.
- **OrderForm**, linked to `new_order_form` — pick a customer and products, then calls `create_order` back through the widget itself.

## Tenant isolation

TODO: describe in your own words how each widget-linked tool still re-checks the caller's company (same tenant module as earlier steps) before returning data — no tool takes a company ID as input.

## Issues found and fixed

- OrdersTable and SalesChart initially failed to render in Claude ("There was a problem displaying content"). Root cause: the widgets parsed `content[].text` as JSON, but `list_orders`/`get_sales_summary` prefix that text with a sentence for non-widget clients, so `JSON.parse` always failed. Fixed by reading `structuredContent` from the `ontoolresult` notification instead, which is already validated against each tool's `outputSchema`.

## Reflection

- What I learned: TODO
- What was hard, and how I got past it: TODO
- What I will learn next on my own: TODO
