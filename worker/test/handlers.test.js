/**
 * Handler tests against a real SQLite database.
 *
 *   node --experimental-sqlite worker/test/handlers.test.js
 *
 * D1's query API is a thin wrapper over SQLite, so a shim over node:sqlite runs
 * the same SQL the Worker will run. What this cannot check is D1's own limits
 * and latency; what it can check — and what actually matters — is that the
 * upserts touch the columns they should and leave the rest alone.
 */

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { handleEvent } from "../src/handlers.js";
import { unresolvedSql } from "../../src/shared/issue-rules.js";

// --- minimal D1 shim --------------------------------------------------------

class Shim {
  constructor(db) {
    this.db = db;
  }
  /**
   * `bind` returns a *new* statement, which is D1's actual contract and not a
   * detail worth glossing.
   *
   * A shim whose bind mutated one shared object read identically for every
   * chained `prepare().bind().run()` in this file, and silently broke the one
   * caller that prepares once and binds per row to build a batch — every row
   * would have run with the last row's parameters, writing one commit N times.
   */
  prepare(sql, bound = []) {
    const db = this.db;
    const shim = this;
    return {
      sql,
      bound,
      bind: (...args) => shim.prepare(sql, args),
      async run() {
        db.prepare(sql).run(...bound);
        return { success: true };
      },
      async first() {
        return db.prepare(sql).get(...bound) ?? null;
      },
      async all() {
        return { results: db.prepare(sql).all(...bound) };
      },
    };
  }
  async batch(statements) {
    for (const statement of statements) {
      this.db.prepare(statement.sql).run(...statement.bound);
    }
    return statements.map(() => ({ success: true }));
  }
}

// --- harness ----------------------------------------------------------------

let passed = 0;
let failed = 0;

function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (ok) passed++;
  else failed++;
  console.log(
    `  ${ok ? "ok  " : "FAIL"}  ${name}` +
      (ok ? "" : `\n          expected ${JSON.stringify(expected)}\n          got      ${JSON.stringify(actual)}`),
  );
}

const raw = new DatabaseSync(":memory:");
raw.exec(readFileSync("worker/schema.sql", "utf8"));
const db = new Shim(raw);

const row = (sql, ...args) => raw.prepare(sql).get(...args);

// A record as the seed would have written it: carries reconcile-only fields
// that no webhook payload contains.
raw
  .prepare(
    `INSERT INTO pull_requests
     (repo, number, title, author, created_at, updated_at, state, review_count,
      reactions, thumbs_up, thumbs_down, reviews_truncated, labels)
     VALUES ('GT5-Unofficial', 4821, 'Fix crash on world load', 'someone',
             '2026-08-01T00:00:00Z', '2026-08-01T00:00:00Z', 'OPEN', 3,
             7, 5, 2, 1, '["bug"]')`,
  )
  .run();

raw
  .prepare(
    `INSERT INTO issues
     (repo, number, title, author, created_at, updated_at, state, comments,
      first_response_at, first_responder, response_unknown, closed_via_kind,
      closed_via_repo, closed_via_number, reactions)
     VALUES ('GT5-Unofficial', 991, 'Recipe conflict', 'reporter',
             '2026-07-01T00:00:00Z', '2026-07-01T00:00:00Z', 'OPEN', 4,
             '2026-07-01T06:00:00Z', 'helper', 0, 'pull_request',
             'GT5-Unofficial', 4700, 12)`,
  )
  .run();

console.log("\npull_request: merging a PR");
await handleEvent(db, "pull_request", {
  action: "closed",
  repository: { name: "GT5-Unofficial", full_name: "GTNewHorizons/GT5-Unofficial" },
  pull_request: {
    number: 4821,
    title: "Fix crash on world load",
    state: "closed",
    merged: true,
    merged_at: "2026-08-29T12:00:00Z",
    closed_at: "2026-08-29T12:00:00Z",
    created_at: "2026-08-01T00:00:00Z",
    updated_at: "2026-08-29T12:00:00Z",
    user: { login: "someone" },
    additions: 12,
    deletions: 3,
    changed_files: 2,
    commits: 1,
    comments: 5,
    labels: [{ name: "bug" }, { name: "ready" }],
    assignees: [{ login: "maintainer" }],
    requested_reviewers: [],
  },
});

let pr = row("SELECT * FROM pull_requests WHERE repo='GT5-Unofficial' AND number=4821");
check("state becomes MERGED", pr.state, "MERGED");
check("merged_at written", pr.merged_at, "2026-08-29T12:00:00Z");
check("labels updated", pr.labels, '["bug","ready"]');
check("assignees updated", pr.assignees, '["maintainer"]');
check("additions written", pr.additions, 12);

console.log("\n  reconcile-only fields must survive the upsert");
check("review_count preserved", pr.review_count, 3);
check("reactions preserved", pr.reactions, 7);
check("thumbs_up preserved", pr.thumbs_up, 5);
check("thumbs_down preserved", pr.thumbs_down, 2);
check("reviews_truncated preserved", pr.reviews_truncated, 1);
check("no duplicate row", row("SELECT COUNT(*) n FROM pull_requests").n, 1);

console.log("\n  a late payload from before the merge must not reopen it");
const stalePr = (over = {}) => ({
  action: "labeled",
  repository: { name: "GT5-Unofficial" },
  pull_request: {
    number: 4821, title: "Fix crash on world load", state: "open", merged: false,
    merged_at: null, closed_at: null, created_at: "2026-08-01T00:00:00Z",
    updated_at: "2026-08-29T11:59:58Z", user: { login: "someone" },
    labels: [{ name: "bug" }], assignees: [], requested_reviewers: [], ...over,
  },
});
await handleEvent(db, "pull_request", stalePr());
pr = row("SELECT state, merged_at, labels FROM pull_requests WHERE repo='GT5-Unofficial' AND number=4821");
check("still MERGED", pr.state, "MERGED");
check("merged_at kept", pr.merged_at, "2026-08-29T12:00:00Z");
check("stale labels not written", pr.labels, '["bug","ready"]');

await handleEvent(db, "pull_request", stalePr({ action: "edited", state: "closed", merged: true,
  merged_at: "2026-08-29T12:00:00Z", closed_at: "2026-08-29T12:00:00Z",
  updated_at: "2026-08-30T09:00:00Z", title: "Fix crash on world load (renamed)" }));
check("an edit after the merge still lands",
  row("SELECT title FROM pull_requests WHERE number=4821").title, "Fix crash on world load (renamed)");

console.log("\n  a closed PR reopens only on a newer payload");
const closedPr = (over = {}) => ({
  action: "closed",
  repository: { name: "GT5-Unofficial" },
  pull_request: {
    number: 4900, title: "Abandoned idea", state: "closed", merged: false,
    merged_at: null, closed_at: "2026-09-01T10:00:00Z", created_at: "2026-08-20T00:00:00Z",
    updated_at: "2026-09-01T10:00:00Z", user: { login: "someone" },
    labels: [], assignees: [], requested_reviewers: [], ...over,
  },
});
await handleEvent(db, "pull_request", closedPr());
await handleEvent(db, "issue_comment", {
  action: "created",
  repository: { name: "GT5-Unofficial" },
  issue: { number: 4900, comments: 2, updated_at: "2026-09-01T10:05:00Z", pull_request: {} },
});
await handleEvent(db, "pull_request", closedPr({ action: "labeled", state: "open", closed_at: null,
  updated_at: "2026-09-01T09:59:59Z" }));
check("a stale open payload leaves it CLOSED",
  row("SELECT state FROM pull_requests WHERE number=4900").state, "CLOSED");
await handleEvent(db, "pull_request", closedPr({ action: "reopened", state: "open", closed_at: null,
  updated_at: "2026-09-02T08:00:00Z" }));
check("a real reopen still reopens it",
  row("SELECT state FROM pull_requests WHERE number=4900").state, "OPEN");
raw.prepare("DELETE FROM pull_requests WHERE number=4900").run();

console.log("\n  teams asked to review are kept by id");
const teamPr = (over = {}) => ({
  action: "review_requested",
  repository: { name: "GT5-Unofficial" },
  pull_request: {
    number: 4950, title: "Rendering tweak", state: "open", merged: false, merged_at: null, closed_at: null,
    created_at: "2026-09-02T00:00:00Z", updated_at: "2026-09-02T10:00:00Z", user: { login: "someone" },
    labels: [], assignees: [], requested_reviewers: [{ login: "reviewer" }],
    requested_teams: [{ id: 501, slug: "rendering" }, { id: 502, slug: "performance" }], ...over,
  },
});
await handleEvent(db, "pull_request", teamPr());
check("team ids written", row("SELECT team_review_requests t FROM pull_requests WHERE number=4950").t, "[501,502]");
check("people still in review_requests", row("SELECT review_requests r FROM pull_requests WHERE number=4950").r, '["reviewer"]');
await handleEvent(db, "pull_request", teamPr({ updated_at: "2026-09-02T12:00:00Z", requested_teams: [{ id: 502, slug: "performance" }] }));
check("a newer payload replaces them", row("SELECT team_review_requests t FROM pull_requests WHERE number=4950").t, "[502]");
await handleEvent(db, "pull_request", teamPr({ action: "closed", state: "closed", merged: true, merged_at: "2026-09-03T00:00:00Z",
  closed_at: "2026-09-03T00:00:00Z", updated_at: "2026-09-03T00:00:00Z", requested_teams: [] }));
await handleEvent(db, "pull_request", teamPr({ updated_at: "2026-09-02T13:00:00Z" }));
check("a late open payload doesn't bring them back onto a merged PR", row("SELECT team_review_requests t FROM pull_requests WHERE number=4950").t, "[]");

{
  const old = new DatabaseSync(":memory:");
  old.exec(readFileSync("worker/schema.sql", "utf8").replace("  team_review_requests TEXT NOT NULL DEFAULT '[]',\n", ""));
  const res = await handleEvent(new Shim(old), "pull_request", teamPr());
  check("a database without migration 013 still takes the pull request",
    old.prepare("SELECT title FROM pull_requests WHERE number=4950").get()?.title ?? res, "Rendering tweak");
}

console.log("\npull_request_review: an approval arrives");
await handleEvent(db, "pull_request_review", {
  action: "submitted",
  repository: { name: "GT5-Unofficial" },
  pull_request: { number: 4821 },
  review: {
    user: { login: "reviewer-one" },
    state: "approved",
    submitted_at: "2026-08-29T11:00:00Z",
  },
});
check("review inserted", row("SELECT COUNT(*) n FROM reviews").n, 1);
check(
  "state upper-cased",
  row("SELECT state FROM reviews").state,
  "APPROVED",
);

console.log("\n  the same review delivered twice must not duplicate");
await handleEvent(db, "pull_request_review", {
  action: "submitted",
  repository: { name: "GT5-Unofficial" },
  pull_request: { number: 4821 },
  review: {
    user: { login: "reviewer-one" },
    state: "approved",
    submitted_at: "2026-08-29T11:00:00Z",
  },
});
check("still one review", row("SELECT COUNT(*) n FROM reviews").n, 1);

console.log("\n  a dismissal is recorded as DISMISSED, not the stale state");
await handleEvent(db, "pull_request_review", {
  action: "dismissed",
  repository: { name: "GT5-Unofficial" },
  pull_request: { number: 4821 },
  review: {
    user: { login: "reviewer-one" },
    state: "approved",
    submitted_at: "2026-08-29T11:00:00Z",
  },
});
check("state now DISMISSED", row("SELECT state FROM reviews").state, "DISMISSED");
check("replaced, not added", row("SELECT COUNT(*) n FROM reviews").n, 1);

console.log("\n  a late copy of the original review must not undo the dismissal");
await handleEvent(db, "pull_request_review", {
  action: "submitted",
  repository: { name: "GT5-Unofficial" },
  pull_request: { number: 4821 },
  review: {
    user: { login: "reviewer-one" },
    state: "approved",
    submitted_at: "2026-08-29T11:00:00Z",
  },
});
check("still DISMISSED", row("SELECT state FROM reviews").state, "DISMISSED");

console.log("\nissues: closing an issue");
await handleEvent(db, "issues", {
  action: "closed",
  repository: { name: "GT5-Unofficial" },
  sender: { login: "a-maintainer" },
  issue: {
    number: 991,
    title: "Recipe conflict",
    state: "closed",
    state_reason: "completed",
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-08-29T13:00:00Z",
    closed_at: "2026-08-29T13:00:00Z",
    user: { login: "reporter" },
    labels: [{ name: "bug" }],
    assignees: [],
    comments: 6,
  },
});

let issue = row("SELECT * FROM issues WHERE repo='GT5-Unofficial' AND number=991");
check("state CLOSED", issue.state, "CLOSED");
check("closed_by from sender", issue.closed_by, "a-maintainer");
check("closer_known set", issue.closer_known, 1);
check("state_reason normalised to the enum", issue.state_reason, "COMPLETED");

// The assertion with teeth. COMPLETED going in lowercase only moves
// `unknownReason`; not_planned going in lowercase fails `unresolvedSql` and an
// issue nobody ever intended to fix is counted as fixed. This asserts the rule
// rather than the column, because the column agreeing is not the point.
console.log("\n  a lowercase close reason still reads as unresolved");
await handleEvent(db, "issues", {
  action: "closed",
  repository: { name: "GT5-Unofficial" },
  sender: { login: "a-maintainer" },
  issue: {
    number: 992,
    title: "Wontfix",
    state: "closed",
    state_reason: "not_planned",
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-08-29T13:00:00Z",
    closed_at: "2026-08-29T13:00:00Z",
    user: { login: "reporter" },
    labels: [],
    assignees: [],
    comments: 0,
  },
});
check(
  "not_planned counted as unresolved",
  row(
    `SELECT COUNT(*) n FROM issues WHERE number=992 AND ${unresolvedSql()}`,
  ).n,
  1,
);

console.log("\n  reconcile-only fields must survive");
check("first_response_at preserved", issue.first_response_at, "2026-07-01T06:00:00Z");
check("first_responder preserved", issue.first_responder, "helper");
check("closed_via_kind preserved", issue.closed_via_kind, "pull_request");
check("closed_via_number preserved", issue.closed_via_number, 4700);
check("reactions preserved", issue.reactions, 12);

console.log("\n  a later edit must not erase closed_by");
await handleEvent(db, "issues", {
  action: "edited",
  repository: { name: "GT5-Unofficial" },
  sender: { login: "someone-else" },
  issue: {
    number: 991,
    title: "Recipe conflict in the assembler",
    state: "closed",
    created_at: "2026-07-01T00:00:00Z",
    updated_at: "2026-08-29T14:00:00Z",
    closed_at: "2026-08-29T13:00:00Z",
    user: { login: "reporter" },
    labels: [{ name: "bug" }],
    assignees: [],
    comments: 6,
  },
});
issue = row("SELECT * FROM issues WHERE number=991");
check("title updated", issue.title, "Recipe conflict in the assembler");
check("closed_by still the closer", issue.closed_by, "a-maintainer");
check("closer_known still 1", issue.closer_known, 1);

console.log("\nissue_comment: routes PR comments to pull_requests");
await handleEvent(db, "issue_comment", {
  action: "created",
  repository: { name: "GT5-Unofficial" },
  issue: {
    number: 4821,
    comments: 9,
    updated_at: "2026-08-29T15:00:00Z",
    pull_request: { url: "https://api.github.com/..." },
  },
});
check(
  "pr comment count updated",
  row("SELECT comments FROM pull_requests WHERE number=4821").comments,
  9,
);
check(
  "issue untouched",
  row("SELECT comments FROM issues WHERE number=991").comments,
  6,
);

// --- push -------------------------------------------------------------------

console.log("\npush writes default-branch commits");

const REPO = {
  name: "GT5-Unofficial",
  full_name: "GTNewHorizons/GT5-Unofficial",
  default_branch: "master",
  private: false,
  archived: false,
};

const push = (over = {}) => ({
  ref: "refs/heads/master",
  deleted: false,
  repository: REPO,
  commits: [],
  ...over,
});

await handleEvent(
  db,
  "push",
  push({
    commits: [
      {
        id: "a".repeat(40),
        message: "fix the thing\n\nwith a body",
        timestamp: "2026-08-29T12:00:00+02:00",
        author: { username: "alice", name: "Alice" },
      },
      {
        id: "b".repeat(40),
        message: "second",
        timestamp: "2026-08-29T13:00:00Z",
        author: { name: "No Account" },
      },
    ],
  }),
);

check(
  "both commits stored",
  row("SELECT COUNT(*) AS n FROM commits").n,
  2,
);
// The property both release panels order by. An offset left unnormalised sorts
// below every Z value sharing its date, and MAX(committed_at) quietly stops
// meaning "newest".
check(
  "an offset timestamp is normalised to Z",
  row("SELECT committed_at FROM commits WHERE sha=?", "a".repeat(40)).committed_at,
  "2026-08-29T10:00:00Z",
);
check(
  "only the message headline is kept",
  row("SELECT message FROM commits WHERE sha=?", "a".repeat(40)).message,
  "fix the thing",
);
check(
  "the account login is preferred over the git name",
  row("SELECT author FROM commits WHERE sha=?", "a".repeat(40)).author,
  "alice",
);
check(
  "a commit with no account falls back to the git name",
  row("SELECT author FROM commits WHERE sha=?", "b".repeat(40)).author,
  "No Account",
);
// The whole reason via_pr is nullable. A push payload has no pull-request
// field, so 0 would be an assertion this handler cannot make.
check(
  "via_pr is null, not zero",
  row("SELECT via_pr FROM commits WHERE sha=?", "a".repeat(40)).via_pr,
  null,
);

await handleEvent(
  db,
  "push",
  push({
    ref: "refs/heads/some-feature",
    commits: [{ id: "c".repeat(40), message: "x", timestamp: "2026-08-29T14:00:00Z" }],
  }),
);
check("a topic branch is skipped", row("SELECT COUNT(*) AS n FROM commits").n, 2);

await handleEvent(
  db,
  "push",
  push({
    ref: "refs/tags/v1.2.3",
    commits: [{ id: "d".repeat(40), message: "x", timestamp: "2026-08-29T14:00:00Z" }],
  }),
);
check("a tag push is skipped", row("SELECT COUNT(*) AS n FROM commits").n, 2);

await handleEvent(
  db,
  "push",
  push({
    ref: "refs/tags/2.9.5",
    after: "f".repeat(40),
    head_commit: { id: "9".repeat(40), timestamp: "2026-08-29T10:00:00-04:00" },
  }),
);
check(
  "a tag push records the tagged commit, not the tag object",
  JSON.stringify(row("SELECT sha, committed_at FROM tag_commits WHERE tag_name = '2.9.5'")),
  JSON.stringify({ sha: "9".repeat(40), committed_at: "2026-08-29T14:00:00Z" }),
);

await handleEvent(db, "push", push({ ref: "refs/tags/2.9.5", deleted: true }));
check("a deleted tag is forgotten", row("SELECT COUNT(*) AS n FROM tag_commits").n, 0);

await handleEvent(
  db,
  "push",
  push({
    deleted: true,
    commits: [{ id: "e".repeat(40), message: "x", timestamp: "2026-08-29T14:00:00Z" }],
  }),
);
check("a deleted ref is skipped", row("SELECT COUNT(*) AS n FROM commits").n, 2);

// A force-push replays commits already stored. The one thing that must survive
// is a via_pr the daily build has since resolved.
raw.prepare("UPDATE commits SET via_pr = 1 WHERE sha = ?").run("a".repeat(40));
await handleEvent(
  db,
  "push",
  push({
    commits: [
      { id: "a".repeat(40), message: "fix the thing", timestamp: "2026-08-29T12:00:00+02:00" },
    ],
  }),
);
check(
  "a redelivered commit does not clobber a resolved via_pr",
  row("SELECT via_pr FROM commits WHERE sha=?", "a".repeat(40)).via_pr,
  1,
);

check(
  "a commit with an unparseable timestamp is dropped, not stored unsorted",
  (
    await handleEvent(
      db,
      "push",
      push({ commits: [{ id: "f".repeat(40), message: "x", timestamp: "not a date" }] }),
    )
  ).written,
  0,
);

// A push payload sends repository.pushed_at as an epoch integer where every
// other event sends an ISO string. Stored raw it becomes '1756568400', which
// sorts below every ISO date, so the repo fails `pushed_at >= <a year ago>` and
// reads as dormant — dropping the most actively pushed repos out of both
// release panels, one webhook after they were correct.
await handleEvent(
  db,
  "push",
  push({
    repository: { ...REPO, pushed_at: 1788027873, updated_at: 1788027873 },
    commits: [{ id: "9".repeat(40), message: "x", timestamp: "2026-08-30T13:00:00Z" }],
  }),
);
check(
  "an epoch pushed_at is stored as an ISO date",
  row("SELECT pushed_at FROM repos WHERE name='GT5-Unofficial'").pushed_at,
  "2026-08-29T18:24:33Z",
);
// The property the whole stale-repo filter rests on.
check(
  "and it therefore sorts above a year-old bound",
  row("SELECT pushed_at FROM repos WHERE name='GT5-Unofficial'").pushed_at >
    "2025-08-30T00:00:00Z",
  true,
);

await handleEvent(
  db,
  "push",
  push({
    repository: { ...REPO, pushed_at: "2026-08-29T10:00:00Z" },
    commits: [],
  }),
);
check(
  "an ISO pushed_at still passes through",
  row("SELECT pushed_at FROM repos WHERE name='GT5-Unofficial'").pushed_at,
  "2026-08-29T10:00:00Z",
);

// --- release ----------------------------------------------------------------

console.log("\nrelease writes tags");

const release = (over = {}, action = "published") => ({
  action,
  repository: REPO,
  release: {
    tag_name: "v1.0.0",
    published_at: "2026-08-20T10:00:00Z",
    created_at: "2026-08-20T09:00:00Z",
    draft: false,
    prerelease: false,
    ...over,
  },
});

await handleEvent(db, "release", release());
check(
  "the release is stored",
  row("SELECT published_at, draft, prerelease FROM releases WHERE tag_name='v1.0.0'"),
  { published_at: "2026-08-20T10:00:00Z", draft: 0, prerelease: 0 },
);

// A draft published later arrives as a second delivery on the same tag, which
// is why drafts are stored rather than filtered on the way in.
await handleEvent(db, "release", release({ tag_name: "v2.0.0", draft: true, published_at: null }));
check(
  "a draft is stored with no published_at",
  row("SELECT draft, published_at FROM releases WHERE tag_name='v2.0.0'"),
  { draft: 1, published_at: null },
);
await handleEvent(db, "release", release({ tag_name: "v2.0.0" }));
check(
  "publishing a draft updates the same row",
  row("SELECT draft, published_at FROM releases WHERE tag_name='v2.0.0'"),
  { draft: 0, published_at: "2026-08-20T10:00:00Z" },
);

await handleEvent(db, "release", release({ tag_name: "v2.0.0", draft: true, published_at: null }, "edited"));
check(
  "a draft payload arriving after the publish does not un-publish it",
  row("SELECT draft, published_at FROM releases WHERE tag_name='v2.0.0'"),
  { draft: 0, published_at: "2026-08-20T10:00:00Z" },
);
await handleEvent(db, "release", release({ tag_name: "v2.0.0", draft: true, published_at: null }, "unpublished"));
check(
  "unpublished does take it back to a draft",
  row("SELECT draft, published_at FROM releases WHERE tag_name='v2.0.0'"),
  { draft: 1, published_at: null },
);

await handleEvent(db, "release", release({ tag_name: "v2.0.0" }, "deleted"));
check(
  "a deleted release is removed, not tombstoned",
  row("SELECT COUNT(*) AS n FROM releases WHERE tag_name='v2.0.0'").n,
  0,
);

// --- merge_commit_sha -------------------------------------------------------

console.log("\nmerge_commit_sha is the link back to a pull request");

await handleEvent(db, "pull_request", {
  action: "closed",
  repository: REPO,
  pull_request: {
    number: 4821,
    title: "Fix crash on world load",
    user: { login: "someone" },
    created_at: "2026-08-01T00:00:00Z",
    updated_at: "2026-08-29T16:00:00Z",
    merged_at: "2026-08-29T16:00:00Z",
    merged: true,
    state: "closed",
    merge_commit_sha: "a".repeat(40),
  },
});
check(
  "merge_commit_sha is recorded",
  row("SELECT merge_commit_sha FROM pull_requests WHERE number=4821").merge_commit_sha,
  "a".repeat(40),
);

// GitHub sends null on a later edit. Overwriting would orphan every commit the
// PR produced, and they would silently start reading as direct pushes.
await handleEvent(db, "pull_request", {
  action: "edited",
  repository: REPO,
  pull_request: {
    number: 4821,
    title: "Fix crash on world load (edited)",
    user: { login: "someone" },
    created_at: "2026-08-01T00:00:00Z",
    updated_at: "2026-08-29T17:00:00Z",
    merged_at: "2026-08-29T16:00:00Z",
    merged: true,
    state: "closed",
    merge_commit_sha: null,
  },
});
check(
  "a null merge_commit_sha does not erase the stored one",
  row("SELECT merge_commit_sha FROM pull_requests WHERE number=4821").merge_commit_sha,
  "a".repeat(40),
);

// --- workflow_run -----------------------------------------------------------

console.log("\nworkflow_run writes completed default-branch runs");

const wfRun = (over = {}, action = "completed") => ({
  action,
  repository: REPO,
  workflow_run: {
    id: 900_001,
    name: "Build and test",
    head_branch: "master",
    event: "push",
    conclusion: "success",
    run_started_at: "2026-08-29T10:00:00Z",
    updated_at: "2026-08-29T10:05:00Z",
    html_url: "https://github.com/GTNewHorizons/GT5-Unofficial/actions/runs/900001",
    ...over,
  },
});

await handleEvent(db, "workflow_run", wfRun());
check(
  "a completed run is stored",
  row("SELECT conclusion, head_branch, event FROM workflow_runs WHERE run_id=900001"),
  { conclusion: "success", head_branch: "master", event: "push" },
);

// This event fires three times per run and is the noisiest subscription here.
// The other two actions carry no conclusion and no end time, so writing them
// would triple the write rate to store rows that are read as NULL.
await handleEvent(db, "workflow_run", wfRun({ id: 900_002 }, "requested"));
await handleEvent(db, "workflow_run", wfRun({ id: 900_003 }, "in_progress"));
check(
  "only completed runs are written",
  row("SELECT COUNT(*) AS n FROM workflow_runs WHERE run_id IN (900002, 900003)").n,
  0,
);

// A pull request's head_branch is its source branch, which is what actually
// keeps PR-triggered runs off this card — `exclude_pull_requests=true` does not,
// whatever its name suggests.
await handleEvent(
  db,
  "workflow_run",
  wfRun({ id: 900_004, head_branch: "some-topic-branch", event: "pull_request" }),
);
check(
  "a run on another branch is skipped",
  row("SELECT COUNT(*) AS n FROM workflow_runs WHERE run_id=900004").n,
  0,
);

// A run triggered by another workflow completing is a default-branch run like
// any other, and the build counts it — 42 of 100 on GT5-Unofficial.
await handleEvent(db, "workflow_run", wfRun({ id: 900_005, event: "workflow_run" }));
check(
  "a workflow_run-triggered run on the default branch is kept",
  row("SELECT event FROM workflow_runs WHERE run_id=900005").event,
  "workflow_run",
);

// Re-running a failed job delivers the same run_id with a new verdict. The
// newer one is what the badge should show.
await handleEvent(
  db,
  "workflow_run",
  wfRun({ conclusion: "failure", updated_at: "2026-08-29T11:00:00Z" }),
);
check(
  "a re-run updates the verdict rather than duplicating the row",
  row("SELECT COUNT(*) AS n FROM workflow_runs WHERE run_id=900001").n,
  1,
);
check(
  "the newer conclusion wins",
  row("SELECT conclusion FROM workflow_runs WHERE run_id=900001").conclusion,
  "failure",
);

// Same reason as commits: every comparison and every ORDER BY in this store is
// a string compare, and an offset sorts below Z.
await handleEvent(
  db,
  "workflow_run",
  wfRun({
    id: 900_006,
    run_started_at: "2026-08-29T12:34:56+02:00",
    updated_at: "2026-08-29T12:40:56.789+02:00",
  }),
);
check(
  "timestamps are normalised to whole UTC seconds",
  row("SELECT run_started_at, updated_at FROM workflow_runs WHERE run_id=900006"),
  { run_started_at: "2026-08-29T10:34:56Z", updated_at: "2026-08-29T10:40:56Z" },
);

// `run_started_at` is absent on old runs, where created_at is the only start
// there is. Resolved on the way in so the column holds one kind of value.
await handleEvent(
  db,
  "workflow_run",
  wfRun({ id: 900_007, run_started_at: undefined, created_at: "2026-08-28T09:00:00Z" }),
);
check(
  "created_at stands in for a missing run_started_at",
  row("SELECT run_started_at FROM workflow_runs WHERE run_id=900007").run_started_at,
  "2026-08-28T09:00:00Z",
);

/* ==========================================================================
   label — the one event whose whole purpose is a colour
   ========================================================================== */

console.log("\nlabel");

const REPO_FIXTURE = { name: "Angelica", full_name: "GTNewHorizons/Angelica", private: false };
const labelEvent = (action, label, changes) => ({
  action, label, changes, repository: REPO_FIXTURE,
});

await handleEvent(db, "label", labelEvent("created", {
  name: "Beta 3", color: "ff8800", description: "Targets the beta 3 release",
}));
check(
  "created writes the palette row",
  row("SELECT color, description FROM repo_labels WHERE repo='Angelica' AND name='Beta 3'"),
  { color: "ff8800", description: "Targets the beta 3 release" },
);

await handleEvent(db, "label", labelEvent("edited", {
  name: "Beta 3", color: "00aaff", description: "Targets the beta 3 release",
}));
check(
  "edited recolours in place",
  row("SELECT color FROM repo_labels WHERE repo='Angelica' AND name='Beta 3'").color,
  "00aaff",
);

// The case an upsert alone gets wrong. The name is the key, so renaming without
// deleting leaves the old name behind as a palette entry no record refers to
// and nothing would ever clean up.
await handleEvent(db, "label", labelEvent(
  "edited",
  { name: "Beta 4", color: "00aaff", description: null },
  { name: { from: "Beta 3" } },
));
check(
  "a rename takes the old name with it",
  row("SELECT COUNT(*) n FROM repo_labels WHERE repo='Angelica' AND name='Beta 3'").n,
  0,
);
check(
  "and lands under the new one",
  row("SELECT color FROM repo_labels WHERE repo='Angelica' AND name='Beta 4'").color,
  "00aaff",
);

// Two repos, one name, two colours — the reason the key is (repo, name).
await handleEvent(db, "label", {
  action: "created",
  label: { name: "Beta 4", color: "112233", description: null },
  repository: { name: "Hodgepodge", full_name: "GTNewHorizons/Hodgepodge", private: false },
});
check(
  "the same name in another repo is a separate row",
  row("SELECT COUNT(*) n FROM repo_labels WHERE name='Beta 4'").n,
  2,
);

await handleEvent(db, "label", labelEvent("deleted", { name: "Beta 4", color: "00aaff" }));
check(
  "deleted removes only that repo's row",
  row("SELECT COUNT(*) n FROM repo_labels WHERE name='Beta 4'").n,
  1,
);

check(
  "a payload with no label is skipped rather than throwing",
  await handleEvent(db, "label", { action: "created", repository: REPO_FIXTURE }),
  { skipped: "no label or repo" },
);

console.log("\nunknown events are ignored, not errors");
check("unhandled event", await handleEvent(db, "star", {}), { ignored: "star" });

console.log("\nonly a delivery that wrote stamps its table");

const { default: worker } = await import("../src/index.js");
const SECRET = "test-secret";

async function deliver(event, payload) {
  const body = JSON.stringify(payload);
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = Buffer.from(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)),
  ).toString("hex");
  const pending = [];
  const res = await worker.fetch(
    new Request("https://worker.test/webhook", {
      method: "POST",
      body,
      headers: { "x-github-event": event, "x-hub-signature-256": `sha256=${sig}` },
    }),
    { DB: db, GITHUB_WEBHOOK_SECRET: SECRET },
    { waitUntil: (p) => pending.push(p) },
  );
  await Promise.all(pending);
  return { status: res.status, instant: pending.length };
}

const stamp = (table) =>
  row("SELECT value FROM meta WHERE key = ?", `wrote:${table}`)?.value ?? null;
const stamped = () =>
  raw.prepare("SELECT key FROM meta WHERE key LIKE 'wrote:%' ORDER BY key").all()
    .map((r) => r.key.slice("wrote:".length));
const clean = () => raw.prepare("DELETE FROM meta WHERE key LIKE 'wrote:%'").run();

clean();
await deliver("workflow_run", wfRun({ id: 900_100 }, "in_progress"));
check("an in-progress run stamps nothing", stamped(), []);

await deliver("workflow_run", wfRun({ id: 900_101, head_branch: "topic" }));
check("a topic-branch run stamps nothing", stamped(), []);

await deliver("star", { action: "created", repository: REPO });
check("an ignored event stamps nothing", stamped(), []);

const topicPush = await deliver("push", {
  ref: "refs/heads/topic", commits: [], repository: REPO,
});
check("a topic-branch push stamps nothing", stamped(), []);
check("and does not rebuild needsRelease", topicPush.instant, 0);

await deliver("workflow_run", wfRun({ id: 900_102 }));
check("a stored run stamps only workflow_runs", stamped(), ["workflow_runs"]);
check("with a timestamp", !Number.isNaN(Date.parse(stamp("workflow_runs"))), true);

clean();
await deliver("pull_request", {
  action: "edited",
  repository: REPO,
  pull_request: {
    number: 4822,
    title: "Retitled",
    state: "open",
    created_at: "2026-08-01T00:00:00Z",
    updated_at: "2026-09-01T00:00:00Z",
    user: { login: "someone" },
    labels: [],
    assignees: [],
    requested_reviewers: [],
  },
});
check("a pull request stamps only pull_requests", stamped(), ["pull_requests"]);

console.log("\na delivery that fails is answered as a failure");
const { withRetry } = await import("../src/index.js");
let tries = 0;
check(
  "a transient D1 error is retried",
  await withRetry(async () => {
    if (++tries < 3) throw new Error("D1_ERROR: Network connection lost.");
    return "written";
  }, 3, () => 0),
  "written",
);
check("on the third attempt", tries, 3);

tries = 0;
const permanent = await withRetry(async () => {
  tries++;
  throw new Error("D1_ERROR: no such column: nope");
}, 3, () => 0).catch((err) => String(err));
check("anything else is not retried", tries, 1);
check("and still throws", permanent.includes("no such column"), true);

const broken = {
  prepare() {
    throw new Error("D1_ERROR: no such table: pull_requests");
  },
};
const failedBody = JSON.stringify({ action: "closed", repository: REPO, pull_request: { number: 1 } });
const failedKey = await crypto.subtle.importKey(
  "raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
);
const failedSig = Buffer.from(
  await crypto.subtle.sign("HMAC", failedKey, new TextEncoder().encode(failedBody)),
).toString("hex");
const failedRes = await worker.fetch(
  new Request("https://worker.test/webhook", {
    method: "POST",
    body: failedBody,
    headers: { "x-github-event": "pull_request", "x-hub-signature-256": `sha256=${failedSig}` },
  }),
  { DB: broken, GITHUB_WEBHOOK_SECRET: SECRET },
  { waitUntil: () => {} },
);
check("a handler that throws answers 500, so GitHub marks it failed", failedRes.status, 500);

console.log("\n/api/version says when the recompute last ran");
raw.prepare(
  `INSERT INTO meta (key, value) VALUES ('checked_at', '2026-09-22T12:00:00.000Z'),
     ('behind', '["analytics"]')
   ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
).run();
const { handleFacets, handleVersion } = await import("../src/reads.js");
const versionRes = await handleVersion({ DB: db });
const versionBody = await versionRes.json();
check("carries checkedAt", versionBody.checkedAt, "2026-09-22T12:00:00.000Z");
check("carries behind", versionBody.behind, ["analytics"]);
check("still carries the version", typeof versionBody.version, "number");
check("no Updates scan yet, no stamp", versionBody.updatesAt, null);
raw.prepare("INSERT INTO meta (key, value) VALUES ('build_updates_at', '2026-11-09T15:00:00.000Z')").run();
check("carries when the Updates card last changed", (await (await handleVersion({ DB: db })).json()).updatesAt, "2026-11-09T15:00:00.000Z");

console.log("\n/api/search/facets is served from the cache");
const getFacets = async () => {
  const res = await handleFacets({ DB: db });
  return { status: res.status, body: await res.json() };
};
raw.prepare("DELETE FROM panel_cache WHERE name = 'facets'").run();
const live = await getFacets();
check("falls back to the live query with no cached row", live.status, 200);
check("and still offers the stored repos", live.body.repos.length > 0, true);

const cachedFacets = { repos: [{ name: "cached", n: 1 }], authors: [], labels: [] };
raw.prepare(
  `INSERT INTO panel_cache (name, json, computed_at, ms) VALUES ('facets', ?, '2026-09-22T12:00:00.000Z', 1)`,
).run(JSON.stringify(cachedFacets));
check("serves the cached blob when there is one", (await getFacets()).body, cachedFacets);

console.log(`\n${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
