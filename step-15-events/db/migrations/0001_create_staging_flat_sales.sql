-- The flat spreadsheet Stockroom's customer actually sent: one row per order
-- line, with the customer's and product's details repeated on every row
-- instead of living in their own tables. This is deliberately the "before"
-- picture — see NOTES.md for the 1NF/2NF/3NF walkthrough that fixes it.
CREATE SCHEMA IF NOT EXISTS staging;

CREATE TABLE staging.flat_sales (
  id serial PRIMARY KEY,
  order_id text NOT NULL,
  order_date date NOT NULL,
  customer_name text NOT NULL,
  customer_email text NOT NULL,
  customer_city text NOT NULL,
  product_name text NOT NULL,
  product_category text NOT NULL,
  unit_price numeric(10, 2) NOT NULL,
  quantity integer NOT NULL
);

-- A year of sales for six repeat customers. Two rows are deliberately messy
-- in the way real spreadsheets are: ORD-0006 and ORD-0016 each cram two
-- products into one line's product_name instead of splitting them, and
-- ORD-0008 records Bilal Ahmed in a different city than his other orders.
INSERT INTO staging.flat_sales
  (order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity)
VALUES
  ('ORD-0001', '2026-01-05', 'Ayesha Khan',   'ayesha.khan@example.com',   'Lahore',      'A4 Paper Ream',   'Office Supplies', 650.00, 10),
  ('ORD-0001', '2026-01-05', 'Ayesha Khan',   'ayesha.khan@example.com',   'Lahore',      'Gel Pens (Pack of 10)', 'Office Supplies', 350.00, 5),

  ('ORD-0002', '2026-01-18', 'Bilal Ahmed',   'bilal.ahmed@example.com',   'Karachi',     'Office Chair',    'Furniture',        12500.00, 2),
  ('ORD-0002', '2026-01-18', 'Bilal Ahmed',   'bilal.ahmed@example.com',   'Karachi',     'Stapler',         'Office Supplies',  450.00, 3),

  ('ORD-0003', '2026-02-03', 'Sana Tariq',    'sana.tariq@example.com',    'Islamabad',   'Wireless Mouse',  'Electronics',      2200.00, 4),

  ('ORD-0004', '2026-02-20', 'Usman Javed',   'usman.javed@example.com',   'Faisalabad',  'Standing Desk',   'Furniture',        32000.00, 1),
  ('ORD-0004', '2026-02-20', 'Usman Javed',   'usman.javed@example.com',   'Faisalabad',  'Filing Cabinet',  'Furniture',        15000.00, 1),

  ('ORD-0005', '2026-03-07', 'Mehwish Noor',  'mehwish.noor@example.com',  'Lahore',      'A4 Paper Ream',   'Office Supplies', 650.00, 20),

  -- 1NF violation #1: two products crammed into one cell, one combined price.
  ('ORD-0006', '2026-03-22', 'Hamza Sheikh',  'hamza.sheikh@example.com',  'Multan',      'USB-C Hub, Laptop Stand', 'Electronics', 6100.00, 1),

  ('ORD-0007', '2026-04-04', 'Ayesha Khan',   'ayesha.khan@example.com',   'Lahore',      'Gel Pens (Pack of 10)', 'Office Supplies', 350.00, 8),
  ('ORD-0007', '2026-04-04', 'Ayesha Khan',   'ayesha.khan@example.com',   'Lahore',      'Stapler',         'Office Supplies',  450.00, 1),
  ('ORD-0007', '2026-04-04', 'Ayesha Khan',   'ayesha.khan@example.com',   'Lahore',      'A4 Paper Ream',   'Office Supplies', 650.00, 5),

  -- Update anomaly: same customer, a different city than ORD-0002/0014/0020.
  ('ORD-0008', '2026-04-19', 'Bilal Ahmed',   'bilal.ahmed@example.com',   'Rawalpindi',  'Office Chair',    'Furniture',        12500.00, 1),

  ('ORD-0009', '2026-05-02', 'Sana Tariq',    'sana.tariq@example.com',    'Islamabad',   'Wireless Mouse',  'Electronics',      2200.00, 2),
  ('ORD-0009', '2026-05-02', 'Sana Tariq',    'sana.tariq@example.com',    'Islamabad',   'USB-C Hub',       'Electronics',      3500.00, 1),

  ('ORD-0010', '2026-05-21', 'Usman Javed',   'usman.javed@example.com',   'Faisalabad',  'Filing Cabinet',  'Furniture',        15000.00, 2),

  ('ORD-0011', '2026-06-05', 'Mehwish Noor',  'mehwish.noor@example.com',  'Lahore',      'A4 Paper Ream',   'Office Supplies', 650.00, 15),
  ('ORD-0011', '2026-06-05', 'Mehwish Noor',  'mehwish.noor@example.com',  'Lahore',      'Gel Pens (Pack of 10)', 'Office Supplies', 350.00, 10),

  ('ORD-0012', '2026-06-24', 'Hamza Sheikh',  'hamza.sheikh@example.com',  'Multan',      'Standing Desk',   'Furniture',        32000.00, 1),

  ('ORD-0013', '2026-07-03', 'Ayesha Khan',   'ayesha.khan@example.com',   'Lahore',      'Stapler',         'Office Supplies',  450.00, 4),

  ('ORD-0014', '2026-07-17', 'Bilal Ahmed',   'bilal.ahmed@example.com',   'Karachi',     'Office Chair',    'Furniture',        12500.00, 3),

  ('ORD-0015', '2026-08-06', 'Sana Tariq',    'sana.tariq@example.com',    'Islamabad',   'Laptop Stand',    'Electronics',      2600.00, 3),

  -- 1NF violation #2: same cram-two-products-in-one-cell mistake.
  ('ORD-0016', '2026-08-25', 'Usman Javed',   'usman.javed@example.com',   'Faisalabad',  'Gel Pens (Pack of 10), Stapler', 'Office Supplies', 800.00, 1),

  ('ORD-0017', '2026-09-04', 'Mehwish Noor',  'mehwish.noor@example.com',  'Lahore',      'A4 Paper Ream',   'Office Supplies', 650.00, 10),

  ('ORD-0018', '2026-09-19', 'Hamza Sheikh',  'hamza.sheikh@example.com',  'Multan',      'Filing Cabinet',  'Furniture',        15000.00, 1),
  ('ORD-0018', '2026-09-19', 'Hamza Sheikh',  'hamza.sheikh@example.com',  'Multan',      'Wireless Mouse',  'Electronics',      2200.00, 3),

  ('ORD-0019', '2026-10-05', 'Ayesha Khan',   'ayesha.khan@example.com',   'Lahore',      'Office Chair',    'Furniture',        12500.00, 2),

  ('ORD-0020', '2026-10-22', 'Bilal Ahmed',   'bilal.ahmed@example.com',   'Karachi',     'USB-C Hub',       'Electronics',      3500.00, 4),

  ('ORD-0021', '2026-11-03', 'Sana Tariq',    'sana.tariq@example.com',    'Islamabad',   'Standing Desk',   'Furniture',        32000.00, 1),
  ('ORD-0021', '2026-11-03', 'Sana Tariq',    'sana.tariq@example.com',    'Islamabad',   'Laptop Stand',    'Electronics',      2600.00, 1),

  ('ORD-0022', '2026-11-20', 'Usman Javed',   'usman.javed@example.com',   'Faisalabad',  'A4 Paper Ream',   'Office Supplies', 650.00, 25),

  -- Delete anomaly: "Desk Lamp" exists in the data only on this one line.
  ('ORD-0023', '2026-12-02', 'Mehwish Noor',  'mehwish.noor@example.com',  'Lahore',      'Desk Lamp',       'Furniture',        2800.00, 3),

  ('ORD-0024', '2026-12-15', 'Hamza Sheikh',  'hamza.sheikh@example.com',  'Multan',      'Gel Pens (Pack of 10)', 'Office Supplies', 350.00, 12),
  ('ORD-0024', '2026-12-15', 'Hamza Sheikh',  'hamza.sheikh@example.com',  'Multan',      'Stapler',         'Office Supplies',  450.00, 3),
  ('ORD-0024', '2026-12-15', 'Hamza Sheikh',  'hamza.sheikh@example.com',  'Multan',      'Office Chair',    'Furniture',        12500.00, 1);
