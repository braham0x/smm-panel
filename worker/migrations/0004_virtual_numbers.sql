-- Virtual numbers (GrizzlySMS, SMS-Activate-compatible). Idempotent.
CREATE TABLE IF NOT EXISTS vn_orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  idempotency_key TEXT,
  supplier TEXT NOT NULL DEFAULT 'grizzly',
  supplier_activation_id TEXT,
  country TEXT NOT NULL,
  country_name TEXT,
  service TEXT NOT NULL,
  service_name TEXT,
  phone_number TEXT,
  sms_code TEXT,
  cost_usd REAL,
  price_credits INTEGER NOT NULL,
  price_kobo INTEGER NOT NULL,
  refunded_kobo INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'created',
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_vn_customer ON vn_orders(customer_id, created_at_ms);
CREATE INDEX IF NOT EXISTS idx_vn_status_expiry ON vn_orders(status, expires_at_ms);
CREATE TABLE IF NOT EXISTS vn_cache (
  key TEXT PRIMARY KEY,
  fetched_at INTEGER NOT NULL,
  json TEXT NOT NULL
);
