-- ZPay for Business: merchants accept USDT via Zorva infrastructure.
CREATE TABLE IF NOT EXISTS zpay_merchants (
  id TEXT PRIMARY KEY,
  business_name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE,
  webhook_url TEXT,
  payout_address TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  api_key_hash TEXT UNIQUE,
  webhook_secret TEXT,
  fee_bps INTEGER NOT NULL DEFAULT 100,
  created_at TEXT NOT NULL,
  approved_at TEXT
);
CREATE TABLE IF NOT EXISTS zpay_webhook_deliveries (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  invoice_id TEXT NOT NULL,
  event TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_ms INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT,
  UNIQUE(invoice_id, event)
);
CREATE INDEX IF NOT EXISTS idx_zpay_deliveries_due
  ON zpay_webhook_deliveries(status, next_attempt_ms);
ALTER TABLE crypto_invoices ADD COLUMN merchant_id TEXT;
ALTER TABLE crypto_invoices ADD COLUMN merchant_reference TEXT;
ALTER TABLE crypto_invoices ADD COLUMN metadata_json TEXT;
ALTER TABLE crypto_invoices ADD COLUMN fee_milli_usd INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX IF NOT EXISTS idx_crypto_merchant_ref
  ON crypto_invoices(merchant_id, merchant_reference) WHERE merchant_id IS NOT NULL;
