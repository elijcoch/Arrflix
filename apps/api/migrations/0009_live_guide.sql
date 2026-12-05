CREATE TABLE IF NOT EXISTS live_guide_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  xmltv_url TEXT NOT NULL
);
