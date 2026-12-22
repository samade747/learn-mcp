import type { Client } from "pg";

/**
 * Ten named business questions, each a fixed, parameterized query scoped to
 * one company (`$1` is always org_id). The model picks one by name — it
 * never writes or sees SQL, so it can never run anything else against this
 * database (AGENTS.md: "Fixed SQL behind tools").
 */
export const BUSINESS_QUESTION_IDS = [
  "monthly_revenue",
  "orders_per_month",
  "top_products",
  "units_sold_per_product",
  "best_customers",
  "orders_per_customer",
  "repeat_customers",
  "revenue_by_category",
  "top_cities",
  "average_order_value",
] as const;

export type BusinessQuestionId = (typeof BUSINESS_QUESTION_IDS)[number];

export const BUSINESS_QUESTIONS: Record<BusinessQuestionId, { description: string; sql: string }> = {
  monthly_revenue: {
    description: "Total revenue for each calendar month.",
    sql: `SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
            round(sum(oi.unit_price * oi.quantity), 2) AS revenue
          FROM order_items oi
          JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
          WHERE oi.org_id = $1
          GROUP BY month
          ORDER BY month`,
  },
  orders_per_month: {
    description: "How many orders were placed in each calendar month.",
    sql: `SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month, count(*) AS orders
          FROM orders
          WHERE org_id = $1
          GROUP BY month
          ORDER BY month`,
  },
  top_products: {
    description: "The 5 products that earned the most revenue.",
    sql: `SELECT p.name, round(sum(oi.unit_price * oi.quantity), 2) AS revenue
          FROM order_items oi
          JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
          WHERE oi.org_id = $1
          GROUP BY p.name
          ORDER BY revenue DESC
          LIMIT 5`,
  },
  units_sold_per_product: {
    description: "How many units of each product have sold, most first.",
    sql: `SELECT p.name, sum(oi.quantity) AS units
          FROM order_items oi
          JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
          WHERE oi.org_id = $1
          GROUP BY p.name
          ORDER BY units DESC`,
  },
  best_customers: {
    description: "The 5 customers who generated the most revenue.",
    sql: `SELECT c.name, round(sum(oi.unit_price * oi.quantity), 2) AS revenue
          FROM order_items oi
          JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
          JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
          WHERE oi.org_id = $1
          GROUP BY c.name
          ORDER BY revenue DESC
          LIMIT 5`,
  },
  orders_per_customer: {
    description: "How many orders each customer has placed, most first.",
    sql: `SELECT c.name, count(*) AS orders
          FROM orders o
          JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
          WHERE o.org_id = $1
          GROUP BY c.name
          ORDER BY orders DESC`,
  },
  repeat_customers: {
    description: "Customers who have placed more than one order.",
    sql: `SELECT c.name, count(*) AS orders
          FROM orders o
          JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
          WHERE o.org_id = $1
          GROUP BY c.name
          HAVING count(*) > 1
          ORDER BY orders DESC`,
  },
  revenue_by_category: {
    description: "Total revenue broken down by product category.",
    sql: `SELECT cat.name AS category, round(sum(oi.unit_price * oi.quantity), 2) AS revenue
          FROM order_items oi
          JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
          JOIN categories cat ON cat.org_id = p.org_id AND cat.category_id = p.category_id
          WHERE oi.org_id = $1
          GROUP BY cat.name
          ORDER BY revenue DESC`,
  },
  top_cities: {
    description: "Total revenue broken down by the customer's city.",
    sql: `SELECT c.city, round(sum(oi.unit_price * oi.quantity), 2) AS revenue
          FROM order_items oi
          JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
          JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
          WHERE oi.org_id = $1
          GROUP BY c.city
          ORDER BY revenue DESC`,
  },
  average_order_value: {
    description: "The average total value of an order.",
    sql: `SELECT round(avg(order_total), 2) AS average_order_value
          FROM (
            SELECT oi.order_id, sum(oi.unit_price * oi.quantity) AS order_total
            FROM order_items oi
            WHERE oi.org_id = $1
            GROUP BY oi.order_id
          ) AS per_order`,
  },
};

export async function answerBusinessQuestion(client: Client, orgId: string, question: BusinessQuestionId) {
  const { rows } = await client.query(BUSINESS_QUESTIONS[question].sql, [orgId]);
  return rows;
}

/**
 * The subset of questions compare_designs can run both ways: once against
 * staging.flat_sales (the original spreadsheet shape, never scoped to a
 * company — it's shared demo data) and once against the normalized tables
 * for the signed-in company. The flat-side query groups by whatever a
 * spreadsheet analyst would actually have to group by (names and cities,
 * not a stable id), which is exactly what makes the anomalies show up.
 */
export const COMPARABLE_QUESTION_IDS = ["best_customers", "top_cities", "revenue_by_category", "monthly_revenue"] as const;

export type ComparableQuestionId = (typeof COMPARABLE_QUESTION_IDS)[number];

const FLAT_QUERIES: Record<ComparableQuestionId, string> = {
  best_customers: `SELECT customer_name AS name, customer_city AS city,
                      round(sum(unit_price * quantity), 2) AS revenue
                    FROM staging.flat_sales
                    GROUP BY customer_name, customer_city
                    ORDER BY revenue DESC
                    LIMIT 5`,
  top_cities: `SELECT customer_city AS city, round(sum(unit_price * quantity), 2) AS revenue
               FROM staging.flat_sales
               GROUP BY customer_city
               ORDER BY revenue DESC`,
  revenue_by_category: `SELECT product_category AS category, round(sum(unit_price * quantity), 2) AS revenue
                         FROM staging.flat_sales
                         GROUP BY product_category
                         ORDER BY revenue DESC`,
  monthly_revenue: `SELECT to_char(date_trunc('month', order_date), 'YYYY-MM') AS month,
                       round(sum(unit_price * quantity), 2) AS revenue
                     FROM staging.flat_sales
                     GROUP BY month
                     ORDER BY month`,
};

export async function compareDesigns(client: Client, orgId: string, question: ComparableQuestionId) {
  // Sequential, not Promise.all: two concurrent queries on the same
  // connection raced inside forTenant's transaction and closed the socket.
  const flat = await client.query(FLAT_QUERIES[question]);
  const normalized = await client.query(BUSINESS_QUESTIONS[question].sql, [orgId]);
  return { flat: flat.rows, normalized: normalized.rows };
}

const SCHEMA_TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

export interface SchemaColumn {
  name: string;
  type: string;
  nullable: boolean;
}

export interface SchemaForeignKey {
  column: string;
  referencesTable: string;
  referencesColumn: string;
}

export interface SchemaTable {
  name: string;
  rowCount: number;
  columns: SchemaColumn[];
  primaryKey: string[];
  foreignKeys: SchemaForeignKey[];
}

/**
 * Reads the normalized schema's own tables, columns and keys from Postgres'
 * catalog (information_schema), plus a row count per table for the
 * signed-in company. This is a fixed, safe read of the catalog — never SQL
 * the model supplied.
 */
export async function describeSchema(client: Client, orgId: string): Promise<SchemaTable[]> {
  const tables = SCHEMA_TABLES as readonly string[];

  // Sequential, not Promise.all: pg-cloudflare's socket polyfill doesn't
  // reliably handle multiple queries in flight on the same connection.
  const columns = await client.query(
    `SELECT table_name, column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ANY($1)
     ORDER BY table_name, ordinal_position`,
    [tables]
  );
  const primaryKeys = await client.query(
    `SELECT tc.table_name, kcu.column_name
     FROM information_schema.table_constraints tc
     JOIN information_schema.key_column_usage kcu
       ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
     WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = 'public' AND tc.table_name = ANY($1)
     ORDER BY tc.table_name, kcu.ordinal_position`,
    [tables]
  );
  const foreignKeys = await client.query(
    `SELECT tc.table_name, kcu.column_name, ccu.table_name AS references_table, ccu.column_name AS references_column
     FROM information_schema.table_constraints tc
     JOIN information_schema.key_column_usage kcu
       ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
     JOIN information_schema.constraint_column_usage ccu
       ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
     WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public' AND tc.table_name = ANY($1)
     ORDER BY tc.table_name`,
    [tables]
  );
  const rowCounts = await client.query(
    `SELECT 'customers' AS table_name, count(*)::int AS row_count FROM customers WHERE org_id = $1
     UNION ALL SELECT 'categories', count(*)::int FROM categories WHERE org_id = $1
     UNION ALL SELECT 'products', count(*)::int FROM products WHERE org_id = $1
     UNION ALL SELECT 'orders', count(*)::int FROM orders WHERE org_id = $1
     UNION ALL SELECT 'order_items', count(*)::int FROM order_items WHERE org_id = $1`,
    [orgId]
  );

  return tables.map((name) => ({
    name,
    rowCount: rowCounts.rows.find((r) => r.table_name === name)?.row_count ?? 0,
    columns: columns.rows
      .filter((r) => r.table_name === name)
      .map((r) => ({ name: r.column_name, type: r.data_type, nullable: r.is_nullable === "YES" })),
    primaryKey: primaryKeys.rows.filter((r) => r.table_name === name).map((r) => r.column_name),
    foreignKeys: foreignKeys.rows
      .filter((r) => r.table_name === name)
      .map((r) => ({ column: r.column_name, referencesTable: r.references_table, referencesColumn: r.references_column })),
  }));
}

/**
 * Totals grouped by month, product or customer, for the dashboard-style
 * "how are we doing" question. Reuses the same fixed queries
 * answer_business_question already runs, rather than duplicating SQL.
 */
const SALES_SUMMARY_QUESTION: Record<"month" | "product" | "customer", BusinessQuestionId> = {
  month: "monthly_revenue",
  product: "top_products",
  customer: "best_customers",
};

export async function getSalesSummary(client: Client, orgId: string, groupBy: "month" | "product" | "customer") {
  return answerBusinessQuestion(client, orgId, SALES_SUMMARY_QUESTION[groupBy]);
}

/** pg returns a `date` column as a JS Date, not a string — normalize to YYYY-MM-DD. */
function formatDate(value: unknown): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value);
}

export interface ListOrdersFilter {
  customerId?: number;
  productId?: number;
  dateFrom?: string;
  dateTo?: string;
  cursor?: string;
  limit?: number;
}

export interface OrderSummary {
  orderId: string;
  orderDate: string;
  customerId: number;
  customerName: string;
  total: string;
}

/** Keyset-pagination cursor: the last-seen (order_date, order_id), base64. Stable
 * under concurrent inserts, unlike an OFFSET that shifts as new orders arrive. */
function encodeCursor(orderDate: string, orderId: string): string {
  return btoa(`${orderDate}|${orderId}`);
}

function decodeCursor(cursor: string): { orderDate: string; orderId: string } {
  const [orderDate, orderId] = atob(cursor).split("|");
  return { orderDate, orderId };
}

/**
 * Orders for the signed-in company, newest first, with optional filters and
 * cursor pagination so a company with thousands of orders never gets them
 * all back in one tool result.
 */
export async function listOrders(
  client: Client,
  orgId: string,
  filter: ListOrdersFilter
): Promise<{ orders: OrderSummary[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(filter.limit ?? 20, 1), 100);
  const params: unknown[] = [orgId];
  const conditions: string[] = ["o.org_id = $1"];

  if (filter.customerId !== undefined) {
    params.push(filter.customerId);
    conditions.push(`o.customer_id = $${params.length}`);
  }
  if (filter.productId !== undefined) {
    params.push(filter.productId);
    conditions.push(
      `EXISTS (SELECT 1 FROM order_items x WHERE x.org_id = o.org_id AND x.order_id = o.order_id AND x.product_id = $${params.length})`
    );
  }
  if (filter.dateFrom !== undefined) {
    params.push(filter.dateFrom);
    conditions.push(`o.order_date >= $${params.length}`);
  }
  if (filter.dateTo !== undefined) {
    params.push(filter.dateTo);
    conditions.push(`o.order_date <= $${params.length}`);
  }
  if (filter.cursor !== undefined) {
    const { orderDate, orderId } = decodeCursor(filter.cursor);
    params.push(orderDate, orderId);
    conditions.push(`(o.order_date, o.order_id) < ($${params.length - 1}, $${params.length})`);
  }

  params.push(limit + 1); // fetch one extra row to know whether a next page exists
  const { rows } = await client.query(
    `SELECT o.order_id, o.order_date, o.customer_id, c.name AS customer_name,
            round(sum(oi.unit_price * oi.quantity), 2) AS total
     FROM orders o
     JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
     JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE ${conditions.join(" AND ")}
     GROUP BY o.order_id, o.order_date, o.customer_id, c.name
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $${params.length}`,
    params
  );

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  const nextCursor = hasMore && last ? encodeCursor(formatDate(last.order_date), last.order_id) : null;

  return {
    orders: page.map((r) => ({
      orderId: r.order_id,
      orderDate: formatDate(r.order_date),
      customerId: r.customer_id,
      customerName: r.customer_name,
      total: r.total,
    })),
    nextCursor,
  };
}

export interface CreateOrderInput {
  customerId: number;
  items: { productId: number; quantity: number }[];
}

export interface CreatedOrder {
  orderId: string;
  orderDate: string;
  total: string;
  items: { productId: number; productName: string; unitPrice: string; quantity: number }[];
}

/**
 * Validates that the customer and every product belong to this company,
 * then inserts the order and its lines in one transaction (the caller's
 * forTenant already opened it), copying each product's *current* price
 * into order_items.unit_price — the step-5 "copy on purpose", so a later
 * catalog price change never rewrites what a customer actually paid.
 */
export async function createOrder(client: Client, orgId: string, input: CreateOrderInput): Promise<CreatedOrder> {
  const { rows: customerRows } = await client.query(`SELECT 1 FROM customers WHERE org_id = $1 AND customer_id = $2`, [
    orgId,
    input.customerId,
  ]);
  if (customerRows.length === 0) {
    throw new Error(`Customer ${input.customerId} not found in your company.`);
  }

  const productIds = input.items.map((item) => item.productId);
  const { rows: productRows } = await client.query<{ product_id: number; name: string; price: string }>(
    `SELECT product_id, name, price FROM products WHERE org_id = $1 AND product_id = ANY($2)`,
    [orgId, productIds]
  );
  const productsById = new Map(productRows.map((p) => [p.product_id, p]));
  for (const item of input.items) {
    if (!productsById.has(item.productId)) {
      throw new Error(`Product ${item.productId} not found in your company.`);
    }
  }

  const { rows: orderIdRows } = await client.query<{ next_order_id: string }>(
    `SELECT 'ORD-' || lpad((count(*) + 1)::text, 4, '0') AS next_order_id FROM orders WHERE org_id = $1`,
    [orgId]
  );
  const orderId = orderIdRows[0].next_order_id;

  await client.query(`INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, current_date)`, [
    orgId,
    orderId,
    input.customerId,
  ]);

  const items: CreatedOrder["items"] = [];
  let lineNo = 1;
  for (const item of input.items) {
    const product = productsById.get(item.productId)!;
    await client.query(
      `INSERT INTO order_items (org_id, order_id, line_no, product_id, unit_price, quantity)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [orgId, orderId, lineNo, item.productId, product.price, item.quantity]
    );
    items.push({ productId: item.productId, productName: product.name, unitPrice: product.price, quantity: item.quantity });
    lineNo += 1;
  }

  const { rows: orderDateRows } = await client.query<{ order_date: string }>(
    `SELECT order_date FROM orders WHERE org_id = $1 AND order_id = $2`,
    [orgId, orderId]
  );

  const total = items
    .reduce((sum, item) => sum + Number(item.unitPrice) * item.quantity, 0)
    .toFixed(2);

  return { orderId, orderDate: formatDate(orderDateRows[0].order_date), total, items };
}

export const DASHBOARD_PERIODS = ["this_month", "last_month", "this_quarter", "last_quarter", "this_year"] as const;
export type DashboardPeriod = (typeof DASHBOARD_PERIODS)[number];

export interface DashboardOverview {
  period: string;
  totalRevenue: string;
  orderCount: number;
  topProduct: { name: string; revenue: string } | null;
  threshold: { limit: string; current: string; crossed: boolean } | null;
}

/** UTC calendar bounds for a named period, as half-open [start, end) dates
 * (so `order_date >= start AND order_date < end` needs no "last day of
 * month" arithmetic), plus a label for the KpiRow widget's header. */
function dashboardPeriodBounds(period: DashboardPeriod, now: Date): { start: string; end: string; label: string } {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const fmt = (d: Date) => d.toISOString().slice(0, 10);
  const monthLabel = (d: Date) => d.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

  switch (period) {
    case "this_month": {
      const start = new Date(Date.UTC(y, m, 1));
      return { start: fmt(start), end: fmt(new Date(Date.UTC(y, m + 1, 1))), label: monthLabel(start) };
    }
    case "last_month": {
      const start = new Date(Date.UTC(y, m - 1, 1));
      return { start: fmt(start), end: fmt(new Date(Date.UTC(y, m, 1))), label: monthLabel(start) };
    }
    case "this_quarter": {
      const q = Math.floor(m / 3);
      return {
        start: fmt(new Date(Date.UTC(y, q * 3, 1))),
        end: fmt(new Date(Date.UTC(y, q * 3 + 3, 1))),
        label: `Q${q + 1} ${y}`,
      };
    }
    case "last_quarter": {
      const q = Math.floor(m / 3) - 1;
      const qy = q < 0 ? y - 1 : y;
      const qq = q < 0 ? q + 4 : q;
      return {
        start: fmt(new Date(Date.UTC(qy, qq * 3, 1))),
        end: fmt(new Date(Date.UTC(qy, qq * 3 + 3, 1))),
        label: `Q${qq + 1} ${qy}`,
      };
    }
    case "this_year":
      return { start: fmt(new Date(Date.UTC(y, 0, 1))), end: fmt(new Date(Date.UTC(y + 1, 0, 1))), label: `${y}` };
  }
}

/**
 * A single flexible snapshot tool (AGENTS.md's tool-design guidance:
 * prefer fewer, parameterized tools to many narrow ones) for the Kpi Row
 * widget: a period's total revenue, order count and best-selling product,
 * plus — only for "this_month", since that is the only period
 * checkAndRecordThresholdEvent (src/events.ts) actually measures against —
 * how this month's revenue compares to the company's sales_threshold
 * setting.
 */
export async function getDashboardOverview(client: Client, orgId: string, period: DashboardPeriod): Promise<DashboardOverview> {
  const { start, end, label } = dashboardPeriodBounds(period, new Date());

  const totals = await client.query<{ total_revenue: string; order_count: string }>(
    `SELECT coalesce(round(sum(oi.unit_price * oi.quantity), 2), 0)::text AS total_revenue,
            count(DISTINCT o.order_id) AS order_count
     FROM orders o
     JOIN order_items oi ON oi.org_id = o.org_id AND oi.order_id = o.order_id
     WHERE o.org_id = $1 AND o.order_date >= $2 AND o.order_date < $3`,
    [orgId, start, end]
  );
  const totalRevenue = totals.rows[0]?.total_revenue ?? "0.00";
  const orderCount = Number(totals.rows[0]?.order_count ?? 0);

  const { rows: topProductRows } = await client.query<{ name: string; revenue: string }>(
    `SELECT p.name, round(sum(oi.unit_price * oi.quantity), 2) AS revenue
     FROM order_items oi
     JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
     JOIN products p ON p.org_id = oi.org_id AND p.product_id = oi.product_id
     WHERE oi.org_id = $1 AND o.order_date >= $2 AND o.order_date < $3
     GROUP BY p.name
     ORDER BY revenue DESC
     LIMIT 1`,
    [orgId, start, end]
  );

  let threshold: DashboardOverview["threshold"] = null;
  if (period === "this_month") {
    const { rows: settingsRows } = await client.query<{ sales_threshold: string }>(
      `SELECT sales_threshold FROM company_settings WHERE org_id = $1`,
      [orgId]
    );
    const limit = Number(settingsRows[0]?.sales_threshold ?? "0");
    if (limit > 0) {
      threshold = { limit: limit.toFixed(2), current: totalRevenue, crossed: Number(totalRevenue) >= limit };
    }
  }

  return {
    period: label,
    totalRevenue,
    orderCount,
    topProduct: topProductRows[0] ? { name: topProductRows[0].name, revenue: topProductRows[0].revenue } : null,
    threshold,
  };
}

export interface OrderFormOptions {
  customers: { customerId: number; name: string }[];
  products: { productId: number; name: string; price: string }[];
}

/** The picklists the OrderForm widget (step 9) needs to render — nothing
 * create_order itself doesn't already trust, just listed instead of typed. */
export async function listOrderFormOptions(client: Client, orgId: string): Promise<OrderFormOptions> {
  const { rows: customers } = await client.query<{ customer_id: number; name: string }>(
    `SELECT customer_id, name FROM customers WHERE org_id = $1 ORDER BY name`,
    [orgId]
  );
  const { rows: products } = await client.query<{ product_id: number; name: string; price: string }>(
    `SELECT product_id, name, price FROM products WHERE org_id = $1 ORDER BY name`,
    [orgId]
  );
  return {
    customers: customers.map((c) => ({ customerId: c.customer_id, name: c.name })),
    products: products.map((p) => ({ productId: p.product_id, name: p.name, price: p.price })),
  };
}
