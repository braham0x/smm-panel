-- BillStack/PocketFi (2026-12-29): pending gateway payments (amount/customer
-- matching before credit) + per-customer dedicated gateway accounts.
CREATE TABLE IF NOT EXISTS gateway_payments (
  reference TEXT PRIMARY KEY,
  gateway TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  email TEXT,
  amount_kobo INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS gateway_accounts (
  customer_id TEXT NOT NULL,
  gateway TEXT NOT NULL,
  account_number TEXT,
  bank_name TEXT,
  account_name TEXT,
  merchant_reference TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (customer_id, gateway)
);
CREATE INDEX IF NOT EXISTS idx_gateway_accounts_merchant_ref
  ON gateway_accounts(gateway, merchant_reference);
