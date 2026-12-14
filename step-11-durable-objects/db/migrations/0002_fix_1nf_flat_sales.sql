-- First normal form: each cell holds one value, no repeating groups. Two
-- lines break this — ORD-0006 and ORD-0016 each cram two products into one
-- product_name cell. Split each into its own line, using the per-product
-- prices already seen elsewhere in the data (they sum to the combined price
-- that was recorded, confirming the split is correct).
DELETE FROM staging.flat_sales WHERE order_id = 'ORD-0006' AND product_name = 'USB-C Hub, Laptop Stand';
INSERT INTO staging.flat_sales
  (order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity)
VALUES
  ('ORD-0006', '2026-03-22', 'Hamza Sheikh', 'hamza.sheikh@example.com', 'Multan', 'USB-C Hub',    'Electronics', 3500.00, 1),
  ('ORD-0006', '2026-03-22', 'Hamza Sheikh', 'hamza.sheikh@example.com', 'Multan', 'Laptop Stand', 'Electronics', 2600.00, 1);

DELETE FROM staging.flat_sales WHERE order_id = 'ORD-0016' AND product_name = 'Gel Pens (Pack of 10), Stapler';
INSERT INTO staging.flat_sales
  (order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity)
VALUES
  ('ORD-0016', '2026-08-25', 'Usman Javed', 'usman.javed@example.com', 'Faisalabad', 'Gel Pens (Pack of 10)', 'Office Supplies', 350.00, 1),
  ('ORD-0016', '2026-08-25', 'Usman Javed', 'usman.javed@example.com', 'Faisalabad', 'Stapler',               'Office Supplies', 450.00, 1);
