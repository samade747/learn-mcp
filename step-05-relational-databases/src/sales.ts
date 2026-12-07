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
  const [flat, normalized] = await Promise.all([
    client.query(FLAT_QUERIES[question]),
    client.query(BUSINESS_QUESTIONS[question].sql, [orgId]),
  ]);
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

  const [columns, primaryKeys, foreignKeys, rowCounts] = await Promise.all([
    client.query(
      `SELECT table_name, column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ANY($1)
       ORDER BY table_name, ordinal_position`,
      [tables]
    ),
    client.query(
      `SELECT tc.table_name, kcu.column_name
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
       WHERE tc.constraint_type = 'PRIMARY KEY' AND tc.table_schema = 'public' AND tc.table_name = ANY($1)
       ORDER BY tc.table_name, kcu.ordinal_position`,
      [tables]
    ),
    client.query(
      `SELECT tc.table_name, kcu.column_name, ccu.table_name AS references_table, ccu.column_name AS references_column
       FROM information_schema.table_constraints tc
       JOIN information_schema.key_column_usage kcu
         ON kcu.constraint_name = tc.constraint_name AND kcu.table_schema = tc.table_schema
       JOIN information_schema.constraint_column_usage ccu
         ON ccu.constraint_name = tc.constraint_name AND ccu.table_schema = tc.table_schema
       WHERE tc.constraint_type = 'FOREIGN KEY' AND tc.table_schema = 'public' AND tc.table_name = ANY($1)
       ORDER BY tc.table_name`,
      [tables]
    ),
    client.query(
      `SELECT 'customers' AS table_name, count(*)::int AS row_count FROM customers WHERE org_id = $1
       UNION ALL SELECT 'categories', count(*)::int FROM categories WHERE org_id = $1
       UNION ALL SELECT 'products', count(*)::int FROM products WHERE org_id = $1
       UNION ALL SELECT 'orders', count(*)::int FROM orders WHERE org_id = $1
       UNION ALL SELECT 'order_items', count(*)::int FROM order_items WHERE org_id = $1`,
      [orgId]
    ),
  ]);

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
