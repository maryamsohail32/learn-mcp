-- 0002: First normal form (1NF).
--
-- Rule: every cell holds exactly one value, and there are no repeating
-- groups. Columns that break it: product_name, which holds several
-- products in one cell on 3 rows (for example
-- 'Basmati Rice 5kg; Cooking Oil 1L'), and quantity and unit_price on
-- those rows, which describe several products at once.
--
-- Fix: staging.sales_1nf has one row per product on an order. The
-- multi-product cells are split with split_part, one row per part.
-- Each split row takes the product's standard price and category from
-- its single-product rows. The standard price is the lowest price the
-- product ever sold at: the 900-rupee Cooking Oil rows are the update
-- anomaly, not the catalog price. Each split row has quantity 1, so
-- the split rows add up to exactly the combined cell's line total
-- (1450 + 850 = 2300), and the year's total revenue does not change.
--
-- What 1NF does NOT fix: the customer's details are still repeated on
-- every row, and the product's details are still repeated on every
-- row. That is the 2NF problem, next migration.

CREATE TABLE IF NOT EXISTS staging.sales_1nf (
  org_id TEXT NOT NULL,
  order_id TEXT NOT NULL,
  order_date DATE NOT NULL,
  customer_name TEXT NOT NULL,
  customer_email TEXT NOT NULL,
  customer_city TEXT NOT NULL,
  product_name TEXT NOT NULL,
  product_category TEXT NOT NULL,
  unit_price NUMERIC(10,2) NOT NULL,
  quantity INTEGER NOT NULL,
  line_total NUMERIC(10,2) NOT NULL,
  PRIMARY KEY (org_id, order_id, product_name)
);

-- The standard price and category for each product are looked up
-- from its single-product rows in a small subquery in each part
-- below, so the statements stay simple enough to run anywhere.
INSERT INTO staging.sales_1nf
  (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity, line_total)
SELECT org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity, line_total
FROM staging.flat_sales
WHERE product_name NOT LIKE '%;%'
ON CONFLICT (org_id, order_id, product_name) DO NOTHING;

INSERT INTO staging.sales_1nf
  (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity, line_total)
SELECT fs.org_id, fs.order_id, fs.order_date, fs.customer_name, fs.customer_email, fs.customer_city,
  split_part(fs.product_name, '; ', 1), s.std_category, s.std_price, 1, s.std_price
FROM staging.flat_sales fs
JOIN (
  SELECT product_name, MIN(unit_price) AS std_price, MIN(product_category) AS std_category
  FROM staging.flat_sales
  WHERE product_name NOT LIKE '%;%'
  GROUP BY product_name
) s ON s.product_name = split_part(fs.product_name, '; ', 1)
WHERE fs.product_name LIKE '%;%'
ON CONFLICT (org_id, order_id, product_name) DO NOTHING;

INSERT INTO staging.sales_1nf
  (org_id, order_id, order_date, customer_name, customer_email, customer_city, product_name, product_category, unit_price, quantity, line_total)
SELECT fs.org_id, fs.order_id, fs.order_date, fs.customer_name, fs.customer_email, fs.customer_city,
  split_part(fs.product_name, '; ', 2), s.std_category, s.std_price, 1, s.std_price
FROM staging.flat_sales fs
JOIN (
  SELECT product_name, MIN(unit_price) AS std_price, MIN(product_category) AS std_category
  FROM staging.flat_sales
  WHERE product_name NOT LIKE '%;%'
  GROUP BY product_name
) s ON s.product_name = split_part(fs.product_name, '; ', 2)
WHERE fs.product_name LIKE '%;%'
ON CONFLICT (org_id, order_id, product_name) DO NOTHING;
