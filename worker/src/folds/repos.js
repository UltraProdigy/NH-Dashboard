/**
 * Repo Activity, folded from rows already in memory.
 *
 * Produces exactly what `panels/repos.js` produces from SQL, byte for byte;
 * `test/read-once.parity.test.js` holds it to that on the production export.
 */

import { WINDOWS, isBot } from "../../../src/shared/contributor-rules.js";
import { isoBound, pct, round1 } from "../../../src/shared/analytics-rules.js";
import {
  CONCENTRATION_N,
  LIFECYCLE,
  STALE_OPEN_PR_DAYS,
  byActivityThenRepo,
  lifecycleOf,
} from "../../../src/shared/repo-activity-rules.js";
import { PRMap, forEachApproval, hours } from "./derive.js";

const DAY = 86_400_000;

const WINDOW_FIELDS = [
  "opened",
  "merged",
  "closed",
  "mergeRate",
  "approvals",
  "people",
  "reviewers",
  "medianMergeHours",
  "issuesOpened",
  "issuesClosed",
];

const round3 = (n) => (n == null ? null : Math.round(n * 1000) / 1000);
const minISO = (a, b) => (!a ? b : !b ? a : a < b ? a : b);
const maxISO = (a, b) => (!a ? b : !b ? a : a > b ? a : b);
// Latest timestamp per key, null when a key has only ever been seen undated.
const latest = (map, k, ts) => {
  const prev = map.get(k);
  if (prev === undefined || (ts != null && (prev == null || ts > prev))) map.set(k, ts);
};

export function reposFold(rows, now = Date.now()) {
  const bounds = WINDOWS.map((w) => (w.days == null ? null : isoBound(now - w.days * DAY)));
  const staleBefore = isoBound(now - STALE_OPEN_PR_DAYS * DAY);
  const since = (ts, from) => ts != null && (from == null || ts >= from);

  const byRepo = new Map();
  const entry = (repo) => {
    let r = byRepo.get(repo);
    if (!r) {
      r = {
        repo,
        totalPRs: 0,
        totalIssues: 0,
        openPRs: 0,
        staleOpenPRs: 0,
        unreviewedOpenPRs: 0,
        openIssues: 0,
        unansweredIssues: 0,
        first: null,
        last: null,
        w: WINDOWS.map(() => ({
          opened: 0,
          merged: 0,
          closed: 0,
          approvals: 0,
          issuesOpened: 0,
          issuesClosed: 0,
        })),
        authors: new Map(),
        approvers: new Map(),
        merges: [],
      };
      byRepo.set(repo, r);
    }
    return r;
  };

  const reviewed = new PRMap();
  for (const v of rows.reviews) if (v.submitted_at != null) reviewed.set(v.repo, v.pr_number, true);

  for (const p of rows.pull_requests) {
    const r = entry(p.repo);
    const closedAt =
      p.merged_at == null && p.state === "CLOSED" ? (p.closed_at ?? p.updated_at) : null;
    r.totalPRs++;
    if (p.state === "OPEN") {
      r.openPRs++;
      if (p.created_at != null && p.created_at <= staleBefore) r.staleOpenPRs++;
      if (!reviewed.has(p.repo, p.number)) r.unreviewedOpenPRs++;
    }
    bounds.forEach((from, i) => {
      const w = r.w[i];
      if (since(p.created_at, from)) w.opened++;
      if (since(p.merged_at, from)) w.merged++;
      if (since(closedAt, from)) w.closed++;
    });
    if (!isBot(p.author)) latest(r.authors, p.author, p.created_at);
    if (p.merged_at != null) r.merges.push({ at: p.merged_at, h: hours(p.created_at, p.merged_at) });
    r.first = minISO(minISO(minISO(r.first, p.created_at), p.merged_at), closedAt);
    r.last = maxISO(maxISO(maxISO(r.last, p.created_at), p.merged_at), closedAt);
  }

  forEachApproval(rows, (repo, n, login, at) => {
    if (at == null || isBot(login)) return;
    const r = entry(repo);
    bounds.forEach((from, i) => {
      if (since(at, from)) r.w[i].approvals++;
    });
    latest(r.approvers, login, at);
  });

  for (const x of rows.issues) {
    const r = entry(x.repo);
    r.totalIssues++;
    if (x.state === "OPEN") {
      r.openIssues++;
      if (x.first_response_at == null && x.response_unknown === 0) r.unansweredIssues++;
    }
    bounds.forEach((from, i) => {
      const w = r.w[i];
      if (since(x.created_at, from)) w.issuesOpened++;
      if (since(x.closed_at, from)) w.issuesClosed++;
    });
    r.first = minISO(minISO(r.first, x.created_at), x.closed_at);
    r.last = maxISO(maxISO(r.last, x.created_at), x.closed_at);
  }

  const out = [];
  for (const r of byRepo.values()) {
    const idleDays = r.last == null ? null : Math.floor((now - Date.parse(r.last)) / DAY);
    const row = {
      repo: r.repo,
      totalPRs: r.totalPRs,
      totalIssues: r.totalIssues,
      openPRs: r.openPRs,
      staleOpenPRs: r.staleOpenPRs,
      unreviewedOpenPRs: r.unreviewedOpenPRs,
      openIssues: r.openIssues,
      unansweredIssues: r.unansweredIssues,
      first: r.first,
      last: r.last,
      idleDays,
      lifecycle: lifecycleOf(idleDays),
    };
    const merges = r.merges.sort((a, b) => a.h - b.h);
    WINDOWS.forEach((win, i) => {
      const from = bounds[i];
      const w = r.w[i];
      const count = (map) => {
        let n = 0;
        for (const ts of map.values()) if (from == null || (ts != null && ts >= from)) n++;
        return n;
      };
      const hrs = merges.filter((m) => from == null || m.at >= from).map((m) => m.h);
      row[win.id] = [
        w.opened,
        w.merged,
        w.closed,
        round3(w.merged + w.closed ? w.merged / (w.merged + w.closed) : null),
        w.approvals,
        count(r.authors),
        count(r.approvers),
        round1(pct(hrs, 50)),
        w.issuesOpened,
        w.issuesClosed,
      ];
    });
    out.push(row);
  }

  const OPENED = WINDOW_FIELDS.indexOf("opened");
  const ISSUES_OPENED = WINDOW_FIELDS.indexOf("issuesOpened");
  const activityIn = (r, id) => r[id][OPENED] + r[id][ISSUES_OPENED];

  out.sort(byActivityThenRepo((r) => activityIn(r, "all")));

  const org = {
    repos: out.length,
    byLifecycle: LIFECYCLE.map((b) => ({
      id: b.id,
      label: b.label,
      detail: b.detail,
      count: out.filter((r) => r.lifecycle === b.id).length,
    })),
    openPRs: out.reduce((n, r) => n + r.openPRs, 0),
    staleOpenPRs: out.reduce((n, r) => n + r.staleOpenPRs, 0),
    openIssues: out.reduce((n, r) => n + r.openIssues, 0),
    unansweredIssues: out.reduce((n, r) => n + r.unansweredIssues, 0),
    byWindow: Object.fromEntries(
      WINDOWS.map((w) => {
        const activity = out.map((r) => activityIn(r, w.id)).sort((a, b) => b - a);
        const total = activity.reduce((n, v) => n + v, 0);
        const top = activity.slice(0, CONCENTRATION_N).reduce((n, v) => n + v, 0);
        return [
          w.id,
          {
            activeRepos: activity.filter((v) => v > 0).length,
            opened: out.reduce((n, r) => n + r[w.id][OPENED], 0),
            issuesOpened: out.reduce((n, r) => n + r[w.id][ISSUES_OPENED], 0),
            concentration: round3(total ? top / total : null),
          },
        ];
      }),
    ),
  };

  return {
    windows: WINDOWS,
    windowFields: WINDOW_FIELDS,
    concentrationN: CONCENTRATION_N,
    org,
    rows: out,
  };
}
