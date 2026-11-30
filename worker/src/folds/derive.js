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

/** Drops what was derived from these rows, for when the rows outlive their folds. */
export const forget = (rows) => cache.delete(rows);

function memo(rows, name, build) {
  let entry = cache.get(rows);
  if (!entry) cache.set(rows, (entry = {}));
  if (!(name in entry)) entry[name] = build(rows);
  return entry[name];
}

/**
 * A map keyed on (repo, number) without building a string per key: one map per
 * repo, keyed on the number.
 */
export class PRMap {
  constructor() {
    this.repos = new Map();
  }
  get(repo, number) {
    return this.repos.get(repo)?.get(number);
  }
  has(repo, number) {
    return this.repos.get(repo)?.has(number) ?? false;
  }
  set(repo, number, v) {
    let m = this.repos.get(repo);
    if (!m) this.repos.set(repo, (m = new Map()));
    m.set(number, v);
    return this;
  }
  *values() {
    for (const m of this.repos.values()) yield* m.values();
  }
}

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
  memo(rows, "prIndex", ({ pull_requests: prs }) => {
    const m = new PRMap();
    for (const p of prs) m.set(p.repo, p.number, p);
    return m;
  });

export const firstPROf = (rows) => memo(rows, "firstPROf", ({ pull_requests: prs }) => firstByAuthor(prs));

// Approvals are taken from the reviews alone, so a review whose PR row is
// missing still counts. Each PR's approvers are a flat [login, at, …] list, one
// pair per human approver dated to their first approval. An approval with no
// submitted_at keeps a null date (SQL's MIN over nulls); callers that need a
// date skip it.
const reviewFacts = (rows) =>
  memo(rows, "reviewFacts", ({ reviews }) => {
    const byId = prIndex(rows);
    const approvers = new PRMap();
    const firstReview = new PRMap();
    const changed = new PRMap();
    for (const r of reviews) {
      if (isBot(r.author)) continue;
      const { repo, pr_number: n, submitted_at: at } = r;
      if (r.state === "CHANGES_REQUESTED") changed.set(repo, n, true);
      if (r.state === "APPROVED") {
        const list = approvers.get(repo, n);
        if (!list) approvers.set(repo, n, [r.author, at]);
        else {
          let k = 0;
          while (k < list.length && list[k] !== r.author) k += 2;
          if (k === list.length) list.push(r.author, at);
          else if (at != null && (list[k + 1] == null || at < list[k + 1])) list[k + 1] = at;
        }
      }
      if (at == null) continue;
      const pr = byId.get(repo, n);
      if (pr && r.author !== pr.author) {
        const prev = firstReview.get(repo, n);
        if (prev === undefined || at < prev) firstReview.set(repo, n, at);
      }
    }
    return { approvers, firstReview, changed };
  });

export const approvers = (rows) => reviewFacts(rows).approvers;

/** Calls fn(repo, number, login, at) once per approver per PR. */
export function forEachApproval(rows, fn) {
  for (const [repo, byNumber] of approvers(rows).repos) {
    for (const [n, list] of byNumber) {
      for (let k = 0; k < list.length; k += 2) fn(repo, n, list[k], list[k + 1]);
    }
  }
}

/** PRs with at least one dated human approval. */
export const approvedPRs = (rows) =>
  memo(rows, "approvedPRs", () => {
    const all = approvers(rows);
    return {
      has(repo, n) {
        const list = all.get(repo, n);
        if (list) for (let k = 1; k < list.length; k += 2) if (list[k] != null) return true;
        return false;
      },
    };
  });

export const firstReview = (rows) => reviewFacts(rows).firstReview;
export const changesRequestedPRs = (rows) => reviewFacts(rows).changed;

const NONE = Object.freeze([]);

// Label and login lists repeat the same few hundred names across every row, so
// each name is kept once.
function listReader() {
  const seen = new Map();
  return (text) => {
    if (!text || text === "[]") return NONE;
    const list = JSON.parse(text);
    for (let k = 0; k < list.length; k++) {
      const v = list[k];
      const kept = seen.get(v);
      if (kept === undefined) seen.set(v, v);
      else list[k] = kept;
    }
    return list;
  };
}

// The record shape `issueMetrics` folds, read through to the row so only the
// parsed lists and the closer and fixer take memory of their own.
class IssueRecord {
  constructor(row, labels, assignees) {
    this.row = row;
    this.labels = labels;
    this.assignees = assignees;
    this.closer = closerOf(this);
    this.fixer = fixerOf(this);
  }
  get repo() { return this.row.repo; }
  get number() { return this.row.number; }
  get author() { return this.row.author; }
  get createdAt() { return this.row.created_at; }
  get closedAt() { return this.row.closed_at; }
  get state() { return this.row.state; }
  get stateReason() { return this.row.state_reason; }
  get comments() { return this.row.comments; }
  get firstResponseAt() { return this.row.first_response_at; }
  get firstResponder() { return this.row.first_responder; }
  get responseUnknown() { return this.row.response_unknown === 1; }
  get closedBy() { return this.row.closed_by; }
  get closerKnown() { return this.row.closer_known === 1; }
  get closedVia() {
    const r = this.row;
    return r.closed_via_kind
      ? {
          kind: r.closed_via_kind,
          repo: r.closed_via_repo ?? null,
          number: r.closed_via_number ?? null,
          author: r.closed_via_author ?? null,
        }
      : null;
  }
}

// One per issue row, in the same order.
export const issueRecords = (rows) =>
  memo(rows, "issueRecords", ({ issues }) => {
    const read = listReader();
    return issues.map((r) => new IssueRecord(r, read(r.labels), read(r.assignees)));
  });

export const firstIssueOf = (rows) => memo(rows, "firstIssueOf", ({ issues }) => firstByAuthor(issues));
