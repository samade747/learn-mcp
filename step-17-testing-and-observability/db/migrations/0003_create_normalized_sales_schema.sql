-- Second and third normal form: pulling customers and products out removes
-- the partial dependencies (customer details depend only on the order,
-- product details depend only on the product, not on the order+product
-- line together — the classic 2NF violation in staging.flat_sales). A
-- separate categories table keeps "what categories exist" in one place
-- instead of as free text repeated (and possibly misspelled) on every
-- product (book lesson 19.5, "where does each fact belong").
--
-- Every table carries org_id in its primary key, and every foreign key
-- includes org_id too, so a row can never point at another company's row
-- (book lesson 19.7) — this is the tenant isolation step 7 formalizes with
-- row-level security, started here at the schema level.
CREATE TABLE customers (
  org_id text NOT NULL,
  customer_id serial,
  name text NOT NULL,
  email text NOT NULL,
  city text NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email)
);

CREATE TABLE categories (
  org_id text NOT NULL,
  category_id serial,
  name text NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id text NOT NULL,
  product_id serial,
  category_id integer NOT NULL,
  name text NOT NULL,
  price numeric(10, 2) NOT NULL CHECK (price >= 0),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id)
);

CREATE TABLE orders (
  org_id text NOT NULL,
  order_id text NOT NULL,
  customer_id integer NOT NULL,
  order_date date NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

-- unit_price is a copy on purpose: it's a product fact (price), but storing
-- it here means a catalog price change never rewrites what a customer was
-- actually charged on a past order. Strict 3NF would say this column
-- belongs only on products; keeping it here anyway is the deliberate
-- exception the book calls out.
CREATE TABLE order_items (
  org_id text NOT NULL,
  order_id text NOT NULL,
  line_no integer NOT NULL,
  product_id integer NOT NULL,
  unit_price numeric(10, 2) NOT NULL CHECK (unit_price >= 0),
  quantity integer NOT NULL CHECK (quantity > 0),
  PRIMARY KEY (org_id, order_id, line_no),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);
