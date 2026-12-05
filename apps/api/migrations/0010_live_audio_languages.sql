-- Audio languages a live stream's playlist declares (comma-separated ISO 639-1), used to keep
-- other countries' restreams of US channels away from English profiles.
ALTER TABLE live_stream_quality ADD COLUMN audio_langs TEXT;
