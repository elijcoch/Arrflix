ALTER TABLE live_stream_quality ADD COLUMN format TEXT;

-- Initialize this key once on the primary database, including when two Worker regions start together.
CREATE TABLE IF NOT EXISTS live_relay_key (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  secret TEXT NOT NULL
);
