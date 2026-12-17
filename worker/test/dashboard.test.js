/**
 * The main `dashboard` Worker, public tier: it serves only `<row>@public`
 * versions under the plain names, never a full or per-set row, refuses admin
 * panels and routes and the members-only queries with a 404, and keeps
 * admin-only stamps out of /api/version.
 *
 *   node --experimental-sqlite worker/test/dashboard.test.js
 */

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { handleDashboardSite } from "../src/dashboard.js";
import { refreshTier } from "../src/recompute.js";
import { ADMIN_PANELS, LIVE_PANELS, VERSIONED_PANELS, panelsFor } from "../../web/js/roles.js";

let pass = 0, fail = 0;
const check = (n, ok, d = "") => {
  ok ? (pass++, console.log("  ok    " + n))
     : (fail++, console.log("  FAIL  " + n + (d ? " — " + d : "")));
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

const SECRET = "Secret-Repo";
const SET = "0123456789ab";
const AT = "2026-12-03T12:00:00Z";

const db = new DatabaseSync(":memory:");
db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
const put = db.prepare("INSERT OR REPLACE INTO panel_cache (name, json, computed_at) VALUES (?, ?, ?)");
const ALL = [...LIVE_PANELS, "drilldown", "facets"];
const fillVersions = () => {
  for (const name of ALL) put.run(name, JSON.stringify({ panel: name, repos: ["Public-Repo", SECRET] }), AT);
  for (const name of ALL.filter((n) => !ADMIN_PANELS.includes(n))) {
    put.run(`${name}@${SET}`, JSON.stringify({ panel: name, view: SET, repos: ["Public-Repo", SECRET] }), AT);
  }
};
fillVersions();
const meta = db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)");
for (const [k, v] of [["version", "7"], ["checked_at", AT], ["behind", "[]"], ["build_updates_at", AT], ["dream_filters_at", AT], ["team_exclusions_at", AT]]) meta.run(k, v);

let reads = 0;
const d1 = {
  prepare(sql) {
    let params = [];
    const api = {
      bind(...p) { params = p; return api; },
      async all() { reads++; return { results: db.prepare(sql).all(...params) }; },
      async first() { reads++; return db.prepare(sql).get(...params) ?? null; },
      async run() { return db.prepare(sql).run(...params); },
    };
    return api;
  },
};

const assetHits = [];
const ENV = {
  GITHUB_ORG: "GTNewHorizons",
  DB: d1,
  ASSETS: { fetch: async (req) => (assetHits.push(new URL(req.url).pathname), new Response("asset")) },
};

const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
async function call(path, { method = "GET", headers = {} } = {}) {
  const res = await handleDashboardSite(new Request(`https://dashboard.gtnh.workers.dev${path}`, { method, headers }), ENV, ctx);
  await Promise.all(pending.splice(0));
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, body, text };
}
const clean = (r) => !r.headers.has("access-control-allow-origin") && r.headers.get("cache-control") === "private, no-store";

console.log("\nwhich panels each tier reads\n");
{
  const open = LIVE_PANELS.filter((p) => !ADMIN_PANELS.includes(p));
  const hourly = open.filter((p) => refreshTier(p) === "hourly");
  check("the versioned list is every hourly fold panel the recompute versions", same([...VERSIONED_PANELS].sort(), [...hourly].sort()), VERSIONED_PANELS.join());
  check("public reads only versioned panels", same(panelsFor("public"), open.filter((p) => VERSIONED_PANELS.includes(p))));
  check("a scoped member reads the same", same(panelsFor("member", { scoped: true }), panelsFor("public")));
  check("a scoped admin reads the same", same(panelsFor("admin", { scoped: true }), panelsFor("public")));
  check("an unknown tier reads the same", same(panelsFor("someone"), panelsFor("public")));
  check("admin Worker members keep every non-admin panel", same(panelsFor("member"), open));
  check("admin Worker admins keep everything", same(panelsFor("admin"), LIVE_PANELS));
}

console.log("\nbefore the versions exist\n");
{
  const r = await call("/api/dashboard");
  check("/api/dashboard answers", r.status === 200 && clean(r), r.status);
  const panels = r.body?.panels ?? {};
  check("every public panel is down, not filled from the full rows", panelsFor("public").every((n) => panels[n]?.down === true));
  check("no private repo in the response", !r.text.includes(SECRET));
  for (const name of panelsFor("public")) {
    const p = await call(`/api/panel/${name}`);
    check(`/api/panel/${name} is a 404 without its @public row`, p.status === 404 && !p.text.includes(SECRET), p.status);
  }
}

for (const name of ALL.filter((n) => !ADMIN_PANELS.includes(n))) {
  put.run(`${name}@public`, JSON.stringify({ panel: name, view: "public", repos: ["Public-Repo"] }), AT);
}
globalThis.caches = undefined;

console.log("\npublic reads\n");
{
  const w = await call("/api/whoami");
  check("whoami says public and scoped", w.body?.role === "public" && w.body?.scoped === true && w.body?.login === null && clean(w));

  const v = await call("/api/version");
  check("/api/version has only the version, checkedAt and behind", same(Object.keys(v.body ?? {}), ["version", "checkedAt", "behind"]) && v.body.version === 7 && clean(v), JSON.stringify(v.body));

  const r = await call("/api/dashboard");
  const panels = r.body?.panels ?? {};
  check("/api/dashboard carries exactly the public panels", same(Object.keys(panels).filter((n) => n !== "drilldown"), panelsFor("public")), Object.keys(panels).join());
  check("each is its @public row under the plain name", panelsFor("public").every((n) => panels[n]?.data?.view === "public" && panels[n].data.panel === n && !panels[n].down));
  check("no admin panel, no unversioned panel", ![...ADMIN_PANELS, "needsRelease", "byLabel", "ciHealth"].some((n) => n in panels));
  check("no private repo and no set key anywhere in it", !r.text.includes(SECRET) && !r.text.includes(SET));
  check("tracked labels don't come from the full byLabel", same(r.body?.trackedLabels, []));
  check("dashboard response is private and has no CORS", clean(r));

  for (const name of panelsFor("public")) {
    const p = await call(`/api/panel/${name}`);
    check(`/api/panel/${name} is the @public row`, p.status === 200 && p.body?.view === "public" && !p.text.includes(SECRET) && clean(p), p.status);
  }
  const q = await call("/api/panel/analytics?view=" + SET);
  check("a query string can't pick another version", q.body?.view === "public");
}

console.log("\nrefused\n");
{
  const panels = [...ADMIN_PANELS, "needsRelease", "byLabel", "ciHealth", "drilldown", "facets", "analytics@public", `analytics@${SET}`, "analytics%40public", "Analytics", "nothing"];
  for (const name of panels) {
    const r = await call(`/api/panel/${name}`);
    check(`/api/panel/${name} is a 404`, r.status === 404 && !r.text.includes(SECRET), r.status);
  }
  const routes = [
    "/api/recompute", "/api/recompute?force=1", "/api/verify", "/api/daily", "/api/releases/repos", "/api/releases/run",
    "/api/dream/filters", "/api/updates", "/api/updates/prs", "/api/webhook", "/api/webhook/rules", "/api/properties",
    "/api/properties/apply", "/api/teams", "/api/teams/exclusions", "/api/permissions", "/api/permissions/apply",
    "/api/permissions/jobs", "/api/logs", "/api/health", "/api/nothing", "/api/",
  ];
  for (const path of routes) {
    for (const method of ["GET", "POST"]) {
      const r = await call(path, { method, headers: { origin: "https://dashboard.gtnh.workers.dev" } });
      check(`${method} ${path} is a 404`, r.status === 404 && !r.text.includes(SECRET) && clean(r), r.status);
    }
  }
  for (const path of ["/api/search?q=x", "/api/search/facets", "/api/panel/drilldown", "/api/contributor/Dream-Master", "/api/repo/" + SECRET]) {
    const r = await call(path);
    check(`members-only ${path} is a 404 to the public`, r.status === 404 && !r.text.includes(SECRET) && clean(r), r.status);
    const p = await call(path, { method: "POST" });
    check(`and a POST to it is a 405`, p.status === 405 && !p.text.includes(SECRET), p.status);
  }
  const p = await call("/api/dashboard", { method: "POST" });
  check("a POST to a public route is a 405", p.status === 405, p.status);
}

console.log("\nstatic files\n");
{
  const r = await call("/");
  check("pages come from the assets", r.text === "asset" && assetHits.includes("/"));
  const r2 = await call("/pr-analytics");
  check("deep links too", r2.text === "asset");
}

console.log("\nedge cache\n");
{
  const store = new Map();
  globalThis.caches = {
    default: {
      async match(req) { const hit = store.get(req.url); return hit ? hit.clone() : undefined; },
      async put(req, res) { store.set(req.url, res.clone()); },
    },
  };
  reads = 0;
  const a = await call("/api/panel/analytics");
  const firstReads = reads;
  const b = await call("/api/panel/analytics");
  check("a second view is served from the cache with no D1 read", a.headers.get("x-edge-cache") === "miss" && b.headers.get("x-edge-cache") === "hit" && reads === firstReads, `${firstReads} → ${reads}`);
  check("the copy handed out is still private", clean(b) && b.body?.view === "public");
  await call("/api/dashboard");
  check("every key is under the public prefix", [...store.keys()].every((k) => k.startsWith("https://dashboard.gtnh.workers.dev/__edge/public/")), [...store.keys()].join(" "));
  check("panel keys carry the version", [...store.keys()].filter((k) => !k.endsWith("/version")).every((k) => k.endsWith("/v7")));
  let leaked = false;
  for (const res of store.values()) if ((await res.clone().text()).includes(SECRET)) leaked = true;
  check("nothing cached names a private repo", !leaked);

  put.run("analytics@public", JSON.stringify({ panel: "analytics", view: "public", repos: ["Public-Repo"], moved: true }), AT);
  meta.run("version", "8");
  store.delete("https://dashboard.gtnh.workers.dev/__edge/public/version");
  const c = await call("/api/panel/analytics");
  check("a version bump reads the new row", c.body?.moved === true && c.headers.get("x-edge-cache") === "miss");

  const before = store.size;
  await call("/api/panel/labelSync");
  await call("/api/search?q=x");
  check("refusals aren't cached", store.size === before);
  globalThis.caches = undefined;
}

console.log("\nthe Worker's config\n");
{
  const toml = readFileSync(new URL("../wrangler.dashboard.toml", import.meta.url), "utf8");
  const code = toml.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  check("named dashboard", /^name = "dashboard"$/m.test(code));
  check("no preview URLs", /^preview_urls = false$/m.test(code));
  check("only /api/* and /auth/* run the Worker", /^run_worker_first = \["\/api\/\*", "\/auth\/\*"\]$/m.test(code));
  check("serves the same web/ pages", /^directory = "\.\.\/web"$/m.test(code));
  check("binds no Durable Object, service, queue or KV", !/durable_objects|services|queues|kv_namespaces|script_name/.test(code));
  check("names no key or secret", !/PRIVATE_KEY|ORG_MANAGER|_SECRET|ACCESS_AUD/.test(code));
  const bindings = [...code.matchAll(/^binding = "([^"]+)"$/gm)].map((m) => m[1]).sort();
  check("binds D1 and the static files only", same(bindings, ["ASSETS", "DB"]), bindings.join());
}

console.log("\nthe sidebar\n");
{
  const { PAGES, restrictTo } = await import("../../web/js/pages.js");
  const { MODULES } = await import("../../web/js/modules/index.js");
  const panels = panelsFor("public", { scoped: true });
  restrictTo("public", (id) => !LIVE_PANELS.includes(MODULES[id]?.reads) || panels.includes(MODULES[id]?.reads));
  check("public sees only Org Analytics", PAGES.length > 0 && PAGES.every((p) => p.section === "Org Analytics"), PAGES.map((p) => p.id).join());
  const shown = PAGES.flatMap((p) => p.modules);
  check("no card reads a panel the tier can't", shown.every((id) => !LIVE_PANELS.includes(MODULES[id]?.reads) || panels.includes(MODULES[id].reads)));
  check("the CI, label mix and Actions cards are gone", !["gCI", "labels", "actions"].some((id) => shown.includes(id)));
  check("groups keep only cards still shown", PAGES.every((p) => (p.groups ?? []).every((g) => g.modules.length && g.modules.every((m) => p.modules.includes(m)))));
  const { contribLink, repoLink } = await import("../../web/js/format.js");
  check("names link to GitHub, not to a drilldown", contribLink("Dream-Master").includes('href="https://github.com/Dream-Master"') && !contribLink("x").includes("data-drilllink"));
  check("repos too", repoLink("GTNewHorizons/GT5-Unofficial").includes('href="https://github.com/GTNewHorizons/GT5-Unofficial"') && repoLink("x").includes('target="_blank"'));
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
