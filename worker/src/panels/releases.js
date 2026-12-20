/**
 * Verify stores comparisons of the stable tag and default HEAD. Until a
 * comparison arrives, the webhook store only has commit timestamps and
 * branch membership, not parent links. Label those counts as estimates.
 */

import { RELEASE_COMMIT_THRESHOLD } from "../../../src/config.js";
import { viaPullRequestSql } from "../../../src/shared/commit-rules.js";
import { DEFAULT_ORG } from "../../../src/shared/analytics-rules.js";

const DAY = 86_400_000;

const LIVE = `
  live AS (
    SELECT name, default_branch, commits_since
      FROM repos
     WHERE archived = 0
  )`;

const repoUrl = (repo) => `https://github.com/${DEFAULT_ORG}/${repo}`;

const days = (now, iso) =>
  iso === null ? null : Math.floor((now - Date.parse(iso)) / DAY);

// Each GitHub comparison is scoped through repos, including zero-change
// results. Those must suppress stale local commits after a force push.
async function withComparisons(db, estimates, now) {
  const { results } = await db.prepare(`
    SELECT r.name, r.default_branch, m.value
      FROM repos r JOIN meta m ON m.key = 'release-range:' || r.name
     WHERE r.archived = 0`).all();
  const rows = new Map(estimates.map((r) => [r.repo, r]));
  for (const { name, default_branch, value } of results) {
    const { branch, range } = JSON.parse(value);
    if (!branch || branch !== default_branch) continue;
    if (range?.unverified && rows.get(name)?.tagName === range.tagName) continue;
    rows.delete(name);
    if (!range || (range.commitsAhead != null && range.commitsAhead < RELEASE_COMMIT_THRESHOLD)) continue;
    rows.set(name, {
      repo: name, repoUrl: repoUrl(name), defaultBranch: branch,
      ...range, threshold: RELEASE_COMMIT_THRESHOLD,
      daysSinceRelease: days(now, range.releasedAt),
    });
  }
  return [...rows.values()].sort((a, b) => b.commitsAhead - a.commitsAhead || a.repo.localeCompare(b.repo));
}

const OFF_SNAPSHOT_LINE = `
            AND NOT EXISTS (
                  SELECT 1 FROM release_snapshot_tags s
                   WHERE s.repo = rl.repo AND s.series IS NOT NULL
                     AND rl.tag_name GLOB s.series AND rl.tag_name <> s.base_tag
                     AND rl.published_at > s.since)`;

const ON_DEFAULT_BRANCH = `
            AND NOT EXISTS (
                  SELECT 1 FROM tag_commits t
                    JOIN repos rp ON rp.name = t.repo
                   WHERE t.repo = rl.repo AND t.tag_name = rl.tag_name
                     AND t.committed_at >= rp.commits_since
                     AND NOT EXISTS (SELECT 1 FROM commits m
                                      WHERE m.repo = t.repo AND m.sha = t.sha))`;

const FILTERS = [
  { table: "release_snapshot_tags", sql: OFF_SNAPSHOT_LINE },
  { table: "tag_commits", sql: ON_DEFAULT_BRANCH },
];

export async function needsRelease(db, now = Date.now()) {
  let filters = FILTERS;
  for (;;) {
    try {
      const rows = await needsReleaseRows(db, filters);
      return withComparisons(db, shapeNeedsRelease(rows, now), now);
    } catch (err) {
      const missing = filters.find((f) => String(err).includes(`no such table: ${f.table}`));
      if (!missing) throw err;
      filters = filters.filter((f) => f !== missing);
    }
  }
}

async function needsReleaseRows(db, filters) {
  const offLine = filters.map((f) => f.sql).join("");
  const tags = filters.some((f) => f.table === "tag_commits");
  const { results } = await db
    .prepare(
      `WITH ${LIVE},
       latest AS (
         SELECT repo, tag_name, published_at,
                ROW_NUMBER() OVER (PARTITION BY repo
                                   ORDER BY published_at DESC) AS rn
           FROM releases rl
          WHERE draft = 0 AND published_at IS NOT NULL AND prerelease = 0
            AND lower(tag_name) NOT LIKE '%-pre'${offLine}
       )
       SELECT l.name              AS repo,
              l.default_branch    AS default_branch,
              l.commits_since     AS commits_since,
              r.tag_name          AS tag_name,
              r.published_at      AS published_at,
              COUNT(*)            AS commits_ahead,
              SUM(1 - ${viaPullRequestSql("c", "p")}) AS direct_commits,
              MAX(CASE WHEN p.number IS NULL THEN ${viaPullRequestSql("c", "p")} ELSE 0 END) AS unmatched_pr,
              json_group_array(CASE WHEN p.number IS NOT NULL AND c.via_pr IS NOT 0
                                    THEN json_object('number', p.number, 'title', p.title, 'author', p.author)
                               END) AS prs
         FROM commits c
         JOIN live l     ON l.name = c.repo
         JOIN latest r   ON r.repo = c.repo AND r.rn = 1
         ${tags ? "LEFT JOIN tag_commits t ON t.repo = r.repo AND t.tag_name = r.tag_name" : ""}
         LEFT JOIN pull_requests p
                ON p.repo = c.repo AND p.merge_commit_sha = c.sha
        WHERE c.committed_at > ${tags ? "COALESCE(t.committed_at, r.published_at) AND c.sha IS NOT t.sha" : "r.published_at"}
        GROUP BY l.name, l.default_branch, l.commits_since,
                 r.tag_name, r.published_at
       HAVING COUNT(*) >= ?1
        ORDER BY commits_ahead DESC, repo`,
    )
    .bind(RELEASE_COMMIT_THRESHOLD)
    .all();
  return results;
}

function shapeNeedsRelease(results, now) {
  return results.map((r) => {
    return {
      repo: r.repo,
      repoUrl: repoUrl(r.repo),
      defaultBranch: r.default_branch,
      tagName: r.tag_name,
      releaseUrl: `${repoUrl(r.repo)}/releases/tag/${r.tag_name}`,
      releasedAt: r.published_at,
      isPrerelease: false,
      commitsAhead: r.commits_ahead,
      directCommits: r.direct_commits,
      threshold: RELEASE_COMMIT_THRESHOLD,
      commitsAheadApprox: true,
      unverified: true,
      daysSinceRelease: days(now, r.published_at),
      prs: unreleasedPrs(r.prs),
      unmatchedPr: Boolean(r.unmatched_pr),
    };
  });
}

// What the page's custom exclusions test. `unmatchedPr` is a commit that came
// through a PR the store can't name (a rebase or merge-commit merge), so no
// rule can rule it out.
function unreleasedPrs(raw) {
  let list;
  try {
    list = JSON.parse(raw || "[]");
  } catch {
    return [];
  }
  return list
    .filter(Boolean)
    .map((p) => ({ number: p.number, title: p.title ?? "", author: p.author ?? null }))
    .sort((a, b) => a.number - b.number);
}

export const RELEASE_PANELS = { needsRelease };
