-- Google sign-in: link a Google account (stable `sub` claim) to a user.
-- Google-only users get random dummy password_hash/salt values, so the
-- NOT NULL columns stay and password login can never match them.
-- NOTE: ALTER TABLE ADD COLUMN is not idempotent; deploy.py checks
-- PRAGMA table_info(users) and only applies this file when google_sub
-- is missing. Fresh DBs apply 0001 then 0002.
ALTER TABLE users ADD COLUMN google_sub TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub
  ON users(google_sub) WHERE google_sub IS NOT NULL;
-- Short-lived OAuth flow state (single-use, 10 min): CSRF state hash,
-- id_token nonce, PKCE code_verifier.
CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  nonce TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
