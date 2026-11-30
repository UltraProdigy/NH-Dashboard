/**
 * How many rows D1 reads for the recompute and the routes that were once the
 * bill, measured with the `meta.rows_read` that local D1 reports, and failed
 * when any of them goes over its budget.
 *
 *   node --experimental-sqlite worker/test/rows-read.test.js
 *
 * Runs on worker/seed.sql or worker/prod.sql and skips without either, as in
 * CI. When a change makes something cheaper, lower its budget here so it cannot
 * drift back.
 */

import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { tmpdir } from "node:os";

import { recompute, refreshInstant } from "../src/recompute.js";
import { dataFile, dataName, exportSnapshot, loadData, permissionsStub } from "./fixture.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.join(HERE, "..");

const BUDGET = {
  fullBuild: 300_000,
  cleanTick: 100,
  instantPullRequest: 5_000,
  facets: 10,
  labelSync: 10_000,
};

let pass = 0;
let fail = 0;

function check(name, rows, budget) {
  const ok = rows <= budget;
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}: ${rows.toLocaleString()} rows (budget ${budget.toLocaleString()})`);
}

function counting(db) {
  const log = [];
  const note = (sql, meta) => log.push({ sql, rows: meta?.rows_read ?? 0 });
  const wrap = (sql, stmt) => ({
    bind: (...p) => wrap(sql, stmt.bind(...p)),
    async all() {
      const r = await stmt.all();
      note(sql, r.meta);
      return r;
    },
    async first(col) {
      const r = await stmt.all();
      note(sql, r.meta);
      const row = r.results[0] ?? null;
      return col ? (row?.[col] ?? null) : row;
    },
    async run() {
      const r = await stmt.run();
      note(sql, r.meta);
      return r;
    },
  });
  return {
    prepare: (sql) => wrap(sql, db.prepare(sql)),
    batch: (...a) => db.batch(...a),
    exec: (...a) => db.exec(...a),
    log,
    take() {
      const rows = log.reduce((n, q) => n + q.rows, 0);
      const top = [...log].sort((a, b) => b.rows - a.rows).slice(0, 5);
      log.length = 0;
      return { rows, top };
    },
  };
}

function showTop(top) {
  for (const q of top) {
    const first = q.sql.replace(/\s+/g, " ").trim().slice(0, 90);
    console.log(`          ${q.rows.toLocaleString().padStart(10)}  ${first}`);
  }
}

async function main() {
  if (!dataFile()) {
    console.log("\nskipped: needs worker/seed.sql or worker/prod.sql, neither committed\n");
    return;
  }

  const { getPlatformProxy } = await import("wrangler");
  const dir = mkdtempSync(path.join(tmpdir(), "nh-rows-read-"));
  const options = {
    configPath: path.join(WORKER, "wrangler.toml"),
    persist: { path: dir },
  };

  // Let local D1 create its database, then fill the file directly. Batching an
  // export through the proxy takes many minutes.
  const empty = await getPlatformProxy(options);
  await empty.env.DB.prepare("SELECT 1").run();
  await empty.dispose();
  const store = path.join(dir, "d1", "miniflare-D1DatabaseObject");
  const file = readdirSync(store).find((f) => f.endsWith(".sqlite") && f !== "metadata.sqlite");
  const raw = new DatabaseSync(path.join(store, file));
  loadData(raw, { fresh: true });
  const { snap } = exportSnapshot(raw);
  raw.close();

  const proxy = await getPlatformProxy(options);

  try {
    const d1 = proxy.env.DB;
    const db = counting(d1);
    const env = { DB: db, PERMISSIONS: permissionsStub(snap) };

    console.log(`\nrows read on ${dataName()}\n`);

    const built = await recompute(env, { force: true });
    const full = db.take();
    check(`a full build, with ${built.versions?.written ?? 0} version rows`, full.rows, BUDGET.fullBuild);
    showTop(full.top);

    const clean = await recompute(env);
    const tick = db.take();
    check(`a clean tick (${clean.skipped ?? "not skipped"})`, tick.rows, BUDGET.cleanTick);

    await refreshInstant(env, "pull_request");
    const instant = db.take();
    check("the instant refresh for a pull_request delivery", instant.rows, BUDGET.instantPullRequest);
    showTop(instant.top);

    const { handleFacets } = await import("../src/reads.js");
    const res = await handleFacets(env);
    await res.text();
    check(`/api/search/facets (${res.status})`, db.take().rows, BUDGET.facets);

    const { labelSync } = await import("../src/panels/label-sync.js");
    await labelSync(db);
    const labels = db.take();
    check("a labelSync rebuild", labels.rows, BUDGET.labelSync);
    showTop(labels.top);
  } finally {
    await proxy.dispose();
    rmSync(dir, { recursive: true, force: true });
  }

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
