-- Measured picture quality of live TV streams (best HLS variant height), so channels below a
-- profile's minimum can be hidden and their low variants dropped.
-- height: >0 measured; 0 = the source doesn't say; -1 = not answering; -2 = audio only.
CREATE TABLE IF NOT EXISTS live_stream_quality (
  url_hash TEXT PRIMARY KEY,
  height INTEGER NOT NULL,
  -- Video codec of the best variant (e.g. avc1.640028, hvc1.1.6.L120.B0), when stated.
  video_codec TEXT,
  checked_at INTEGER NOT NULL
);

-- Per-channel summary: best height seen, and whether every stream has been measured.
CREATE TABLE IF NOT EXISTS live_channel_quality (
  channel_id TEXT PRIMARY KEY,
  addon_id TEXT NOT NULL,
  best_height INTEGER NOT NULL,
  complete INTEGER NOT NULL DEFAULT 0,
  checked_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_live_channel_quality_addon ON live_channel_quality(addon_id);
