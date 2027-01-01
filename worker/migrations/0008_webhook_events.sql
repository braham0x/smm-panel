-- Webhook attempt log (2027-01-01): BillStack transfers landed but no
-- credit and no trace. Log every gateway webhook outcome (never secrets)
-- so reconciliation is possible, like mature panels' payment logs.
CREATE TABLE IF NOT EXISTS webhook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  gateway TEXT NOT NULL,
  outcome TEXT NOT NULL,
  event TEXT,
  reference TEXT,
  merchant_reference TEXT,
  account_number TEXT,
  amount_kobo INTEGER,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_events_created
  ON webhook_events(gateway, created_at);
