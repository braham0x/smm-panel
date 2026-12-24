-- Supplier balance monitor state (alert dedupe + daily summary gate).
CREATE TABLE IF NOT EXISTS supplier_balance_state (
  supplier TEXT PRIMARY KEY,
  balance REAL,
  currency TEXT,
  low INTEGER NOT NULL DEFAULT 0,
  checked_at_ms INTEGER NOT NULL DEFAULT 0,
  last_alert_at_ms INTEGER NOT NULL DEFAULT 0,
  last_summary_date TEXT,
  updated_at TEXT NOT NULL
);
