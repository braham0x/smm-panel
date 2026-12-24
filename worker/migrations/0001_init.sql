-- Zorva Worker D1 schema. Apply: wrangler d1 migrations apply zorva-db
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  salt TEXT NOT NULL,
  iterations INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS wallets (
  customer_id TEXT PRIMARY KEY,
  user_id TEXT,
  email TEXT,
  balance_kobo INTEGER NOT NULL DEFAULT 0,
  paystack_customer_code TEXT,
  virtual_account_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wallets_email ON wallets(lower(email));
CREATE INDEX IF NOT EXISTS idx_wallets_paystack ON wallets(paystack_customer_code);
-- Ledger reference is the idempotency key: one reference = one money move.
CREATE TABLE IF NOT EXISTS ledger (
  reference TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('credit','debit')),
  amount_kobo INTEGER NOT NULL CHECK(amount_kobo > 0),
  balance_after_kobo INTEGER,
  channel TEXT,
  event TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ledger_customer ON ledger(customer_id, created_at);
CREATE TABLE IF NOT EXISTS unclaimed_credits (
  reference TEXT PRIMARY KEY,
  amount_kobo INTEGER NOT NULL,
  email TEXT, channel TEXT, event TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  idempotency_key TEXT,
  supplier_order_id INTEGER,
  service INTEGER NOT NULL,
  service_name TEXT,
  link TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  charge_usd REAL,
  charge_ngn REAL,
  price_kobo INTEGER NOT NULL,
  refunded_kobo INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'Pending',
  remains INTEGER,
  start_count INTEGER,
  refill_order_id INTEGER,
  contact TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(customer_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id, created_at);
CREATE TABLE IF NOT EXISTS crypto_invoices (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  email TEXT,
  chain TEXT NOT NULL,
  base_usd REAL NOT NULL,
  amount_milli_usd INTEGER NOT NULL,
  amount_raw TEXT NOT NULL,
  credit_kobo INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  tx_hash TEXT,
  tx_log_index INTEGER,
  tx_block INTEGER,
  from_address TEXT,
  paid_late INTEGER NOT NULL DEFAULT 0,
  confirmations_seen INTEGER NOT NULL DEFAULT 0,
  created_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  paid_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_crypto_chain_status ON crypto_invoices(chain, status);
CREATE INDEX IF NOT EXISTS idx_crypto_amount ON crypto_invoices(chain, amount_raw, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_crypto_tx ON crypto_invoices(tx_hash, tx_log_index) WHERE tx_hash IS NOT NULL;
CREATE TABLE IF NOT EXISTS chain_state (
  chain TEXT PRIMARY KEY,
  last_scanned_block INTEGER,
  last_signature TEXT,
  token_account TEXT
);
CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  order_id TEXT,
  category TEXT NOT NULL,
  priority TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  messages_json TEXT NOT NULL,
  first_response_at TEXT,
  resolved_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tickets_status ON support_tickets(status, created_at);
CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS services_cache (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  fetched_at INTEGER NOT NULL,
  services_json TEXT NOT NULL
);
