Live `/mcp` URL: https://learn-mcp-step-05.samad-stockroom.workers.dev/mcp

## Neon setup

- Project `learn-mcp-step-05-stockroom` (id `little-glitter-99079494`).
- Branch `step-05` — the graded branch. Never touched by `npm test` or by
  experiments; only the reviewed migrations in `db/migrations/` are applied
  here, and only deliberately.
- Branch `dev` (made from `step-05`) — where every migration is tried first,
  and where `TEST_DATABASE_URL` points for `npm test`.

## Connecting the Worker to Neon

- `src/db.ts` exports `withDb(env, fn)`: opens one `pg.Client` per request
  (Workers give no reliable state between requests), attaches an
  `on("error", ...)` listener so a dropped connection logs instead of
  crashing the request as an unhandled error, runs `fn`, and always closes
  the client in a `finally`.
- `db/migrate.mjs` applies the numbered `.sql` files in `db/migrations/` in
  order, tracking what ran in a `schema_migrations` table it creates, so
  re-running it is always safe (`npm run migrate`, reading `DATABASE_URL`
  from `.dev.vars` via Node's `--env-file`).
- `test/db.test.ts` proves the connection with a real round-trip against the
  `dev` branch (`TEST_DATABASE_URL`) — no mock, because a mock can't catch a
  wrong SQL statement.
- `pg` works directly from the Worker today over Cloudflare's Node-compat TCP
  sockets, no Hyperdrive required yet. Hyperdrive (step 6) adds connection
  pooling/caching in front of this same path; it's a performance layer, not
  a prerequisite for `pg` to work.

## The flat spreadsheet, and its anomalies (`db/migrations/0001_create_staging_flat_sales.sql`)

`staging.flat_sales` is one row per order line, with the customer's and the
product's details repeated on every row — exactly the shape Stockroom's
customer's spreadsheet arrives in. A year of sales for six customers, 35
lines across 24 orders, with two rows that deliberately cram two products
into one `product_name` cell (ORD-0006, ORD-0016).

**Update anomaly.** Bilal Ahmed's city is recorded as both `Karachi` (three
orders) and `Rawalpindi` (one order, ORD-0008) — updating his city in one row
never updates the others, so the table can't say where he actually lives:

```sql
SELECT DISTINCT customer_email, customer_city FROM staging.flat_sales
WHERE customer_email = 'bilal.ahmed@example.com';
-- -> Karachi, Rawalpindi
```

**Delete anomaly.** "Desk Lamp" exists on exactly one line (ORD-0023, the
only time anyone bought one). Deleting that order — a perfectly normal
"customer cancelled" action — would delete the only record that Desk Lamp is
a Furniture item priced at 2800, not just the sale:

```sql
SELECT order_id, product_name, product_category, unit_price
FROM staging.flat_sales WHERE product_name = 'Desk Lamp';
-- -> exactly 1 row (ORD-0023)
```

**Insert anomaly.** There is no table of "products that exist" independent
of a sale, so a new product can't be added to the catalog before someone
buys it — the table's `NOT NULL` customer columns refuse to let a
product-only fact in at all:

```sql
INSERT INTO staging.flat_sales (order_id, order_date, product_name, product_category, unit_price, quantity)
VALUES ('CATALOG-ONLY', '2026-12-07', 'Ergonomic Keyboard', 'Electronics', 4200.00, 0);
-- -> ERROR 23502: null value in column "customer_name" violates not-null constraint
```

All three were run against the `dev` branch, not `step-05`.

## Normalizing: 1NF → 2NF → 3NF

### 1NF — each cell holds one value (`0002_fix_1nf_flat_sales.sql`)

Rule: no repeating groups, one value per cell. ORD-0006's and ORD-0016's
`product_name` cells each held two products ("USB-C Hub, Laptop Stand" and
"Gel Pens (Pack of 10), Stapler"). The migration deletes those two lines and
re-inserts one line per product, using the per-product prices seen
elsewhere in the data (they sum exactly to the combined price that had been
recorded, which is how we know the split is correct). 35 lines → 37.

### 2NF — every column depends on the *whole* key (`0003_create_normalized_sales_schema.sql`, `0004_load_demo_company_from_flat_sales.sql`)

Rule: in a table whose natural key is composite, every other column must
depend on the whole key, not part of it. Each line in the 1NF flat table is
really keyed by (order, product): `customer_name`/`email`/`city` depend only
on the *order* half of that key (repeated identically on every line of the
same order), and `product_category`/price depend only on the *product*
half. That's the textbook partial dependency. Pulling `customers` and
`products` into their own tables removes it — nothing in `orders` or
`order_items` depends on only part of its key anymore.

### 3NF — no column depends on another non-key column

Rule: no fact should be derivable from another non-key column instead of
the row's own key. `products.category` as free text would let the same
category reappear under two spellings; a `categories` table keeps "what
categories exist" as one fact in one place (same discipline 3NF teaches,
even though `category` alone isn't a textbook transitive dependency here).

**The copy kept on purpose:** `order_items.unit_price` is a product fact
(the catalog price), which strict 3NF says belongs only on `products`. It's
kept on `order_items` anyway, because the price a customer actually paid
must never change retroactively just because the catalog price changes
later — book lesson 19.5's "a copy on purpose".

Final design, each row owned by `org_id` (the company), every primary key
and foreign key including it, so no row can point at another company's row:

```mermaid
erDiagram
    CUSTOMERS {
        text org_id
        int customer_id
        text name
        text email
        text city
    }
    CATEGORIES {
        text org_id
        int category_id
        text name
    }
    PRODUCTS {
        text org_id
        int product_id
        int category_id
        text name
        numeric price
    }
    ORDERS {
        text org_id
        text order_id
        int customer_id
        date order_date
    }
    ORDER_ITEMS {
        text org_id
        text order_id
        int line_no
        int product_id
        numeric unit_price
        int quantity
    }
    CUSTOMERS ||--o{ ORDERS : "places"
    CATEGORIES ||--o{ PRODUCTS : "groups"
    ORDERS ||--|{ ORDER_ITEMS : "has lines"
    PRODUCTS ||--o{ ORDER_ITEMS : "sold as"
```

**Checked, not just asserted (on the `dev` branch):**

- Row counts: 6 customers, 3 categories, 10 products, 24 orders, 37
  `order_items` — matching the 37-line 1NF flat table exactly.
- Revenue total: `sum(unit_price * quantity)` is `403950.00` in both
  `staging.flat_sales` and `order_items` — normalizing moved the data
  without losing or duplicating any of it.
- Bilal Ahmed's update anomaly is resolved, not hidden: `customers` has one
  row for him, city `Karachi` — his *most recent* order's city, the
  ordinary "latest known address wins" rule, applied explicitly instead of
  left ambiguous across rows.

## Read-only tools over the schema (`src/sales.ts`, `src/index.ts`)

The KV notes tools and the `NOTES` binding are gone — replaced by three tools,
each scoped to the signed-in company (`identity.orgId`), never SQL from the
model:

- **`describe_schema`** — reads `information_schema` for the five normalized
  tables' columns, primary keys and foreign keys, plus the caller's own row
  count per table. A fixed catalog read, not model-supplied SQL.
- **`answer_business_question`** — one of ten named questions (`monthly_revenue`,
  `orders_per_month`, `top_products`, `units_sold_per_product`,
  `best_customers`, `orders_per_customer`, `repeat_customers`,
  `revenue_by_category`, `top_cities`, `average_order_value`), each a fixed
  query parameterized only by `org_id`.
- **`compare_designs`** — for four of those questions, runs the flat-sheet
  version (grouped by whatever a spreadsheet analyst would actually have:
  names and cities, not a stable id) alongside the normalized version, and
  reports whether they agree.

Checked on the `dev` branch: `revenue_by_category` and `monthly_revenue`
agree exactly between the flat and normalized versions (both rely on data
that was never ambiguous); `best_customers` and `top_cities` disagree,
because the flat version's grouping can't tell that Karachi-Bilal and
Rawalpindi-Bilal are the same customer — exactly the update anomaly 1NF/2NF
normalization fixed.

### Loading a real company (`db/seed-company.mjs`)

The migrations load this data into one demo company (`org_id =
'org-demo-stockroom'`), since a migration has no way to know a real signed-in
user's company id — that lives in D1, not Neon. `db/seed-company.mjs <org_id>`
copies the demo company's customers/categories/products/orders/order_items
into a real `org_id`, matching rows by their natural keys (email for
customers, name for categories/products) rather than by numeric id, since
those ids differ between companies. Verified on the `dev` branch with a
throwaway `org-test-smoke` id: all 37 `order_items` copied correctly, then
removed. Run it for real once a signed-in account's `org_id` is known
(step 7, after connecting in Claude/ChatGPT):

```
npm run seed -- <org_id>
```

## Reflection

What I learned this step: normalization isn't just a theory exercise, it
actually fixes real problems. The flat spreadsheet having Bilal Ahmed in two
different cities wasn't a typo I made up to prove a point — it's exactly the
kind of mess a real customer's Excel sheet would have, and splitting it into
`customers`/`orders` tables made that ambiguity go away on its own instead of
me having to "clean the data" by hand every time. Same with `org_id` sitting
in every primary and foreign key — before this step I thought multi-tenancy
was something you bolt on later with a `WHERE` clause; now I get why it has
to be in the key itself, because a `WHERE` clause is something you can
forget to write, and a key constraint isn't.

What was hard: after I deployed and connected my own account in Claude, every
business question tool came back with zero rows, and for a minute I thought
I'd broken something in the deploy. Turned out the server was working
exactly right — my company had no sales data yet because the migrations only
load the demo company (`org-demo-stockroom`), not every signed-up company.
I had to look up my own `org_id` from the D1 auth database first, then run
`db/seed-company.mjs` with that id against the real `step-05` Neon branch.
Once I did that, the same questions in Claude returned real numbers. It was
a good reminder that "no data" and "broken" look identical from the outside,
and tenant isolation working correctly can feel like a bug until you check.

What I'll learn next: step 6 adds Hyperdrive and row-level security, so the
isolation I'm currently trusting the application code to get right (the
`WHERE org_id = $1` in every query in `sales.ts`) gets enforced by Postgres
itself. I want to see what breaks if I "forget" the `org_id` filter on
purpose once RLS is on, versus what breaks right now if I forget it.
