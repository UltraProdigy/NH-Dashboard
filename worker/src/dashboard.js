/**
 * The main dashboard, dashboard.gtnh.workers.dev: the same web/ pages as the admin
 * Worker, with an API that answers per tier. Only the public tier exists so far.
 *
 * Every panel comes from its `<row>@public` version, under the plain name. Admin
 * panels, panels without versions, search, drilldowns and every admin route are
 * a 404. This Worker binds D1 and the static files only: no GitHub App key, no
 * Permissions object, nothing that can change the org.
 */

import { handleDashboard, handlePanel, handleVersion, json } from "./reads.js";
import { edgeCached } from "./edge-cache.js";
import { panelsFor } from "../../web/js/roles.js";

const PUBLIC = "public";
const TTL = { version: 30, panels: 600 };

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

function resolve(path) {
  if (path === "/api/whoami") return () => json({ role: PUBLIC, scoped: true, login: null, email: null, groups: [] });
  if (path === "/api/version") return version;
  if (path === "/api/dashboard") {
    return (env, ctx, url) => versioned(env, ctx, url, "public/dashboard", () => handleDashboard(env, PUBLIC, { view: PUBLIC }));
  }
  const name = path.match(/^\/api\/panel\/([a-z][a-z0-9]*)$/i)?.[1];
  if (name && panelsFor(PUBLIC).includes(name)) {
    return (env, ctx, url) => versioned(env, ctx, url, `public/panel/${name}`, () => handlePanel(env, name, { view: PUBLIC }));
  }
  return null;
}

export async function handleDashboardSite(request, env, ctx) {
  const url = new URL(request.url);
  if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
  const handler = resolve(url.pathname);
  if (!handler) return json({ error: "not found" }, 404);
  if (request.method !== "GET") return json({ error: "GET only" }, 405);
  try {
    return await handler(env, ctx, url);
  } catch (err) {
    console.error(JSON.stringify({ at: "dashboard", path: url.pathname, error: String(err) }));
    return json({ error: "unavailable" }, 503);
  }
}

export default {
  fetch: (request, env, ctx) => handleDashboardSite(request, env, ctx),
};
