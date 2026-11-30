-- D6.2: named referrer / how-heard capture when signup has no referral_token
ALTER TABLE user_attributions
  ADD COLUMN IF NOT EXISTS named_referrer TEXT,
  ADD COLUMN IF NOT EXISTS how_heard TEXT,
  ADD COLUMN IF NOT EXISTS referrer_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_user_attributions_referrer_user
  ON user_attributions(referrer_user_id);

ALTER TABLE promoter_applications
  ADD COLUMN IF NOT EXISTS named_referrer TEXT,
  ADD COLUMN IF NOT EXISTS how_heard TEXT;
