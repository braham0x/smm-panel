-- ZPay settlement ledger + richer merchant onboarding (2027-01-01).
-- Payouts are manual in beta: merchant requests, Braham pays from the
-- receiving wallet, then marks paid with the tx hash. Balance available =
-- paid invoice net - payouts (requested + paid). Rejected frees the amount.
CREATE TABLE IF NOT EXISTS zpay_payouts (
  id TEXT PRIMARY KEY,
  merchant_id TEXT NOT NULL,
  amount_milli_usd INTEGER NOT NULL,
  network TEXT NOT NULL,
  address TEXT NOT NULL,
  reference TEXT,
  status TEXT NOT NULL DEFAULT 'requested',
  tx_hash TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  decided_at TEXT,
  UNIQUE(merchant_id, reference)
);
CREATE INDEX IF NOT EXISTS idx_zpay_payouts_merchant
  ON zpay_payouts(merchant_id, status, created_at);
ALTER TABLE zpay_merchants ADD COLUMN payout_network TEXT;
ALTER TABLE zpay_merchants ADD COLUMN website TEXT;
ALTER TABLE zpay_merchants ADD COLUMN use_case TEXT;
ALTER TABLE zpay_merchants ADD COLUMN rejected_at TEXT;
