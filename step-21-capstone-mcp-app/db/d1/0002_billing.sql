-- Checkout session records (step 20) in the auth D1 control plane.
-- The Stripe webhook arrives with no tenant context; it finds the
-- company from this record, created when the signed-in admin
-- started checkout, never from Stripe metadata. Plans live in Neon.
CREATE TABLE IF NOT EXISTS billing_checkout_sessions (
  session_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL,
  plan TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS billing_subscriptions (
  subscription_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL
);
