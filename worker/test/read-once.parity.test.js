/**
 * The folded panels must produce exactly what their SQL panels produce.
 *
 *   node --experimental-sqlite worker/test/read-once.parity.test.js
 *
 * Both run over the same database (worker/prod.sql or seed.sql) at the same
 * fixed clock, and the cached JSON must be byte-identical. Also run with an
 * exclusion list, through the scoped handle, to prove the fold sees the same
 * repos the SQL does. Skips when there is no data file.
 */

import { DatabaseSync } from "node:sqlite";

import { analytics } from "../src/panels/analytics.js";
import { contributors } from "../src/panels/contributors.js";
import { drilldown } from "../src/panels/drilldown.js";
import { issues } from "../src/panels/issues.js";
import { repos } from "../src/panels/repos.js";
import { analyticsFold } from "../src/folds/analytics.js";
import { contributorsFold } from "../src/folds/contributors.js";
import { drilldownFold } from "../src/folds/drilldown.js";
import * as derive from "../src/folds/derive.js";
import { issuesFold } from "../src/folds/issues.js";
import { reposFold } from "../src/folds/repos.js";
import { loadRows } from "../src/rows.js";
import { facetRows } from "../src/search.js";
import { byBytes, facetsFold } from "../src/folds/facets.js";
import { scopedDb } from "../src/scope.js";
import { BOT_PATTERN, isBotSql } from "../../src/shared/contributor-rules.js";
import { d1, dataFile, dataName, loadData } from "./fixture.js";

const DAY = 86_400_000;

const PANELS = [
  { name: "analytics", sql: analytics, fold: analyticsFold, tables: ["pull_requests", "reviews"] },
  { name: "issues", sql: issues, fold: issuesFold, tables: ["issues"] },
  { name: "repos", sql: repos, fold: reposFold, tables: ["pull_requests", "reviews", "issues"] },
  {
    name: "contributors",
    sql: contributors,
    fold: contributorsFold,
    tables: ["pull_requests", "reviews", "issues"],
  },
  { name: "facets", sql: facetRows, fold: facetsFold, tables: ["pull_requests", "issues"] },
  {
    name: "drilldown",
    sql: drilldown,
    fold: drilldownFold,
    tables: ["pull_requests", "reviews", "issues"],
  },
];
const TABLES = [...new Set(PANELS.flatMap((p) => p.tables))];

let pass = 0;
let fail = 0;

function check(name, ok, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${!ok && detail ? ` — ${detail}` : ""}`);
}

/** The first few paths where two values differ, for a readable failure. */
function differences(a, b, at = "", out = []) {
  if (out.length >= 8) return out;
  if (Object.is(a, b)) return out;
  if (a && b && typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a);
    const kb = Object.keys(b);
    if (ka.join() !== kb.join()) out.push(`${at || "."}: keys [${ka}] vs [${kb}]`);
    for (const k of ka) if (k in b) differences(a[k], b[k], `${at}.${k}`, out);
    return out;
  }
  out.push(`${at}: sql ${JSON.stringify(a)} vs fold ${JSON.stringify(b)}`);
  return out;
}

function checkBotRule(db) {
  const logins = db
    .prepare(
      `SELECT DISTINCT author AS a FROM pull_requests
        UNION SELECT DISTINCT author FROM reviews
        UNION SELECT DISTINCT author FROM issues
        UNION SELECT DISTINCT first_responder FROM issues
        UNION SELECT DISTINCT closed_by FROM issues
        UNION SELECT DISTINCT closed_via_author FROM issues`,
    )
    .all()
    .map((r) => r.a);
  const stmt = db.prepare(`SELECT ${isBotSql("a")} AS bot FROM (SELECT ? AS a)`);
  const diffs = logins.filter((l) => (!l || BOT_PATTERN.test(l)) !== (stmt.get(l).bot === 1));
  check(`bot rule agrees across ${logins.length} logins`, diffs.length === 0, diffs.slice(0, 5).join(", "));
}

// Hours are whole-second differences on both sides, which is only exact while
// no compared timestamp carries a fraction, and string bounds only work on a
// fixed width.
function checkTimestamps(db) {
  const cols = [
    ["pull_requests", "created_at"],
    ["pull_requests", "updated_at"],
    ["pull_requests", "merged_at"],
    ["pull_requests", "closed_at"],
    ["reviews", "submitted_at"],
    ["issues", "created_at"],
    ["issues", "updated_at"],
    ["issues", "closed_at"],
    ["issues", "first_response_at"],
  ];
  const bad = cols.filter(
    ([t, c]) =>
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM ${t}
            WHERE ${c} IS NOT NULL AND (${c} LIKE '%.%' OR length(${c}) <> 20 OR ${c} NOT LIKE '%Z')`,
        )
        .get().n > 0,
  );
  check("every compared timestamp is fixed-width whole seconds", bad.length === 0, bad.join(" "));
}

// SQLite orders text by UTF-8 bytes; JS `<` by UTF-16 units, which disagree
// once a character sits above U+FFFF.
function checkByteOrder(db) {
  const words = ["a", "Z", "é", "\uFF5E", "\u{1F41B} bug", "\u{1F41B}", "\uFE0F", "Bug", "bug"];
  const sql = db
    .prepare(`SELECT value AS v FROM json_each(?) ORDER BY v`)
    .all(JSON.stringify(words))
    .map((r) => r.v);
  const js = [...words].sort(byBytes);
  check("byBytes sorts as SQLite does", sql.join("|") === js.join("|"), `${sql} vs ${js}`);
}

// One load for every panel, as recompute does, so the folds share the rows and
// their derived maps.
async function compare(label, handle, now) {
  const t1 = Date.now();
  const rows = await loadRows(handle, TABLES);
  const loadMs = Date.now() - t1;
  const sizes = TABLES.map((t) => `${rows[t].length} ${t}`).join(", ");
  console.log(`  ${label}: loaded ${sizes} in ${loadMs}ms`);

  const wants = {};
  for (const panel of PANELS) {
    const t0 = Date.now();
    const want = await panel.sql(handle, now);
    const sqlMs = Date.now() - t0;

    const t2 = Date.now();
    const got = panel.fold(rows, now);
    const foldMs = Date.now() - t2;

    const a = JSON.stringify(want);
    const b = JSON.stringify(got);
    check(
      `${panel.name}, ${label}: fold is byte-identical to SQL ` +
        `(${(b.length / 1024).toFixed(0)} KB; sql ${sqlMs}ms, fold ${foldMs}ms)`,
      a === b,
      differences(want, got).join("\n          "),
    );
    wants[panel.name] = want;
  }
  return { wants, rows };
}

function checkDerivedOnce(rows) {
  const getters = ["prIndex", "firstPROf", "approvers", "firstReview", "issueRecords", "firstIssueOf"];
  const reused = getters.filter((g) => derive[g](rows) === derive[g](rows));
  check("derived maps are cached per rows object", reused.length === getters.length);
  const other = { ...rows };
  check("a different rows object gets its own", derive.issueRecords(other) !== derive.issueRecords(rows));
}

async function main() {
  if (!dataFile()) {
    console.log("\nskipped: needs worker/prod.sql or worker/seed.sql, neither committed\n");
    return;
  }

  console.log(`\nread-once parity on ${dataName()}\n`);
  const db = new DatabaseSync(":memory:");
  loadData(db);

  checkBotRule(db);
  checkTimestamps(db);
  checkByteOrder(db);

  // The export's own clock, so day counts read as they did in production, and
  // a second one 400 days earlier so every window boundary moves.
  const checked = db.prepare("SELECT value FROM meta WHERE key = 'checked_at'").get()?.value;
  const now = checked ? Date.parse(checked) : Date.now();
  const raw = d1(db);

  const { wants, rows: full } = await compare("export clock", raw, now);
  checkDerivedOnce(full);
  await compare("400 days earlier", raw, now - 400 * DAY);

  // Exclude the busiest repos, so the scoped handle has something to remove.
  const busiest = wants.analytics.byWindow.all.topRepos.slice(0, 3).map((r) => r.repo);
  const scoped = scopedDb(raw, { NH_INGEST_EXCLUDE: busiest.join(",") });
  const { rows } = await compare(`excluding ${busiest.join(", ")}`, scoped, now);
  check(
    "the scoped load really dropped them",
    !rows.pull_requests.some((p) => busiest.includes(p.repo)) &&
      !rows.reviews.some((r) => busiest.includes(r.repo)) &&
      !rows.issues.some((i) => busiest.includes(i.repo)),
  );

  // No login today is only a review requestee or only a PR assignee, so the
  // export alone would not notice the drilldown fold dropping either source.
  db.prepare(
    `INSERT INTO pull_requests (repo, number, author, created_at, updated_at, state, assignees, review_requests)
     VALUES ('zz-parity', 1, 'zz-parity-author', ?1, ?1, 'OPEN', '["zz-only-assigned"]', '["zz-only-requested"]')`,
  ).run(new Date(now).toISOString().replace(/\.\d+Z$/, "Z"));
  const want = JSON.stringify(await drilldown(raw, now));
  const got = drilldownFold(await loadRows(raw, TABLES), now);
  const ids = got.index.contributors.map((s) => s.id);
  check(
    "drilldown keeps a login that is only requested or only assigned",
    want === JSON.stringify(got) && ids.includes("zz-only-assigned") && ids.includes("zz-only-requested"),
  );

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
