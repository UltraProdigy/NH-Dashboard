/**
 * The app Worker must refuse every /api/ request without a valid Access token,
 * refuse everyone who isn't an admin, pages included, and never answer with CORS
 * headers.
 *
 *   node --experimental-sqlite worker/test/app.test.js
 *
 * Tokens are signed with a key generated here and served from a stubbed certs
 * endpoint; the identity endpoint is stubbed too, so no network is needed.
 */

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { handleApp } from "../src/app.js";
import { resetAccessKeys } from "../src/access.js";
import { isAdminTeam, resetRoles } from "../src/roles.js";
import { ADMIN_PANELS, LIVE_PANELS, VERSIONED_PANELS, panelsFor } from "../../web/js/roles.js";

let pass = 0, fail = 0;
const check = (n, ok, d = "") => {
  ok ? (pass++, console.log("  ok    " + n))
     : (fail++, console.log("  FAIL  " + n + (d ? " — " + d : "")));
};

const DOMAIN = "nh-dashboard.cloudflareaccess.com";
const AUD = "test-audience-tag";

const db = new DatabaseSync(":memory:");
db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
const put = db.prepare("INSERT INTO panel_cache (name, json, computed_at) VALUES (?, ?, ?)");
for (const name of LIVE_PANELS.filter((n) => n !== "issues")) {
  put.run(name, JSON.stringify(name === "byLabel" ? { bug: [], "needs review": [] } : { panel: name }), "2026-10-14T12:00:00Z");
}
db.prepare("INSERT INTO meta (key, value) VALUES ('checked_at', '2026-10-14T12:05:00Z')").run();

const d1 = {
  prepare(sql) {
    let params = [];
    const api = {
      bind(...p) { params = p; return api; },
      async all() { return { results: db.prepare(sql).all(...params) }; },
      async first() { return db.prepare(sql).get(...params) ?? null; },
      async run() { return db.prepare(sql).run(...params); },
    };
    return api;
  },
};

const assetHits = [];
const ENV = {
  ACCESS_TEAM_DOMAIN: DOMAIN,
  ACCESS_AUD: AUD,
  GITHUB_ORG: "GTNewHorizons",
  ADMIN_TEAM: "admin",
  DB: d1,
  ASSETS: { fetch: async (req) => (assetHits.push(new URL(req.url).pathname), new Response("asset")) },
};

const alg = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const good = await crypto.subtle.generateKey(alg, true, ["sign", "verify"]);
const rogue = await crypto.subtle.generateKey(alg, true, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", good.publicKey)), kid: "k1" };

const GTNH = { id: 12788076, name: "GTNewHorizons" };
const OTHER = { id: 5, name: "SomeOtherOrg" };
const IDENTITIES = {
  "admin-user": {
    idp: { type: "github" },
    login: "UltraProdigy",
    orgs: [GTNH],
    teams: [{ name: "Admin", org_id: GTNH.id }, { name: "Developers", org_id: GTNH.id }, { name: "Triage team", org_id: GTNH.id }],
  },
  "member-user": { idp: { type: "github" }, email: "123+member-user@users.noreply.github.com", orgs: [GTNH], teams: [{ name: "Developers", org_id: GTNH.id }] },
  "noreply-admin": { idp: { type: "github" }, email: "123+noreply-admin@users.noreply.github.com", orgs: [GTNH], teams: [{ name: "Admin", org_id: GTNH.id }] },
  "other-admin": { idp: { type: "github" }, orgs: [GTNH, OTHER], teams: [{ name: "Admin", org_id: OTHER.id }] },
  "groups-admin": { groups: [{ name: "GTNewHorizons:admin" }] },
};
let identityFetches = 0;
const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

const fetchImpl = async (url, init = {}) => {
  url = String(url);
  if (url === `https://${DOMAIN}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
  if (url === `https://${DOMAIN}/cdn-cgi/access/get-identity`) {
    identityFetches++;
    const token = (init.headers?.cookie ?? "").replace("CF_Authorization=", "");
    const sub = JSON.parse(Buffer.from(token.split(".")[1], "base64url")).sub;
    if (sub === "broken") return new Response("", { status: 500 });
    return Response.json({ email: `${sub}@example.com`, ...(IDENTITIES[sub] ?? {}) });
  }
  return new Response("", { status: 404 });
};

const now = () => Math.floor(Date.now() / 1000);
async function token(sub = "admin-user", claims = {}, key = good.privateKey) {
  const h = enc({ alg: "RS256", kid: "k1", typ: "JWT" });
  const p = enc({ aud: [AUD], iss: `https://${DOMAIN}`, email: `${sub}@example.com`, sub, iat: now(), nbf: now(), exp: now() + 3600, ...claims });
  const sig = Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(`${h}.${p}`)));
  return `${h}.${p}.${sig.toString("base64url")}`;
}

async function call(path, { sub, jwt, method = "GET", env = ENV, host = "nh-dashboard-app.gtnh.workers.dev", headers = {}, body: sent } = {}) {
  const h = { ...headers };
  const t = jwt ?? (sub ? await token(sub) : null);
  if (t) h["cf-access-jwt-assertion"] = t;
  const res = await handleApp(new Request(`https://${host}${path}`, { method, headers: h, body: sent }), env, { waitUntil() {} }, { fetchImpl });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, body, text };
}

const noCors = (r) => !r.headers.has("access-control-allow-origin");

console.log("\nlogin\n");
for (const path of ["/api/whoami", "/api/dashboard", "/api/version", "/api/panel/analytics", "/api/search?q=x", "/api/repo/x", "/api/nothing"]) {
  const r = await call(path);
  check(`${path} without a token is a 401`, r.status === 401 && noCors(r), r.status);
}
{
  const r = await call("/api/whoami", { jwt: await token("admin-user", {}, rogue.privateKey) });
  check("a token signed by another key is a 403", r.status === 403, r.status);
  const r2 = await call("/api/whoami", { jwt: await token("admin-user", { aud: ["other"] }) });
  check("a token for another application is a 403", r2.status === 403, r2.status);
  const r3 = await call("/api/whoami", { jwt: await token("admin-user", { exp: now() - 600 }) });
  check("an expired token is a 403", r3.status === 403, r3.status);
  const r4 = await call("/api/whoami", { sub: "admin-user", env: { ...ENV, ACCESS_AUD: undefined } });
  check("without ACCESS_AUD set, everything is refused", r4.status === 403, r4.status);
}

console.log("\nstatic files\n");
{
  const r = await call("/", { sub: "admin-user" });
  check("an admin's pages come from the assets", r.text === "asset" && assetHits.includes("/"));
  const r2 = await call("/repo-drilldown/GT5-Unofficial", { sub: "admin-user" });
  check("deep links go to the assets too", r2.text === "asset");

  assetHits.length = 0;
  const files = ["/", "/index.html", "/js/main.js", "/styles/tokens.css", "/manifest.webmanifest", "/permissions", "/API/whoami", "//api/whoami"];
  for (const path of files) {
    const none = await call(path);
    check(`${path} without a token is a 401`, none.status === 401 && none.text !== "asset", none.status);
    const m = await call(path, { sub: "member-user" });
    check(`${path} is refused to a member, with a link to the main dashboard`,
      m.status === 403 && m.text.includes('href="https://dashboard.gtnh.app"') && m.headers.get("cache-control") === "private, no-store", m.status);
  }
  const b = await call("/", { sub: "broken" });
  check("a failed identity lookup asks for a reload rather than opening the page", b.status === 503 && /Reload/.test(b.text), b.status);
  check("none of them reached the assets", assetHits.length === 0, assetHits.join(","));
  check("the config runs the Worker before every static file",
    /^run_worker_first = true$/m.test(readFileSync(new URL("../wrangler.app.toml", import.meta.url), "utf8")));
}

console.log("\nroles\n");
{
  resetRoles();
  const a = await call("/api/whoami", { sub: "admin-user" });
  check("an admin team member is an admin", a.body?.role === "admin", JSON.stringify(a.body));
  check("whoami exposes the explicit GitHub login for personalization", a.body?.login === "UltraProdigy");
  check("whoami shows the teams Access reported", a.body?.groups?.includes("GTNewHorizons:Admin"), JSON.stringify(a.body?.groups));
  check("whoami carries no CORS header and isn't cached", noCors(a) && a.headers.get("cache-control") === "private, no-store");
  const m = await call("/api/whoami", { sub: "member-user" });
  check("an org member who isn't an admin is refused", m.status === 403 && m.body?.error === "admin only" && m.body.dashboard === "https://dashboard.gtnh.app", JSON.stringify(m.body));
  const n = await call("/api/whoami", { sub: "noreply-admin" });
  check("whoami reads a GitHub noreply address when no explicit login is available", n.body?.login === "noreply-admin");
  const o = await call("/api/whoami", { sub: "other-admin" });
  check("another org's admin team doesn't count", o.status === 403, o.status);
  const named = (name) => isAdminTeam({ orgs: [GTNH], teams: [{ name, org_id: GTNH.id }] }, "GTNewHorizons", "admin");
  check("the admin team counts whatever its case", ["Admin", "admin", "ADMIN"].every(named));
  check("a team whose name only looks like it doesn't",
    !["admin_", "_Admin", "Admin!", "Admin.", "-admin-", "Admin ", "Administrators", "Developers"].some(named));
  const g = await call("/api/whoami", { sub: "groups-admin" });
  check("an admin reported through groups still counts", g.body?.role === "admin");
  check("whoami does not guess a login from a normal email address", g.body?.login === null);
  const b = await call("/api/whoami", { sub: "broken" });
  check("a failed identity lookup is refused", b.status === 503 && b.body?.role === undefined, b.status);

  const before = identityFetches;
  for (let i = 0; i < 3; i++) await call("/api/version", { sub: "admin-user" });
  check("the role is cached between requests", identityFetches === before, `${identityFetches - before} lookups`);
}

console.log("\nadmin-only data\n");
for (const name of ADMIN_PANELS) {
  const m = await call(`/api/panel/${name}`, { sub: "member-user" });
  check(`a member is refused ${name}`, m.status === 403, m.status);
  const a = await call(`/api/panel/${name}`, { sub: "admin-user" });
  check(`an admin gets ${name}`, a.status === 200 && a.body?.panel === name, a.status);
}
{
  for (const path of ["/api/version", "/api/dashboard", "/api/panel/needsRelease", "/api/panel/analytics", "/api/search?q=x", "/api/search/facets",
    "/api/contributor/x", "/api/repo/x", "/api/nothing"]) {
    const m = await call(path, { sub: "member-user" });
    check(`a member is refused ${path}`, m.status === 403 && m.body?.error === "admin only", m.status);
  }
  const r = await call("/api/recompute", { sub: "member-user", method: "POST", headers: { origin: "https://nh-dashboard-app.gtnh.workers.dev" } });
  check("a member can't trigger a recompute", r.status === 403, r.status);
  const r2 = await call("/api/recompute", { sub: "admin-user", method: "POST", headers: { origin: "https://evil.example" } });
  check("a recompute from another origin is refused", r2.status === 403, r2.status);
  const v = await call("/api/verify", { sub: "member-user", method: "POST", headers: { origin: "https://nh-dashboard-app.gtnh.workers.dev" } });
  check("a member can't run the verify", v.status === 403, v.status);
  const v2 = await call("/api/verify", { sub: "admin-user", method: "POST", headers: { origin: "https://evil.example" } });
  check("a verify from another origin is refused", v2.status === 403, v2.status);
  const v3 = await call("/api/verify", { sub: "admin-user" });
  check("the verify is POST only", v3.status === 405, v3.status);
  const v4 = await call("/api/verify", { sub: "admin-user", method: "POST", headers: { origin: "https://nh-dashboard-app.gtnh.workers.dev" } });
  check("without the App key the verify says so rather than failing", v4.status === 200 && /not set/.test(v4.body?.skipped), JSON.stringify(v4.body));
  const origin = { origin: "https://nh-dashboard-app.gtnh.workers.dev" };
  const d1 = await call("/api/daily", { sub: "member-user" });
  check("a member can't see the daily status", d1.status === 403, d1.status);
  const d2 = await call("/api/daily", { sub: "member-user", method: "POST", headers: origin });
  check("a member can't release a daily", d2.status === 403, d2.status);
  const d3 = await call("/api/daily", { sub: "admin-user", method: "POST", headers: { origin: "https://evil.example" } });
  check("a release from another origin is refused", d3.status === 403, d3.status);
  const d4 = await call("/api/daily", { sub: "admin-user", method: "POST", headers: origin });
  check("without Org-Manager's key the release says so", d4.status === 503 && /not set/.test(d4.body?.error), JSON.stringify(d4.body));
  const d5 = await call("/api/daily", { sub: "admin-user" });
  check("an admin can read the daily status", d5.status === 200 && d5.body?.ready === false, JSON.stringify(d5.body));
  const u1 = await call("/api/updates", { sub: "member-user" });
  check("a member can't read the build updates", u1.status === 403, u1.status);
  const u2 = await call("/api/updates/scan", { sub: "member-user", method: "POST", headers: origin });
  check("a member can't start a build updates scan", u2.status === 403, u2.status);
  const u3 = await call("/api/updates/scan", { sub: "admin-user", method: "POST", headers: { origin: "https://evil.example" } });
  check("a scan from another origin is refused", u3.status === 403, u3.status);
  const u4 = await call("/api/updates/scan", { sub: "admin-user" });
  check("the scan is POST only", u4.status === 405, u4.status);
  const u5 = await call("/api/updates/scan", { sub: "admin-user", method: "POST", headers: origin });
  check("without NH-Dashbot's key the scan says so", u5.status === 503 && /not set/.test(u5.body?.error), JSON.stringify(u5.body));
  const u6 = await call("/api/updates/pin", { sub: "admin-user", method: "POST", headers: origin, body: JSON.stringify({ repo: "../x", dep: "GTNHLib", pinned: true }) });
  check("a pin with a bad repo name is refused", u6.status === 400, u6.status);
  const u7 = await call("/api/updates/nothing", { sub: "admin-user", method: "POST", headers: origin });
  check("an unknown updates path is a 404", u7.status === 404, u7.status);
  {
    const filters = (opts = {}) => call("/api/dream/filters", { sub: "admin-user", ...opts });
    const change = (op, opts = {}) => filters({ method: "POST", headers: origin, body: JSON.stringify(op), ...opts });
    const f0 = await filters();
    check("before anything is saved every card's filters are empty",
      f0.status === 200 && f0.body.filters.approvedUnmerged.repos.length === 0 && f0.body.filters.updates.repos.length === 0, JSON.stringify(f0.body));
    check("a member can't read the Dream Panel filters", (await filters({ sub: "member-user" })).status === 403);
    check("or change them", (await change({ panel: "needsRelease", kind: "repos", name: "X", on: true }, { sub: "member-user" })).status === 403);
    check("a change from another origin is refused",
      (await change({ panel: "needsRelease", kind: "repos", name: "X", on: true }, { headers: { origin: "https://evil.example" } })).status === 403);
    check("an unknown card or filter is refused", (await change({ panel: "nope", kind: "repos", name: "X", on: true })).status === 400 &&
      (await change({ panel: "needsRelease", kind: "labels", name: "X", on: true })).status === 400);
    const c1 = await change({ panel: "needsRelease", kind: "repos", name: "TaskNH", on: true });
    const c2 = await change({ panel: "needsRelease", kind: "repos", name: "BugTorch", on: true });
    check("each tick is added to the shared list", c2.status === 200 && c2.body.filters.needsRelease.repos.join() === "TaskNH,BugTorch", JSON.stringify(c2.body));
    const seen = await filters({ sub: "admin-user" });
    check("and every admin reads the same list", seen.body.filters.needsRelease.repos.join() === "TaskNH,BugTorch");
    const v = await call("/api/version", { sub: "admin-user" });
    check("the version endpoint carries the filters' stamp so open pages reload", v.body.filtersAt === c2.body.stamp, JSON.stringify(v.body));
    await change({ panel: "needsRelease", kind: "repos", name: "TaskNH", on: false });
    check("unticking removes just that one", (await filters()).body.filters.needsRelease.repos.join() === "BugTorch");
    await change({ panel: "needsRelease", kind: "repos", clear: true });
    check("clear empties one list", (await filters()).body.filters.needsRelease.repos.length === 0);

    db.prepare("DELETE FROM meta WHERE key IN ('dream_filters', 'dream_filters_at')").run();
    db.exec(readFileSync(new URL("../migrations/012-dream-filters.sql", import.meta.url), "utf8"));
    const seeded = (await filters()).body.filters;
    check("the migration seeds the lists the page used to hardcode",
      seeded.approvedUnmerged.labels[0] === "⚠️ AUTHOR MERGE ONLY" && seeded.needsRelease.repos.length === 17 && seeded.approvedUnmerged.repos.includes("lwjgl3ify"),
      JSON.stringify(seeded));
    await change({ panel: "approvedUnmerged", kind: "repos", name: "Galaxia", on: false });
    db.exec(readFileSync(new URL("../migrations/012-dream-filters.sql", import.meta.url), "utf8"));
    check("and running it again never overwrites what admins changed", !(await filters()).body.filters.approvedUnmerged.repos.includes("Galaxia"));
    db.prepare("DELETE FROM meta WHERE key IN ('dream_filters', 'dream_filters_at')").run();
  }
  {
    const queued = [];
    const prEnv = {
      ...ENV,
      ORG_MANAGER_APP_ID: "1",
      ORG_MANAGER_PRIVATE_KEY: "k",
      UPDATE_PR_JOBS: {
        idFromName: (n) => n,
        get: () => ({ fetch: async (url, init) => {
          const path = new URL(typeof url === "string" ? url : url.url).pathname;
          queued.push({ path, body: init?.body ? JSON.parse(init.body) : null });
          if (path === "/state") return Response.json({ jobs: [], focus: null });
          return Response.json({ job: "upd-1", ahead: 0, total: JSON.parse(init.body).items?.length ?? 0 });
        } }),
      },
    };
    const prs = (body, opts = {}) => call("/api/updates/prs", { sub: "admin-user", env: prEnv, method: "POST", headers: origin, body: JSON.stringify(body), ...opts });
    const scan = { org: "GTNewHorizons", scannedAt: "2026-11-27T00:00:00Z", tags: {}, repos: [
      { name: "A", buildscript: { kind: "plugin", version: "2.0.34" }, gradle: "8.14.3", deps: [] },
      { name: "B", buildscript: { kind: "plugin", version: "2.0.30" }, gradle: "8.10", deps: [] },
    ] };
    db.prepare("INSERT INTO meta (key, value) VALUES ('build_updates', ?)").run(JSON.stringify(scan));
    const p1 = await prs({ repos: ["B"], kinds: { gradle: true } }, { sub: "member-user" });
    check("a member can't open update PRs", p1.status === 403 && queued.length === 0, p1.status);
    const p2 = await prs({ repos: ["B"], kinds: { gradle: true } }, { headers: { origin: "https://evil.example" } });
    check("update PRs from another origin are refused", p2.status === 403 && queued.length === 0, p2.status);
    const p3 = await prs({ repos: ["B"], kinds: { gradle: true } }, { env: { ...prEnv, ORG_MANAGER_PRIVATE_KEY: undefined } });
    check("without Org-Manager's key update PRs say so", p3.status === 503 && queued.length === 0, p3.status);
    const p4 = await prs({ repos: ["A"], kinds: { gradle: true, buildscript: true } });
    check("a request with nothing to update is refused", p4.status === 400 && p4.body.skipped?.[0]?.repo === "A" && queued.length === 0, JSON.stringify(p4.body));
    const p5 = await prs({ repos: ["A", "B"], kinds: { gradle: true }, dry: true });
    const sent = queued.at(-1)?.body;
    check("a good request is planned from the stored scan and queued",
      p5.status === 200 && sent?.items?.length === 1 && sent.items[0].repo === "B" && sent.items[0].gradle?.to === "8.14.3" && sent.source === "A" && sent.dry === true && sent.offline === false,
      JSON.stringify(sent));
    check("and the skipped ones come back", p5.body.skipped?.length === 1 && p5.body.skipped[0].repo === "A");
    const p6 = await call("/api/updates/prs", { sub: "admin-user", env: prEnv });
    check("an admin can read the PR jobs", p6.status === 200 && queued.at(-1).path === "/state");
    const p7 = await call("/api/updates/prs/cancel", { sub: "admin-user", env: prEnv, method: "POST", headers: origin, body: JSON.stringify({ job: "upd-1" }) });
    check("and cancel one, stamped with who did", p7.status === 200 && queued.at(-1).path === "/cancel" && queued.at(-1).body.job === "upd-1" && queued.at(-1).body.by);
    const local = await call("/api/updates/prs", { env: { ...prEnv, DEV_ROLE: "admin", ORG_MANAGER_PRIVATE_KEY: undefined }, host: "localhost", method: "POST",
      headers: { origin: "https://localhost", "content-type": "application/json" }, body: JSON.stringify({ repos: ["B"], kinds: { gradle: true } }) });
    check("locally without keys it queues an offline dry run", local.status === 200 && queued.at(-1).body.dry === true && queued.at(-1).body.offline === true, JSON.stringify(local.body));
    db.prepare("DELETE FROM meta WHERE key = 'build_updates'").run();
  }
  const repos = JSON.stringify({ repos: ["GTNHLib"] });
  const item = JSON.stringify({ run: "run-12345678", last: true, items: [{ repo: "GTNHLib", tag: "0.11.55", sha: "a".repeat(40) }] });
  const gone = JSON.stringify({ run: "run-12345678", last: true, pattern: "x*", items: [{ repo: "GTNHLib", tag: "x1", release: true, deleteTag: true }] });
  const a1 = await call("/api/releases/preview", { sub: "member-user", method: "POST", headers: origin, body: repos });
  check("a member can't preview releases", a1.status === 403, a1.status);
  const a2 = await call("/api/releases/run", { sub: "member-user", method: "POST", headers: origin, body: item });
  check("a member can't make releases", a2.status === 403, a2.status);
  const a2b = await call("/api/releases/delete", { sub: "member-user", method: "POST", headers: origin, body: gone });
  check("a member can't delete releases", a2b.status === 403, a2b.status);
  const a2c = await call("/api/releases/repos", { sub: "member-user" });
  check("a member can't list the release repos", a2c.status === 403, a2c.status);
  const a3 = await call("/api/releases/run", { sub: "admin-user", method: "POST", headers: { origin: "https://evil.example" }, body: item });
  check("releasing from another origin is refused", a3.status === 403, a3.status);
  const a3b = await call("/api/releases/delete", { sub: "admin-user", method: "POST", headers: { origin: "https://evil.example" }, body: gone });
  check("deleting from another origin is refused", a3b.status === 403, a3b.status);
  const a4 = await call("/api/releases/run", { sub: "admin-user" });
  check("releasing is POST only", a4.status === 405, a4.status);
  const a5 = await call("/api/releases/preview", { sub: "admin-user", method: "POST", headers: origin, body: repos });
  check("without NH-Dashbot's key the preview says so", a5.status === 503 && /not set/.test(a5.body?.error), JSON.stringify(a5.body));
  const a5b = await call("/api/releases/repos", { sub: "admin-user" });
  check("and so does the repo list", a5b.status === 503 && /not set/.test(a5b.body?.error), JSON.stringify(a5b.body));
  const a6 = await call("/api/releases/run", { sub: "admin-user", method: "POST", headers: origin, body: item });
  check("without Org-Manager's key releasing says so", a6.status === 503 && /not set/.test(a6.body?.error), JSON.stringify(a6.body));
  const a6b = await call("/api/releases/delete", { sub: "admin-user", method: "POST", headers: origin, body: gone });
  check("and so does deleting", a6b.status === 503 && /not set/.test(a6b.body?.error), JSON.stringify(a6b.body));
  const a7 = await call("/api/releases/run", { sub: "admin-user", method: "POST", headers: origin, body: JSON.stringify({ run: "run-12345678", items: [{ repo: "GTNHLib", tag: "../x", sha: "nope" }] }) });
  check("a malformed tag or SHA is a 400", a7.status === 400, a7.status);
  const a8 = await call("/api/releases/nope", { sub: "admin-user", method: "POST", headers: origin, body: "{}" });
  check("an unknown releases path is a 404", a8.status === 404, a8.status);
  const r3 = await call("/api/panel/analytics", { sub: "admin-user", method: "POST" });
  check("reads are GET only", r3.status === 405, r3.status);
}

console.log("\nGitHub Logs\n");
{
  const forwarded = [];
  const withLog = {
    ...ENV,
    EVENT_LOG: {
      idFromName: (n) => `id:${n}`,
      get: (id) => ({ fetch: async (req) => (forwarded.push({ id, path: new URL(req.url).pathname }), new Response("socket")) }),
    },
  };
  const ws = { upgrade: "websocket", origin: "https://nh-dashboard-app.gtnh.workers.dev" };
  const none = await call("/api/logs", { env: withLog, headers: ws });
  check("the log needs a login", none.status === 401, none.status);
  const m = await call("/api/logs", { sub: "member-user", env: withLog, headers: ws });
  check("a member is refused the log", m.status === 403 && forwarded.length === 0, m.status);
  const plain = await call("/api/logs", { sub: "admin-user", env: withLog });
  check("a plain GET is told it needs a WebSocket", plain.status === 426, plain.status);
  const evil = await call("/api/logs", { sub: "admin-user", env: withLog, headers: { ...ws, origin: "https://evil.example" } });
  check("a socket opened from another origin is refused", evil.status === 403 && forwarded.length === 0, evil.status);
  const a = await call("/api/logs", { sub: "admin-user", env: withLog, headers: ws });
  check("an admin's socket goes to the one named log", a.text === "socket" && forwarded.length === 1 && forwarded[0].id === "id:github-logs", a.status);
  const unbound = await call("/api/logs", { sub: "admin-user", headers: ws });
  check("without the binding it says so", unbound.status === 503, unbound.status);
}

console.log("\nPermissions\n");
{
  const asked = [];
  const withPerms = {
    ...ENV,
    PERMISSIONS: {
      idFromName: (n) => `id:${n}`,
      get: (id) => ({ fetch: async (url) => (asked.push({ id, path: new URL(url).pathname }), Response.json({ readAt: "2026-11-02T20:00:00Z", org: { base: "none", members: { alice: "owner" } }, teams: {}, repos: {}, repoInvites: {}, changes: [] })) }),
    },
  };
  const none = await call("/api/permissions", { env: withPerms });
  check("the permissions need a login", none.status === 401, none.status);
  const m = await call("/api/permissions", { sub: "member-user", env: withPerms });
  check("a member is refused the permissions", m.status === 403 && asked.length === 0, m.status);
  const a = await call("/api/permissions", { sub: "admin-user", env: withPerms });
  check("an admin gets the snapshot from the one named object",
    a.status === 200 && a.body?.org?.members?.alice === "owner" && asked.length === 1 && asked[0].id === "id:permissions" && asked[0].path === "/snapshot", a.status);
  check("with who's asking and owner-only edits off until the owner check is settled",
    a.body?.viewer?.email === "admin-user@example.com" && a.body.viewer.owner === null && a.body.viewer.ownerEdits === false);
  check("the permissions are never sent with CORS headers", noCors(a));
  const post = await call("/api/permissions", { sub: "admin-user", env: withPerms, method: "POST" });
  check("the permissions are GET only for now", post.status === 405, post.status);
  const unbound = await call("/api/permissions", { sub: "admin-user" });
  check("without the binding it says so", unbound.status === 503, unbound.status);
  const broken = await call("/api/permissions", { sub: "admin-user", env: { ...withPerms, PERMISSIONS: { idFromName: (n) => n, get: () => ({ fetch: async () => new Response("", { status: 500 }) }) } } });
  check("an object that fails is a 502, not its body", broken.status === 502, broken.status);
}

console.log("\nTeam Management\n");
{
  const origin = { origin: "https://nh-dashboard-app.gtnh.workers.dev", "content-type": "application/json" };
  const env = {
    ...ENV,
    PERMISSIONS: { idFromName: (n) => n, get: () => ({ fetch: async (url) => Response.json(new URL(url).pathname === "/snapshot"
      ? { org: { login: "GTNewHorizons", members: { alice: "member" } }, teams: {}, repos: {} }
      : { historySince: null, history: [], since: {} }) }) },
  };
  check("a member is refused Team Management", (await call("/api/teams", { sub: "member-user", env })).status === 403);
  const a = await call("/api/teams", { sub: "admin-user", env });
  check("an admin gets it", a.status === 200 && a.body.config?.developers === "developers" && Array.isArray(a.body.requests?.prs), JSON.stringify(a.body).slice(0, 300));
  const ex = (body, opts = {}) => call("/api/teams/exclusions", { sub: "admin-user", env, method: "POST", headers: origin, body: JSON.stringify(body), ...opts });
  check("a member can't change the exclusions", (await ex({ panel: "inactive", login: "alice", on: true }, { sub: "member-user" })).status === 403);
  check("an exclusion from another origin is refused", (await ex({ panel: "inactive", login: "alice", on: true }, { headers: { origin: "https://evil.example" } })).status === 403);
  const added = await ex({ panel: "inactive", login: "alice", on: true, note: "on leave" });
  check("an exclusion is credited to the admin's GitHub login", added.status === 200 && added.body.exclusions.inactive.alice.by === "UltraProdigy", JSON.stringify(added.body));
  const v = await call("/api/version", { sub: "admin-user" });
  check("the version endpoint carries the exclusions' stamp", v.body.teamExclusionsAt === added.body.stamp);
  check("other team routes are a 404", (await call("/api/teams/other", { sub: "admin-user", env })).status === 404);
  check("the exclusions are POST only", (await call("/api/teams/exclusions", { sub: "admin-user", env })).status === 405);
}

console.log("\nCustom Properties\n");
{
  const m = await call("/api/properties", { sub: "member-user" });
  check("a member is refused the properties", m.status === 403, m.status);
  const ma = await call("/api/properties/apply", { sub: "member-user", method: "POST", headers: { origin: "https://nh-dashboard-app.gtnh.workers.dev" }, body: "{}" });
  check("and can't apply anything", ma.status === 403, ma.status);
  const evil = await call("/api/properties/apply", { sub: "admin-user", method: "POST", headers: { origin: "https://evil.example" }, body: "{}" });
  check("an apply from another origin is refused", evil.status === 403, evil.status);
  const get = await call("/api/properties/apply", { sub: "admin-user" });
  check("apply is POST only", get.status === 405, get.status);
  const empty = await call("/api/properties/apply", { sub: "admin-user", method: "POST", headers: { origin: "https://nh-dashboard-app.gtnh.workers.dev" }, body: JSON.stringify({ changes: [] }) });
  check("an empty batch is refused before anything is read", empty.status === 400, empty.status);
  const nowhere = await call("/api/properties/other", { sub: "admin-user" });
  check("other property routes are a 404", nowhere.status === 404, nowhere.status);
}

console.log("\nPermissions edits\n");
{
  const SNAP = {
    readAt: "2026-11-02T20:00:00Z",
    org: { login: "GTNewHorizons", base: "none", members: { alice: "owner", "admin-user": "owner", bob: "member" } },
    teams: { 1: { id: 1, slug: "admin", name: "Admin", parent: null, members: {}, repos: {} }, 2: { id: 2, slug: "developers", name: "Developers", parent: null, members: {}, repos: {} } },
    repos: { 10: { id: 10, name: "GT5-Unofficial", visibility: "public", archived: false, collaborators: {} } },
    repoInvites: {}, changes: [],
  };
  const jobs = [];
  const env = {
    ...ENV,
    ORG_MANAGER_APP_ID: "1",
    ORG_MANAGER_PRIVATE_KEY: "k",
    PERMISSIONS: { idFromName: (n) => n, get: () => ({ fetch: async () => Response.json(SNAP) }) },
    PERMISSION_JOBS: {
      idFromName: (n) => `id:${n}`,
      get: (id) => ({ fetch: async (url, init) => {
        const u = typeof url === "string" ? url : url.url;
        jobs.push({ id, path: new URL(u).pathname, body: init?.body ? JSON.parse(init.body) : null });
        if (new URL(u).pathname === "/state") return Response.json({ jobs: [], focus: null });
        return Response.json({ job: "job-1", ahead: 0, total: init?.body ? JSON.parse(init.body).changes?.length : 0 });
      } }),
    },
  };
  const origin = { origin: "https://nh-dashboard-app.gtnh.workers.dev", "content-type": "application/json" };
  const apply = (changes, opts = {}) => call("/api/permissions/apply", { sub: "admin-user", env, method: "POST", headers: origin, body: JSON.stringify({ changes }), ...opts });
  const grant = { kind: "team_repo", team: { id: 2 }, repo: { id: 10 }, from: null, to: "write" };

  const owners = { ...env, ORG_OWNER_EMAILS: "Admin-User@example.com, alice@example.com,carol@example.com" };
  const asOwner = await call("/api/permissions", { sub: "admin-user", env: owners });
  check("an admin whose Access email is listed is an owner", asOwner.body?.viewer?.owner === true && asOwner.body.viewer.ownerEdits === true && asOwner.body.viewer.ownerCheck === "emails");
  check("and the page is told when the list and the owners don't add up", asOwner.body.viewer.ownerMismatch?.listed === 3 && asOwner.body.viewer.ownerMismatch.owners === 2);
  const notOwner = await call("/api/permissions", { sub: "admin-user", env: { ...env, ORG_OWNER_EMAILS: "alice@example.com" } });
  check("one who isn't listed isn't", notOwner.body?.viewer?.owner === false && notOwner.body.viewer.ownerEdits === false);
  check("the page is told the admin team and whether it can apply", asOwner.body.viewer.adminTeam === "admin" && asOwner.body.viewer.canApply === true);

  const member = await apply([grant], { sub: "member-user" });
  check("a member can't apply anything", member.status === 403 && jobs.length === 0, member.status);
  const evil = await apply([grant], { headers: { origin: "https://evil.example", "content-type": "application/json" } });
  check("an apply from another origin is refused", evil.status === 403 && jobs.length === 0, evil.status);
  const get = await call("/api/permissions/apply", { sub: "admin-user", env });
  check("apply is POST only", get.status === 405);
  const bad = await apply([{ kind: "team_repo", team: { id: 99 }, repo: { id: 10 }, to: "write" }]);
  check("a batch that doesn't match the snapshot is refused with the reasons", bad.status === 400 && bad.body.problems?.length === 1 && jobs.length === 0);
  const adminTeam = await apply([{ kind: "team_member", team: { id: 1 }, login: "bob", from: null, to: "member" }]);
  check("a non-owner can't touch the admin team", adminTeam.status === 400 && /owner/.test(adminTeam.body.problems?.[0].error) && jobs.length === 0);
  const asOwnerApply = await apply([{ kind: "team_member", team: { id: 1 }, login: "bob", from: null, to: "member" }], { env: owners });
  check("an owner can", asOwnerApply.status === 200 && jobs.at(-1).path === "/submit");
  const ok = await apply([grant]);
  check("a good batch goes to the one named job object, stamped with their GitHub login, not their email",
    ok.status === 200 && ok.body.job === "job-1" && jobs.at(-1).id === "id:permission-jobs" && jobs.at(-1).body.by === "UltraProdigy" &&
    jobs.at(-1).body.changes[0].team.slug === "developers" && jobs.at(-1).body.dry === false);
  const noKey = await apply([grant], { env: { ...env, ORG_MANAGER_PRIVATE_KEY: undefined } });
  check("without Org-Manager's key it says so", noKey.status === 503);
  const cancel = await call("/api/permissions/cancel", { sub: "admin-user", env, method: "POST", headers: origin, body: "{}" });
  check("cancel goes to the job object with who asked", cancel.status === 200 && jobs.at(-1).path === "/cancel" && jobs.at(-1).body.by === "UltraProdigy");
  const st = await call("/api/permissions/jobs", { sub: "admin-user", env });
  check("the job state can be read without a socket", st.status === 200 && Array.isArray(st.body.jobs));
  const memberState = await call("/api/permissions/jobs", { sub: "member-user", env });
  check("but not by a member", memberState.status === 403);
  const wsEvil = await call("/api/permissions/jobs", { sub: "admin-user", env, headers: { upgrade: "websocket", origin: "https://evil.example" } });
  check("a progress socket from another origin is refused", wsEvil.status === 403);
}

console.log("\ndashboard\n");
{
  const a = await call("/api/dashboard", { sub: "admin-user" });
  const names = Object.keys(a.body?.panels ?? {});
  check("the admin dashboard has every panel", LIVE_PANELS.every((n) => names.includes(n)), names.join(","));
  check("cached panel data is passed through whole", a.body?.panels?.analytics?.data?.panel === "analytics");
  check("each panel says when it was computed and how it refreshes",
    a.body?.panels?.analytics?.computedAt === "2026-10-14T12:00:00Z" && typeof a.body?.panels?.analytics?.refresh === "string");
  check("a panel never computed is marked down with an empty shape",
    a.body?.panels?.issues?.ok === false && a.body.panels.issues.down === true && Array.isArray(a.body.panels.issues.data?.labels));
  check("tracked labels come from byLabel", JSON.stringify(a.body?.trackedLabels) === JSON.stringify(["bug", "needs review"]));
  check("generatedAt is the last recompute check", a.body?.generatedAt === "2026-10-14T12:05:00Z");
  check("the drilldown entry is there for the lazy fetch", a.body?.panels?.drilldown?.ok === true);

  const m = await call("/api/dashboard", { sub: "member-user" });
  check("a member gets no panels at all", m.status === 403 && m.body?.panels === undefined, m.status);
}

console.log("\nlocal development\n");
{
  const env = { ...ENV, DEV_ROLE: "admin" };
  const r = await call("/api/whoami", { env, host: "localhost:8787" });
  check("DEV_ROLE works on localhost", r.status === 200 && r.body?.role === "admin");
  const m = await call("/", { env: { ...ENV, DEV_ROLE: "member" }, host: "localhost:8787" });
  check("a local member is refused like a real one", m.status === 403, m.status);
  const r2 = await call("/api/whoami", { env });
  check("DEV_ROLE is ignored anywhere else", r2.status === 401, r2.status);
}

console.log("\ngroup matching\n");
{
  const yes = [
    { groups: ["GTNewHorizons:admin"] },
    { groups: ["gtnewhorizons/admin"] },
    { groups: [{ name: "GTNewHorizons:admin" }] },
    { groups: [{ organization: "GTNewHorizons", slug: "admin" }] },
  ];
  const github = (teams, orgs = [GTNH]) => ({ orgs, teams });
  yes.push(
    github([{ name: "Admin", org_id: GTNH.id }]),
    github([{ name: "admin", org_id: GTNH.id }]),
  );
  const no = [
    {},
    github([{ name: "Admin", org_id: OTHER.id }], [GTNH, OTHER]),
    github([{ name: "Admin", org_id: 999 }]),
    github([{ name: "Administrators", org_id: GTNH.id }]),
    github([{ name: "Developers", org_id: GTNH.id }]),
    github([{ name: "Admin", org_id: GTNH.id }], []),
    { groups: ["admin"] },
    { groups: [{ name: "admin" }] },
    { groups: ["GTNewHorizons:administrators"] },
    { groups: [{ organization: "Other", slug: "admin" }] },
  ];
  check("org-qualified admin team names match", yes.every((i) => isAdminTeam(i, "GTNewHorizons", "admin")));
  check("a bare or foreign admin team doesn't", no.every((i) => !isAdminTeam(i, "GTNewHorizons", "admin")));
}

console.log("\nthe webhook Worker serves no data\n");
{
  const { default: hook } = await import("../src/index.js");
  for (const path of ["/api/dashboard", "/api/version", "/api/panel/analytics", "/api/search?q=x", "/api/repo/x", "/api/whoami"]) {
    const res = await hook.fetch(new Request(`https://nh-dashboard.gtnh.workers.dev${path}`), ENV, { waitUntil() {} });
    check(`${path} is a 404 there`, res.status === 404 && !res.headers.has("access-control-allow-origin"), res.status);
  }
  const res = await hook.fetch(new Request("https://nh-dashboard.gtnh.workers.dev/api/recompute", { method: "POST" }), ENV, { waitUntil() {} });
  check("and can't be made to recompute", res.status === 404, res.status);
  const vres = await hook.fetch(new Request("https://nh-dashboard.gtnh.workers.dev/api/verify", { method: "POST" }), ENV, { waitUntil() {} });
  check("or to verify", vres.status === 404, vres.status);
}

console.log("\nviewing as another tier\n");
{
  const DEV_SET = "abcdefabcdef";
  const OTHER_SET = "123456123456";
  db.prepare("INSERT INTO access_sets (key, repos) VALUES (?, ?), (?, ?), ('public', '[]')").run(DEV_SET, '["Secret-A"]', OTHER_SET, '["Secret-A","Secret-B"]');
  const ma = db.prepare("INSERT INTO member_access (login, set_key, user_id, tier) VALUES (?, ?, ?, ?)");
  ma.run("d1", DEV_SET, 1, "developer");
  ma.run("d2", DEV_SET, 2, "developer");
  ma.run("d3", OTHER_SET, 3, "developer");
  ma.run("m1", "public", 4, "member");
  for (const name of VERSIONED_PANELS) {
    put.run(`${name}@public`, JSON.stringify({ view: "public" }), "x");
    put.run(`${name}@${DEV_SET}`, JSON.stringify({ view: DEV_SET }), "x");
    put.run(`${name}@${OTHER_SET}`, JSON.stringify({ view: OTHER_SET }), "x");
  }
  const as = (tier) => ({ cookie: `__Host-view-as=${tier}` });

  const plain = await call("/api/whoami", { sub: "admin-user" });
  check("an admin is told they can switch", plain.body?.viewingAs?.tier === "admin" && plain.body.role === "admin");

  const w = await call("/api/whoami", { sub: "admin-user", headers: as("developer") });
  check("viewing as a developer answers as the main dashboard would", w.body?.role === "developer" && w.body.scoped === true && w.body.signedIn === true);
  check("with the set most developers have", w.body?.viewingAs?.tier === "developer" && w.body.viewingAs.people === 2 && w.body.viewingAs.privateRepos === 1, JSON.stringify(w.body?.viewingAs));
  const dash = await call("/api/dashboard", { sub: "admin-user", headers: as("developer") });
  check("and its panels", dash.status === 200 && panelsFor("developer", { scoped: true }).every((n) => dash.body.panels[n]?.data?.view === DEV_SET) && !ADMIN_PANELS.some((n) => n in dash.body.panels));
  check("admin pages are gone", (await call("/api/permissions", { sub: "admin-user", headers: as("developer") })).status === 404);
  const rc = await call("/api/recompute", { sub: "admin-user", method: "POST", headers: { ...as("developer"), origin: "https://nh-dashboard-app.gtnh.workers.dev" } });
  check("and nothing can be changed while viewing", rc.status === 404, rc.status);

  const pub = await call("/api/dashboard", { sub: "admin-user", headers: as("public") });
  check("viewing as the public reads the public versions", pub.status === 200 && panelsFor("public").every((n) => pub.body.panels[n]?.data?.view === "public"));
  check("and has no search", (await call("/api/search?q=x", { sub: "admin-user", headers: as("public") })).status === 404);
  const pw = await call("/api/whoami", { sub: "admin-user", headers: as("public") });
  check("and is signed out", pw.body?.role === "public" && pw.body.signedIn === false);

  const mem = await call("/api/panel/analytics", { sub: "admin-user", headers: as("member") });
  check("viewing as a member uses the members' set", mem.body?.view === "public");

  const ignored = await call("/api/whoami", { sub: "member-user", headers: as("public") });
  check("the cookie doesn't get a member in", ignored.status === 403, ignored.status);
  const odd = await call("/api/whoami", { sub: "admin-user", headers: as("admin-plus") });
  check("an unknown tier is ignored", odd.body?.role === "admin" && odd.body.viewingAs?.tier === "admin");
}

resetAccessKeys();
console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
