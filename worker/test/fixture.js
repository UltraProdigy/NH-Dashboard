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

/** The Permissions binding, answering `answer` (a snapshot, or a function for a Response). */
export const permissionsStub = (answer) => ({
  idFromName: () => "permissions",
  get: () => ({ fetch: async () => (typeof answer === "function" ? answer() : Response.json(answer)) }),
});

const repo = (id, name, visibility, extra = {}) => ({ id, name, visibility, archived: false, collaborators: {}, ...extra });

// A snapshot over the export's own repos: an owner, a team with two private
// repos that have rows and one that hasn't, a member with one more, a member
// whose only private repo has no rows, a member with none, and an outsider.
export function exportSnapshot(db, { drop = null } = {}) {
  const rows = db.prepare(`SELECT name, private, archived,
      EXISTS (SELECT 1 FROM pull_requests p WHERE p.repo = r.name) OR EXISTS (SELECT 1 FROM issues i WHERE i.repo = r.name) AS data
      FROM repos r ORDER BY name`).all();
  const repos = {};
  rows.forEach((r, i) => (repos[i + 1] = repo(i + 1, r.name, r.private ? "private" : "public", { archived: r.archived === 1 })));
  const ids = (pred) => Object.values(repos).filter((r) => pred(r, rows[r.id - 1])).map((r) => r.id);
  const withData = ids((r, row) => r.visibility === "private" && row.data);
  const without = ids((r, row) => r.visibility === "private" && !row.data);
  const team = [withData[0], withData[1], without[0]].filter((id) => id !== drop);
  repos[withData[2]].collaborators = { "zz-collab": "write", "zz-outside": "read" };
  repos[without[1]].collaborators = { "zz-nodata": "read" };
  return {
    snap: {
      org: { login: "GTNewHorizons", base: "none", roles: {}, members: { "zz-owner": "owner", "zz-dev": "member", "zz-collab": "member", "zz-nodata": "member", "zz-none": "member" } },
      teams: { 10: { id: 10, slug: "developers", name: "Developers", parent: null, members: { "zz-dev": "member", "zz-collab": "member" }, repos: Object.fromEntries(team.map((id) => [id, "write"])) } },
      repos,
    },
    privateNames: Object.values(repos).filter((r) => r.visibility === "private").map((r) => r.name),
  };
}
