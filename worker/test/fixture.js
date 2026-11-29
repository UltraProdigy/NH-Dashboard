/**
 * The local data the heavier tests run against: `worker/seed.sql` if it is
 * there, otherwise a production export at `worker/prod.sql`
 * (`npx wrangler d1 export nh-dashboard --remote --output=prod.sql`). Neither
 * is committed, so these tests skip in CI.
 */

import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const WORKER = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SEED = path.join(WORKER, "seed.sql");
const PROD = path.join(WORKER, "prod.sql");
const SCHEMA = path.join(WORKER, "schema.sql");

export const dataFile = () => (existsSync(SEED) ? SEED : existsSync(PROD) ? PROD : null);

export const dataName = () => path.basename(dataFile() ?? "");

/**
 * Fill a node:sqlite database. An export carries its own tables and a live
 * cache, so the schema goes on after it to add anything newer, and `fresh`
 * empties the cache and the write stamps and zeroes the version so it reads like a new database.
 */
export function loadData(db, { fresh = false } = {}) {
  const file = dataFile();
  const sql = readFileSync(file, "utf8");
  if (file === PROD) {
    db.exec("BEGIN");
    db.exec(sql);
    db.exec("COMMIT");
    db.exec(readFileSync(SCHEMA, "utf8"));
    if (fresh) {
      db.exec(`DELETE FROM panel_cache;
        DELETE FROM meta WHERE key LIKE 'wrote:%' OR key IN ('checked_at', 'behind');
        UPDATE meta SET value = '0' WHERE key = 'version'`);
    }
  } else {
    db.exec(readFileSync(SCHEMA, "utf8"));
    db.exec("BEGIN");
    db.exec(sql);
    db.exec("COMMIT");
  }
  return file;
}

/** D1's `.prepare().bind().all()/.first()/.run()` over node:sqlite. */
export function d1(db) {
  return {
    prepare(sql) {
      let params = [];
      const api = {
        bind(...p) {
          params = p;
          return api;
        },
        async all() {
          return { results: db.prepare(sql).all(...params) };
        },
        async first() {
          return db.prepare(sql).get(...params) ?? null;
        },
        async run() {
          return db.prepare(sql).run(...params);
        },
      };
      return api;
    },
  };
}
