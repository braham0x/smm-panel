-- ZPay hardening from external review (2027-01-01): merchant country +
-- terms acceptance, payout-address change timestamp (24h payout hold),
-- watcher last-polled/error for monitoring.
ALTER TABLE zpay_merchants ADD COLUMN country TEXT;
ALTER TABLE zpay_merchants ADD COLUMN terms_accepted_at TEXT;
ALTER TABLE zpay_merchants ADD COLUMN payout_address_changed_at TEXT;
ALTER TABLE chain_state ADD COLUMN last_polled_ms INTEGER;
ALTER TABLE chain_state ADD COLUMN last_error TEXT;
