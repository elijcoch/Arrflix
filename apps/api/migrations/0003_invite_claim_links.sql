ALTER TABLE invites ADD COLUMN note TEXT;
ALTER TABLE invites ADD COLUMN claim_mode TEXT NOT NULL DEFAULT 'legacy' CHECK (claim_mode IN ('legacy', 'link'));
ALTER TABLE invites ADD COLUMN claim_id TEXT;
