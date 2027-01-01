-- What a client's website is built on. Site care (the Do Action: Care plugin,
-- updates, backups) only applies to 'wordpress'; every other platform gets the
-- platform-agnostic checks in `site_checks` and is never "not connected".
ALTER TABLE clients ADD COLUMN platform TEXT NOT NULL DEFAULT 'wordpress'
  CHECK(platform IN ('wordpress', 'nextjs', 'static', 'shopify', 'wix', 'other'));

-- Latest daily check of a client's website, one row per client.
CREATE TABLE IF NOT EXISTS site_checks (
  client_id TEXT PRIMARY KEY REFERENCES clients(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  checked_at INTEGER NOT NULL,
  http_status INTEGER,            -- NULL = no answer
  response_ms INTEGER,
  error TEXT,                     -- short reason when the site did not answer 2xx/3xx
  ssl_expires_at INTEGER,         -- from certificate transparency; NULL = unknown
  domain_expires_at INTEGER,      -- from RDAP; NULL = unknown (some TLDs, e.g. .th, have no RDAP)
  domain_checked_at INTEGER,      -- RDAP/CT are looked up at most once a day
  alerted TEXT                    -- JSON: alert keys already sent, so each goes out once
);
