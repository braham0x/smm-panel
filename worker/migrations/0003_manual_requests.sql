-- Manual fulfilment requests (e.g. Telegram Subscribers, fulfilled by hand).
CREATE TABLE IF NOT EXISTS manual_requests (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL DEFAULT 'telegram_subscribers',
  channel TEXT NOT NULL,
  target INTEGER NOT NULL,
  current_subscribers INTEGER,
  contact TEXT NOT NULL,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'received',
  alert_sent INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_manual_requests_created ON manual_requests(created_at);
