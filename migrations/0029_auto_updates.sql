-- Scheduled (automatic) updates. Schedule and level live in app_settings
-- (auto_update_*); each site opts in, and can exclude items it must never
-- update by itself.
ALTER TABLE sites ADD COLUMN auto_update INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sites ADD COLUMN auto_update_skip TEXT;   -- JSON array of "kind:slug"

-- One row per run (scheduled or started by hand). Jobs of a run carry
-- created_by = 'auto:<run id>'.
CREATE TABLE IF NOT EXISTS auto_update_runs (
  id           TEXT PRIMARY KEY,
  trigger      TEXT NOT NULL CHECK(trigger IN ('schedule', 'manual')),
  started_by   TEXT,                 -- user id for manual runs
  started_at   INTEGER NOT NULL,
  sites        INTEGER NOT NULL DEFAULT 0,
  queued       INTEGER NOT NULL DEFAULT 0,
  skipped      TEXT,                 -- JSON [{host, reason}]
  finished_at  INTEGER,              -- all its jobs done (or given up)
  summary      TEXT,                 -- JSON counts per status
  ai_analysis  TEXT                  -- Claude's reading of failed/rolled-back jobs
);
CREATE INDEX IF NOT EXISTS idx_auto_update_runs_started ON auto_update_runs(started_at);
