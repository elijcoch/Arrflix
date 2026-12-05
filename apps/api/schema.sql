-- Arrflix D1 (SQLite) Canonical Schema
-- Authoritative migration lives in migrations/0001_initial.sql.

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  email TEXT COLLATE NOCASE,
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  used_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  expires_at TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  used_at TEXT,
  note TEXT,
  claim_mode TEXT NOT NULL DEFAULT 'legacy' CHECK (claim_mode IN ('legacy', 'link')),
  claim_id TEXT
);

CREATE TABLE IF NOT EXISTS profiles (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  avatar_url TEXT NOT NULL,
  is_kids INTEGER NOT NULL DEFAULT 0 CHECK (is_kids IN (0, 1)),
  is_admin_profile INTEGER NOT NULL DEFAULT 0 CHECK (is_admin_profile IN (0, 1)),
  pin_hash TEXT,
  preferences TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS profile_pin_attempts (
  profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS watch_history (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  tmdb_id INTEGER NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
  season INTEGER,
  episode INTEGER,
  progress_seconds INTEGER NOT NULL DEFAULT 0,
  duration_seconds INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  title TEXT,
  poster_path TEXT,
  backdrop_path TEXT,
  episode_name TEXT
);

CREATE TABLE IF NOT EXISTS my_list (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  tmdb_id INTEGER NOT NULL,
  media_type TEXT NOT NULL CHECK (media_type IN ('movie', 'tv')),
  added_at TEXT NOT NULL DEFAULT (datetime('now')),
  title TEXT,
  poster_path TEXT,
  backdrop_path TEXT,
  vote_average REAL,
  release_date TEXT,
  UNIQUE (profile_id, tmdb_id, media_type)
);

CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);
CREATE INDEX IF NOT EXISTS idx_invites_token ON invites(token);
CREATE INDEX IF NOT EXISTS idx_profiles_user_id ON profiles(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_profiles_admin ON profiles(is_admin_profile) WHERE is_admin_profile = 1;
CREATE UNIQUE INDEX IF NOT EXISTS idx_watch_history_unique
  ON watch_history(profile_id, tmdb_id, media_type, COALESCE(season, -1), COALESCE(episode, -1));
CREATE INDEX IF NOT EXISTS idx_watch_history_profile_updated
  ON watch_history(profile_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_my_list_profile_added
  ON my_list(profile_id, added_at DESC);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS login_codes (
  email TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  sent_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pairing_codes (
  code_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_attempts (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS live_addons (
  id TEXT PRIMARY KEY,
  manifest_url TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS live_stream_quality (
  url_hash TEXT PRIMARY KEY,
  height INTEGER NOT NULL,
  video_codec TEXT,
  checked_at INTEGER NOT NULL,
  format TEXT,
  audio_langs TEXT
);

CREATE TABLE IF NOT EXISTS live_channel_quality (
  channel_id TEXT PRIMARY KEY,
  addon_id TEXT NOT NULL,
  best_height INTEGER NOT NULL,
  complete INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_live_channel_quality_addon ON live_channel_quality(addon_id);

CREATE TABLE IF NOT EXISTS live_relay_key (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  secret TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS live_guide_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  xmltv_url TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS live_fast_channels (
  id TEXT PRIMARY KEY,
  position INTEGER NOT NULL,
  data TEXT NOT NULL,
  region TEXT NOT NULL DEFAULT 'us'
);
CREATE INDEX IF NOT EXISTS idx_live_fast_channels_region ON live_fast_channels(region, position);
CREATE TABLE IF NOT EXISTS live_fast_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generated_at INTEGER NOT NULL
);
