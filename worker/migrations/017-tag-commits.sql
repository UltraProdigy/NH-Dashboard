-- The commit each tag points at, so releases cut from another branch stop
-- counting as the default branch's latest. Run once:
--
--   cd worker && npx wrangler d1 execute nh-dashboard --remote --file migrations/017-tag-commits.sql
--
-- Until it runs, tag pushes are skipped and every release counts as before.
-- The backfill fills it for releases that already exist.
CREATE TABLE IF NOT EXISTS tag_commits (
  repo              TEXT NOT NULL,
  tag_name          TEXT NOT NULL,
  sha               TEXT NOT NULL,
  committed_at      TEXT,
  PRIMARY KEY (repo, tag_name)
);
