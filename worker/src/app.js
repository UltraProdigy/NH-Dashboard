/**
 * The admin dashboard: its pages and its API, behind Cloudflare Access.
 *
 * Every request, static files included, needs a valid Access token from someone
 * on the admin team. The Worker checks both itself, so a hostname, preview or
 * policy that lets anyone else through still gets them nothing. Everyone else
 * uses the main dashboard (dashboard.js). The admin checks inside `route` stay
 * as a second line.
 */

import { verifyAccess } from "./access.js";
import { answerPreview, previewTier } from "./view-as.js";
import { roleFor } from "./roles.js";
import { recompute } from "./recompute.js";
import { verifyDreamPanel } from "./verify.js";
import { dailyStatus, releaseDaily } from "./daily-release.js";
import { deletePreview, deleteRun, releasePreview, releaseRun, releaseStatus, repoList } from "./release-manager.js";
import { deleteSnapshot, editSnapshot, listSnapshots, revertChange, saveSnapshot } from "./release-snapshots.js";
import { readScan, runUpdatesScan, setPin, updatesStatus } from "./build-updates.js";
import { buildRequest, updateJobsStub, UpdatePrJobs } from "./update-prs.js";
import { changeDreamFilter, dreamFilters } from "./dream-filters.js";
import { previewWebhookRules, saveWebhookRules, webhookState } from "./webhook-admin.js";
import {
  handleDashboard,
  handleFacets,
  handlePanel,
  handleSearch,
  handleSubject,
  handleVersion,
  json,
} from "./reads.js";
import { ADMIN_PANELS, isAdmin } from "../../web/js/roles.js";
import { LOG_NAME } from "./event-log.js";
import { PERMISSIONS_NAME } from "./permissions.js";
import { jobsStub, normaliseBatch, PermissionJobs } from "./permission-jobs.js";
import { orgManagerReady } from "./org-manager.js";
import { applyProperties, propertiesState } from "./properties.js";
import { changeExclusion, teamsState } from "./team-management.js";
import { DevRequests } from "./dev-requests/worker/dev-requests-object.mjs";
import { ReviewRequests } from "./dev-requests/worker/gtnh-review-requests.mjs";

export { DevRequests, PermissionJobs, ReviewRequests, UpdatePrJobs };

const LOCAL = new Set(["localhost", "127.0.0.1"]);

// What dashboard records credit a change to: the GitHub login, and the email only when Access gives no login.
const actorOf = (who) => who.login ?? who.identity.email ?? who.identity.sub ?? "unknown";

// Owners aren't a team, so the Access identity can't say who is one. ORG_OWNER_EMAILS
// lists their Access emails; without it every owner-only edit is off, for owners too.
export function orgOwnerCheck(who, snapshot, env) {
  const listed = String(env?.ORG_OWNER_EMAILS ?? "").split(/[\s,]+/).map((e) => e.trim().toLowerCase()).filter(Boolean);
  if (!listed.length) return { owner: null, ownerEdits: false, ownerCheck: "not set" };
  const email = String(who.identity.email ?? "").toLowerCase();
  const owner = Boolean(email) && listed.includes(email);
  const owners = snapshot?.org?.members ? Object.values(snapshot.org.members).filter((r) => r === "owner").length : null;
  return {
    owner,
    ownerEdits: owner,
    ownerCheck: "emails",
    ...(owners != null && owners !== listed.length ? { ownerMismatch: { listed: listed.length, owners } } : {}),
  };
}

async function readSnapshot(env) {
  const res = await env.PERMISSIONS.get(env.PERMISSIONS.idFromName(PERMISSIONS_NAME)).fetch("https://permissions/snapshot");
  if (!res.ok) throw new Error(`permissions ${res.status}`);
  return res.json();
}

async function permissionWrites(request, env, url, who, path) {
  if (!env.PERMISSIONS || !env.PERMISSION_JOBS) return json({ error: "permissions not bound" }, 503);
  if (request.method !== "POST") return json({ error: "POST only" }, 405);
  if (request.headers.get("origin") !== url.origin) return json({ error: "bad origin" }, 403);
  const by = actorOf(who);
  const sent = await request.json().catch(() => null);
  if (path === "/api/permissions/cancel") {
    const res = await jobsStub(env).fetch("https://jobs/cancel", { method: "POST", body: JSON.stringify({ job: sent?.job ?? null, by }) });
    return json(await res.json(), res.ok ? 200 : 502);
  }
  let snapshot;
  try {
    snapshot = await readSnapshot(env);
  } catch {
    return json({ error: "permissions unavailable" }, 502);
  }
  if (!snapshot.org) return json({ error: "no snapshot yet" }, 409);
  const check = orgOwnerCheck(who, snapshot, env);
  const batch = normaliseBatch(sent?.changes, snapshot, { adminTeam: env.ADMIN_TEAM ?? "admin", owner: check.ownerEdits });
  if (batch.error) return json(batch, 400);
  const dry = Boolean(env.DEV_ROLE && LOCAL.has(url.hostname));
  if (!dry && !orgManagerReady(env)) return json({ error: "ORG_MANAGER_APP_ID or ORG_MANAGER_PRIVATE_KEY not set" }, 503);
  const res = await jobsStub(env).fetch("https://jobs/submit", { method: "POST", body: JSON.stringify({ by, changes: batch.changes, dry }) });
  if (!res.ok) return json({ error: "the job couldn't be queued" }, 502);
  return json({ ...(await res.json()), dry });
}

async function updatePrs(request, env, url, who, path) {
  if (!env.UPDATE_PR_JOBS) return json({ error: "update PR jobs not bound" }, 503);
  if (path === "/api/updates/prs" && request.method === "GET") {
    const res = await updateJobsStub(env).fetch("https://jobs/state");
    return res.ok ? json(await res.json()) : json({ error: "update PR jobs unavailable" }, 502);
  }
  if (request.method !== "POST") return json({ error: "POST only" }, 405);
  if (request.headers.get("origin") !== url.origin) return json({ error: "bad origin" }, 403);
  const by = actorOf(who);
  const sent = await request.json().catch(() => null);
  if (path === "/api/updates/prs/cancel") {
    const res = await updateJobsStub(env).fetch("https://jobs/cancel", { method: "POST", body: JSON.stringify({ job: sent?.job ?? null, by }) });
    return json(await res.json(), res.ok ? 200 : 502);
  }
  const local = Boolean(env.DEV_ROLE && LOCAL.has(url.hostname));
  const ready = orgManagerReady(env);
  if (!local && !ready) return json({ error: "ORG_MANAGER_APP_ID or ORG_MANAGER_PRIVATE_KEY not set" }, 503);
  const { scan, pins } = await readScan(env);
  const plan = buildRequest(sent, scan, pins);
  if (plan.error) return json(plan, 400);
  const dry = plan.dry || local;
  const res = await updateJobsStub(env).fetch("https://jobs/submit", {
    method: "POST",
    body: JSON.stringify({ by, login: who.login ?? null, items: plan.items, dry, offline: local && !ready, source: plan.source, scanAt: scan.scannedAt ?? null }),
  });
  if (!res.ok) return json({ error: "the job couldn't be queued" }, 502);
  return json({ ...(await res.json()), dry, skipped: plan.skipped });
}

const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

function refuse(url, env, status, error, message) {
  const main = env.MAIN_URL ?? "https://dashboard.gtnh.app";
  if (url.pathname.startsWith("/api/")) return json({ error, dashboard: main }, status);
  return new Response(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>NH Dashboard</title>
<style>
:root { color-scheme: light dark; }
body { font: 16px/1.5 system-ui, sans-serif; max-width: 32rem; margin: 20vh auto 0; padding: 0 1.5rem; }
</style>
</head>
<body>
<h1>Admins only</h1>
<p>${message}</p>
<p><a href="${main}">Go to the main dashboard</a></p>
</body>
</html>
`, { status, headers: PAGE_HEADERS });
}

async function authenticate(request, env, ctx, url, opts) {
  if (env.DEV_ROLE && LOCAL.has(url.hostname)) {
    return { ok: true, identity: { email: "dev@localhost", sub: "dev" }, role: env.DEV_ROLE, groups: [] };
  }
  const auth = await verifyAccess(request, env, opts);
  if (!auth.ok) return auth;
  return { ...auth, ...(await roleFor(request, env, ctx, auth.identity, opts)) };
}

async function route(request, env, ctx, url, who) {
  const path = url.pathname;
  const admin = isAdmin(who.role);

  if (path === "/api/recompute") {
    if (request.method !== "POST") return json({ error: "POST only" }, 405);
    if (!admin) return json({ error: "admin only" }, 403);
    if (request.headers.get("origin") !== url.origin) return json({ error: "bad origin" }, 403);
    return json(await recompute(env, { force: url.searchParams.get("force") === "1" }));
  }

  if (path === "/api/verify") {
    if (request.method !== "POST") return json({ error: "POST only" }, 405);
    if (!admin) return json({ error: "admin only" }, 403);
    if (request.headers.get("origin") !== url.origin) return json({ error: "bad origin" }, 403);
    try {
      return json(await verifyDreamPanel(env, { reason: "button" }));
    } catch (err) {
      console.error(JSON.stringify({ at: "verify", error: String(err) }));
      return json({ error: "verify failed", detail: String(err) }, 502);
    }
  }

  if (path === "/api/daily") {
    if (!admin) return json({ error: "admin only" }, 403);
    if (request.method === "GET") return json(await dailyStatus(env));
    if (request.method !== "POST") return json({ error: "GET or POST only" }, 405);
    if (request.headers.get("origin") !== url.origin) return json({ error: "bad origin" }, 403);
    const by = actorOf(who);
    const dryRun = Boolean(env.DEV_ROLE && LOCAL.has(url.hostname));
    const { status, body } = await releaseDaily(env, by, { force: url.searchParams.get("force") === "1", dryRun });
    return json(body, status);
  }

  if (path.startsWith("/api/releases/")) {
    if (!admin) return json({ error: "admin only" }, 403);
    if (path === "/api/releases/repos") {
      if (request.method !== "GET") return json({ error: "GET only" }, 405);
      const { status, body } = await repoList(env);
      return json(body, status);
    }
    if (path === "/api/releases/snapshots") {
      if (request.method !== "GET") return json({ error: "GET only" }, 405);
      const { status, body } = await listSnapshots(env);
      return json(body, status);
    }
    const actions = {
      "/api/releases/preview": (sent) => releasePreview(env, sent?.repos),
      "/api/releases/run": (sent, by, dryRun) => releaseRun(env, by, sent, { dryRun }),
      "/api/releases/status": (sent) => releaseStatus(env, sent),
      "/api/releases/delete-preview": (sent) => deletePreview(env, sent),
      "/api/releases/delete": (sent, by, dryRun) => deleteRun(env, by, sent, { dryRun }),
      "/api/releases/snapshot-save": (sent, by) => saveSnapshot(env, by, sent),
      "/api/releases/snapshot-edit": (sent, by) => editSnapshot(env, by, sent),
      "/api/releases/snapshot-revert": (sent, by) => revertChange(env, by, sent),
      "/api/releases/snapshot-delete": (sent) => deleteSnapshot(env, sent),
    };
    const action = actions[path];
    if (!action) return json({ error: "not found" }, 404);
    if (request.method !== "POST") return json({ error: "POST only" }, 405);
    if (request.headers.get("origin") !== url.origin) return json({ error: "bad origin" }, 403);
    const sent = await request.json().catch(() => null);
    const by = actorOf(who);
    const dryRun = Boolean(env.DEV_ROLE && LOCAL.has(url.hostname));
    const { status, body } = await action(sent, by, dryRun);
    return json(body, status);
  }

  if (path === "/api/dream/filters") {
    if (!admin) return json({ error: "admin only" }, 403);
    if (request.method === "GET") {
      const { status, body } = await dreamFilters(env);
      return json(body, status);
    }
    if (request.method !== "POST") return json({ error: "GET or POST" }, 405);
    if (request.headers.get("origin") !== url.origin) return json({ error: "bad origin" }, 403);
    const { status, body } = await changeDreamFilter(env, await request.json().catch(() => null));
    return json(body, status);
  }

  if (path === "/api/updates" || path.startsWith("/api/updates/")) {
    if (!admin) return json({ error: "admin only" }, 403);
    if (path === "/api/updates") {
      if (request.method !== "GET") return json({ error: "GET only" }, 405);
      const { status, body } = await updatesStatus(env);
      return json(body, status);
    }
    if (path === "/api/updates/prs" || path === "/api/updates/prs/cancel") return updatePrs(request, env, url, who, path);
    if (path !== "/api/updates/scan" && path !== "/api/updates/pin") return json({ error: "not found" }, 404);
    if (request.method !== "POST") return json({ error: "POST only" }, 405);
    if (request.headers.get("origin") !== url.origin) return json({ error: "bad origin" }, 403);
    const by = actorOf(who);
    if (path === "/api/updates/pin") {
      const { status, body } = await setPin(env, by, await request.json().catch(() => null));
      return json(body, status);
    }
    // Kept alive past a closed tab, so a scan that's half done still lands and drops its lock.
    const job = runUpdatesScan(env, by);
    ctx?.waitUntil?.(job);
    const { status, body } = await job;
    return json(body, status);
  }

  if (path === "/api/webhook" || path.startsWith("/api/webhook/")) {
    if (!admin) return json({ error: "admin only" }, 403);
    if (!env.DISCORD_RELAY) return json({ error: "relay not bound" }, 503);
    if (path === "/api/webhook") {
      if (request.method !== "GET") return json({ error: "GET only" }, 405);
      const { status, body } = await webhookState(env, { feed: url.searchParams.get("hook") });
      return json(body, status);
    }
    if (!["/api/webhook/rules", "/api/webhook/preview", "/api/webhook/hook"].includes(path)) return json({ error: "not found" }, 404);
    if (request.method !== "POST") return json({ error: "POST only" }, 405);
    if (request.headers.get("origin") !== url.origin) return json({ error: "bad origin" }, 403);
    if (path === "/api/webhook/hook") {
      const { status, body } = await webhookState(env, { forceHook: true, feed: url.searchParams.get("hook") });
      return json(body, status);
    }
    const sent = await request.json().catch(() => null);
    const { status, body } = path === "/api/webhook/rules"
      ? await saveWebhookRules(env, actorOf(who), sent)
      : await previewWebhookRules(env, sent);
    return json(body, status);
  }

  if (path === "/api/properties" || path.startsWith("/api/properties/")) {
    if (!admin) return json({ error: "admin only" }, 403);
    const dryRun = Boolean(env.DEV_ROLE && LOCAL.has(url.hostname));
    if (path === "/api/properties") {
      if (request.method !== "GET") return json({ error: "GET only" }, 405);
      const { status, body } = await propertiesState(env);
      return json(status === 200 ? { ...body, viewer: { email: who.identity.email ?? null, canApply: orgManagerReady(env) || dryRun, dry: dryRun } } : body, status);
    }
    if (path !== "/api/properties/apply") return json({ error: "not found" }, 404);
    if (request.method !== "POST") return json({ error: "POST only" }, 405);
    if (request.headers.get("origin") !== url.origin) return json({ error: "bad origin" }, 403);
    const sent = await request.json().catch(() => null);
    const by = actorOf(who);
    const out = await applyProperties(env, by, sent, { dryRun, ctx });
    if (out.stream) {
      return new Response(out.stream, {
        headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "private, no-store", "x-content-type-options": "nosniff" },
      });
    }
    return json(out.body, out.status);
  }

  if (path === "/api/teams" || path.startsWith("/api/teams/")) {
    if (!admin) return json({ error: "admin only" }, 403);
    if (path === "/api/teams") {
      if (request.method !== "GET") return json({ error: "GET only" }, 405);
      const { status, body } = await teamsState(env);
      return json(body, status);
    }
    if (path !== "/api/teams/exclusions") return json({ error: "not found" }, 404);
    if (request.method !== "POST") return json({ error: "POST only" }, 405);
    if (request.headers.get("origin") !== url.origin) return json({ error: "bad origin" }, 403);
    const { status, body } = await changeExclusion(env, actorOf(who), await request.json().catch(() => null));
    return json(body, status);
  }

  if (path === "/api/permissions/apply" || path === "/api/permissions/cancel") {
    if (!admin) return json({ error: "admin only" }, 403);
    return permissionWrites(request, env, url, who, path);
  }

  if (request.method !== "GET") return json({ error: "GET only" }, 405);

  if (path === "/api/whoami") {
    return json({
      email: who.identity.email ?? null,
      role: who.role,
      groups: who.groups,
      login: who.login ?? null,
      sessionExpires: who.identity.exp ? new Date(who.identity.exp * 1000).toISOString() : null,
      ...(admin && { viewingAs: { tier: "admin" } }),
    });
  }
  if (path === "/api/logs") {
    if (!admin) return json({ error: "admin only" }, 403);
    if ((request.headers.get("upgrade") ?? "").toLowerCase() !== "websocket") return json({ error: "websocket only" }, 426);
    const devOrigin = env.DEV_ROLE && LOCAL.has(url.hostname);
    if (!devOrigin && request.headers.get("origin") !== url.origin) return json({ error: "bad origin" }, 403);
    if (!env.EVENT_LOG) return json({ error: "event log not bound" }, 503);
    return env.EVENT_LOG.get(env.EVENT_LOG.idFromName(LOG_NAME)).fetch(request);
  }
  if (path === "/api/permissions/jobs") {
    if (!admin) return json({ error: "admin only" }, 403);
    if (!env.PERMISSION_JOBS) return json({ error: "permission jobs not bound" }, 503);
    if ((request.headers.get("upgrade") ?? "").toLowerCase() === "websocket") {
      const devOrigin = env.DEV_ROLE && LOCAL.has(url.hostname);
      if (!devOrigin && request.headers.get("origin") !== url.origin) return json({ error: "bad origin" }, 403);
      return jobsStub(env).fetch(request);
    }
    const res = await jobsStub(env).fetch("https://jobs/state");
    return res.ok ? json(await res.json()) : json({ error: "permission jobs unavailable" }, 502);
  }
  if (path === "/api/permissions") {
    if (!admin) return json({ error: "admin only" }, 403);
    if (!env.PERMISSIONS) return json({ error: "permissions not bound" }, 503);
    let snapshot;
    try {
      snapshot = await readSnapshot(env);
    } catch {
      return json({ error: "permissions unavailable" }, 502);
    }
    return json({
      ...snapshot,
      viewer: {
        email: who.identity.email ?? null,
        adminTeam: env.ADMIN_TEAM ?? "admin",
        canApply: Boolean(env.PERMISSION_JOBS) && (orgManagerReady(env) || Boolean(env.DEV_ROLE && LOCAL.has(url.hostname))),
        ...orgOwnerCheck(who, snapshot, env),
      },
    });
  }
  if (path === "/api/dashboard") return handleDashboard(env, who.role);
  if (path === "/api/version") return handleVersion(env);
  if (path === "/api/search") return handleSearch(env, url);
  if (path === "/api/search/facets") return handleFacets(env);

  const panel = path.match(/^\/api\/panel\/([a-z][a-z0-9]*)$/i);
  if (panel) {
    if (ADMIN_PANELS.includes(panel[1]) && !admin) return json({ error: "admin only" }, 403);
    return handlePanel(env, panel[1]);
  }

  const person = path.match(/^\/api\/contributor\/(.+)$/);
  if (person) return handleSubject(env, ctx, "contributors", decodeURIComponent(person[1]));

  const repo = path.match(/^\/api\/repo\/(.+)$/);
  if (repo) return handleSubject(env, ctx, "repos", decodeURIComponent(repo[1]));

  return json({ error: "not found" }, 404);
}

export async function handleApp(request, env, ctx, opts) {
  const url = new URL(request.url);
  const who = await authenticate(request, env, ctx, url, opts);
  if (!who.ok) {
    console.log(JSON.stringify({ at: "app", path: url.pathname, status: who.status, reason: who.reason }));
    return who.status === 401
      ? refuse(url, env, 401, "login required", "Sign in to open the admin dashboard.")
      : refuse(url, env, 403, "forbidden", "Your sign-in couldn't be accepted. Reload to try again.");
  }
  if (who.unknown) return refuse(url, env, 503, "role unavailable", "Your teams couldn't be checked just now. Reload to try again.");
  if (!isAdmin(who.role)) return refuse(url, env, 403, "admin only", "This site is for the GTNewHorizons admin team.");
  if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
  const previewing = previewTier(request);
  if (previewing) return answerPreview(request, env, ctx, url, who, previewing);
  return route(request, env, ctx, url, who);
}

export default {
  fetch: (request, env, ctx) => handleApp(request, env, ctx),
};
