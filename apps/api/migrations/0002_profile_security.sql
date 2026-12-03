ALTER TABLE profiles ADD COLUMN is_admin_profile INTEGER NOT NULL DEFAULT 0 CHECK (is_admin_profile IN (0, 1));
ALTER TABLE profiles ADD COLUMN pin_hash TEXT;

-- The owner's admin profile is created by the Worker on first sign-in (see OWNER_EMAIL).
CREATE UNIQUE INDEX idx_profiles_admin ON profiles(is_admin_profile) WHERE is_admin_profile = 1;

CREATE TABLE profile_pin_attempts (
  profile_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
  window_start INTEGER NOT NULL,
  attempts INTEGER NOT NULL
);
