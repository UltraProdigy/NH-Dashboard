/**
 * Contributor Activity, folded from rows already in memory.
 *
 * Produces exactly what `panels/contributors.js` produces from SQL, byte for
 * byte; `test/read-once.parity.test.js` holds it to that on the production
 * export. The window bounds keep their milliseconds, as the SQL panel's do.
 */

import { WINDOWS, isBot, byActivityThenLogin } from "../../../src/shared/contributor-rules.js";
import { forEachApproval } from "./derive.js";

const DAY = 86_400_000;

const minISO = (a, b) => (!a ? b : !b ? a : a < b ? a : b);
const maxISO = (a, b) => (!a ? b : !b ? a : a > b ? a : b);
const dayOf = (ts) => (ts == null ? null : ts.slice(0, 10));

export function contributorsFold(rows, now = Date.now()) {
  const dated = WINDOWS.filter((w) => w.days !== null).map((w) => ({
    id: w.id,
    from: new Date(now - w.days * DAY).toISOString(),
  }));

  const people = new Map();
  const entry = (login) => {
    let p = people.get(login);
    if (!p) {
      p = { login, firstSeen: null, lastSeen: null };
      for (const w of WINDOWS) p[w.id] = { prs: 0, merged: 0, approvals: 0 };
      people.set(login, p);
    }
    return p;
  };

  const days = new Map();
  const mark = (login, day) => {
    if (!day || isBot(login)) return;
    let s = days.get(login);
    if (!s) days.set(login, (s = new Set()));
    s.add(day);
  };

  let truncated = null;
  for (const r of rows.pull_requests) {
    if (r.reviews_truncated != null) truncated = (truncated ?? 0) + r.reviews_truncated;
    if (r.author == null) continue;
    mark(r.author, dayOf(r.created_at));
    if (isBot(r.author)) continue;
    const p = entry(r.author);
    p.all.prs++;
    if (r.merged_at != null) p.all.merged++;
    for (const w of dated) {
      if (r.created_at != null && r.created_at >= w.from) p[w.id].prs++;
      if (r.merged_at != null && r.merged_at >= w.from) p[w.id].merged++;
    }
    p.firstSeen = minISO(minISO(p.firstSeen, r.created_at), r.merged_at);
    p.lastSeen = maxISO(maxISO(p.lastSeen, r.created_at), r.merged_at);
  }

  forEachApproval(rows, (repo, n, login, at) => {
    const p = entry(login);
    p.all.approvals++;
    for (const w of dated) if (at != null && at >= w.from) p[w.id].approvals++;
    p.firstSeen = minISO(p.firstSeen, at);
    p.lastSeen = maxISO(p.lastSeen, at);
  });

  for (const r of rows.reviews) {
    if (r.author != null && r.submitted_at != null) mark(r.author, dayOf(r.submitted_at));
  }
  for (const r of rows.issues) {
    const closed = dayOf(r.closed_at);
    mark(r.author, dayOf(r.created_at));
    mark(r.first_responder, dayOf(r.first_response_at));
    mark(r.closed_by, closed);
    if (r.closed_via_kind === "pr") mark(r.closed_via_author, closed);
  }

  const fromDay = dated.map((w) => ({ id: w.id, day: w.from.slice(0, 10) }));
  const today = new Date(now).toISOString().slice(0, 10);
  const dayNo = (key) => Math.round(Date.parse(key) / DAY);
  const todayNo = dayNo(today);

  const out = [];
  for (const p of people.values()) {
    const set = days.get(p.login);
    let first = null;
    const inWindow = fromDay.map(() => 0);
    if (set) {
      for (const day of set) {
        if (first === null || day < first) first = day;
        fromDay.forEach((w, i) => {
          if (day >= w.day) inWindow[i]++;
        });
      }
    }
    const allTimeDenom = first ? todayNo - dayNo(first) + 1 : 0;
    let i = 0;
    for (const w of WINDOWS) {
      const win = p[w.id];
      if (w.days === null) {
        win.activeDays = set?.size ?? 0;
        win.activeDenom = allTimeDenom;
      } else {
        win.activeDays = inWindow[i++];
        win.activeDenom = w.days;
      }
    }
    out.push(p);
  }

  out.sort(byActivityThenLogin);

  return {
    windows: WINDOWS,
    rows: out,
    totalPRs: rows.pull_requests.length,
    truncated: truncated ?? 0,
  };
}
