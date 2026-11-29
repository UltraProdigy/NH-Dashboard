/**
 * Intermediate maps more than one fold needs, built once per rows object.
 *
 * Cached on the rows object itself, so a filtered view of the rows gets its own
 * set and the cache goes when the rows do.
 */

import { isBot } from "../../../src/shared/contributor-rules.js";
import { weekKey } from "../../../src/shared/analytics-rules.js";
import { closerOf, fixerOf } from "../../../src/panels/issueMetrics.js";

const cache = new WeakMap();

function memo(rows, name, build) {
  let entry = cache.get(rows);
  if (!entry) cache.set(rows, (entry = {}));
  if (!(name in entry)) entry[name] = build(rows);
  return entry[name];
}

export const prId = (repo, number) => `${repo}\u0000${number}`;

export const hours = (from, to) => (Date.parse(to) - Date.parse(from)) / 1000 / 3600;

const weeks = new Map();

export const bucketKey = {
  day: (ts) => ts.slice(0, 10),
  month: (ts) => ts.slice(0, 7),
  week: (ts) => {
    const d = ts.slice(0, 10);
    let k = weeks.get(d);
    if (k === undefined) weeks.set(d, (k = weekKey(new Date(`${d}T00:00:00Z`))));
    return k;
  },
};

// Earliest created_at per human author, ties broken on `repo#number` as text.
function firstByAuthor(list) {
  const first = new Map();
  for (const x of list) {
    if (isBot(x.author)) continue;
    const prev = first.get(x.author);
    if (
      !prev ||
      x.created_at < prev.created_at ||
      (x.created_at === prev.created_at && `${x.repo}#${x.number}` < `${prev.repo}#${prev.number}`)
    ) {
      first.set(x.author, x);
    }
  }
  return first;
}

export const prIndex = (rows) =>
  memo(rows, "prIndex", ({ pull_requests: prs }) => new Map(prs.map((p) => [prId(p.repo, p.number), p])));

export const firstPROf = (rows) => memo(rows, "firstPROf", ({ pull_requests: prs }) => firstByAuthor(prs));

// Approvals are taken from the reviews alone, so a review whose PR row is
// missing still counts.
const reviewFacts = (rows) =>
  memo(rows, "reviewFacts", ({ reviews }) => {
    const byId = prIndex(rows);
    const approvers = new Map();
    const firstReview = new Map();
    const changed = new Set();
    for (const r of reviews) {
      if (isBot(r.author)) continue;
      const id = prId(r.repo, r.pr_number);
      if (r.state === "CHANGES_REQUESTED") changed.add(id);
      if (r.submitted_at == null) continue;
      if (r.state === "APPROVED") {
        const k = `${id}\u0000${r.author}`;
        const prev = approvers.get(k);
        if (!prev) approvers.set(k, { id, login: r.author, at: r.submitted_at });
        else if (r.submitted_at < prev.at) prev.at = r.submitted_at;
      }
      const pr = byId.get(id);
      if (pr && r.author !== pr.author) {
        const prev = firstReview.get(id);
        if (prev === undefined || r.submitted_at < prev) firstReview.set(id, r.submitted_at);
      }
    }
    const approved = new Set();
    for (const a of approvers.values()) approved.add(a.id);
    return { approvers, firstReview, changed, approved };
  });

export const approvers = (rows) => reviewFacts(rows).approvers;
export const approvedPRs = (rows) => reviewFacts(rows).approved;
export const firstReview = (rows) => reviewFacts(rows).firstReview;
export const changesRequestedPRs = (rows) => reviewFacts(rows).changed;

// The record shape `issueMetrics` folds, one per issue row and in the same
// order, with the closer and fixer worked out once.
export const issueRecords = (rows) =>
  memo(rows, "issueRecords", ({ issues }) =>
    issues.map((r) => {
      const i = {
        repo: r.repo,
        number: r.number,
        author: r.author,
        createdAt: r.created_at,
        closedAt: r.closed_at,
        state: r.state,
        stateReason: r.state_reason,
        labels: JSON.parse(r.labels || "[]"),
        assignees: JSON.parse(r.assignees || "[]"),
        comments: r.comments,
        firstResponseAt: r.first_response_at,
        firstResponder: r.first_responder,
        responseUnknown: r.response_unknown === 1,
        closedBy: r.closed_by,
        closerKnown: r.closer_known === 1,
        closedVia: r.closed_via_kind
          ? {
              kind: r.closed_via_kind,
              repo: r.closed_via_repo ?? null,
              number: r.closed_via_number ?? null,
              author: r.closed_via_author ?? null,
            }
          : null,
      };
      i.closer = closerOf(i);
      i.fixer = fixerOf(i);
      return i;
    }),
  );

export const firstIssueOf = (rows) => memo(rows, "firstIssueOf", ({ issues }) => firstByAuthor(issues));
