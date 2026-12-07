-- Loads the now-1NF staging.flat_sales into the normalized tables for one
-- demo company, so the design can be checked before any real company sees
-- it. db/seed-company.mjs copies this demo data into a real signed-in
-- company afterwards (a company id from D1, not something a migration can
-- know about).
--
-- Bilal Ahmed's city is recorded as both Karachi and Rawalpindi in the flat
-- data (the update anomaly from 0001) — normalizing forces an explicit
-- choice instead of leaving it ambiguous. We take the city from his most
-- recent order, the ordinary "latest known address wins" rule.
INSERT INTO customers (org_id, name, email, city)
SELECT 'org-demo-stockroom', latest.customer_name, latest.customer_email, latest.customer_city
FROM (
  SELECT DISTINCT customer_email, customer_name, customer_city, order_date,
    ROW_NUMBER() OVER (PARTITION BY customer_email ORDER BY order_date DESC) AS rn
  FROM staging.flat_sales
) AS latest
WHERE latest.rn = 1;

INSERT INTO categories (org_id, name)
SELECT DISTINCT 'org-demo-stockroom', product_category
FROM staging.flat_sales;

INSERT INTO products (org_id, category_id, name, price)
SELECT DISTINCT 'org-demo-stockroom', c.category_id, fs.product_name, fs.unit_price
FROM staging.flat_sales fs
JOIN categories c ON c.org_id = 'org-demo-stockroom' AND c.name = fs.product_category;

INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT DISTINCT 'org-demo-stockroom', fs.order_id, cu.customer_id, fs.order_date
FROM staging.flat_sales fs
JOIN customers cu ON cu.org_id = 'org-demo-stockroom' AND cu.email = fs.customer_email;

INSERT INTO order_items (org_id, order_id, line_no, product_id, unit_price, quantity)
SELECT 'org-demo-stockroom', fs.order_id,
  ROW_NUMBER() OVER (PARTITION BY fs.order_id ORDER BY fs.id) AS line_no,
  p.product_id, fs.unit_price, fs.quantity
FROM staging.flat_sales fs
JOIN products p ON p.org_id = 'org-demo-stockroom' AND p.name = fs.product_name;
