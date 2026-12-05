-- "Free US TV": US channels of Samsung TV Plus, Plex, The Roku Channel and Pluto TV, written by
-- scripts/live-lineup.mjs (run by `npm run deploy`). data: JSON { name, logo, description, genre, sources }.
CREATE TABLE IF NOT EXISTS live_fast_channels (
  id TEXT PRIMARY KEY,
  position INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS live_fast_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  generated_at INTEGER NOT NULL
);
