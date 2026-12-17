/**
 * The main dashboard, dashboard.gtnh.app: the same web/ pages as the admin
 * Worker, with an API that answers per tier. Signing in is the dashboard's own
 * GitHub login (auth.js); without a session everyone is public.
 *
 * Every panel comes from a version, under the plain name: `<row>@public` for the
 * public tier, and the viewer's own access set for anyone signed in, falling back
 * to `@public` until that set's rows exist. Admin panels, panels without
 * versions, search, drilldowns and every admin route are a 404. This Worker
 * binds D1 and the static files only: no GitHub App key, no Permissions object,
 * nothing that can change the org or read a private repo.
 */

import { handleDashboard, handlePanel, handleVersion, json } from "./reads.js";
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

// Only the public tier is ever answered from the edge cache.
const shared = (viewer, env, ctx, url, key, build) =>
  viewer.tier === PUBLIC ? versioned(env, ctx, url, key, build) : build();

// The set key only ever comes from the session's join, never the request.
const viewOf = (viewer) =>
  viewer.tier !== PUBLIC && SET_KEY.test(viewer.setKey ?? "") ? [viewer.setKey, PUBLIC] : PUBLIC;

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
  const name = path.match(/^\/api\/panel\/([a-z][a-z0-9]*)$/i)?.[1];
  if (name && panelsFor(PUBLIC).includes(name)) {
    return {
      viewer: true,
      run: (env, ctx, url, viewer) =>
        panelsFor(viewer.tier, { scoped: true }).includes(name)
          ? shared(viewer, env, ctx, url, `public/panel/${name}`, () => handlePanel(env, name, { view: viewOf(viewer) }))
          : json({ error: "not found" }, 404),
    };
  }
  return null;
}

export async function handleDashboardSite(request, env, ctx, opts = {}) {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/auth/")) return handleAuth(request, env, ctx, opts);
  if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
  const route = resolve(url.pathname);
  if (!route) return json({ error: "not found" }, 404);
  if (request.method !== "GET") return json({ error: "GET only" }, 405);
  try {
    const viewer = route.viewer ? await viewerOf(request, env, opts.now) : null;
    return await route.run(env, ctx, url, viewer);
  } catch (err) {
    console.error(JSON.stringify({ at: "dashboard", path: url.pathname, error: String(err) }));
    return json({ error: "unavailable" }, 503);
  }
}

export default {
  fetch: (request, env, ctx) => handleDashboardSite(request, env, ctx),
};
