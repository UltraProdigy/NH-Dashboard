/**
 * Check the Dream Panel's instant cards against GitHub, and repair the rows
 * underneath them that are wrong.
 *
 * Everything else here trusts the webhook to have said what happened. This asks
 * GitHub directly, in both directions:
 *
 *   - every PR the two review cards are listing is looked up, so one that was
 *     merged or closed behind a lost delivery comes off;
 *   - GitHub's own `review:approved` and `review:changes_requested` searches are
 *     run, so one the cards should be listing and are not goes on;
 *   - verify stable tags against default heads, even for missed pushes.
 */

import { isPre, published, releaseFields, releaseListFields, stableRange } from "../../src/shared/release-range.js";
import { inSeries } from "../../web/js/release-tags.js";
import { scopedDb } from "./scope.js";
import { PR_COLUMNS, PR_FIELDS, prValues, reviewsTruncated } from "../../src/shared/pr-fields.js";
import { utcSeconds } from "../../src/shared/commit-rules.js";
import { appReady, graphql, installationToken, rest } from "./github.js";
import { markWritten, refreshInstant } from "./recompute.js";

const FIELDS = `repository { name } ${PR_FIELDS} mergeCommit { oid }`;

const SEARCH = `
  query($q: String!, $cursor: String) {
    search(query: $q, type: ISSUE, first: 50, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { ... on PullRequest { ${FIELDS} } }
    }
  }
`;

const REPO_FIELDS = `
  name
  defaultBranchRef { name target { oid } }
  releases(first: 20, orderBy: { field: CREATED_AT, direction: DESC }) {
    ${releaseFields}
  }
`;

const RELEASES = `
  query($org: String!, $cursor: String) {
    organization(login: $org) {
      repositories(first: 50, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          name
          defaultBranchRef { name target { oid } }
          releases(first: 20, orderBy: { field: CREATED_AT, direction: DESC }) {
            ${releaseListFields}
          }
        }
      }
    }
  }
`;

const REPO = `
  query($org: String!, $repo: String!) {
    repository(owner: $org, name: $repo) { ${REPO_FIELDS} }
  }
`;

const hasTagCommits = (repo) => repo.releases.nodes.every((r) => "tagCommit" in r);

const REVIEW_PANELS = ["approvedUnmerged", "changesRequested"];
const MAX_PAGES = 4;
// GitHub can report no PR for a commit right after its merge.
const SETTLE_MS = 5 * 60_000;

const bare = (repo) => String(repo).split("/").pop();
const key = (repo, number) => `${bare(repo)}#${number}`;

async function listed(db) {
  const { results } = await db
    .prepare(
      `SELECT name, json FROM panel_cache WHERE name IN (${REVIEW_PANELS.map(() => "?").join(",")})`,
    )
    .bind(...REVIEW_PANELS)
    .all();
  const out = new Map();
  for (const { json } of results) {
    for (const row of JSON.parse(json || "[]")) {
      out.set(key(row.repo, row.number), { repo: bare(row.repo), number: row.number });
    }
  }
  return out;
}

async function search(token, q) {
  const found = [];
  let cursor = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await graphql(token, SEARCH, { q, cursor });
    found.push(...data.search.nodes.filter((n) => n?.number));
    if (!data.search.pageInfo.hasNextPage) break;
    cursor = data.search.pageInfo.endCursor;
  }
  return found;
}

async function lookup(token, org, wanted) {
  if (!wanted.length) return [];
  const parts = wanted.map(
    ({ repo, number }, i) =>
      `p${i}: repository(owner: ${JSON.stringify(org)}, name: ${JSON.stringify(repo)}) {
         pullRequest(number: ${Number(number)}) { ${FIELDS} }
       }`,
  );
  const data = await graphql(token, `query { ${parts.join("\n")} }`);
  return Object.values(data).map((r) => r?.pullRequest).filter(Boolean);
}

// GitHub lists a PR's labels in a different order over GraphQL than in a
// webhook payload, so comparing the JSON as written would rewrite the row on
// every tick.
const sameSet = (json) => JSON.stringify(JSON.parse(json || "[]").sort());

const reviewSet = (rows) =>
  rows
    .map((r) => `${r.author ?? ""}|${r.state}|${r.submitted_at ?? ""}`)
    .sort()
    .join("\n");

const PR_UPSERT = `
  INSERT INTO pull_requests (${PR_COLUMNS.join(", ")}, merge_commit_sha)
  VALUES (${PR_COLUMNS.map(() => "?").join(", ")}, ?)
  ON CONFLICT (repo, number) DO UPDATE SET
    ${PR_COLUMNS.slice(2).map((c) => `${c} = excluded.${c}`).join(",\n    ")},
    merge_commit_sha = COALESCE(excluded.merge_commit_sha, pull_requests.merge_commit_sha)
  WHERE excluded.updated_at >= pull_requests.updated_at`;

async function repairPrs(db, prs) {
  if (!prs.length) return [];
  const keys = JSON.stringify(prs.map((pr) => ({ repo: pr.repository.name, number: pr.number })));
  const { results: rows } = await db
    .prepare(
      `SELECT p.repo, p.number, p.state, p.updated_at, p.is_draft, p.labels
         FROM json_each(?1) j
         JOIN pull_requests p
           ON p.repo = json_extract(j.value, '$.repo')
          AND p.number = json_extract(j.value, '$.number')`,
    )
    .bind(keys)
    .all();
  const { results: reviewRows } = await db
    .prepare(
      `SELECT r.repo, r.pr_number, r.author, r.state, r.submitted_at
         FROM json_each(?1) j
         JOIN reviews r
           ON r.repo = json_extract(j.value, '$.repo')
          AND r.pr_number = json_extract(j.value, '$.number')`,
    )
    .bind(keys)
    .all();

  const stored = new Map(rows.map((r) => [key(r.repo, r.number), r]));
  const storedReviews = new Map();
  for (const r of reviewRows) {
    const k = key(r.repo, r.pr_number);
    if (!storedReviews.has(k)) storedReviews.set(k, []);
    storedReviews.get(k).push(r);
  }

  const fixes = [];
  const statements = [];
  for (const pr of prs) {
    const repo = pr.repository.name;
    const k = key(repo, pr.number);
    const row = stored.get(k);
    if (row && row.updated_at > pr.updatedAt) continue;

    const values = prValues(repo, pr);
    const col = (name) => values[PR_COLUMNS.indexOf(name)];
    const fetchedReviews = (pr.reviews?.nodes ?? []).map((r) => ({
      author: r.author?.login ?? null,
      state: r.state,
      submitted_at: r.submittedAt ?? null,
    }));

    const rowWrong =
      !row ||
      row.state !== pr.state ||
      row.updated_at < pr.updatedAt ||
      Number(row.is_draft ?? 0) !== Number(col("is_draft") ?? 0) ||
      sameSet(row.labels) !== sameSet(col("labels"));
    const reviewsWrong =
      !reviewsTruncated(pr) &&
      reviewSet(storedReviews.get(k) ?? []) !== reviewSet(fetchedReviews);
    if (!rowWrong && !reviewsWrong) continue;

    statements.push(db.prepare(PR_UPSERT).bind(...values, pr.mergeCommit?.oid ?? null));
    if (reviewsWrong) {
      statements.push(
        db.prepare("DELETE FROM reviews WHERE repo = ? AND pr_number = ?").bind(repo, pr.number),
        ...fetchedReviews.map((r) =>
          db
            .prepare(
              "INSERT OR REPLACE INTO reviews (repo, pr_number, author, state, submitted_at) VALUES (?, ?, ?, ?, ?)",
            )
            .bind(repo, pr.number, r.author, r.state, r.submitted_at),
        ),
      );
    }
    fixes.push({
      repo,
      number: pr.number,
      was: row ? row.state : "missing",
      now: pr.state,
      reviews: reviewsWrong,
    });
  }

  if (statements.length) await db.batch(statements);
  return fixes;
}

// The webhook store has no commit graph. Cache the classified GitHub range
// per repo so the instant and cron paths can reuse it without an org-wide
// compare on every delivery. Read before the sweep for the conditional write.
async function rangeInputs(db) {
  const { results } = await db.prepare(`
    SELECT r.name, m.value FROM repos r
      LEFT JOIN meta m ON m.key = 'release-range:' || r.name
     WHERE r.archived = 0`).all();
  const inputs = new Map(results.map((r) => [r.name, { previous: r.value, lines: [] }]));
  try {
    const { results: lines } = await db.prepare(
      "SELECT repo, series, base_tag, since FROM release_snapshot_tags WHERE series IS NOT NULL ORDER BY snapshot",
    ).all();
    for (const line of lines) inputs.get(line.repo)?.lines.push(line);
  } catch (err) {
    if (!String(err).includes("no such table: release_snapshot_tags")) throw err;
  }
  return inputs;
}

const unconfirmed = (cached) => Boolean(cached?.range?.directCommits) && !cached.confirmed;

// A direct commit only counts as one once a later check of the same range agrees.
function confirmDirect(range, earlier) {
  if (!range?.directCommits) return { range };
  const since = earlier ? earlier.since ?? 0 : Date.now();
  if (Date.now() - since >= SETTLE_MS) return { range, since, confirmed: true };
  return { range: { ...range, commitsAheadApprox: true, unverified: true }, since };
}

async function checkRanges(db, token, org, inputs, repos, remaining = 200) {
  // Bound a cold sweep. The next tick reuses finished comparisons and picks
  // up pending ones. A short read must never claim a complete eligible count.
  const api = {
    org,
    async rest(path) {
      if (remaining-- <= 0) throw new Error("comparison budget exhausted");
      return (await rest(path, token)).json();
    },
    async graphql(query, vars) {
      if (remaining-- <= 0) throw new Error("comparison budget exhausted");
      return graphql(token, query, vars);
    },
  };
  const writes = [];
  let pending = 0;
  async function check(repo) {
    const input = inputs.get(repo.name);
    const head = repo.defaultBranchRef?.target?.oid;
    if (!input || !head || !repo.releases) return;
    const { previous, lines } = input;
    const branch = repo.defaultBranchRef.name;
    const eligible = (r) => !lines.some((s) => r.tagName !== s.base_tag && r.publishedAt > s.since && inSeries(s.series, r.tagName));
    const candidates = published(repo.releases.nodes).filter((r) => !isPre(r) && eligible(r));
    const key = JSON.stringify([branch, head, lines, candidates.map((r) => [r.tagName, r.publishedAt])]);
    const cached = JSON.parse(previous);
    if (cached?.key === key && !cached.range?.commitsAheadApprox && !cached.range?.unverified && !unconfirmed(cached)) return;
    const full = hasTagCommits(repo);
    const needsRequest = !full || (candidates.length ? candidates[0].tagCommit?.oid !== head : repo.releases.pageInfo?.hasNextPage);
    let range;
    if (remaining > 0 || !needsRequest) {
      try {
        const detailed = full ? repo : (await api.graphql(REPO, { org, repo: repo.name })).repository;
        if (detailed?.defaultBranchRef?.target?.oid === head) range = await stableRange(api, detailed, eligible);
      } catch (err) {
        console.warn(`Release history unavailable for ${repo.name}: ${err.message}`);
      }
    }
    // Don't keep showing an exact count for an old HEAD on a short read.
    if (range === undefined && (!cached?.key || cached.key === key)) {
      pending++;
      return;
    }
    const value = JSON.stringify(range === undefined ? { dirty: crypto.randomUUID() } : { key, branch, ...confirmDirect(range, cached?.key === key ? cached : null) });
    const { range: kept } = JSON.parse(value);
    if (kept === undefined || kept?.commitsAheadApprox || kept?.unverified) pending++;
    if (previous === value) return;
    writes.push(db.prepare(`
      INSERT INTO meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE meta.value = ?`)
      .bind("release-range:" + repo.name, value, previous));
  }
  // Give unseen repos a turn first, then ones an unconfirmed direct commit may be hiding.
  const turn = ({ name }) => {
    const cached = JSON.parse(inputs.get(name).previous);
    if (!cached) return 0;
    return unconfirmed(cached) && cached.range.directCommits === cached.range.commitsAhead ? 1 : 2;
  };
  const ordered = repos.filter((r) => inputs.has(r.name)).sort((a, b) => turn(a) - turn(b));
  for (let i = 0; i < ordered.length; i += 4) {
    await Promise.all(ordered.slice(i, i + 4).map(check));
  }
  for (let i = 0; i < writes.length; i += 50) await db.batch(writes.slice(i, i + 50));
  return { changed: writes.length, pending };
}

// Refresh just the affected repo after a default push or release. A dev
// push or new prerelease leaves the cached stable comparison untouched.
export async function verifyReleasePush(env, name) {
  if (!name || !appReady(env)) return;
  const inputs = await rangeInputs(scopedDb(env.DB, env, { only: [name] }));
  if (!JSON.parse(inputs.get(name)?.previous ?? "null")?.dirty) return;
  const token = await installationToken(env);
  const org = env.GITHUB_ORG ?? "GTNewHorizons";
  const data = await graphql(token, REPO, { org, repo: name });
  if (data.repository) await checkRanges(env.DB, token, org, inputs, [data.repository], 12);
}

async function latestReleases(token, org) {
  const all = [];
  let cursor = null;
  for (;;) {
    const data = await graphql(token, RELEASES, { org, cursor });
    const repos = data.organization.repositories;
    all.push(...repos.nodes);
    if (!repos.pageInfo.hasNextPage) break;
    cursor = repos.pageInfo.endCursor;
  }
  return all;
}

async function repairReleases(db, latest) {
  if (!latest.length) return [];
  const { results } = await db
    .prepare(
      `SELECT r.repo, r.tag_name, r.published_at, r.draft, r.prerelease
         FROM json_each(?1) j
         JOIN releases r
           ON r.repo = json_extract(j.value, '$.repo')
          AND r.tag_name = json_extract(j.value, '$.tag')`,
    )
    .bind(JSON.stringify(latest.map((r) => ({ repo: r.repo, tag: r.tagName }))))
    .all();
  const stored = new Map(results.map((r) => [`${r.repo}@${r.tag_name}`, r]));

  const fixes = [];
  const statements = [];
  for (const r of latest) {
    const publishedAt = utcSeconds(r.publishedAt);
    const row = stored.get(`${r.repo}@${r.tagName}`);
    if (row && row.draft === 0 && row.published_at === publishedAt && Boolean(row.prerelease) === r.isPrerelease) continue;
    fixes.push({ repo: r.repo, tag: r.tagName, was: row ? (row.draft ? "draft" : "stale") : "missing" });
    statements.push(
      db
        .prepare(
          `INSERT INTO releases (repo, tag_name, published_at, created_at, draft, prerelease)
           VALUES (?, ?, ?, ?, 0, ?)
           ON CONFLICT (repo, tag_name) DO UPDATE SET
             published_at = excluded.published_at,
             created_at = excluded.created_at,
             draft = 0,
             prerelease = excluded.prerelease`,
        )
        .bind(r.repo, r.tagName, publishedAt, utcSeconds(r.createdAt), r.isPrerelease ? 1 : 0),
    );
  }
  if (statements.length) await db.batch(statements);
  return fixes;
}

export async function verifyDreamPanel(env, { reason = "cron" } = {}) {
  if (!appReady(env)) return { skipped: "GH_APP_ID or GH_APP_PRIVATE_KEY not set" };

  const started = Date.now();
  const org = env.GITHUB_ORG ?? "GTNewHorizons";
  const db = env.DB;
  const token = await installationToken(env);

  const onCards = await listed(db);
  const base = `org:${org} is:pr is:open draft:false archived:false`;
  const [approved, changes] = await Promise.all([
    search(token, `${base} review:approved`),
    search(token, `${base} review:changes_requested`),
  ]);

  const fetched = new Map();
  for (const pr of [...approved, ...changes]) fetched.set(key(pr.repository.name, pr.number), pr);
  const unseen = [...onCards.entries()].filter(([k]) => !fetched.has(k)).map(([, v]) => v);
  for (const pr of await lookup(token, org, unseen)) fetched.set(key(pr.repository.name, pr.number), pr);

  const prFixes = await repairPrs(db, [...fetched.values()]);

  const inputs = await rangeInputs(scopedDb(db, env));
  const repos = await latestReleases(token, org);
  const latest = [];
  for (const repo of repos) {
    const releases = published(repo.releases?.nodes ?? []);
    for (const r of new Set([releases[0], releases.find((r) => !isPre(r))])) {
      if (r) latest.push({ repo: repo.name, ...r });
    }
  }
  const releaseFixes = await repairReleases(db, latest);
  const ranges = await checkRanges(db, token, org, inputs, repos);

  const tables = [
    ...(prFixes.length ? ["pull_requests", "reviews"] : []),
    ...(releaseFixes.length ? ["releases"] : []),
  ];
  let rebuilt = {};
  if (tables.length) await markWritten(db, tables);
  if (tables.length || ranges.changed || reason === "button") {
    rebuilt = await refreshInstant(env, null, `verify:${reason}`);
  }

  await db
    .prepare(
      `INSERT INTO meta (key, value) VALUES ('verified_at', ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    )
    .bind(new Date().toISOString())
    .run();

  return {
    checked: { prs: fetched.size, onCards: onCards.size, releases: true, ranges },
    fixed: { prs: prFixes, releases: releaseFixes },
    rebuilt: Object.keys(rebuilt),
    ms: Date.now() - started,
  };
}
