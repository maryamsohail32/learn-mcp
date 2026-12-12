-- 0003: Second normal form (2NF).
--
-- Rule: in a table with a composite key, every other column depends on
-- the WHOLE key, not on part of it. The key of staging.sales_1nf is
-- (org_id, order_id, product_name). Columns that break it:
--   - customer_name, customer_email, customer_city depend only on the
--     order (and the customer), not on the product. The same customer
--     is repeated on every line, and can disagree with itself: Karachi
--     Foods has city Lahore on two lines.
--   - product_category and unit_price depend only on the product, not
--     on the order. The same product is repeated on every line, and can
--     disagree with itself: Cooking Oil 1L costs 900 on three lines.
--
-- Fix: move each fact to the table its key describes.
--   - customers: one row per customer. The city is taken from the
--     customer's most recent order, so Karachi Foods keeps Karachi
--     and the two Lahore lines are the anomaly, not the truth.
--   - products: one row per product, with its standard price (again
--     the lowest recorded price) and its category, still as a plain
--     column. The category moves to its own table in 0004 (3NF).
--   - orders: one row per order, pointing at its customer.
--   - order_items: one row per product on an order. unit_price here is
--     a copy on purpose: it is the price at the time of sale, taken
--     from the order line itself (so the 900-rupee lines stay 900 in
--     history), and it must not change when the catalog price changes.
--
-- Every primary key includes org_id, and every foreign key includes
-- org_id too, so no row can ever point at another company's row.
-- A foreign key of (org_id, customer_id) can only match a customer of
-- the same company, by construction.

CREATE SEQUENCE IF NOT EXISTS customers_seq;
CREATE SEQUENCE IF NOT EXISTS products_seq;

CREATE TABLE IF NOT EXISTS customers (
  org_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  city TEXT NOT NULL,
  PRIMARY KEY (org_id, customer_id),
  UNIQUE (org_id, email),
  CHECK (email LIKE '%@%')
);

CREATE TABLE IF NOT EXISTS products (
  org_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  unit_price NUMERIC(10,2) NOT NULL,
  PRIMARY KEY (org_id, product_id),
  UNIQUE (org_id, name),
  CHECK (unit_price >= 0)
);

CREATE TABLE IF NOT EXISTS orders (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  PRIMARY KEY (org_id, order_id),
  FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)
);

CREATE TABLE IF NOT EXISTS order_items (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  unit_price NUMERIC(10,2) NOT NULL,
  PRIMARY KEY (org_id, order_id, product_id),
  FOREIGN KEY (org_id, order_id) REFERENCES orders (org_id, order_id),
  FOREIGN KEY (org_id, product_id) REFERENCES products (org_id, product_id),
  CHECK (quantity > 0),
  CHECK (unit_price >= 0)
);

-- Customers: one row per email, city from the most recent order.
INSERT INTO customers (org_id, customer_id, name, email, city)
SELECT org_id, 'CUST-' || nextval('customers_seq')::text, name, email, city
FROM (
  SELECT DISTINCT ON (org_id, customer_email)
    org_id, customer_name AS name, customer_email AS email, customer_city AS city
  FROM staging.sales_1nf
  ORDER BY org_id, customer_email, order_date DESC, customer_city ASC
) latest
ON CONFLICT (org_id, email) DO NOTHING;

-- Products: one row per product name, standard price and category.
INSERT INTO products (org_id, product_id, name, category, unit_price)
SELECT org_id, 'PROD-' || nextval('products_seq')::text, product_name, MIN(product_category), MIN(unit_price)
FROM staging.sales_1nf
GROUP BY org_id, product_name
ON CONFLICT (org_id, name) DO NOTHING;

-- Orders: one row per order id, pointing at its customer.
INSERT INTO orders (org_id, order_id, customer_id, order_date)
SELECT s.org_id, s.order_id, c.customer_id, MIN(s.order_date)
FROM staging.sales_1nf s
JOIN customers c ON c.org_id = s.org_id AND c.email = s.customer_email
GROUP BY s.org_id, s.order_id, c.customer_id
ON CONFLICT (org_id, order_id) DO NOTHING;

-- Order items: the lines, with the sale price copied from the line.
INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
SELECT s.org_id, s.order_id, p.product_id, s.quantity, s.unit_price
FROM staging.sales_1nf s
JOIN products p ON p.org_id = s.org_id AND p.name = s.product_name
ON CONFLICT (org_id, order_id, product_id) DO NOTHING;
