-- The main dashboard's own sign-in: each member's GitHub user id and tier next
-- to their access set, and the sessions. Run once, after 015:
--
--   cd worker && npx wrangler d1 execute nh-dashboard --remote --file migrations/016-dashboard-login.sql
--
-- Until it runs, the recompute reports failed.access and builds no new versions.
ALTER TABLE member_access ADD COLUMN user_id INTEGER;
ALTER TABLE member_access ADD COLUMN tier TEXT;
CREATE INDEX IF NOT EXISTS member_access_user ON member_access (user_id);

CREATE TABLE IF NOT EXISTS sessions (
  id                TEXT PRIMARY KEY,
  user_id           INTEGER NOT NULL,
  login             TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  expires_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions (user_id, created_at);
CREATE INDEX IF NOT EXISTS sessions_expiry ON sessions (expires_at);
