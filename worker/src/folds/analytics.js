/**
 * PR Analytics, folded from rows already in memory.
 *
 * Produces exactly what `panels/analytics.js` produces from SQL, byte for byte;
 * `test/read-once.parity.test.js` holds it to that on the production export.
 * Where the two could quietly differ (NULL authors, ties, the CHANGES_REQUESTED
 * rule having no self-exclusion, reviews whose PR row is missing) this follows
 * the SQL.
 */

import { WINDOWS, isBot } from "../../../src/shared/contributor-rules.js";
import {
  BACKLOG_BUCKETS,
  DAY_SERIES_DAYS,
  DEFAULT_ORG,
  GROSSING_ORG_N,
  HEATMAP_DAYS,
  SIZE_BUCKETS,
  byCountThenKey,
  isoBound,
  pct,
  round1,
  weekKey,
} from "../../../src/shared/analytics-rules.js";
import { periodsFor } from "../periods.js";

const DAY = 86_400_000;

const hours = (from, to) => (Date.parse(to) - Date.parse(from)) / 1000 / 3600;

const ascending = (list) => list.sort((a, b) => a - b);

const inPeriod = (ts, p) => ts != null && ts >= p.from && ts < p.to;

function keys() {
  const weeks = new Map();
  return {
    day: (ts) => ts.slice(0, 10),
    month: (ts) => ts.slice(0, 7),
    week: (ts) => {
      const d = ts.slice(0, 10);
      let k = weeks.get(d);
      if (k === undefined) weeks.set(d, (k = weekKey(new Date(`${d}T00:00:00Z`))));
      return k;
    },
  };
}

function bucketIn(map, b, t) {
  let e = map.get(b);
  if (!e) {
    e = { b, t, opened: 0, merged: 0, closed: 0, authors: new Set(), newAuthors: 0, merge: [], review: [] };
    map.set(b, e);
  } else if (t < e.t) e.t = t;
  return e;
}

const finishBucket = (e) => {
  const merge = ascending(e.merge);
  const review = ascending(e.review);
  return {
    b: e.b,
    t: e.t,
    opened: e.opened,
    merged: e.merged,
    closed: e.closed,
    authors: e.authors.size,
    newAuthors: e.newAuthors,
    mergeMedianH: round1(pct(merge, 50)),
    mergeP90H: round1(pct(merge, 90)),
    reviewMedianH: round1(pct(review, 50)),
    mergeN: merge.length,
    reviewN: review.length,
  };
};

const topN = (entries, keyName, countOf, n = 8) =>
  entries.sort(byCountThenKey((e) => e[keyName], countOf)).slice(0, n);

function grossing(prs, field) {
  return prs
    .filter((p) => (p[field] ?? 0) > 0)
    .sort((a, b) => b[field] - a[field] || b.number - a.number)
    .slice(0, GROSSING_ORG_N)
    .map((p) => ({
      repo: p.repo,
      number: p.number,
      title: p.title ?? "",
      author: isBot(p.author) ? null : p.author,
      count: p[field],
    }));
}

export function analyticsFold({ pull_requests: prs, reviews }, now = Date.now()) {
  const periods = periodsFor(now);
  const dayCutoff = now - DAY_SERIES_DAYS * DAY;
  const dayFrom = isoBound(dayCutoff);
  const heatFrom = isoBound(now - HEATMAP_DAYS * DAY);
  const key = keys();
  const idOf = (repo, number) => `${repo}\u0000${number}`;

  const byId = new Map(prs.map((p) => [idOf(p.repo, p.number), p]));

  // One approval per reviewer per PR, dated to their first. Taken from the
  // reviews alone, as the SQL does, so a review whose PR row is missing still
  // counts towards the approval totals.
  const approvers = new Map();
  const firstReview = new Map();
  const changed = new Set();
  for (const r of reviews) {
    if (isBot(r.author)) continue;
    const id = idOf(r.repo, r.pr_number);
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

  // A person's first PR, ties on the same second broken by `repo#number` as text.
  const firstOf = new Map();
  for (const p of prs) {
    if (isBot(p.author)) continue;
    const prev = firstOf.get(p.author);
    if (
      !prev ||
      p.created_at < prev.created_at ||
      (p.created_at === prev.created_at && `${p.repo}#${p.number}` < `${prev.repo}#${prev.number}`)
    ) {
      firstOf.set(p.author, p);
    }
  }

  const totals = { prs: 0, merged: 0, open: 0, closed: 0 };
  const repoNames = new Set();
  const series = { day: new Map(), week: new Map(), month: new Map() };
  const acc = periods.map(() => ({
    opened: 0,
    merged: 0,
    closed: 0,
    comments: 0,
    additions: 0,
    deletions: 0,
    commits: 0,
    approvedMerges: 0,
    changedMerges: 0,
    merge: [],
    review: [],
    size: [],
    abandon: [],
  }));
  const authors = new Map();
  const repos = new Map();
  const sizes = SIZE_BUCKETS.map(() => ({ prs: 0, merged: 0, hours: [] }));
  const heat = Array.from({ length: 7 }, () => new Array(24).fill(0));
  const open = [];

  for (const p of prs) {
    const id = idOf(p.repo, p.number);
    const human = !isBot(p.author);
    const merged = p.merged_at != null;
    const closedState = !merged && p.state === "CLOSED";
    const ended = merged ? p.merged_at : closedState ? (p.closed_at ?? p.updated_at) : null;
    const mergeH = merged ? hours(p.created_at, p.merged_at) : null;
    const fr = firstReview.get(id);
    const reviewH = fr === undefined ? null : hours(p.created_at, fr);
    const isFirst = human && firstOf.get(p.author) === p;
    const sized = p.additions != null;
    const lines = sized ? p.additions + (p.deletions ?? 0) : null;

    totals.prs++;
    if (merged) totals.merged++;
    else if (p.state === "OPEN") totals.open++;
    else totals.closed++;
    repoNames.add(p.repo);

    for (const grain of ["day", "week", "month"]) {
      const cut = grain === "day" ? dayFrom : null;
      const map = series[grain];
      if (cut == null || p.created_at >= cut) {
        const e = bucketIn(map, key[grain](p.created_at), p.created_at);
        e.opened++;
        if (human) e.authors.add(p.author);
        if (isFirst) e.newAuthors++;
        if (merged) e.merge.push(mergeH);
        if (reviewH != null) e.review.push(reviewH);
      }
      if (ended != null && (cut == null || ended >= cut)) {
        const e = bucketIn(map, key[grain](ended), ended);
        if (merged) e.merged++;
        else e.closed++;
      }
    }

    let author = null;
    if (human) {
      author = authors.get(p.author);
      if (!author) authors.set(p.author, (author = { login: p.author, first: p.created_at, n: periods.map(() => 0) }));
      else if (p.created_at < author.first) author.first = p.created_at;
    }
    let repo = repos.get(p.repo);
    if (!repo) repos.set(p.repo, (repo = { repo: p.repo, n: periods.map(() => 0), m: periods.map(() => 0) }));

    const x = p.closed_at ?? p.updated_at;
    periods.forEach((period, i) => {
      const a = acc[i];
      if (inPeriod(p.created_at, period)) {
        a.opened++;
        a.comments += p.comments ?? 0;
        if (sized) {
          a.additions += p.additions;
          a.deletions += p.deletions ?? 0;
          a.commits += p.commits ?? 0;
          a.size.push(lines);
        }
        if (reviewH != null) a.review.push(reviewH);
        if (author) author.n[i]++;
        repo.n[i]++;
        if (merged) repo.m[i]++;
      }
      if (merged && inPeriod(p.merged_at, period)) {
        a.merged++;
        a.merge.push(mergeH);
        if (approved.has(id)) a.approvedMerges++;
        if (changed.has(id)) a.changedMerges++;
      }
      if (closedState && inPeriod(x, period)) a.closed++;
      if (closedState && inPeriod(p.closed_at, period)) a.abandon.push(hours(p.created_at, p.closed_at));
    });

    if (sized) {
      const i = SIZE_BUCKETS.findIndex((b) => lines < b.max);
      const b = sizes[i === -1 ? SIZE_BUCKETS.length - 1 : i];
      b.prs++;
      if (merged) {
        b.merged++;
        b.hours.push(mergeH);
      }
    }

    if (human && p.created_at >= heatFrom) {
      const d = new Date(p.created_at);
      heat[(d.getUTCDay() + 6) % 7][Number(p.created_at.slice(11, 13))]++;
    }

    if (p.state === "OPEN" && !merged) open.push(p);
  }

  const reviewers = new Map();
  for (const a of approvers.values()) {
    let r = reviewers.get(a.login);
    if (!r) reviewers.set(a.login, (r = { login: a.login, n: periods.map(() => 0) }));
    periods.forEach((period, i) => {
      if (inPeriod(a.at, period)) r.n[i]++;
    });
  }

  const authorList = [...authors.values()];
  const reviewerList = [...reviewers.values()];
  const repoList = [...repos.values()];
  const newContributors = periods.map((period) => authorList.filter((a) => inPeriod(a.first, period)).length);

  function summarize(i) {
    const s = acc[i];
    const merge = ascending(s.merge);
    const review = ascending(s.review);
    const size = ascending(s.size);
    const abandon = ascending(s.abandon);
    const active = reviewerList.filter((r) => r.n[i] > 0);
    const reviewerTotal = active.reduce((n, r) => n + r.n[i], 0);
    const top5 = active
      .map((r) => r.n[i])
      .sort((a, b) => b - a)
      .slice(0, 5)
      .reduce((n, v) => n + v, 0);

    return {
      opened: s.opened,
      merged: s.merged,
      closed: s.closed,
      activeAuthors: authorList.filter((a) => a.n[i] > 0).length,
      activeReviewers: active.length,
      activeRepos: repoList.filter((r) => r.n[i] > 0).length,
      newContributors: newContributors[i],
      approvals: reviewerTotal,
      mergeRate: s.merged + s.closed ? s.merged / (s.merged + s.closed) : null,
      approvedShare: s.merged ? s.approvedMerges / s.merged : null,
      unapprovedMerges: s.merged - s.approvedMerges,
      changesRequestedShare: s.merged ? s.changedMerges / s.merged : null,
      medianAbandonHours: abandon.length ? round1(pct(abandon, 50)) : null,
      abandonedWithTime: abandon.length,
      reviewConcentration: reviewerTotal ? top5 / reviewerTotal : null,
      medianMergeHours: round1(pct(merge, 50)),
      p90MergeHours: round1(pct(merge, 90)),
      medianFirstReviewHours: round1(pct(review, 50)),
      additions: s.additions,
      deletions: s.deletions,
      linesChanged: s.additions + s.deletions,
      commits: s.commits,
      comments: s.comments,
      medianPRLines: size.length ? pct(size, 50) : null,
      p90PRLines: size.length ? pct(size, 90) : null,
      sizedPRs: size.length,
    };
  }

  const index = new Map(periods.map((p, i) => [p.key, i]));

  const byWindow = Object.fromEntries(
    WINDOWS.map((w) => {
      const i = index.get(w.id);
      const prevI = index.get(`prev:${w.id}`);
      return [
        w.id,
        {
          ...summarize(i),
          topRepos: topN(
            repoList.filter((r) => r.n[i] > 0).map((r) => ({ repo: r.repo, opened: r.n[i], merged: r.m[i] })),
            "repo",
            (e) => e.opened,
          ),
          topAuthors: topN(
            authorList.filter((a) => a.n[i] > 0).map((a) => ({ login: a.login, count: a.n[i] })),
            "login",
            (e) => e.count,
          ),
          topReviewers: topN(
            reviewerList.filter((r) => r.n[i] > 0).map((r) => ({ login: r.login, count: r.n[i] })),
            "login",
            (e) => e.count,
          ),
          prev: prevI == null ? null : summarize(prevI),
          prevLabel: w.days == null ? null : `previous ${w.label.toLowerCase()}`,
        },
      ];
    }),
  );

  open.sort((a, b) =>
    a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1
      : a.repo < b.repo ? -1 : a.repo > b.repo ? 1
        : a.number - b.number,
  );
  const oldest = open.map((p) => ({
    repo: p.repo,
    number: p.number,
    author: p.author,
    url: `https://github.com/${DEFAULT_ORG}/${p.repo}/pull/${p.number}`,
    ageDays: Math.floor((now - Date.parse(p.created_at)) / DAY),
    staleDays: p.updated_at ? Math.floor((now - Date.parse(p.updated_at)) / DAY) : null,
    reviewed: firstReview.has(idOf(p.repo, p.number)),
  }));

  const backlogCounts = BACKLOG_BUCKETS.map((b) => ({ label: b.label, count: 0 }));
  for (const pr of oldest) {
    const i = BACKLOG_BUCKETS.findIndex((b) => pr.ageDays < b.max);
    backlogCounts[i === -1 ? BACKLOG_BUCKETS.length - 1 : i].count++;
  }

  const firstPR = authorList.reduce((min, a) => (min == null || a.first < min ? a.first : min), null);
  const seriesOf = (map) => [...map.values()].map(finishBucket).sort((a, b) => a.b.localeCompare(b.b));

  return {
    windows: WINDOWS,
    totals: {
      prs: totals.prs,
      merged: totals.merged,
      open: totals.open,
      closed: totals.closed,
      approvals: approvers.size,
      contributors: authors.size,
      repos: repoNames.size,
      firstPR,
    },
    series: {
      day: seriesOf(series.day),
      week: seriesOf(series.week),
      month: seriesOf(series.month),
      dayFrom: new Date(dayCutoff).toISOString().slice(0, 10),
    },
    byWindow,
    backlog: {
      total: oldest.length,
      unreviewed: oldest.filter((p) => !p.reviewed).length,
      buckets: backlogCounts,
      oldest: oldest.slice(0, 25),
    },
    grossing: {
      commented: grossing(prs, "comments"),
      liked: grossing(prs, "thumbs_up"),
      disliked: grossing(prs, "thumbs_down"),
    },
    sizes: SIZE_BUCKETS.map((def, i) => {
      const b = sizes[i];
      const h = ascending(b.hours);
      return {
        label: def.label,
        detail: def.detail,
        prs: b.prs,
        merged: b.merged,
        mergeRate: b.prs ? b.merged / b.prs : null,
        medianMergeH: round1(pct(h, 50)),
        p90MergeH: round1(pct(h, 90)),
      };
    }),
    heatmap: heat,
  };
}
