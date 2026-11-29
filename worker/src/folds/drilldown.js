/**
 * The drilldown's picker indexes, coverage counts and schema keys, folded from
 * rows already in memory.
 *
 * Produces exactly what `panels/drilldown.js` produces from SQL, byte for byte;
 * `test/read-once.parity.test.js` holds it to that on the production export.
 * Which logins exist at all is assembled first from every source the SQL panel
 * uses, with that panel's bot rule for each, and the counts are joined on after.
 */

import { WINDOWS, isBot } from "../../../src/shared/contributor-rules.js";
import {
  ASSIGNED_FIELDS,
  CLOSED_FIELDS,
  FILED_FIELDS,
  ISSUE_OUTCOMES,
  ISSUE_SERIES_FIELDS,
  ISSUE_WINDOW_FIELDS,
  PR_OUTCOMES,
  RESOLVED_FIELDS,
  REVIEW_FIELDS,
  REVIEW_STATES,
  SERIES_FIELDS,
  byInvolvement,
} from "../../../src/shared/drilldown-rules.js";
import { BACKLOG_BUCKETS } from "../../../src/shared/analytics-rules.js";
import { forEachApproval, issueRecords, prIndex } from "./derive.js";

const later = (a, b) => (!a ? (b ?? null) : !b ? a : a > b ? a : b);
const human = (login) => !isBot(login);
const live = (p) => p.state === "OPEN" && p.merged_at == null;
const list = (text) => (!text || text === "[]" ? [] : JSON.parse(text));

function contributorIndex(rows) {
  const recs = issueRecords(rows);
  const out = new Map();
  const add = (login) => {
    if (login && !out.has(login)) out.set(login, { id: login, n: 0, a: 0, i: 0, last: null });
  };

  // Existence first: every login any source names, whether or not it counts.
  for (const p of rows.pull_requests) if (human(p.author)) add(p.author);
  forEachApproval(rows, (repo, n, login, at) => {
    if (at != null) add(login);
  });
  const prs = prIndex(rows);
  for (const r of rows.reviews) {
    if (r.submitted_at == null || !human(r.author)) continue;
    const p = prs.get(r.repo, r.pr_number);
    if (p && live(p) && p.author != null && r.author !== p.author) add(r.author);
  }
  for (const i of recs) {
    if (human(i.author)) add(i.author);
    if (i.firstResponder != null && human(i.firstResponder)) add(i.firstResponder);
    add(i.closer);
    add(i.fixer);
  }
  for (const p of rows.pull_requests) for (const login of list(p.assignees)) add(login);
  for (const i of recs) for (const login of i.assignees) add(login);
  for (const p of rows.pull_requests) if (live(p)) for (const login of list(p.review_requests)) add(login);

  // Then the counts. `n` and `a` replace, `i` sums filed, responses, closes and
  // fixes, and `last` is the latest of the dates each of those carries.
  for (const p of rows.pull_requests) {
    if (!human(p.author)) continue;
    const s = out.get(p.author);
    s.n++;
    s.last = later(s.last, p.created_at);
  }
  forEachApproval(rows, (repo, n, login, at) => {
    if (at == null) return;
    const s = out.get(login);
    s.a++;
    s.last = later(s.last, at);
  });
  for (const i of recs) {
    if (human(i.author)) {
      const s = out.get(i.author);
      s.i++;
      s.last = later(s.last, i.createdAt);
    }
    if (i.firstResponder != null && human(i.firstResponder)) {
      const s = out.get(i.firstResponder);
      s.i++;
      s.last = later(s.last, i.firstResponseAt);
    }
    for (const login of [i.closer, i.fixer]) {
      if (login == null) continue;
      const s = out.get(login);
      s.i++;
      s.last = later(s.last, i.closedAt);
    }
  }

  return [...out.values()].sort(byInvolvement((s) => s.n + s.a + s.i));
}

function repoIndex(rows) {
  const out = new Map();
  const at = (id) => {
    let s = out.get(id);
    if (!s) out.set(id, (s = { id, n: 0, open: 0, i: 0, iOpen: 0, last: null }));
    return s;
  };
  for (const p of rows.pull_requests) {
    const s = at(p.repo);
    s.n++;
    if (live(p)) s.open++;
    s.last = later(s.last, p.created_at);
  }
  for (const x of rows.issues) {
    const s = at(x.repo);
    s.i++;
    if (x.state === "OPEN") s.iOpen++;
    s.last = later(later(s.last, x.created_at), x.closed_at);
  }
  return [...out.values()].sort(byInvolvement((s) => s.n + s.i));
}

function coverage(rows) {
  const total = rows.pull_requests.length;
  const openPRs = rows.pull_requests.filter(live).length;
  let closed = 0;
  let unknown = 0;
  for (const x of rows.issues) {
    if (x.closed_at == null) continue;
    closed++;
    if (x.closer_known !== 1) unknown++;
  }
  return {
    prFieldCoverage: {
      openPRs,
      reviewRequests: openPRs,
      total,
      assignees: total,
      labels: total,
    },
    issueData: rows.issues.length > 0,
    closerCoverage: { closed, unknown },
  };
}

export function drilldownFold(rows, now = Date.now()) {
  const contributors = contributorIndex(rows);
  const repos = repoIndex(rows);

  return {
    ...coverage(rows),
    windows: WINDOWS,
    seriesFields: SERIES_FIELDS,
    resolvedFields: RESOLVED_FIELDS,
    issueSeriesFields: ISSUE_SERIES_FIELDS,
    issueWindowFields: ISSUE_WINDOW_FIELDS,
    backlogBuckets: BACKLOG_BUCKETS.map((b) => b.label),
    filedFields: FILED_FIELDS,
    closedFields: CLOSED_FIELDS,
    issueOutcomes: ISSUE_OUTCOMES,
    reviewFields: REVIEW_FIELDS,
    reviewStates: REVIEW_STATES,
    assignedFields: ASSIGNED_FIELDS,
    prOutcomes: PR_OUTCOMES,
    generatedAt: new Date(now).toISOString(),
    index: { contributors, repos },
  };
}
