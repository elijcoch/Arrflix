-- Free live TV lineups for several countries (scripts/live-lineup.mjs). Non-US channel IDs are
-- prefixed with the country ("ca.cbc-news"); a "_headers" row per country holds the request
-- headers Plex and Pluto TV need to serve that country's feeds.
ALTER TABLE live_fast_channels ADD COLUMN region TEXT NOT NULL DEFAULT 'us';
CREATE INDEX IF NOT EXISTS idx_live_fast_channels_region ON live_fast_channels(region, position);
