-- 0004: Third normal form (3NF).
--
-- Rule: no column depends on another non-key column. Every fact lives
-- in the table it describes. Columns that break it: products.category.
-- A product's category is a fact about the category, not about the
-- product, and it depends on the product name (a non-key column in the
-- products table as built in 0003), not on the product id. If a
-- category were ever renamed, every product row would have to change.
--
-- Fix: categories becomes its own table, and products points at it
-- with (org_id, category_id). The category id is built from the name
-- ('CAT-pantry', 'CAT-personal-care'), so the same category always
-- gets the same id in every company.
--
-- This migration also adds the one product nobody ordered yet:
-- Instant Noodles 8-pack. The flat table could never hold it, because
-- a product only exists on an order line there. That is the insert
-- anomaly, and products_never_ordered proves the normalized design
-- does not have it.
--
-- Two small indexes finish the schema: orders by date (every monthly
-- question filters on it) and order items by product (top_products
-- joins on it).

CREATE TABLE IF NOT EXISTS categories (
  org_id TEXT NOT NULL,
  category_id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (org_id, category_id),
  UNIQUE (org_id, name)
);

INSERT INTO categories (org_id, category_id, name)
SELECT DISTINCT org_id, 'CAT-' || lower(replace(category, ' ', '-')), category
FROM products
ON CONFLICT (org_id, name) DO NOTHING;

ALTER TABLE products ADD COLUMN IF NOT EXISTS category_id TEXT;

UPDATE products
SET category_id = c.category_id
FROM categories c
WHERE c.org_id = products.org_id AND c.name = products.category;

ALTER TABLE products ALTER COLUMN category_id SET NOT NULL;

ALTER TABLE products
ADD CONSTRAINT products_category_fk
FOREIGN KEY (org_id, category_id) REFERENCES categories (org_id, category_id);

ALTER TABLE products DROP COLUMN IF EXISTS category;

-- The catalog product nobody ordered yet (insert anomaly proof).
INSERT INTO products (org_id, product_id, name, category_id, unit_price)
SELECT org_id, 'PROD-' || nextval('products_seq')::text, 'Instant Noodles 8-pack', category_id, 520
FROM categories
WHERE name = 'Pantry'
ON CONFLICT (org_id, name) DO NOTHING;

CREATE INDEX IF NOT EXISTS orders_order_date_idx ON orders (order_date);
CREATE INDEX IF NOT EXISTS order_items_product_idx ON order_items (org_id, product_id);
