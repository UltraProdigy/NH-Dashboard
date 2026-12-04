/**
 * Rebuild the cached panels from D1 and bump the version the browser polls.
 *
 * Runs on a cron trigger rather than on the delivery path. A webhook handler
 * has ten seconds before GitHub calls it failed, and rebuilding a panel per
 * delivery would both blow that and rebuild the same panel three hundred times
 * an hour.
 *
 * Handlers stamp `wrote:<table>` in `meta` with the time of each write, and a
 * panel is rebuilt only when one of the tables it reads was written after its
 * cached copy was computed. A tick that only saw CI runs rebuilds `ciHealth`
 * and nothing else.
 *
 * The `hourly` panels are most of the rows a full build reads, and they chart
 * months and years, so they are rebuilt at most once an hour even when their
 * tables move every tick.
 */

import { analyticsFold } from "./folds/analytics.js";
import { contributorsFold } from "./folds/contributors.js";
import { drilldownFold } from "./folds/drilldown.js";
import { facetsFold } from "./folds/facets.js";
import { issuesFold } from "./folds/issues.js";
import { reposFold } from "./folds/repos.js";
import {
  approvedUnmerged,
  changesRequested,
} from "./panels/review-state.js";
import { byLabel } from "./panels/by-label.js";
import { labelSync } from "./panels/label-sync.js";
import { needsRelease } from "./panels/releases.js";
import { ciHealth, pruneWorkflowRuns } from "./panels/ci-health.js";
import { accessSets, pruneVersions, readSnapshot, storeAccess, tierTeams } from "./access-sets.js";
import { scopedDb } from "./scope.js";
import { loadRows } from "./rows.js";
import { forget } from "./folds/derive.js";
import { filterRows, versionGroups } from "./versions.js";
import { ADMIN_PANELS } from "../../web/js/roles.js";

/**
 * Panels served from `panel_cache`, by name.
 *
 * Only the ones whose inputs are entirely in D1 can live here.
 *
 * That list is larger than it first looked. `approvedUnmerged` and
 * `changesRequested` were assumed to need GitHub because they *ask* it — the
 * search API answers `review:approved` in one query, which was convenient for a
 * build-time panel. Every fact they need is in `pull_requests` and `reviews`.
 *
 * `needsRelease` joined once `push` and `release` stopped
 * being discarded. It carries a caveat the others do not: the webhook only
 * captures forward, so it is only as good as how far back `commits` and
 * `releases` have been filled. Until the daily build has backfilled them, it
 * answers from a partial history — a repo whose release predates the capture
 * window has no row and simply does not appear, which reads as "up to date".
 *
 * `byLabel` joined once the `labels` table gave the managed label set somewhere
 * to live. It was the only one of the five Dream Panel cards blocked on data
 * that genuinely could not be reached rather than on a wrong assumption about
 * what a panel needed — Label-Sync-GTNH is a file in another repo, and no
 * webhook fires when it changes.
 *
 * `ciHealth` joined last, once `workflow_run` stopped being discarded. It
 * carries the same caveat the release panels do and more sharply: the webhook
 * captures forward only, and this panel's sample is the newest twenty runs per
 * repo, so until the backfill has run a repo reads as having however few runs
 * have arrived since the Worker went live. That is why it is registered here
 * before it is listed in `LIVE_PANELS` — the cache can be built and inspected
 * without the card claiming to be current.
 *
 * `issues` joined last and is the largest — fifteen keys, 655 KB cached, ~4.2s
 * projected on D1, which makes it the most expensive entry here. It is
 * registered before it is listed in `LIVE_PANELS` for the same reason `ciHealth`
 * was: every key reconciles against the build on the *seed*, and the seed is not
 * production. Building the cache is what makes `/api/panel/issues` answerable,
 * and answering is what lets it be diffed against `data/dashboard.json` before
 * any card claims to be current.
 *
 * `drilldown` is here as *half* a panel, and the half that is missing is the
 * point. What this entry builds is the two picker indexes and the schema keys —
 * 16 queries, 475 KB, ~344ms projected. The 7,047 per-subject payloads are
 * deliberately not here: building them all in one invocation fails on the
 * isolate's memory ceiling, on D1's 1,000 queries per invocation, and on the
 * monthly write allowance, independently. They are a read-through cache keyed
 * on `version`, computed one subject at a time on the request. The header of
 * `worker/src/panels/drilldown.js` carries the measurements.
 *
 * `repos` is the newest and the cheapest of the large ones — eleven queries,
 * 140 KB cached, and every figure in it reconciles against the Node panel on a
 * seed built from the same store. It is registered here before it is listed in
 * `LIVE_PANELS` for the reason `ciHealth` and `issues` both were: building the
 * cache is what makes `/api/panel/repos` answerable, and answering is what lets
 * it be diffed against a real build before any card claims to be current. No
 * card reads it yet either way.
 *
 * Still outside: `issueMetrics` and `activeDays`, neither blocked on data.
 */
const PANELS = {
  contributors: { fold: contributorsFold, reads: ["pull_requests", "reviews", "issues"], hourly: true },
  // A `fold` panel is computed in JS from rows loaded once per recompute (see
  // rows.js) instead of querying D1 itself.
  analytics: { fold: analyticsFold, reads: ["pull_requests", "reviews"], hourly: true },
  approvedUnmerged: { fn: approvedUnmerged, reads: ["pull_requests", "reviews", "labels"] },
  changesRequested: { fn: changesRequested, reads: ["pull_requests", "reviews", "labels"] },
  needsRelease: { fn: needsRelease, reads: ["repos", "commits", "releases", "pull_requests"] },
  byLabel: { fn: byLabel, reads: ["labels", "pull_requests"] },
  labelSync: { fn: labelSync, reads: ["labels", "repo_labels"] },
  ciHealth: { fn: ciHealth, reads: ["repos", "workflow_runs"] },
  issues: { fold: issuesFold, reads: ["issues"], hourly: true },
  drilldown: { fold: drilldownFold, reads: ["pull_requests", "reviews", "issues"], hourly: true },
  repos: { fold: reposFold, reads: ["pull_requests", "reviews", "issues"], hourly: true },
  // One pass over every label on every row answers both the search pickers and
  // the Labels page's usage counts, so it writes both cache rows.
  facets: {
    fold: facetsFold,
    reads: ["pull_requests", "issues"],
    hourly: true,
    writes: ["facets", "labelUsage"],
  },
};

const rowsOf = (name) => PANELS[name]?.writes ?? [name];

const ownerOf = (row) =>
  row in PANELS ? row : Object.keys(PANELS).find((name) => PANELS[name].writes?.includes(row));

export const TABLES = [
  "repos",
  "pull_requests",
  "reviews",
  "issues",
  "commits",
  "releases",
  "workflow_runs",
  "labels",
  "repo_labels",
];

/**
 * Stamp the tables a delivery wrote, so the recompute rebuilds only the panels
 * that read them. An upsert so a database that predates a key needs no
 * migration.
 */
export async function markWritten(db, tables) {
  const at = new Date().toISOString();
  await db
    .prepare(
      `INSERT INTO meta (key, value) VALUES ${tables.map(() => "(?, ?)").join(", ")}
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    )
    .bind(...tables.flatMap((t) => [`wrote:${t}`, at]))
    .run();
}

// The drilldown subjects fold from these, and their caches are keyed on
// `version`, so a write to any of them has to bump it even when every panel
// blob comes back identical.
const SUBJECT_TABLES = ["pull_requests", "reviews", "issues"];

const HOUR = 60 * 60_000;

// Several panels bake day counts against `now`, so a panel whose tables have
// been quiet is still rebuilt once it is this old.
const STALE_AFTER = HOUR;
const HOURLY_STALE_AFTER = 6 * HOUR;

// A cron tick lands a few seconds either side of the one an hour earlier, so a
// strict hour would hold the heavy panels for an extra tick about half the time.
const HOURLY_EVERY = HOUR - 5 * 60_000;

function status({ reads, hourly }, computedAt, wrote, now) {
  if (!computedAt) return "due";
  const age = now - Date.parse(computedAt);
  const written = reads.some((t) => wrote[t] && wrote[t] >= computedAt);
  if (!hourly) return written || age >= STALE_AFTER ? "due" : "clean";
  if (!written && age < HOURLY_STALE_AFTER) return "clean";
  return age >= HOURLY_EVERY ? "due" : "held";
}

/**
 * Panels cheap enough to rebuild on the delivery path itself, and the events
 * that can actually move each one.
 *
 * The ten-minute cron is a debounce, and the reason for it is `analytics` at
 * ~2.6 seconds on D1 — rebuilding that per delivery would redo the same work
 * three hundred times an hour for an answer nobody is watching that closely.
 *
 * That reasoning was then applied to every panel, which was wrong. The two
 * review cards measure ~68ms and ~55ms and `needsRelease` ~12ms, against the
 * ten seconds GitHub allows before it calls a delivery failed. They are the
 * cards an admin is looking at when they press Merge, and making them wait out
 * a cron tick for a number the database already knows was never a real
 * constraint.
 *
 * **The events are per panel rather than one list for the whole tier**, and
 * that is the part worth keeping. `needsRelease` moves on `push` and `release`;
 * the review cards move on `pull_request` and `pull_request_review`. A single
 * gate over the union would rebuild all three on every delivery of any of the
 * four — the review cards recomputed on a push that cannot touch them, which is
 * the ~120ms this split exists to avoid spending.
 *
 * The `wrote:` stamps are left alone here — the cron still owes the other
 * panels reading those tables a rebuild.
 */
const INSTANT = {
  approvedUnmerged: {
    fn: approvedUnmerged,
    events: ["pull_request", "pull_request_review"],
  },
  changesRequested: {
    fn: changesRequested,
    events: ["pull_request", "pull_request_review"],
  },
  needsRelease: { fn: needsRelease, events: ["push", "release"] },
};

/** Deliveries that move at least one instant panel. */
export const INSTANT_EVENTS = new Set(
  Object.values(INSTANT).flatMap((p) => p.events),
);

/**
 * How fresh a panel can be, as the Worker's own statement about itself.
 *
 * The frontend tints each card by this, and the temptation is to keep the list
 * in the frontend where the rendering is. That would be a second copy of the
 * split above, and it would be wrong the first time a panel is promoted from
 * the cron to the delivery path — the card would keep claiming ten minutes
 * while the data arrived in one second, or worse, the reverse.
 *
 * So the Worker answers it. `/api/panel/:name` carries the tier in a header,
 * because the thing that knows how a panel is rebuilt is the code that rebuilds
 * it.
 */
export const refreshTier = (name) =>
  name in INSTANT
    ? "instant"
    : PANELS[ownerOf(name)]?.hourly
      ? "hourly"
      : ownerOf(name)
        ? "cron"
        : "build";

/**
 * Rebuild the cheap panels this event can move, for one delivery.
 *
 * Called from `ctx.waitUntil`, so it runs after the 200 has already gone back
 * to GitHub. Nothing it does can slow a delivery down or fail one — which
 * matters more than the freshness, because a webhook that keeps failing gets
 * disabled and that failure is silent.
 *
 * Omitting `event` rebuilds every instant panel. That is for a manual or
 * scripted refresh, not for the delivery path, which always has an event and
 * should always pass it.
 *
 * **The version is bumped only when a rebuilt blob is actually different**, and
 * that guard is doing more work than it looks like. A bump is not a cheap
 * signal: `live.js` re-fetches all nine overlay panels on any change, `issues`
 * alone being 655 KB, and both the browser's and the Worker's drilldown subject
 * caches are keyed on `version`, so a bump discards up to 7,047 folded payloads
 * and the worst of them costs ~1.3s to rebuild when somebody next opens it.
 *
 * On the review cards that was tolerable, because a `pull_request` delivery
 * usually did move them. `push` does not: most pushes are to repos already on
 * `needsRelease`, or to repos the threshold and the pull-request test keep off
 * it, and the blob comes back byte-identical. Without this the panel would be
 * fresher and every open dashboard would pay a full overlay for the privilege.
 *
 * `computed_at` is still written on a no-change rebuild. The panel really was
 * recomputed and really is current as of now; that is what the timestamp says,
 * and it is a different claim from "the answer moved".
 */
export async function refreshInstant(env, event = null, delivery = null) {
  const due = Object.entries(INSTANT).filter(
    ([, p]) => event === null || p.events.includes(event),
  );
  if (!due.length) return {};

  const now = Date.now();
  const at = new Date(now).toISOString();
  const db = scopedDb(env.DB, env);
  const built = {};
  let changed = false;

  for (const [name, { fn }] of due) {
    const started = Date.now();
    try {
      const rows = await fn(db, now);
      const json = JSON.stringify(rows);

      const prev = await env.DB.prepare(
        "SELECT json FROM panel_cache WHERE name = ?",
      )
        .bind(name)
        .first();
      const moved = prev?.json !== json;
      if (moved) changed = true;

      await env.DB.prepare(
        `INSERT INTO panel_cache (name, json, computed_at, ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
           json = excluded.json,
           computed_at = excluded.computed_at,
           ms = excluded.ms`,
      )
        .bind(name, json, at, Date.now() - started)
        .run();
      built[name] = Date.now() - started;

      // A rebuild that produced the same answer and a rebuild that never ran
      // are both silence otherwise, and those are the two halves of every
      // report that a card did not update. `changed: false` on a
      // `pull_request` `closed` delivery means this read the store and still
      // found the pull request open, which is a different fault from the line
      // being absent entirely.
      console.log(
        JSON.stringify({
          instant: name,
          delivery,
          event,
          rows: Array.isArray(rows) ? rows.length : null,
          changed: moved,
          ms: built[name],
        }),
      );
    } catch (err) {
      console.error(
        JSON.stringify({ instant: name, delivery, event, error: String(err) }),
      );
    }
  }

  // Bump the version so a browser polling `/api/version` picks these up within
  // its next minute rather than at the next cron tick.
  if (changed) {
    await env.DB.prepare(
      "UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'version'",
    ).run();
  }

  return built;
}

// `drilldown` stamps `generatedAt` into its blob, which would read as a change
// on every rebuild.
function sameAnswer(prevJson, data, json) {
  if (prevJson === json) return true;
  if (!prevJson) return false;
  data ??= JSON.parse(json);
  if (!data || typeof data !== "object" || !("generatedAt" in data)) return false;
  const prev = JSON.parse(prevJson);
  return (
    JSON.stringify({ ...prev, generatedAt: null }) ===
    JSON.stringify({ ...data, generatedAt: null })
  );
}

// The Workers clock stands still during pure CPU work and catches up on the
// next I/O, so a fold's time is read after the cache read that follows it.
const elapsed = (started) => {
  let ms;
  return () => (ms ??= Date.now() - started);
};

async function cache(DB, name, data, json, at, ms) {
  const prev = await DB.prepare("SELECT json FROM panel_cache WHERE name = ?").bind(name).first();
  await DB.prepare(
    `INSERT INTO panel_cache (name, json, computed_at, ms)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(name) DO UPDATE SET
       json = excluded.json,
       computed_at = excluded.computed_at,
       ms = excluded.ms`,
  )
    .bind(name, json, at, ms())
    .run();
  return !sameAnswer(prev?.json, data, json);
}

/**
 * Every version of the fold panels due this run, one group at a time: fold the
 * group's rows, write its cache rows, drop it, then the next. Admin-only rows
 * get no versions, since only the admin Worker serves them.
 */
async function buildVersions(DB, rows, access, names, full, now, at) {
  forget(rows);
  const groups = [];
  let written = 0;
  let changed = false;
  for (const { keys, visible } of versionGroups(rows, access)) {
    const started = Date.now();
    const view = visible && filterRows(rows, visible);
    for (const name of names) {
      const panel = PANELS[name];
      const ms = elapsed(Date.now());
      const result = view && panel.fold(view, now);
      for (const row of rowsOf(name)) {
        if (ADMIN_PANELS.includes(row)) continue;
        const data = view ? (panel.writes ? result[row] : result) : undefined;
        const json = view ? JSON.stringify(data) : full[row];
        for (const key of keys) {
          if (await cache(DB, `${row}@${key}`, data, json, at, ms)) changed = true;
          written++;
        }
      }
    }
    if (view) forget(view);
    groups.push({ keys, ...(visible ? { repos: visible.size } : { full: true }), ms: Date.now() - started });
  }
  return { groups, written, changed };
}

export async function recompute(env, { force = false } = {}) {
  const now = Date.now();
  const at = new Date(now).toISOString();

  const { results: stamps } = await env.DB.prepare(
    "SELECT key, value FROM meta WHERE key LIKE 'wrote:%' OR key IN ('checked_at', 'access_hash', 'access_read_at')",
  ).all();
  const wrote = {};
  let checkedAt = null;
  let accessHash = null;
  let accessReadAt = null;
  for (const { key, value } of stamps) {
    if (key === "checked_at") checkedAt = value;
    else if (key === "access_hash") accessHash = value;
    else if (key === "access_read_at") accessReadAt = value;
    else wrote[key.slice("wrote:".length)] = value;
  }

  // By name, so the version rows aren't read every tick.
  const names = Object.keys(PANELS).flatMap(rowsOf);
  const { results: cached } = await env.DB.prepare(
    `SELECT name, computed_at FROM panel_cache WHERE name IN (${names.map(() => "?").join(", ")})`,
  )
    .bind(...names)
    .all();
  const computedAt = Object.fromEntries(cached.map((r) => [r.name, r.computed_at]));

  const states = Object.fromEntries(
    Object.keys(PANELS).map((name) => [
      name,
      force ? "due" : status(PANELS[name], computedAt[name], wrote, now),
    ]),
  );
  const due = Object.keys(states).filter((name) => states[name] === "due");
  const held = Object.keys(states).filter((name) => states[name] === "held");
  const subjectsMoved = SUBJECT_TABLES.some(
    (t) => wrote[t] && (!checkedAt || wrote[t] >= checkedAt),
  );

  const built = {};
  const failed = {};
  let changed = force || subjectsMoved;

  // Who can see which private repos. Without a whole snapshot the stored sets
  // stay as they are and no version is built: never "everyone sees everything".
  let access = null;
  let accessResult;
  const read = await readSnapshot(env);
  if (read.problem) accessResult = { skipped: read.problem };
  else {
    try {
      access = await accessSets(read.snap, tierTeams(env));
      const stored = await storeAccess(env.DB, access, accessHash);
      accessResult = { sets: access.sets.size, members: access.members.size, changed: stored.changed };
      if (stored.changed) {
        accessResult.writes = stored.writes;
        accessResult.pruned = await pruneVersions(env.DB);
      }
      // When GitHub was last read for the tables above. The main dashboard
      // signs nobody in on a read older than a day.
      const readAt = read.snap.readAt;
      if (typeof readAt === "string" && readAt !== accessReadAt) {
        await env.DB.prepare(
          "INSERT INTO meta (key, value) VALUES ('access_read_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        ).bind(readAt).run();
      }
    } catch (err) {
      access = null;
      failed.access = String(err);
    }
  }

  // Panels never see the raw handle. Excluded repos stay in D1 and are filtered
  // out of everything served, and doing it here rather than in each panel means
  // a new panel cannot forget. See scope.js.
  const db = scopedDb(env.DB, env);

  // Loaded on the first fold panel that is due, then shared by the rest.
  let rows = null;
  let load = null;
  const folding = due.filter((name) => PANELS[name].fold);
  const rowsFor = async () => {
    if (!rows) {
      const started = Date.now();
      rows = loadRows(db, [...new Set(folding.flatMap((name) => PANELS[name].reads))]);
      const loaded = await rows;
      load = { ms: Date.now() - started, rows: Object.values(loaded).reduce((n, t) => n + t.length, 0) };
    }
    return rows;
  };

  // The full panels' JSON, which a version that can see every repo reuses.
  const full = {};
  let versions;

  for (const name of due) {
    try {
      const panel = PANELS[name];
      const input = panel.fold ? await rowsFor() : null;
      const started = Date.now();
      const result = panel.fold ? panel.fold(input, now) : await panel.fn(db, now);
      const ms = elapsed(started);
      if (!panel.fold) ms();

      for (const row of rowsOf(name)) {
        const data = panel.writes ? result[row] : result;
        const json = JSON.stringify(data);
        if (await cache(env.DB, row, data, json, at, ms)) changed = true;
        built[row] = { bytes: json.length, ms: ms() };
        if (panel.fold) full[row] = json;
      }
    } catch (err) {
      // The previous cached copy stays served and keeps its old `computed_at`,
      // so the next tick sees it as due and tries again.
      failed[name] = String(err);
    }
    if (name === folding.at(-1)) {
      const names = folding.filter((n) => !(n in failed));
      if (!access) versions = { skipped: accessResult?.skipped ?? "no access sets" };
      else if (names.length) {
        try {
          versions = await buildVersions(env.DB, await rows, access, names, full, now, at);
          if (versions.changed) changed = true;
        } catch (err) {
          failed.versions = String(err);
        }
      }
      rows = null;
    }
  }

  // After the rebuild rather than before it, so a run that would have been
  // trimmed still contributed to the panel it was trimmed for — and on the raw
  // handle, because `scope.js` rewrites `FROM workflow_runs` and
  // `DELETE FROM (SELECT …)` is not SQL.
  let pruned = 0;
  if (due.includes("ciHealth")) {
    try {
      ({ pruned } = await pruneWorkflowRuns(env.DB));
    } catch (err) {
      failed.pruneWorkflowRuns = String(err);
    }
  }

  // Every panel not listed in `behind` is current as of `checked_at`. The page
  // reads both from `/api/version` to say when each card last refreshed.
  const behind = [...held, ...Object.keys(failed).filter((name) => name in PANELS)].flatMap(rowsOf);
  await env.DB.prepare(
    `INSERT INTO meta (key, value) VALUES ('checked_at', ?), ('behind', ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
  )
    .bind(at, JSON.stringify(behind))
    .run();

  if (!due.length && !changed) return { skipped: "clean", held, access: accessResult, at };

  // Skipped when nothing moved, because a bump discards every cached drilldown
  // subject and makes every open tab refetch all ten panels.
  if (changed) {
    await env.DB.prepare(
      "UPDATE meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'version'",
    ).run();
  }

  const version = await env.DB.prepare(
    "SELECT value FROM meta WHERE key = 'version'",
  ).first();

  return {
    version: Number(version?.value ?? 0),
    changed,
    built,
    held,
    failed,
    pruned,
    load,
    access: accessResult,
    versions,
    at,
  };
}
