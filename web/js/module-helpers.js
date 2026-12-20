import { bucketLabel, diff, dur, esc, fmt, pctFmt, safeUrl } from "./format.js";
import { kpi } from "./charts.js";
import { A, panel, windowList } from "./data.js";
import { labelsOf, prLabelsMissing } from "./drilldown-data.js";
import { PR_STATE_LABEL, REVIEW_KIND_LABEL, REVIEW_STATE_LABEL, state } from "./state.js";
import { renderTable } from "./table.js";
import { panelRows } from "./dream.js";

/* ---- controls that have two homes ---------------------------------------
   A `tabControls` entry sits in the page toolbar when its module has a tab to
   itself, and in the card's own header when the module is one of several
   stacked into a group tab. Same markup either way, so it lives here rather
   than inside the toolbar renderer. */

/* One shape for all of them, and the data attribute names the state key it
   writes — so a new toggle is a line in this map rather than a line here and
   another in the event handler. Attribute names are lowercased because that's
   what the DOM does to them on the way into `dataset` anyway. */
const seg = (key, labels) => `<span class="seg mini" id="${key}Seg">${
  Object.entries(labels).map(([id, label]) =>
    `<button data-seg="${key.toLowerCase()}" data-val="${id}" aria-pressed="${
      state[key] === id}">${esc(label)}</button>`).join("")}</span>`;

const SEG_KEY = {
  prstate: "prState", reviewkind: "reviewKind", reviewstate: "reviewState",
};

const CONTROL_HTML = {
  prState: () => seg("prState", PR_STATE_LABEL),
  reviewKind: () => seg("reviewKind", REVIEW_KIND_LABEL),
  reviewState: () => seg("reviewState", REVIEW_STATE_LABEL),
};

const controlHtml = (name) => CONTROL_HTML[name]?.() ?? "";

/**
 * The same toggle, in the header of the card it filters rather than the page
 * toolbar — the `.card-filters` slot the Dream Panel's exclusion buttons use.
 *
 * This is the right home for a filter that belongs to exactly one card and is
 * worth reaching for without opening a tab first. In the toolbar it reads as
 * page-wide and isn't; as a `tabControls` entry it disappears from the overview
 * entirely, which is where you most want to flip it.
 *
 * Several names share one slot rather than each getting their own: Reviews has
 * two axes, and two `.card-filters` spans would each claim the header's slack
 * and leave a gap between them that reads as a gap between unrelated controls.
 */
const cardSeg = (...names) =>
  `<span class="card-filters">${names.map(controlHtml).join("")}</span>`;

/**
 * A period control in a card's own header, writing to a named slot of state
 * rather than the page's.
 *
 * New Faces is what this is for. It keeps a period of its own — six months of
 * first-timers is a long list of people who stopped being new some time ago —
 * and until now that meant the toolbar control above it silently did nothing to
 * it. In the toolbar it can only read as page-wide; on the card it reads as the
 * card's, which is what it is.
 *
 * Every period button names the state slot it writes, here and in the toolbar,
 * so one handler serves both homes.
 */
const cardWindow = (key) => `<span class="card-filters"><span class="minlabel" style="gap:6px">period
  <span class="seg mini">${windowList().map(w =>
    `<button data-window="${esc(w.id)}" data-windowkey="${esc(key)}" aria-pressed="${
      state[key] === w.id}" title="${esc(w.label)}">${esc(w.short ?? w.label)}</button>`
  ).join("")}</span></span></span>`;

/* ---- labels -------------------------------------------------------------
   One column definition, used by the four drilldown tables that show rows a
   label can be on. Not sortable: a row can carry several and there is no order
   over sets that means anything to a reader — the search box is how you narrow
   by label, and it matches these names on every table at once. */

const labelCol = {
  key: "labels", label: "Labels", sortable: false,
  render: (r) => {
    const names = labelsOf(r);
    return names.length
      ? names.map((n) => `<span class="label">${esc(n)}</span>`).join("")
      : `<span class="sub">—</span>`;
  },
};

/**
 * Shown on the PR tables when the store has never been asked for labels — which
 * is every store until the backfill runs, since the field is newer than the
 * ingest. An empty Labels column otherwise reads as "nobody labels pull
 * requests here", which on this org would be quite wrong.
 */
const labelNotice = () =>
  prLabelsMissing()
    ? `<div class="hint" style="padding:12px 14px 0">Pull request labels aren't in the store yet. Run <code>npm run ingest</code> — it re-walks every PR once, since a label outlives the close, then <code>npm run build</code>.</div>`
    : "";

/* ---- draft status -------------------------------------------------------
   Tri-state. Records ingested before `isDraft` was added to the query carry
   null, which has to look different from "not a draft" — otherwise the column
   silently claims every old PR is ready for review. */

const draftPill = (v) =>
  v == null
    ? `<span class="pill unknown" title="Not ingested yet — run npm run ingest to backfill">unknown</span>`
    : v
      ? `<span class="pill draft">draft</span>`
      : `<span class="pill ready">ready</span>`;

/** Sort order: drafts, then ready, then unknown. */
const draftOrder = (v) => (v === true ? 0 : v === false ? 1 : 2);

/**
 * Shown when a window has PRs but no diff data behind them.
 *
 * Same shape as draftNotice, and the same reasoning: a tile reading "0 lines
 * changed" for someone who has opened forty PRs is a lie, and the fix is a
 * command, so say the command.
 */
const sizeNotice = (w) =>
  !w.opened || w.sizedPRs ? "" :
    `<div class="hint" style="padding:12px 14px 0">No diff data for these PRs yet. Run <code>npm run ingest</code> — it re-walks the store once to populate lines changed, commits, comments and reactions, then <code>npm run build</code>.</div>`;

const draftNotice = (backlog) =>
  backlog.draftsKnown ? "" :
    `<div class="hint" style="padding:12px 14px 0">Draft status is missing for PRs ingested before it was tracked. Run <code>npm run ingest</code> — it re-fetches just the open ones.</div>`;

/* ---- CI health ---------------------------------------------------------- */

/**
 * CI runs are minutes-scale, and `dur()` takes hours — round-tripping 4.5
 * minutes through it yields "5m", quietly throwing away the precision that
 * makes two workflows comparable. Format minutes directly and hand off to
 * dur() only once we're past an hour, where its unit-switching earns its keep.
 */
const ciDur = (m) =>
  m == null ? "—" : m < 60 ? `${m < 10 ? m.toFixed(1) : Math.round(m)}m` : dur(m / 60);

const CI_TONE = {
  success: "pass",
  failure: "fail", timed_out: "fail", startup_failure: "fail",
  cancelled: "neutral", skipped: "neutral", action_required: "neutral",
};

/**
 * Default-branch Actions health. Lives in dashboard.json rather than the
 * drilldown file because it's API-derived rather than store-derived, and it's
 * small enough that the split costs nothing.
 */
function ciSection(repo) {
  const p = panel("ciHealth");
  if (!p) return "";  // built before this panel existed
  if (!p.ok)
    return `<div class="hint" style="margin-top:18px">CI health unavailable — ${esc(p.error)}</div>`;

  // `{ repos, org }` since the org roll-up was added; the flat map is what
  // builds before that wrote. Tolerated rather than required, so a stale
  // dashboard.json renders instead of throwing while a rebuild is pending.
  const ci = (p.data.repos ?? p.data)[repo];
  if (!ci)
    return `<div class="hint" style="margin-top:18px">No completed Actions runs on this repo's default branch.</div>`;

  const c = ci.latest?.conclusion;
  const tone = CI_TONE[c] ?? "neutral";
  const badge = ci.latest
    ? `<a href="${safeUrl(ci.latest.url)}" target="_blank" rel="noopener" class="pill ${tone}" style="font-size:12px">${esc(c ?? "unknown")}</a>`
    : `<span class="pill unknown">no verdict</span>`;

  const rate = ci.passRate;
  const rateCls = rate == null ? "" : rate > 0.9 ? "up" : rate > 0.7 ? "flat" : "down";

  return `<h3 style="font-size:13px;margin:22px 0 8px">CI on ${esc(ci.defaultBranch)}</h3>
    <div class="kpis" style="margin:0 -14px">
      ${kpi("Latest run", badge, ci.latest?.workflow ? esc(ci.latest.workflow) : "")}
      ${kpi("Pass rate", pctFmt(rate), `${fmt(ci.decisive)} decisive of ${fmt(ci.runs)} runs`, rateCls)}
      ${kpi("Median duration", ciDur(ci.medianMinutes), `${fmt(ci.failures)} failed`)}
      ${kpi("Actions time", ciDur(ci.totalMinutes),
            ci.timedRuns ? `across ${fmt(ci.timedRuns)} runs` : "no timing data")}
    </div>
    <div class="hint" style="margin-top:12px">Cancelled and skipped runs are excluded from the pass rate — they say something about the humans, not the code.</div>
    <div class="hint" style="margin-top:6px"><strong>Actions time is wall-clock, not GitHub's billable minutes.</strong> A run with eight matrix jobs in parallel bills roughly eight times what it took on the clock, and macOS bills 10x. Use it to compare repos against each other, not against an invoice — the real figure needs one API request per run, which would cost more than the rest of this dashboard combined.</div>`;
}

/** Cross-reference into the needsRelease panel, which already has this data. */
function releaseFor(repo) {
  return panelRows("needsRelease").find(r => r.repo === repo) ?? null;
}

/** Backlog movement reads as a direction, not a magnitude. */
const signed = (n) =>
  n == null ? "—" : n > 0 ? `+${fmt(n)}` : n < 0 ? `−${fmt(Math.abs(n))}` : "0";

/** Growing backlog is bad news, shrinking is good — the opposite of a count. */
const netClass = (n) => (n == null || n === 0 ? "" : n > 0 ? "down" : "up");

const missingIngest = () =>
  `<div class="error">Analytics needs the local PR store. Run <code>npm run ingest</code>, then <code>npm run build</code>.</div>`;

/** Exact values for the expanded line-chart views, in newest-first order. */
function chartDataTable(buckets, series, fmtV = fmt) {
  const columns = [
    { key: "b", label: "Period", render: b => esc(bucketLabel(b.b)) },
    ...series.map(s => ({
      key: s.key,
      label: s.label,
      render: b => `<span class="num">${b[s.key] == null ? "—" : esc(fmtV(b[s.key]))}</span>`,
    })),
  ];
  return `<details class="chart-data"><summary>Chart data</summary>${renderTable([...buckets].reverse(), columns)}</details>`;
}

export {
  SEG_KEY,
  cardSeg,
  cardWindow,
  chartDataTable,
  labelCol,
  labelNotice,
  ciDur,
  ciSection,
  controlHtml,
  draftNotice,
  draftOrder,
  draftPill,
  missingIngest,
  netClass,
  releaseFor,
  signed,
  sizeNotice,
};
