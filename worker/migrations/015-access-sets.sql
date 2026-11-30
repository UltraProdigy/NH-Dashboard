-- Which private repos each org member can see, for the public dashboard's
-- per-person versions of the panels. Written by the recompute from the
-- Permissions snapshot.
--
--   cd worker && npx wrangler d1 execute nh-dashboard --remote --file migrations/015-access-sets.sql
--
-- Until it runs, the recompute skips the versions and says why in its result.
CREATE TABLE IF NOT EXISTS access_sets (
  key               TEXT PRIMARY KEY,
  repos             TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS member_access (
  login             TEXT PRIMARY KEY COLLATE NOCASE,
  set_key           TEXT NOT NULL
);
