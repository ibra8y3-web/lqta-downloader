-- LQTA schema (spec section 13) for Cloudflare D1 (SQLite). Times are unix milliseconds.
-- Columns marked "extra" are additions needed by the Workers design.

CREATE TABLE users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  telegram_id INTEGER NOT NULL,
  username TEXT,
  first_name TEXT,
  language TEXT NOT NULL DEFAULT 'ar' CHECK (language IN ('ar','en')),
  account_status TEXT NOT NULL DEFAULT 'active' CHECK (account_status IN ('active','suspended')),
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),               -- extra
  privacy_accepted_at INTEGER,                                                      -- extra
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
  updated_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);
CREATE UNIQUE INDEX uq_users_telegram_id ON users(telegram_id);

CREATE TABLE user_settings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  default_quality TEXT NOT NULL DEFAULT 'best',
  preferred_video_format TEXT NOT NULL DEFAULT 'mp4',
  preferred_audio_format TEXT NOT NULL DEFAULT 'mp3',
  notifications_enabled INTEGER NOT NULL DEFAULT 1 CHECK (notifications_enabled IN (0,1)),
  auto_save INTEGER NOT NULL DEFAULT 1 CHECK (auto_save IN (0,1)),
  language TEXT,
  updated_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);

CREATE TABLE sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  adapter_name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0,1)),
  supported_features TEXT NOT NULL DEFAULT '{}',
  configuration TEXT NOT NULL DEFAULT '{}',
  last_checked_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);
INSERT INTO sources (name, adapter_name, supported_features) VALUES
  ('direct_http', 'direct_http', '{"url":true,"progress":"proxy-mode-only"}'),
  ('telegram_file', 'telegram_file', '{"receive":true,"resend":true}');

CREATE TABLE download_jobs (
  id TEXT PRIMARY KEY,                                   -- random UUID, not enumerable
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id INTEGER REFERENCES sources(id) ON DELETE SET NULL,
  original_url TEXT,
  canonical_url TEXT,
  content_title TEXT,
  content_type TEXT,
  requested_format TEXT,
  requested_quality TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN
    ('pending','analyzing','queued','downloading','processing','uploading','completed','failed','cancelled')),
  progress REAL NOT NULL DEFAULT 0 CHECK (progress >= 0 AND progress <= 1),
  downloaded_bytes INTEGER NOT NULL DEFAULT 0,
  total_bytes INTEGER,
  speed REAL,
  error_code TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
  started_at INTEGER,
  completed_at INTEGER,
  idempotency_key TEXT UNIQUE,                           -- extra: no duplicate jobs on retried requests
  chat_id INTEGER,                                       -- extra
  message_id INTEGER,                                    -- extra: the message edited with progress
  delivery_mode TEXT,                                    -- extra: url | proxy | telegram_file
  attempts INTEGER NOT NULL DEFAULT 0,                   -- extra
  locked_at INTEGER,                                     -- extra: lease heartbeat
  retry_at INTEGER,                                      -- extra
  source_data TEXT NOT NULL DEFAULT '{}'                 -- extra: JSON
);
CREATE INDEX ix_download_jobs_user_id ON download_jobs(user_id);
CREATE INDEX ix_download_jobs_status_created_at ON download_jobs(status, created_at);

CREATE TABLE folders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  parent_id INTEGER REFERENCES folders(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);
CREATE INDEX ix_folders_user_id ON folders(user_id);

-- Files are never stored by LQTA. A row points at a Telegram file_id (spec: S3 storage replaced
-- by Telegram itself). storage_key is kept for the schema but stays NULL on this deployment.
CREATE TABLE files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  job_id TEXT REFERENCES download_jobs(id) ON DELETE SET NULL,
  storage_key TEXT,
  original_name TEXT NOT NULL,
  stored_name TEXT,
  mime_type TEXT,
  extension TEXT,
  file_size INTEGER,
  checksum TEXT,
  duration REAL,
  width INTEGER,
  height INTEGER,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000),
  expires_at INTEGER,
  category TEXT NOT NULL DEFAULT 'other' CHECK (category IN
    ('videos','music','images','documents','archives','applications','other')),   -- extra
  folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,                    -- extra
  telegram_file_id TEXT NOT NULL,                                                 -- extra
  telegram_file_unique_id TEXT,                                                   -- extra
  telegram_kind TEXT NOT NULL DEFAULT 'document' CHECK (telegram_kind IN
    ('document','video','audio','photo','voice','animation','video_note'))        -- extra
);
CREATE INDEX ix_files_user_id_category ON files(user_id, category);
CREATE INDEX ix_files_user_id_created_at ON files(user_id, created_at);
CREATE INDEX ix_files_job_id ON files(job_id);
CREATE INDEX ix_files_expires_at ON files(expires_at);
CREATE UNIQUE INDEX uq_files_user_unique ON files(user_id, telegram_file_unique_id) WHERE telegram_file_unique_id IS NOT NULL;

CREATE TABLE job_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL REFERENCES download_jobs(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  event_message TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);
CREATE INDEX ix_job_events_job_id_created_at ON job_events(job_id, created_at);

CREATE TABLE subscriptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id INTEGER REFERENCES sources(id) ON DELETE SET NULL,
  watch_url TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  configuration TEXT NOT NULL DEFAULT '{}',
  last_checked_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);
CREATE INDEX ix_subscriptions_user_id ON subscriptions(user_id);

CREATE TABLE audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  administrator_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);

-- Ownership constraints: a file may only sit in its owner's folders and point at its owner's jobs.
CREATE TRIGGER trg_files_owner_ins BEFORE INSERT ON files
WHEN (NEW.folder_id IS NOT NULL AND (SELECT user_id FROM folders WHERE id = NEW.folder_id) IS NOT NEW.user_id)
  OR (NEW.job_id IS NOT NULL AND (SELECT user_id FROM download_jobs WHERE id = NEW.job_id) IS NOT NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'ownership violation'); END;
CREATE TRIGGER trg_files_owner_upd BEFORE UPDATE OF folder_id, job_id, user_id ON files
WHEN (NEW.folder_id IS NOT NULL AND (SELECT user_id FROM folders WHERE id = NEW.folder_id) IS NOT NEW.user_id)
  OR (NEW.job_id IS NOT NULL AND (SELECT user_id FROM download_jobs WHERE id = NEW.job_id) IS NOT NEW.user_id)
BEGIN SELECT RAISE(ABORT, 'ownership violation'); END;
CREATE TRIGGER trg_folders_owner_ins BEFORE INSERT ON folders
WHEN NEW.parent_id IS NOT NULL AND (SELECT user_id FROM folders WHERE id = NEW.parent_id) IS NOT NEW.user_id
BEGIN SELECT RAISE(ABORT, 'ownership violation'); END;

-- Runtime support tables (extra)
CREATE TABLE processed_updates (          -- Telegram retries webhooks; each update runs once
  update_id INTEGER PRIMARY KEY,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);
CREATE TABLE pending_actions (            -- link previews waiting for the user's confirmation
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);
CREATE TABLE system_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER) * 1000)
);

-- every analysed link, including failures that never became a job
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
