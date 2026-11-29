/**
 * Issue Analytics, folded from rows already in memory.
 *
 * Produces exactly what `panels/issues.js` produces from SQL, byte for byte;
 * `test/read-once.parity.test.js` holds it to that on the production export.
 * Where SQL and JS could quietly differ (a SUM over only NULLs, `= '[]'` tested
 * on the raw string, ties) this follows the SQL.
 */

import { ISSUE_LABEL_REPO, ISSUE_STALE_DAYS } from "../../../src/config.js";
import {
  BACKLOG_BUCKETS,
  DAY_SERIES_DAYS,
  DEFAULT_ORG,
  byCountThenKey,
  isoBound,
  pct,
  round1,
} from "../../../src/shared/analytics-rules.js";
import { WINDOWS, isBot } from "../../../src/shared/contributor-rules.js";
import {
  PEOPLE_CAP,
  PERSON_FIELDS,
  blankPersonPeriod,
  foldPerson,
  inPeriod as inWindow,
  median,
  packPerson,
  summarizePersonPeriod,
} from "../../../src/panels/issueMetrics.js";
import {
  GROUP_ORDER,
  SERIES_MIN,
  SERIES_MONTHS,
  UNRESOLVED,
  byLabelGroupThenOpen,
  byMetricThenIssue,
  splitLabel,
} from "../../../src/shared/issue-rules.js";
import { periodsFor } from "../periods.js";
import { bucketKey, firstIssueOf, hours, issueRecords } from "./derive.js";

const DAY = 86_400_000;
const GRAINS = ["day", "week", "month"];

const round3 = (n) => (n == null ? null : Math.round(n * 1000) / 1000);
const ascending = (list) => list.sort((a, b) => a - b);
const inPeriod = (ts, p) => ts != null && ts >= p.from && ts < p.to;
const human = (login) => !isBot(login);
const unresolved = (reason) => UNRESOLVED.includes(reason);
const completed = (reason) => reason == null || !unresolved(reason);
const bump = (map, k, n = 1) => map.set(k, (map.get(k) ?? 0) + n);

const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

export const byOpenThenRepo = (a, b) => b.open - a.open || b.total - a.total || byString(a.repo, b.repo);

const topOf = (map, key, n) =>
  [...map.entries()]
    .map(([k, count]) => ({ [key]: k, count }))
    .sort(byCountThenKey((x) => x[key], (x) => x.count))
    .slice(0, n);

function seriesBucket(map, b, t) {
  let x = map.get(b);
  if (!x) {
    x = { b, t, opened: 0, closed: 0, unresolved: 0, reasoned: 0, reporters: new Set(), newReporters: 0,
          closeN: 0, responseN: 0, close: [], response: [] };
    map.set(b, x);
  } else if (t < x.t) x.t = t;
  return x;
}

const finishSeries = (x) => {
  const close = ascending(x.close);
  const response = ascending(x.response);
  return {
    b: x.b,
    t: x.t,
    opened: x.opened,
    closed: x.closed,
    // SUM over nothing but NULL reasons is NULL in SQL.
    unresolved: x.closed && !x.reasoned ? null : x.unresolved,
    net: x.opened - x.closed,
    reporters: x.reporters.size,
    newReporters: x.newReporters,
    closeMedianH: round1(pct(close, 50)),
    closeP90H: round1(pct(close, 90)),
    responseMedianH: round1(pct(response, 50)),
    closeN: x.closeN,
    responseN: x.responseN,
  };
};

const blankPeriod = () => ({
  opened: 0,
  comments: 0,
  labeled: 0,
  unanswered: 0,
  answered: 0,
  closed: 0,
  notPlanned: 0,
  duplicate: 0,
  completed: 0,
  closedByPR: 0,
  unknownCloser: 0,
  closedByHand: 0,
  responses: 0,
  newReporters: 0,
  reporters: new Map(),
  repos: new Map(),
  responders: new Map(),
  closers: new Map(),
  labels: new Map(),
  assignees: new Map(),
  close: [],
  response: [],
});

function people(recs, now) {
  const wins = WINDOWS.map((w) => ({
    key: w.id,
    from: w.days == null ? -Infinity : now - w.days * DAY,
    to: Infinity,
  }));

  const counts = new Map();
  const count = (login, wi, slot) => {
    let a = counts.get(login);
    if (!a) counts.set(login, (a = new Int32Array(wins.length * 2)));
    a[wi * 2 + slot]++;
  };

  for (const i of recs) {
    for (let wi = 0; wi < wins.length; wi++) {
      const p = wins[wi];
      if (human(i.author) && inWindow(p, i.createdAt)) count(i.author, wi, 0);
      if (i.firstResponder && human(i.firstResponder) && inWindow(p, i.firstResponseAt)) count(i.firstResponder, wi, 0);
      if (i.closer && inWindow(p, i.closedAt)) count(i.closer, wi, 0);
      if (i.fixer && inWindow(p, i.closedAt)) count(i.fixer, wi, 0);
      if (inWindow(p, i.createdAt)) for (const a of i.assignees) if (human(a)) count(a, wi, 1);
    }
  }

  const selected = new Set();
  for (let wi = 0; wi < wins.length; wi++) {
    const eligible = [...counts.entries()].filter(([, a]) => a[wi * 2] || a[wi * 2 + 1]);
    eligible.sort(byCountThenKey((e) => e[0], (e) => e[1][wi * 2]));
    for (const [login] of eligible.slice(0, PEOPLE_CAP)) selected.add(login);
  }

  const acc = new Map();
  for (const login of selected) acc.set(login, Object.fromEntries(wins.map((w) => [w.key, blankPersonPeriod()])));

  for (const i of recs) {
    const involved = new Set();
    if (human(i.author)) involved.add(i.author);
    if (i.firstResponder && human(i.firstResponder)) involved.add(i.firstResponder);
    if (i.closer) involved.add(i.closer);
    if (i.fixer) involved.add(i.fixer);
    for (const a of i.assignees) if (human(a)) involved.add(a);

    let ctx = null;
    for (const login of involved) {
      const rec = acc.get(login);
      if (!rec) continue;
      ctx ??= {
        labels: i.labels,
        closeHours: i.closedAt ? (Date.parse(i.closedAt) - Date.parse(i.createdAt)) / 3_600_000 : null,
        responseHours: i.firstResponseAt
          ? (Date.parse(i.firstResponseAt) - Date.parse(i.createdAt)) / 3_600_000
          : null,
        closedBy: i.closer,
        fixer: i.fixer,
      };
      for (const p of wins) foldPerson(rec[p.key], i, p, login, ctx);
    }
  }

  const out = {};
  for (const w of WINDOWS) {
    const rows = [];
    for (const [login, byWin] of acc) {
      const s = summarizePersonPeriod(byWin[w.id]);
      if (!s.involvement && !s.assigned) continue;
      rows.push([s.involvement, login, s]);
    }
    rows.sort(byCountThenKey((r) => r[1], (r) => r[0]));
    out[w.id] = rows.slice(0, PEOPLE_CAP).map(([, login, s]) => packPerson(login, s));
  }

  return { people: out, participants: counts.size };
}

function labels(raw, recs, now) {
  const stats = new Map();
  const series = new Map();
  const seriesCutoff = new Date(now - SERIES_MONTHS * 30.4 * DAY).toISOString().slice(0, 7);

  const bumpSeries = (name, month, slot) => {
    if (month < seriesCutoff) return;
    let byMonth = series.get(name);
    if (!byMonth) series.set(name, (byMonth = new Map()));
    const cell = byMonth.get(month) ?? [0, 0];
    cell[slot]++;
    byMonth.set(month, cell);
  };

  for (let k = 0; k < raw.length; k++) {
    const names = recs[k].labels;
    if (!names.length) continue;
    const r = raw[k];

    const open = r.state === "OPEN";
    const created = Date.parse(r.created_at);
    const closeH = r.closed_at ? (Date.parse(r.closed_at) - created) / 3_600_000 : null;
    const respH = r.first_response_at ? (Date.parse(r.first_response_at) - created) / 3_600_000 : null;
    const unanswered = !r.first_response_at && !r.response_unknown;
    const focus = r.repo === ISSUE_LABEL_REPO;
    const openedMonth = r.created_at.slice(0, 7);
    const closedMonth = r.closed_at ? r.closed_at.slice(0, 7) : null;

    for (const name of names) {
      const key = `${r.repo}\u0000${name}`;
      let l = stats.get(key);
      if (!l) {
        const { group, short } = splitLabel(name);
        stats.set(key, (l = {
          repo: r.repo, name, group, short,
          total: 0, open: 0, closed: 0, unanswered: 0,
          closeHours: [], responseHours: [],
        }));
      }
      l.total++;
      if (open) {
        l.open++;
        if (unanswered) l.unanswered++;
      } else l.closed++;
      if (closeH != null) l.closeHours.push(closeH);
      if (respH != null) l.responseHours.push(respH);

      if (focus) {
        bumpSeries(name, openedMonth, 0);
        if (closedMonth) bumpSeries(name, closedMonth, 1);
      }
    }
  }

  const rows = [...stats.values()]
    .map((l) => ({
      repo: l.repo,
      name: l.name,
      group: l.group,
      short: l.short,
      total: l.total,
      open: l.open,
      closed: l.closed,
      unanswered: l.unanswered,
      medianCloseHours: median(l.closeHours),
      medianFirstResponseHours: median(l.responseHours),
    }))
    .sort(byLabelGroupThenOpen);

  const byRepo = {};
  for (const l of rows) (byRepo[l.repo] ??= []).push(l);

  const bigEnough = new Set(
    rows.filter((l) => l.repo === ISSUE_LABEL_REPO && l.total >= SERIES_MIN).map((l) => l.name),
  );
  const seriesOut = {};
  for (const [name, byMonth] of series) {
    if (!bigEnough.has(name)) continue;
    seriesOut[name] = Object.fromEntries([...byMonth.entries()].sort((a, b) => byString(a[0], b[0])));
  }

  return {
    labelFocus: byRepo[ISSUE_LABEL_REPO] ? ISSUE_LABEL_REPO : Object.keys(byRepo)[0] ?? null,
    labelsByRepo: byRepo,
    labelSeries: seriesOut,
    labelSeriesMin: SERIES_MIN,
    labelGroupOrder: GROUP_ORDER,
    count: stats.size,
  };
}

export function issuesFold(rows, now = Date.now()) {
  const raw = rows.issues;
  const recs = issueRecords(rows);
  const firstOf = firstIssueOf(rows);
  const periods = periodsFor(now);
  const dayFrom = isoBound(now - DAY_SERIES_DAYS * DAY);
  const staleBefore = isoBound(now - ISSUE_STALE_DAYS * DAY + 1);

  const t = {
    issues: 0, open: 0, closed: 0, completed: 0, notPlanned: 0, duplicate: 0, reasoned: 0,
    unknownReason: 0, responseUnknown: 0, closedByPR: 0, closedByHand: 0, unknownCloser: 0,
    reporters: new Set(), repos: new Set(), firstIssue: null,
  };
  const series = { day: new Map(), week: new Map(), month: new Map() };
  const repos = new Map();
  const acc = periods.map(blankPeriod);
  const discussed = [];
  const open = [];

  for (let k = 0; k < raw.length; k++) {
    const r = raw[k];
    const rec = recs[k];
    const isOpen = r.state === "OPEN";
    const reason = r.state_reason;
    const byPR = r.closed_via_kind === "pr";
    const closedAt = r.closed_at;
    const wasClosed = closedAt != null;
    const responded = r.first_response_at != null;
    const reporter = human(r.author) ? r.author : null;
    const responder = responded && human(r.first_responder) ? r.first_responder : null;
    const closer = rec.closer;
    const isFirst = reporter != null && firstOf.get(r.author) === r;
    const closeH = wasClosed ? hours(r.created_at, closedAt) : null;
    const responseH = responded ? hours(r.created_at, r.first_response_at) : null;
    const unanswered = !responded && r.response_unknown === 0;
    const labeled = r.labels !== "[]";

    t.issues++;
    if (isOpen) t.open++;
    else {
      t.closed++;
      if (reason != null) t.reasoned++;
      if (reason === "NOT_PLANNED") t.notPlanned++;
      if (reason === "DUPLICATE") t.duplicate++;
      if (completed(reason)) {
        t.completed++;
        if (reason !== "COMPLETED") t.unknownReason++;
      }
    }
    if (r.response_unknown !== 0) t.responseUnknown++;
    if (wasClosed) {
      if (byPR) t.closedByPR++;
      else if (r.closer_known !== 1) t.unknownCloser++;
      else t.closedByHand++;
    }
    if (reporter != null) {
      t.reporters.add(reporter);
      if (t.firstIssue == null || r.created_at < t.firstIssue) t.firstIssue = r.created_at;
    }
    t.repos.add(r.repo);

    for (const grain of GRAINS) {
      const map = series[grain];
      const key = bucketKey[grain];
      const cut = grain === "day" ? dayFrom : null;
      if (cut == null || r.created_at >= cut) {
        const x = seriesBucket(map, key(r.created_at), r.created_at);
        x.opened++;
        if (reporter != null) x.reporters.add(reporter);
        if (isFirst) x.newReporters++;
        if (wasClosed) {
          x.closeN++;
          x.close.push(closeH);
        }
        if (responded) {
          x.responseN++;
          x.response.push(responseH);
        }
      }
      if (wasClosed && (cut == null || closedAt >= cut)) {
        const x = seriesBucket(map, key(closedAt), closedAt);
        x.closed++;
        if (reason != null) x.reasoned++;
        if (unresolved(reason)) x.unresolved++;
      }
    }

    let repo = repos.get(r.repo);
    if (!repo) {
      repos.set(r.repo, (repo = {
        repo: r.repo, total: 0, open: 0, closed: 0, unanswered: 0, unlabeled: 0, unassigned: 0,
        stale: 0, closedByPR: 0, reporters: new Set(), closers: new Set(), last: r.updated_at,
        close: [], response: [],
      }));
    } else if (r.updated_at > repo.last) repo.last = r.updated_at;
    repo.total++;
    if (isOpen) {
      repo.open++;
      if (unanswered) repo.unanswered++;
      if (!labeled) repo.unlabeled++;
      if (r.assignees === "[]") repo.unassigned++;
      if (r.updated_at < staleBefore) repo.stale++;
    } else repo.closed++;
    if (wasClosed) {
      if (byPR) repo.closedByPR++;
      repo.close.push(closeH);
    }
    if (responded) repo.response.push(responseH);
    if (reporter != null) repo.reporters.add(reporter);
    if (closer != null) repo.closers.add(closer);

    if (r.comments > 0) discussed.push(r);
    if (isOpen) open.push(k);

    for (let i = 0; i < periods.length; i++) {
      const p = periods[i];
      const a = acc[i];
      if (inPeriod(r.created_at, p)) {
        a.opened++;
        a.comments += r.comments ?? 0;
        if (labeled) a.labeled++;
        if (unanswered) a.unanswered++;
        if (responded) {
          a.answered++;
          a.response.push(responseH);
        }
        if (isFirst) a.newReporters++;
        if (reporter != null) bump(a.reporters, reporter);
        const o = a.repos.get(r.repo);
        if (o) {
          o[0]++;
          if (wasClosed) o[1]++;
        } else a.repos.set(r.repo, [1, wasClosed ? 1 : 0]);
        for (const name of rec.labels) {
          const cell = a.labels.get(name);
          if (cell) cell.opened++;
          else a.labels.set(name, { name, opened: 1 });
        }
        for (const login of rec.assignees) if (human(login)) bump(a.assignees, login);
      }
      if (inPeriod(closedAt, p)) {
        a.closed++;
        if (reason === "NOT_PLANNED") a.notPlanned++;
        if (reason === "DUPLICATE") a.duplicate++;
        if (completed(reason)) a.completed++;
        if (byPR) a.closedByPR++;
        else if (r.closer_known !== 1) a.unknownCloser++;
        else a.closedByHand++;
        a.close.push(closeH);
        if (closer != null) bump(a.closers, closer);
      }
      if (responder != null && inPeriod(r.first_response_at, p)) {
        a.responses++;
        bump(a.responders, responder);
      }
    }
  }

  const sums = (n) => (t.issues ? n : null);
  const reasonSum = (n) => (t.reasoned || t.open ? n : null);
  const folk = people(recs, now);
  const lab = labels(raw, recs, now);

  const summarize = (i) => {
    const a = acc[i];
    const close = ascending(a.close);
    const response = ascending(a.response);
    const decided = a.answered + a.unanswered;
    return {
      opened: a.opened,
      closed: a.closed,
      completed: a.completed,
      notPlanned: a.notPlanned,
      duplicate: a.duplicate,
      unresolved: a.notPlanned + a.duplicate,
      net: a.opened - a.closed,
      completedShare: a.closed ? a.completed / a.closed : null,
      medianCloseHours: round1(pct(close, 50)),
      p90CloseHours: round1(pct(close, 90)),
      medianFirstResponseHours: round1(pct(response, 50)),
      p90FirstResponseHours: round1(pct(response, 90)),
      labeledShare: a.opened ? a.labeled / a.opened : null,
      unlabeled: a.opened - a.labeled,
      answeredShare: decided ? a.answered / decided : null,
      neverAnswered: a.unanswered,
      reporters: a.reporters.size,
      newReporters: a.newReporters,
      responders: a.responders.size,
      responses: a.responses,
      closers: a.closers.size,
      closedByPR: a.closedByPR,
      closedByHand: a.closedByHand,
      unknownCloser: a.unknownCloser,
      assignees: a.assignees.size,
      activeRepos: a.repos.size,
      comments: a.comments,
      closedN: close.length,
      respondedN: response.length,
    };
  };

  const index = new Map(periods.map((p, i) => [p.key, i]));
  const byWindow = {};
  for (const w of WINDOWS) {
    const i = index.get(w.id);
    const a = acc[i];
    byWindow[w.id] = {
      ...summarize(i),
      topRepos: [...a.repos.entries()]
        .map(([repo, [o, c]]) => ({ repo, opened: o, closed: c }))
        .sort(byCountThenKey((x) => x.repo, (x) => x.opened))
        .slice(0, 8),
      topReporters: topOf(a.reporters, "login", 8),
      topResponders: topOf(a.responders, "login", 8),
      topClosers: topOf(a.closers, "login", 12),
      topAssignees: topOf(a.assignees, "login", 8),
      topLabels: [...a.labels.values()].sort(byCountThenKey((x) => x.name, (x) => x.opened)).slice(0, 12),
      prev: w.days == null ? null : summarize(index.get(`prev:${w.id}`)),
      prevLabel: w.days == null ? null : `previous ${w.label.toLowerCase()}`,
    };
  }

  const triageItems = open.map((k) => {
    const r = raw[k];
    const created = Date.parse(r.created_at);
    const respHours = r.first_response_at ? (Date.parse(r.first_response_at) - created) / 3_600_000 : null;
    return {
      repo: r.repo,
      number: r.number,
      title: r.title ?? "",
      author: r.author,
      url: `https://github.com/${DEFAULT_ORG}/${r.repo}/issues/${r.number}`,
      labels: recs[k].labels,
      assigned: recs[k].assignees.length > 0,
      comments: r.comments ?? 0,
      ageDays: Math.floor((now - created) / DAY),
      staleDays: r.updated_at ? Math.floor((now - Date.parse(r.updated_at)) / DAY) : null,
      answered: !(!r.first_response_at && !r.response_unknown),
      responseDays: respHours == null ? null : Math.round(respHours / 24),
    };
  });
  const bucketize = (list, field) => {
    const counts = BACKLOG_BUCKETS.map((b) => ({ label: b.label, count: 0 }));
    for (const it of list) {
      const v = it[field];
      if (v == null) continue;
      const i = BACKLOG_BUCKETS.findIndex((b) => v < b.max);
      counts[i === -1 ? BACKLOG_BUCKETS.length - 1 : i].count++;
    }
    return counts;
  };
  const ignored = triageItems.filter((i) => !i.answered);

  const repoRows = [...repos.values()]
    .map((x) => {
      const close = ascending(x.close);
      const response = ascending(x.response);
      return {
        repo: x.repo,
        total: x.total,
        open: x.open,
        closed: x.closed,
        unanswered: x.unanswered,
        unlabeled: x.unlabeled,
        unassigned: x.unassigned,
        stale: x.stale,
        closedByPR: x.closedByPR,
        prShare: x.closed ? round3(x.closedByPR / x.closed) : null,
        reporters: x.reporters.size,
        closers: x.closers.size,
        last: x.last,
        medianCloseHours: round1(pct(close, 50)),
        medianFirstResponseHours: round1(pct(response, 50)),
      };
    })
    .sort(byOpenThenRepo);

  const mostDiscussed = discussed
    .sort((a, b) => b.comments - a.comments || byString(a.repo, b.repo) || a.number - b.number)
    .slice(0, 25)
    .map((r) => ({
      repo: r.repo,
      number: r.number,
      title: r.title ?? "",
      author: human(r.author) ? r.author : null,
      comments: r.comments,
      open: r.state === "OPEN",
      ageDays: Math.floor((now - Date.parse(r.created_at)) / DAY),
    }));

  return {
    windows: WINDOWS,
    byWindow,
    people: folk.people,
    personFields: PERSON_FIELDS,
    peopleCap: PEOPLE_CAP,
    labelFocus: lab.labelFocus,
    labelsByRepo: lab.labelsByRepo,
    labelSeries: lab.labelSeries,
    labelSeriesMin: lab.labelSeriesMin,
    labelGroupOrder: lab.labelGroupOrder,
    totals: {
      issues: t.issues,
      open: sums(t.open),
      closed: sums(t.closed),
      completed: sums(t.completed),
      notPlanned: reasonSum(t.notPlanned),
      duplicate: reasonSum(t.duplicate),
      unknownReason: sums(t.unknownReason),
      responseUnknown: sums(t.responseUnknown),
      closedByPR: sums(t.closedByPR),
      closedByHand: sums(t.closedByHand),
      unknownCloser: sums(t.unknownCloser),
      reporters: t.reporters.size,
      repos: t.repos.size,
      firstIssue: t.firstIssue,
      participants: folk.participants,
      labels: lab.count,
    },
    series: {
      day: [...series.day.values()].map(finishSeries).sort((a, b) => byString(a.b, b.b)),
      week: [...series.week.values()].map(finishSeries).sort((a, b) => byString(a.b, b.b)),
      month: [...series.month.values()].map(finishSeries).sort((a, b) => byString(a.b, b.b)),
      dayFrom: new Date(now - DAY_SERIES_DAYS * DAY).toISOString().slice(0, 10),
    },
    triage: {
      open: triageItems.length,
      unlabeled: triageItems.filter((i) => !i.labels.length).length,
      unanswered: ignored.length,
      unassigned: triageItems.filter((i) => !i.assigned).length,
      stale: triageItems.filter((i) => (i.staleDays ?? 0) >= ISSUE_STALE_DAYS).length,
      staleDays: ISSUE_STALE_DAYS,
      ageBuckets: bucketize(triageItems, "ageDays"),
      staleBuckets: bucketize(triageItems, "staleDays"),
      oldest: [...triageItems].sort(byMetricThenIssue((i) => i.ageDays)).slice(0, 40),
      quietest: [...triageItems].sort(byMetricThenIssue((i) => i.staleDays)).slice(0, 40),
      ignored: [...ignored].sort(byMetricThenIssue((i) => i.ageDays)).slice(0, 40),
    },
    repos: repoRows,
    mostDiscussed,
  };
}
