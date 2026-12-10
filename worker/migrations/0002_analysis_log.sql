-- Every link the bot analysed, including the ones that failed before any job existed.
-- Without this a refusal like "E_NOT_DOWNLOADABLE" left no trace of the URL it was about.
CREATE TABLE IF NOT EXISTS analysis_attempts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER,
  chat_id INTEGER,
  url TEXT NOT NULL,
  host TEXT,
  adapter TEXT,
  outcome TEXT NOT NULL,
  error_code TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_analysis_attempts_created ON analysis_attempts(created_at DESC);
