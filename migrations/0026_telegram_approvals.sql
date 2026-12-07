-- Telegram login approvals and link codes. Kept in D1, not KV: the bot's
-- webhook runs near Telegram's servers while the login page polls from the
-- user's region, and KV writes take up to a minute to show up elsewhere, so a
-- tap right after the message arrived found nothing ("expired").
CREATE TABLE IF NOT EXISTS telegram_tokens (
  id              TEXT PRIMARY KEY,           -- approve nonce or link code
  kind            TEXT NOT NULL CHECK(kind IN ('approve', 'link')),
  user_id         TEXT NOT NULL,
  challenge_token TEXT,                       -- approve: the pending 2FA challenge
  ip              TEXT,
  ua              TEXT,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'approved', 'used', 'denied', 'superseded')),
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_telegram_tokens_challenge ON telegram_tokens(challenge_token, status);
CREATE INDEX IF NOT EXISTS idx_telegram_tokens_user ON telegram_tokens(user_id, kind, status);
