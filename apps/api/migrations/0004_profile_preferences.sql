-- Per-profile playback preferences (JSON, see PlaybackPreferences in @arrflix/shared).
ALTER TABLE profiles ADD COLUMN preferences TEXT;
