/**
 * The main dashboard, dashboard.gtnh.app: the same web/ pages as the admin
 * Worker, with an API that answers per tier. Signing in is the dashboard's own
 * GitHub login (auth.js); without a session everyone is public.
 *
 * Every panel comes from a version, under the plain name: `<row>@public` for the
 * public tier, and the viewer's own access set for anyone signed in, falling back
 * to `@public` until that set's rows exist. Search and the drilldowns are for
 * signed-in members only and see the public repos plus their own set's. Admin
 * panels, panels without versions and every admin route are a 404. This Worker
 * binds D1 and the static files only: no GitHub App key, no Permissions object,
 * nothing that can change the org or read a private repo.
 */

import { handleDashboard, handleFacets, handlePanel, handleSearch, handleSubject, handleVersion, json } from "./reads.js";
import { edgeCached } from "./edge-cache.js";
import { clearSession, handleAuth, viewerOf } from "./auth.js";
import { panelsFor } from "../../web/js/roles.js";

const PUBLIC = "public";
const SET_KEY = /^[0-9a-f]{12}$/;
const TTL = { version: 30, panels: 600 };

// Carries no one's data, so it is answered without reading a session.
const version = (env, ctx, url) =>
  edgeCached(ctx, url.origin, "public/version", TTL.version, () => handleVersion(env, { scoped: true }));

// Panel keys carry the version, so a bump is never answered from an older copy.
async function versioned(env, ctx, url, key, build) {
  let v = null;
  try {
    v = (await (await version(env, ctx, url)).json()).version;
  } catch {}
  return Number.isInteger(v) ? edgeCached(ctx, url.origin, `${key}/v${v}`, TTL.panels, build) : build();
}

// Only the public tier is ever answered from the edge cache, and never a preview.
const shared = (viewer, env, ctx, url, key, build) =>
  viewer.tier === PUBLIC && !viewer.preview ? versioned(env, ctx, url, key, build) : build();

// The set key only ever comes from the session's join, never the request.
const setOf = (viewer) => (viewer.tier !== PUBLIC && SET_KEY.test(viewer.setKey ?? "") ? viewer.setKey : PUBLIC);
const viewOf = (viewer) => (setOf(viewer) === PUBLIC ? PUBLIC : [setOf(viewer), PUBLIC]);

const notFound = () => json({ error: "not found" }, 404);
const MEMBER_TIERS = ["member", "developer"];

let allowlists = new Map();
export function resetAllowlists() {
  allowlists = new Map();
}

// The repos a member's queries may see: the snapshot's public repos plus their
// set's own. Kept a minute per isolate. No public list means no queries.
async function allowlistOf(env, viewer, now = Date.now()) {
  const key = setOf(viewer);
  const hit = allowlists.get(key);
  if (hit && now >= hit.at && now - hit.at < 60_000) return hit.repos;
  const [pub, set] = await Promise.all([
    env.DB.prepare("SELECT value FROM meta WHERE key = 'public_repos'").first(),
    key === PUBLIC ? null : env.DB.prepare("SELECT repos FROM access_sets WHERE key = ?").bind(key).first(),
  ]);
  const publicRepos = JSON.parse(pub?.value ?? "null");
  if (!Array.isArray(publicRepos) || !publicRepos.length) throw new Error("no public repo list");
  const repos = [...new Set([...publicRepos, ...(set ? JSON.parse(set.repos) : [])])].sort();
  allowlists.set(key, { at: now, repos });
  return repos;
}

// Signed-in members and developers only; anyone else gets a 404.
const members = (run) => ({
  viewer: true,
  run: (env, ctx, url, viewer) => (MEMBER_TIERS.includes(viewer.tier) ? run(env, ctx, url, viewer) : notFound()),
});

const SUBJECT = { contributor: "contributors", repo: "repos" };

function whoami(viewer, env) {
  const res = json({
    role: viewer.tier,
    scoped: true,
    login: viewer.login,
    signedIn: viewer.signedIn,
    ...(viewer.note && { note: viewer.note }),
    ...(viewer.admin && env.ADMIN_URL && { adminUrl: env.ADMIN_URL }),
    email: null,
    groups: [],
  });
  if (viewer.stale) res.headers.append("set-cookie", clearSession());
  return res;
}

function resolve(path) {
  if (path === "/api/version") return { run: version };
  if (path === "/api/whoami") return { viewer: true, run: (env, ctx, url, viewer) => whoami(viewer, env) };
  if (path === "/api/dashboard") {
    return {
      viewer: true,
      run: (env, ctx, url, viewer) =>
        shared(viewer, env, ctx, url, "public/dashboard", () => handleDashboard(env, viewer.tier, { view: viewOf(viewer) })),
    };
  }
  if (path === "/api/search") {
    return members(async (env, ctx, url, viewer) => handleSearch(env, url, { only: await allowlistOf(env, viewer) }));
  }
  if (path === "/api/search/facets") {
    return members(async (env, ctx, url, viewer) =>
      handleFacets(env, { view: viewOf(viewer), only: await allowlistOf(env, viewer) }));
  }
  if (path === "/api/panel/drilldown") {
    return members((env, ctx, url, viewer) => handlePanel(env, "drilldown", { view: viewOf(viewer) }));
  }
  const drill = path.match(/^\/api\/(contributor|repo)\/(.+)$/);
  if (drill) {
    return members(async (env, ctx, url, viewer) => {
      let id;
      try {
        id = decodeURIComponent(drill[2]);
      } catch {
        return notFound();
      }
      if (id.includes("@")) return notFound();
      return handleSubject(env, ctx, SUBJECT[drill[1]], id, { only: await allowlistOf(env, viewer), view: setOf(viewer) });
    });
  }
  const name = path.match(/^\/api\/panel\/([a-z][a-z0-9]*)$/i)?.[1];
  if (name && panelsFor(PUBLIC).includes(name)) {
    return {
      viewer: true,
      run: (env, ctx, url, viewer) =>
        panelsFor(viewer.tier, { scoped: true }).includes(name)
          ? shared(viewer, env, ctx, url, `public/panel/${name}`, () => handlePanel(env, name, { view: viewOf(viewer) }))
          : notFound(),
    };
  }
  return null;
}

async function answer(request, env, ctx, viewerFor) {
  const url = new URL(request.url);
  const route = resolve(url.pathname);
  if (!route) return notFound();
  if (request.method !== "GET") return json({ error: "GET only" }, 405);
  try {
    const viewer = route.viewer ? await viewerFor() : null;
    return await route.run(env, ctx, url, viewer);
  } catch (err) {
    console.error(JSON.stringify({ at: "dashboard", path: url.pathname, error: String(err) }));
    return json({ error: "unavailable" }, 503);
  }
}

export async function handleDashboardSite(request, env, ctx, opts = {}) {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/auth/")) return handleAuth(request, env, ctx, opts);
  if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
  return answer(request, env, ctx, () => viewerOf(request, env, opts.now));
}

/**
 * The admin Worker's "Viewing as": an /api/ request answered exactly as this
 * Worker would answer `viewer`. Never edge-cached.
 */
export const answerAs = (request, env, ctx, viewer) =>
  answer(request, env, ctx, async () => ({ ...viewer, preview: true }));

export default {
  fetch: (request, env, ctx) => handleDashboardSite(request, env, ctx),
};
