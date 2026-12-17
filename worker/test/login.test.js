/**
 * The main dashboard's own sign-in: the OAuth round trip, sessions, sign-out,
 * and tiers that follow member_access on every request.
 *
 *   node --experimental-sqlite worker/test/login.test.js
 */

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { handleDashboardSite, resetAllowlists } from "../src/dashboard.js";
import { scopedDb } from "../src/scope.js";
import { resetAuth, sessionId } from "../src/auth.js";
import { accessSets, storeAccess } from "../src/access-sets.js";
import { ADMIN_PANELS, LIVE_PANELS, panelsFor } from "../../web/js/roles.js";

let pass = 0, fail = 0;
const check = (n, ok, d = "") => {
  ok ? (pass++, console.log("  ok    " + n))
     : (fail++, console.log("  FAIL  " + n + (d ? " — " + d : "")));
};

const ORIGIN = "https://dashboard.gtnh.workers.dev";
const CID = "Ov23liTestClientId";
const SECRET = "test-client-secret";
const T0 = Date.parse("2026-12-04T12:00:00Z");
const PRIVATE = "Secret-Repo";
const HIDDEN = "Hidden-Repo";

const db = new DatabaseSync(":memory:");
db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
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
const put = db.prepare("INSERT OR REPLACE INTO panel_cache (name, json, computed_at) VALUES (?, ?, ?)");
for (const name of panelsFor("public")) {
  put.run(name, JSON.stringify({ panel: name, repos: [PRIVATE] }), "x");
  put.run(`${name}@public`, JSON.stringify({ panel: name, view: "public" }), "x");
}
put.run("labelSync", JSON.stringify({ repos: [PRIVATE] }), "x");
db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('version', '3')").run();
const setReadAt = (iso) => {
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('access_read_at', ?)").run(iso);
  resetAuth();
};

const repo = (id, name, visibility, extra = {}) => ({ id, name, visibility, archived: false, collaborators: {}, ...extra });
const snapshot = () => ({
  org: {
    login: "GTNewHorizons", base: "none", roles: {},
    members: { boss: "owner", dev: "member", away: "member", plain: "member", Renamed: "member" },
    ids: { boss: 1, dev: 2, away: 3, plain: 4, Renamed: 5 },
  },
  teams: {
    10: { id: 10, slug: "developers", name: "Developers", parent: null, members: { dev: "member" }, repos: { 2: "write" } },
    11: { id: 11, slug: "admin", name: "Admin", parent: null, members: { boss: "maintainer" }, repos: {} },
    12: { id: 12, slug: "developers-on-hiatus", name: "Developers on Hiatus", parent: null, members: { away: "member" }, repos: { 2: "read" } },
  },
  repos: {
    1: repo(1, "Public-Repo", "public"),
    2: repo(2, PRIVATE, "private", { collaborators: { outsider: "read" } }),
    3: repo(3, HIDDEN, "private"),
  },
});
let hash = null;
async function sync(snap) {
  hash = (await storeAccess(d1, await accessSets(snap), hash)).hash;
}

// GitHub as the sign-in sees it. A code names the account it signs in as.
const ACCOUNTS = {
  "code-dev": { id: 2, login: "dev" }, "code-boss": { id: 1, login: "boss" }, "code-away": { id: 3, login: "away" },
  "code-plain": { id: 4, login: "plain" }, "code-outsider": { id: 900, login: "outsider" },
  "code-stranger": { id: 901, login: "nobody-here" }, "code-reused": { id: 902, login: "dev" },
  "code-newname": { id: 5, login: "brand-new-name" },
};
const calls = [];
const revoked = [];
const issued = new Map();
let gitHubDown = null;
async function fakeFetch(input, init = {}) {
  const url = typeof input === "string" ? input : input.url;
  const method = init.method ?? "GET";
  calls.push({ url, method, init });
  if (url === "https://github.com/login/oauth/access_token" && method === "POST") {
    if (gitHubDown === "token") return Response.json({ error: "bad_verification_code" });
    const body = JSON.parse(init.body);
    const token = `gho_${body.code}_${body.code_verifier.slice(0, 6)}`;
    issued.set(token, body.code);
    return Response.json({ access_token: token, token_type: "bearer", scope: "" });
  }
  if (url === "https://api.github.com/user") {
    if (gitHubDown === "user") return new Response("boom", { status: 502 });
    const code = issued.get(init.headers.authorization.replace("Bearer ", ""));
    return Response.json({ ...ACCOUNTS[code], email: "someone@example.com", name: "Some One" });
  }
  if (url === `https://api.github.com/applications/${CID}/token` && method === "DELETE") {
    revoked.push(JSON.parse(init.body).access_token);
    return new Response(null, { status: 204 });
  }
  return new Response("unexpected", { status: 599 });
}

const ENV = {
  GITHUB_ORG: "GTNewHorizons", DB: d1, GITHUB_OAUTH_CLIENT_ID: CID, GITHUB_OAUTH_CLIENT_SECRET: SECRET,
  ADMIN_URL: "https://nh-dashboard-app.gtnh.workers.dev",
  ASSETS: { fetch: async () => new Response("asset") },
};
const pending = [];
const ctx = { waitUntil: (p) => pending.push(p) };
let now = T0;
async function call(path, { method = "GET", cookie, origin, env = ENV } = {}) {
  const headers = {};
  if (cookie) headers.cookie = cookie;
  if (origin) headers.origin = origin;
  const res = await handleDashboardSite(new Request(`${ORIGIN}${path}`, { method, headers, redirect: "manual" }), env, ctx, { now, fetchImpl: fakeFetch });
  await Promise.all(pending.splice(0));
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch {}
  return { status: res.status, headers: res.headers, body, text, cookies: res.headers.getSetCookie() };
}
const cookieOf = (r, name) => r.cookies.find((c) => c.startsWith(`${name}=`));
const valueOf = (c) => c?.split(";")[0].split("=").slice(1).join("=");
const sessions = () => db.prepare("SELECT * FROM sessions ORDER BY created_at").all();
const b64url = (bytes) => Buffer.from(bytes).toString("base64url");
const sha = async (t) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)));

async function startSignIn() {
  const r = await call("/auth/login");
  const signin = valueOf(cookieOf(r, "__Host-signin"));
  return { r, signin, state: new URL(r.headers.get("location")).searchParams.get("state") };
}
async function signIn(code) {
  const { signin, state } = await startSignIn();
  const r = await call(`/auth/callback?code=${code}&state=${state}`, { cookie: `__Host-signin=${signin}` });
  const session = valueOf(cookieOf(r, "__Host-session"));
  return { r, session, cookie: session ? `__Host-session=${session}` : null };
}

await sync(snapshot());
setReadAt(new Date(T0 - 3600_000).toISOString());

console.log("\nstarting a sign-in\n");
{
  const { r, signin, state } = await startSignIn();
  const to = new URL(r.headers.get("location"));
  const p = to.searchParams;
  check("sends the browser to GitHub's authorize page", r.status === 302 && to.origin + to.pathname === "https://github.com/login/oauth/authorize");
  check("asks for no scopes at all", !p.has("scope"));
  check("names this app and its callback", p.get("client_id") === CID && p.get("redirect_uri") === `${ORIGIN}/auth/callback`);
  check("a random state, and PKCE with S256", /^[A-Za-z0-9_-]{43}$/.test(state) && p.get("code_challenge_method") === "S256");
  const [savedState, verifier] = signin.split(".");
  check("the cookie holds the state and the verifier the challenge was made from",
    savedState === state && p.get("code_challenge") === b64url(await sha(verifier)));
  const c = cookieOf(r, "__Host-signin");
  check("that cookie is __Host-, HttpOnly, Secure, Lax, ten minutes, no Domain",
    /; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=600$/.test(c) && !/domain/i.test(c), c);
  const again = await startSignIn();
  check("every sign-in gets a new state", again.state !== state);
  check("nothing is written to D1 to start one", sessions().length === 0);
  const off = await call("/auth/login", { env: { ...ENV, GITHUB_OAUTH_CLIENT_SECRET: undefined } });
  check("without the OAuth secret, sign-in is off", off.headers.get("location") === "/?signin=unavailable" && !cookieOf(off, "__Host-signin"));
  check("/auth/login is GET only", (await call("/auth/login", { method: "POST" })).status === 405);
  check("other /auth/ paths are 404s", (await call("/auth/admin")).status === 404 && (await call("/auth/")).status === 404);
}

console.log("\nthe callback refuses\n");
{
  const { signin, state } = await startSignIn();
  calls.length = 0;
  const other = await startSignIn();
  calls.length = 0;
  let r = await call(`/auth/callback?code=code-dev&state=${other.state}`, { cookie: `__Host-signin=${signin}` });
  check("a state that doesn't match the cookie", r.headers.get("location") === "/?signin=failed" && calls.length === 0 && sessions().length === 0);
  check("and clears the sign-in cookie", /^__Host-signin=; .*Max-Age=0$/.test(cookieOf(r, "__Host-signin") ?? ""));
  r = await call(`/auth/callback?code=code-dev&state=${state}`);
  check("no sign-in cookie at all", r.headers.get("location") === "/?signin=failed" && calls.length === 0);
  r = await call(`/auth/callback?code=code-dev&state=${state}`, { cookie: `__Host-signin=${signin}.extra` });
  check("a cookie with extra parts", r.headers.get("location") === "/?signin=failed" && calls.length === 0);
  r = await call(`/auth/callback?code=code-dev`, { cookie: `__Host-signin=${signin}` });
  check("no state in the callback", r.headers.get("location") === "/?signin=failed" && calls.length === 0);
  r = await call(`/auth/callback?error=access_denied&state=${state}`, { cookie: `__Host-signin=${signin}` });
  check("someone who said no on GitHub", r.headers.get("location") === "/?signin=cancelled" && calls.length === 0);
  gitHubDown = "token";
  r = await call(`/auth/callback?code=code-dev&state=${state}`, { cookie: `__Host-signin=${signin}` });
  check("a code GitHub won't exchange", r.headers.get("location") === "/?signin=failed" && sessions().length === 0);
  gitHubDown = "user";
  revoked.length = 0;
  r = await call(`/auth/callback?code=code-dev&state=${state}`, { cookie: `__Host-signin=${signin}` });
  check("GitHub failing to say who it is, and the token is still revoked", r.headers.get("location") === "/?signin=failed" && sessions().length === 0 && revoked.length === 1);
  gitHubDown = null;
  check("a POST to the callback", (await call("/auth/callback", { method: "POST" })).status === 405);
}

console.log("\nsigning in\n");
let dev;
{
  calls.length = 0;
  revoked.length = 0;
  const { signin, state } = await startSignIn();
  const r = await call(`/auth/callback?code=code-dev&state=${state}`, { cookie: `__Host-signin=${signin}` });
  const exchange = calls.find((c) => c.url.endsWith("/login/oauth/access_token"));
  const body = JSON.parse(exchange.init.body);
  check("the code is exchanged with the PKCE verifier and the client secret",
    body.code === "code-dev" && body.code_verifier === signin.split(".")[1] && body.client_secret === SECRET && body.redirect_uri === `${ORIGIN}/auth/callback`);
  const token = `gho_code-dev_${signin.split(".")[1].slice(0, 6)}`;
  check("GitHub's token is revoked once /user has answered", revoked.length === 1 && revoked[0] === token);
  check("and nothing else is asked of GitHub", calls.length === 3, calls.map((c) => c.url).join(" "));
  const c = cookieOf(r, "__Host-session");
  dev = `__Host-session=${valueOf(c)}`;
  check("back to the dashboard with a session cookie", r.status === 302 && r.headers.get("location") === "/" && Boolean(c));
  check("the session cookie is __Host-, HttpOnly, Secure, Lax, seven days, no Domain",
    /^__Host-session=[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=604800$/.test(c) && !/domain/i.test(c), c);
  check("the sign-in cookie is cleared", /Max-Age=0$/.test(cookieOf(r, "__Host-signin") ?? ""));
  const rows = sessions();
  check("one session row, for the GitHub user id and login", rows.length === 1 && rows[0].user_id === 2 && rows[0].login === "dev");
  check("D1 keeps the cookie's SHA-256, not the cookie", rows[0].id === (await sessionId(valueOf(c))) && rows[0].id !== valueOf(c));
  const dump = JSON.stringify(db.prepare("SELECT * FROM sessions").all()) + JSON.stringify(db.prepare("SELECT * FROM member_access").all());
  check("no GitHub token, cookie token or email anywhere in D1", !dump.includes(token) && !dump.includes(valueOf(c)) && !dump.includes("example.com"));
  check("seven days from now", Date.parse(rows[0].expires_at) - T0 === 7 * 24 * 3600_000);
  check("redirects carry no-store and no referrer", r.headers.get("cache-control") === "private, no-store" && r.headers.get("referrer-policy") === "no-referrer");

  const w = await call("/api/whoami", { cookie: dev });
  check("whoami: developer, scoped, with the login", w.body?.role === "developer" && w.body.scoped === true && w.body.login === "dev" && w.body.signedIn === true && !("adminUrl" in w.body), JSON.stringify(w.body));
}

console.log("\nwho gets which tier\n");
{
  const away = await signIn("code-away");
  const w = await call("/api/whoami", { cookie: away.cookie });
  check("a Developers on Hiatus member gets the member tier", w.body?.role === "member" && w.body.login === "away", JSON.stringify(w.body));
  const plain = await signIn("code-plain");
  check("an org member on no team gets the member tier", (await call("/api/whoami", { cookie: plain.cookie })).body?.role === "member");
  const boss = await signIn("code-boss");
  const b = await call("/api/whoami", { cookie: boss.cookie });
  check("an admin gets the developer tier and a link to the admin Worker", b.body?.role === "developer" && b.body.adminUrl === ENV.ADMIN_URL, JSON.stringify(b.body));

  const before = sessions().length;
  revoked.length = 0;
  for (const code of ["code-stranger", "code-outsider"]) {
    const r = await signIn(code);
    check(`${code === "code-outsider" ? "an outside collaborator on a private repo" : "someone not in the org"} gets no session`,
      r.r.headers.get("location") === "/?signin=not-member" && !r.session && sessions().length === before);
  }
  check("their GitHub tokens are revoked too", revoked.length === 2);
  const reused = await signIn("code-reused");
  check("a different account using a member's login gets nothing", reused.r.headers.get("location") === "/?signin=not-member" && !reused.session);
  const renamed = await signIn("code-newname");
  const rn = await call("/api/whoami", { cookie: renamed.cookie });
  check("a member whose login changed still signs in, by user id", rn.body?.role === "member" && rn.body.login === "brand-new-name");
}

console.log("\nwhat a signed-in tier reads\n");
{
  const store = new Map();
  globalThis.caches = { default: {
    async match(req) { return store.get(req.url)?.clone(); },
    async put(req, res) { store.set(req.url, res.clone()); },
  } };
  const devSet = db.prepare("SELECT set_key FROM member_access WHERE login = 'dev'").get().set_key;
  const plainSet = db.prepare("SELECT set_key FROM member_access WHERE login = 'plain'").get().set_key;
  check("the developer has a set of their own and the plain member doesn't", /^[0-9a-f]{12}$/.test(devSet) && plainSet === "public", `${devSet} ${plainSet}`);
  const early = await call("/api/dashboard", { cookie: dev });
  check("before their set's rows exist a developer gets the public versions, never the full rows", early.status === 200 && panelsFor("public").every((n) => early.body.panels[n]?.data?.view === "public") && !early.text.includes(PRIVATE));
  for (const name of panelsFor("public")) put.run(`${name}@${devSet}`, JSON.stringify({ panel: name, view: devSet, repos: [PRIVATE] }), "x");
  const r = await call("/api/dashboard", { cookie: dev });
  check("a developer gets their own set's versions", r.status === 200 && panelsFor("public").every((n) => r.body.panels[n]?.data?.view === devSet) && r.text.includes(PRIVATE));
  const p = await call("/api/panel/analytics", { cookie: dev });
  check("and per panel", p.body?.view === devSet && p.headers.get("cache-control") === "private, no-store");
  db.prepare("DELETE FROM panel_cache WHERE name = ?").run(`repos@${devSet}`);
  const gap = await call("/api/panel/repos", { cookie: dev });
  check("a panel missing from their set falls back to its public version", gap.body?.view === "public");
  db.prepare("UPDATE member_access SET set_key = 'public' WHERE login = 'dev'").run();
  const pl = await call("/api/dashboard", { cookie: dev });
  check("someone in the public set reads the public versions", panelsFor("public").every((n) => pl.body.panels[n]?.data?.view === "public") && !pl.text.includes(PRIVATE));
  db.prepare("UPDATE member_access SET set_key = ? WHERE login = 'dev'").run("../analytics");
  const odd = await call("/api/panel/analytics", { cookie: dev });
  check("a set key that isn't a set key is never used", odd.body?.view === "public" && !odd.text.includes(PRIVATE));
  db.prepare("UPDATE member_access SET set_key = ? WHERE login = 'dev'").run(devSet);
  check("nothing a signed-in member reads goes through the edge cache", [...store.keys()].every((k) => k.endsWith("/public/version")) && !p.headers.has("x-edge-cache"), [...store.keys()].join(" "));
  for (const name of ADMIN_PANELS) {
    const a = await call(`/api/panel/${name}`, { cookie: dev });
    check(`${name} is still a 404 for a developer`, a.status === 404 && !a.text.includes(PRIVATE));
  }
  const anon = await call("/api/panel/analytics");
  check("the public tier still uses the edge cache", anon.headers.get("x-edge-cache") === "miss" && [...store.keys()].some((k) => k.endsWith("/public/panel/analytics/v3")));
  globalThis.caches = undefined;
}

console.log("\nwhat signed-in members can query\n");
{
  const day = "2026-12-01T00:00:00Z";
  const pr = db.prepare("INSERT INTO pull_requests (repo, number, title, author, created_at, updated_at, merged_at, state) VALUES (?, ?, ?, 'dev', ?, ?, ?, 'MERGED')");
  const issue = db.prepare("INSERT INTO issues (repo, number, title, author, created_at, updated_at, state) VALUES (?, ?, ?, 'dev', ?, ?, 'OPEN')");
  const NOT_IN_SNAPSHOT = "Gone-Repo";
  for (const [i, name] of ["Public-Repo", PRIVATE, HIDDEN, NOT_IN_SNAPSHOT].entries()) {
    pr.run(name, 10 + i, `needle pr in ${name}`, day, day, day);
    issue.run(name, 20 + i, `needle issue in ${name}`, day, day);
  }
  const devSet = db.prepare("SELECT set_key FROM member_access WHERE login = 'dev'").get().set_key;
  const plainCookie = (await signIn("code-plain")).cookie;
  const names = (text) => ["Public-Repo", PRIVATE, HIDDEN, NOT_IN_SNAPSHOT].filter((n) => text.includes(n));

  const anon = await call("/api/search?q=needle");
  check("search is a 404 without a session", anon.status === 404 && !anon.text.includes("needle"));
  const s = await call("/api/search?q=needle", { cookie: dev });
  check("a developer's search sees the public repos and their own private ones", s.status === 200 && names(s.text).join() === `Public-Repo,${PRIVATE}`, names(s.text).join());
  const sp = await call("/api/search?q=needle", { cookie: plainCookie });
  check("a member with no private repos sees only the public ones", sp.status === 200 && names(sp.text).join() === "Public-Repo", names(sp.text).join());
  const byRepo = await call(`/api/search?q=needle&repo=${HIDDEN}`, { cookie: dev });
  check("filtering by a hidden repo finds nothing", byRepo.status === 200 && !names(byRepo.text).length, byRepo.text.slice(0, 200));
  check("search answers aren't cached anywhere", s.headers.get("cache-control") === "private, no-store" && !s.headers.has("x-edge-cache"));

  check("the drilldown index is a 404 without a session", (await call("/api/panel/drilldown")).status === 404);
  put.run(`drilldown@public`, JSON.stringify({ view: "public" }), "x");
  put.run("drilldown", JSON.stringify({ view: "full", repos: [HIDDEN] }), "x");
  const idxEarly = await call("/api/panel/drilldown", { cookie: dev });
  check("before their set's index exists a developer gets the public one, never the full one", idxEarly.body?.view === "public");
  put.run(`drilldown@${devSet}`, JSON.stringify({ view: devSet }), "x");
  check("then their own", (await call("/api/panel/drilldown", { cookie: dev })).body?.view === devSet);

  put.run("facets", JSON.stringify({ view: "full", repos: [HIDDEN] }), "x");
  put.run(`facets@${devSet}`, JSON.stringify({ view: devSet }), "x");
  check("facets come from their own set", (await call("/api/search/facets", { cookie: dev })).body?.view === devSet);
  const fp = await call("/api/search/facets", { cookie: plainCookie });
  check("a member whose set has no facets row gets a live answer, scoped", fp.status === 200 && !fp.text.includes(HIDDEN) && !fp.text.includes(PRIVATE) && fp.text.includes("Public-Repo"), fp.text.slice(0, 200));
  check("facets are a 404 without a session", (await call("/api/search/facets")).status === 404);

  const hidden = await call(`/api/repo/${HIDDEN}`, { cookie: dev });
  check("a repo they can't see on GitHub is a 404", hidden.status === 404 && !hidden.text.includes("needle"));
  check("so is one the snapshot doesn't list", (await call(`/api/repo/${NOT_IN_SNAPSHOT}`, { cookie: dev })).status === 404);
  const own = await call(`/api/repo/${PRIVATE}`, { cookie: dev });
  check("their own private repo opens", own.status === 200 && own.text.includes("needle"), `${own.status} ${own.text.slice(0, 120)}`);
  check("but not for a member without it", (await call(`/api/repo/${PRIVATE}`, { cookie: plainCookie })).status === 404);
  const me = await call("/api/contributor/dev", { cookie: dev });
  check("a contributor shows only repos the viewer can see", me.status === 200 && names(me.text).join() === `Public-Repo,${PRIVATE}`, names(me.text).join());
  const mePlain = await call("/api/contributor/dev", { cookie: plainCookie });
  check("and a member with no private repos gets their own narrower copy", mePlain.status === 200 && names(mePlain.text).join() === "Public-Repo", names(mePlain.text).join());
  const keys = db.prepare("SELECT login FROM drilldown_contributors ORDER BY login").all().map((r) => r.login);
  check("two sets never share a cached subject", keys.includes(`dev@${devSet}`) && keys.includes("dev@public") && !keys.includes("dev"), keys.join());
  check("a subject asked for with an @ is a 404", (await call(`/api/contributor/dev@${devSet}`, { cookie: plainCookie })).status === 404);
  check("drilldowns are a 404 without a session", (await call("/api/contributor/dev")).status === 404);

  db.prepare("UPDATE member_access SET set_key = ? WHERE login = 'dev'").run("../" + devSet);
  resetAllowlists();
  const odd = await call("/api/search?q=needle", { cookie: dev });
  check("a set key that isn't one gets the public repos only", odd.status === 200 && names(odd.text).join() === "Public-Repo", names(odd.text).join());
  db.prepare("UPDATE member_access SET set_key = ? WHERE login = 'dev'").run(devSet);

  const list = db.prepare("SELECT value FROM meta WHERE key = 'public_repos'").get().value;
  db.prepare("DELETE FROM meta WHERE key = 'public_repos'").run();
  resetAllowlists();
  const noList = await call("/api/search?q=needle", { cookie: dev });
  check("without the public repo list, queries refuse rather than run unscoped", noList.status === 503 && !noList.text.includes("needle"), `${noList.status}`);
  check("and so do drilldowns", (await call(`/api/repo/Public-Repo`, { cookie: dev })).status === 503);
  db.prepare("INSERT INTO meta (key, value) VALUES ('public_repos', ?)").run(list);
  resetAllowlists();

  const thrown = (opts) => { try { scopedDb(d1, {}, opts); return false; } catch { return true; } };
  check("scopedDb refuses an allowlist that isn't a list of names", thrown({ only: undefined }) && thrown({ only: [] }) && thrown({ only: "Public-Repo" }) && thrown({ only: [""] }));
  check("and without one it leaves the handle alone", scopedDb(d1, {}) === d1);
}

console.log("\nsessions that don't count\n");
{
  const forged = `__Host-session=${"A".repeat(43)}`;
  const f = await call("/api/whoami", { cookie: forged });
  check("an unknown token is public, and its cookie is cleared", f.body?.role === "public" && f.body.signedIn === false && /^__Host-session=; .*Max-Age=0$/.test(cookieOf(f, "__Host-session") ?? ""));
  const junk = await call("/api/whoami", { cookie: "__Host-session=not a token; other=1" });
  check("a malformed one too", junk.body?.role === "public" && Boolean(cookieOf(junk, "__Host-session")));
  check("no cookie is public, with nothing to clear", (await call("/api/whoami")).cookies.length === 0);
  const id = sessions().find((s) => s.user_id === 2).id;
  db.prepare("UPDATE sessions SET expires_at = ? WHERE id = ?").run(new Date(T0 - 1).toISOString(), id);
  const e = await call("/api/whoami", { cookie: dev });
  check("an expired session is public, and its cookie is cleared", e.body?.role === "public" && e.body.login === null && Boolean(cookieOf(e, "__Host-session")));
  const ep = await call("/api/dashboard", { cookie: dev });
  check("and reads only the public versions", ep.status === 200 && !ep.text.includes(PRIVATE));
  db.prepare("UPDATE sessions SET expires_at = ? WHERE id = ?").run(new Date(T0 + 86400_000).toISOString(), id);
}

console.log("\nthe re-check\n");
{
  check("the developer is a developer", (await call("/api/whoami", { cookie: dev })).body?.role === "developer");
  const dropped = snapshot();
  dropped.teams[10].members = {};
  dropped.teams[12].members.dev = "member";
  await sync(dropped);
  const d = await call("/api/whoami", { cookie: dev });
  check("moved to hiatus: the member tier on the next request, no new sign-in", d.body?.role === "member" && d.body.login === "dev", JSON.stringify(d.body));

  const left = snapshot();
  delete left.org.members.dev;
  delete left.org.ids.dev;
  delete left.teams[10].members.dev;
  await sync(left);
  const g = await call("/api/whoami", { cookie: dev });
  check("left the org: public on the next request, signed in, with a note", g.body?.role === "public" && g.body.signedIn === true && g.body.note === "not-member", JSON.stringify(g.body));
  const gd = await call("/api/dashboard", { cookie: dev });
  check("an ex-member reads the public versions", gd.status === 200 && !gd.text.includes(PRIVATE));
  const back = await signIn("code-dev");
  check("and can't sign in again", back.r.headers.get("location") === "/?signin=not-member");
  await sync(snapshot());
  check("rejoining restores the tier on the same session", (await call("/api/whoami", { cookie: dev })).body?.role === "developer");

  const noIds = snapshot();
  delete noIds.org.ids;
  await sync(noIds);
  check("a snapshot without user ids signs no one in", (await call("/api/whoami", { cookie: dev })).body?.role === "public");
  await sync(snapshot());

  now = T0;
  setReadAt(new Date(T0 - 25 * 3600_000).toISOString());
  const s = await call("/api/whoami", { cookie: dev });
  check("GitHub not read for over a day: public for everyone signed in", s.body?.role === "public" && s.body.note === "unavailable", JSON.stringify(s.body));
  const late = await signIn("code-plain");
  check("and nobody can sign in", late.r.headers.get("location") === "/?signin=unavailable" && !late.session);
  setReadAt("");
  check("no stamp at all counts as stale", (await call("/api/whoami", { cookie: dev })).body?.role === "public");
  setReadAt(new Date(T0 - 23 * 3600_000).toISOString());
  check("a read under a day old counts", (await call("/api/whoami", { cookie: dev })).body?.role === "developer");
}

console.log("\nsigning out\n");
{
  const plainRows = () => sessions().filter((s) => s.user_id === 4).length;
  const { cookie } = await signIn("code-plain");
  const n = plainRows();
  check("GET /auth/logout is refused", (await call("/auth/logout", { cookie })).status === 405 && plainRows() === n);
  let r = await call("/auth/logout", { method: "POST", cookie });
  check("a POST without an Origin is refused", r.status === 403 && plainRows() === n);
  r = await call("/auth/logout", { method: "POST", cookie, origin: "https://nh-dashboard-app.gtnh.workers.dev" });
  check("so is one from a sibling Worker", r.status === 403 && plainRows() === n);
  r = await call("/auth/logout", { method: "POST", cookie, origin: ORIGIN });
  check("from the dashboard itself it deletes the row and clears the cookie",
    r.status === 303 && r.headers.get("location") === "/" && plainRows() === n - 1 && /^__Host-session=; .*Max-Age=0$/.test(cookieOf(r, "__Host-session") ?? ""));
  check("the old cookie is public afterwards", (await call("/api/whoami", { cookie })).body?.role === "public");
}

console.log("\nhousekeeping\n");
{
  const first = await signIn("code-plain");
  const again = await signIn("code-plain");
  const ids = sessions().filter((s) => s.user_id === 4).map((s) => s.id);
  check("a new session gets a new token", first.session !== again.session && ids.includes(await sessionId(again.session)));
  const { signin, state } = await startSignIn();
  const swap = await call(`/auth/callback?code=code-plain&state=${state}`, { cookie: `__Host-signin=${signin}; ${again.cookie}` });
  const oldId = await sessionId(again.session);
  check("signing in over a session deletes the old one", !sessions().some((s) => s.id === oldId) && (await call("/api/whoami", { cookie: again.cookie })).body?.role === "public" && Boolean(cookieOf(swap, "__Host-session")));
  for (let i = 0; i < 7; i++) { now += 1000; await signIn("code-plain"); }
  check("at most five sessions per person, the newest kept", sessions().filter((s) => s.user_id === 4).length === 5);
  db.prepare("INSERT INTO sessions (id, user_id, login, created_at, expires_at) VALUES ('old', 3, 'away', ?, ?)").run(new Date(T0 - 9e8).toISOString(), new Date(T0 - 1000).toISOString());
  await signIn("code-boss");
  check("expired sessions are swept at the next sign-in", !sessions().some((s) => s.id === "old"));
}

console.log("\nthe sidebar for signed-in tiers\n");
{
  const { PAGES, restrictTo } = await import("../../web/js/pages.js");
  const { MODULES } = await import("../../web/js/modules/index.js");
  const panels = panelsFor("developer", { scoped: true });
  restrictTo("developer", (id) => !LIVE_PANELS.includes(MODULES[id]?.reads) || panels.includes(MODULES[id]?.reads), { scoped: true });
  const sections = [...new Set(PAGES.map((p) => p.section))];
  check("a developer on the main Worker sees Org Analytics and Queries", sections.join() === "Org Analytics,Queries", sections.join());
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
