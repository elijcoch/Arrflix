-- Stremio-compatible addons that provide live TV channels (managed in the admin dashboard).
CREATE TABLE IF NOT EXISTS live_addons (
  id TEXT PRIMARY KEY,
  manifest_url TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
