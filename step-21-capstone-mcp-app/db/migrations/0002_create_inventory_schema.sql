-- Normalized to 3NF (book lesson 19.5), same org_id-first-in-every-key
-- discipline as the sales assistant's own schema (book lesson 19.7): every
-- table carries org_id in its primary key, and every foreign key includes
-- org_id too, so a row can never point at another company's row. This is
-- the tenant isolation row-level security (0003) formalizes at the query
-- level, started here at the schema level.

CREATE TABLE suppliers (
  org_id text NOT NULL,
  supplier_id serial,
  name text NOT NULL,
  contact_email text NOT NULL,
  lead_time_days integer NOT NULL DEFAULT 7 CHECK (lead_time_days >= 0),
  PRIMARY KEY (org_id, supplier_id),
  UNIQUE (org_id, name)
);

CREATE TABLE products (
  org_id text NOT NULL,
  product_id serial,
  sku text NOT NULL,
  name text NOT NULL,
  unit text NOT NULL DEFAULT 'each',
  reorder_point integer NOT NULL DEFAULT 0 CHECK (reorder_point >= 0),
  reorder_qty integer NOT NULL DEFAULT 0 CHECK (reorder_qty >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, sku)
);

-- A supplier's own terms for one product -- its own table, not columns on
-- products, because a product can have more than one supplier, each at a
-- different cost and minimum order quantity (the 3NF reason this can't
-- collapse into products or suppliers alone).
CREATE TABLE supplier_products (
  org_id text NOT NULL,
  supplier_id integer NOT NULL,
  product_id integer NOT NULL,
  unit_cost_cents integer NOT NULL CHECK (unit_cost_cents >= 0),
  moq integer NOT NULL DEFAULT 1 CHECK (moq >= 1),
  PRIMARY KEY (org_id, supplier_id, product_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

-- An append-only ledger. Current stock is SUM(delta_qty) per product,
-- never a stored running total on products -- a stored total is redundant
-- data that can drift from the ledger that justifies it, the same reason
-- this table exists at all rather than a single mutable "quantity" column.
CREATE TABLE stock_movements (
  org_id text NOT NULL,
  movement_id bigserial,
  product_id integer NOT NULL,
  delta_qty integer NOT NULL CHECK (delta_qty <> 0),
  reason text NOT NULL CHECK (reason IN ('receipt', 'sale', 'adjustment', 'po_receipt')),
  reference_id text,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, movement_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);

CREATE INDEX stock_movements_product_idx ON stock_movements (org_id, product_id);

CREATE TABLE purchase_orders (
  org_id text NOT NULL,
  po_id serial,
  supplier_id integer NOT NULL,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'pending_approval', 'approved', 'sent', 'received', 'cancelled')),
  created_by text NOT NULL,
  approved_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  PRIMARY KEY (org_id, po_id),
  FOREIGN KEY (org_id, supplier_id) REFERENCES suppliers (org_id, supplier_id)
);

-- Priced at the supplier's terms at creation time (copied from
-- supplier_products, not joined live): a later price change must never
-- silently alter an already-placed order, the same deliberate
-- "unit_price is a copy on purpose" exception the sales assistant's own
-- order_items table uses for the same reason.
CREATE TABLE purchase_order_lines (
  org_id text NOT NULL,
  po_id integer NOT NULL,
  line_no integer NOT NULL,
  product_id integer NOT NULL,
  qty integer NOT NULL CHECK (qty > 0),
  unit_cost_cents integer NOT NULL CHECK (unit_cost_cents >= 0),
  PRIMARY KEY (org_id, po_id, line_no),
  FOREIGN KEY (org_id, po_id) REFERENCES purchase_orders (org_id, po_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id)
);
