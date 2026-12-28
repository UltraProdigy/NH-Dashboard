// Snapshots are private to the monitor. Persist only allowlisted metadata.
// Webhook URLs (which often contain credentials) never leave this function.
async function fingerprint(value) {
  const bytes = new TextEncoder().encode(value ?? "");
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("");
}

export async function hookMetadata(hooks) {
  return Promise.all(hooks.map(async h => ({
    id: h.id, active: h.active, events: [...h.events].sort(), destination: await fingerprint(h.config?.url),
    ssl: h.config?.insecure_ssl, format: h.config?.content_type, updated: h.updated_at,
  })));
}

export function appMetadata(apps) {
  return apps.map(a => ({
    id: a.id, name: a.app_slug, permissions: Object.fromEntries(Object.entries(a.permissions ?? {}).sort()),
    events: [...(a.events ?? [])].sort(), repositories: a.repository_selection, suspended: Boolean(a.suspended_at),
  }));
}

export function resourceMetadata(rows) {
  return rows.map(r => ({ id: r.name, updated: r.updated_at, visibility: r.visibility }));
}

const labels = {
  actions_secret: "Actions secret", actions_variable: "Actions variable",
  hook_change: "Webhook", app_change: "GitHub App", protection_lost: "Branch protection",
};
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const show = value => value == null ? "(none)" : typeof value === "string" ? value : JSON.stringify(value);

export function changes(event, previous, next, context) {
  if (previous == null) return [];
  const old = new Map(previous.map(r => [r.id, r]));
  const current = new Map(next.map(r => [r.id, r]));
  const alerts = [];
  for (const id of new Set([...old.keys(), ...current.keys()])) {
    const a = old.get(id);
    const b = current.get(id);
    if (same(a, b)) continue;
    if (event === "protection_lost" && b) continue;
    const action = !a ? "added" : !b ? "removed" : "changed";
    const name = (b ?? a).name ?? id;
    const lines = [context.scope, String(name)];
    if (a && b) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
        if (same(a[key], b[key])) continue;
        if (key === "destination" || key === "updated") lines.push(key + " changed");
        else lines.push(key + " — " + show(a[key]) + " → " + show(b[key]));
      }
    }
    alerts.push({ ...context, event, action, lines, danger: event === "protection_lost",
      headline: event === "protection_lost" ? "Branch no longer protected or deleted" : labels[event] + " " + action });
  }
  return alerts;
}

export function policyChanges(previous, next, context) {
  if (!previous) return [];
  const lines = [...new Set([...Object.keys(previous), ...Object.keys(next)])].filter(k => !same(previous[k], next[k]))
    .map(k => k.replaceAll("_", " ") + " — " + show(previous[k]) + " → " + show(next[k]));
  return lines.length ? [{ ...context, event: "org_policy", headline: context.scope + " changed", lines }] : [];
}

export function inviteChanges(previous, next, now) {
  if (!previous) return [];
  const pending = new Set(next.pending.map(i => i.id));
  const failed = new Map(next.failed.map(i => [i.id, i]));
  const members = new Set(next.members);
  const alerts = [];
  for (const i of previous.pending) {
    if (pending.has(i.id) || (i.login && members.has(i.login))) continue;
    const failure = failed.get(i.id);
    const expired = /expir/i.test(failure?.reason ?? "");
    const cancelled = /cancel|revok/i.test(failure?.reason ?? "");
    const action = expired ? "expired" : cancelled ? "cancelled" : failure ? "failed" : "ended";
    const lines = [i.login || "Email invitation", "Invitation #" + i.id];
    if (action === "ended") lines.push(now - Date.parse(i.created) >= 7 * 86400000
      ? "Possibly expired. GitHub did not confirm the reason." : "No longer pending. Cancellation or acceptance unconfirmed.");
    alerts.push({ event: "invitation", action, headline: "Organization invitation " + action, lines });
  }
  return alerts;
}

const policies = [
  ["Actions policy", ""], ["Workflow permissions", "/workflow"],
  ["Fork approval policy", "/fork-pr-contributor-approval"],
  ["Private fork workflows", "/fork-pr-workflows-private-repos"], ["Artifact retention", "/artifact-and-log-retention"],
  ["Self-hosted runners", "/self-hosted-runners"],
];

export async function scanOrg(m) {
  const root = "/orgs/" + m.org;
  const url = "https://github.com/organizations/" + m.org + "/settings";
  await m.check("organization", async () => {
    const org = await m.get(root);
    const policy = Object.fromEntries(Object.entries(org).filter(([k]) =>
      /^(members_|two_factor_requirement_enabled|default_branch|web_commit_signoff_required|deploy_keys_enabled|readers_can_|.*_enabled_for_new_repositories)/.test(k)));
    if (!Object.keys(policy).some(k => k.startsWith("members_"))) throw new Error("Incomplete organization settings");
    await m.compare("org", policy, policyChanges, { scope: "Organization policy", url });
  });
  for (const [scope, suffix] of policies) {
    await m.check(scope, async () => {
      const path = root + "/actions/permissions";
      const policy = await m.get(path + suffix);
      if (!suffix && policy.allowed_actions === "selected") {
        const selected = await m.get(path + "/selected-actions");
        Object.assign(policy, selected);
        policy.patterns_allowed?.sort();
      }
      if (!suffix && policy.enabled_repositories === "selected") {
        policy.selected = (await m.list(path + "/repositories", "repositories")).map(r => r.name).sort();
      }
      await m.compare(scope, policy, policyChanges, { scope, url: url + "/actions" });
    });
  }
  await m.check("app installations", async () => {
    const apps = appMetadata(await m.list(root + "/installations", "installations"));
    await m.resources("app_change", apps, { scope: "Organization", url: url + "/installations" });
  });
  await m.check("organization invitations", async () => {
    const pending = (await m.list(root + "/invitations")).map(i => ({ id: i.id, login: i.login, created: i.created_at }));
    const failed = (await m.list(root + "/failed_invitations")).map(i => ({ id: i.id, reason: i.failed_reason }));
    const members = (await m.list(root + "/members")).map(u => u.login);
    await m.compare("invitations", { pending, failed, members }, (a, b) => inviteChanges(a, b, Date.now()));
  });
  await scanScope(m, root, { scope: "Organization", url });
}

async function scanScope(m, root, context, environment = false) {
  if (!environment) await m.check(context.scope + " webhooks", async () => {
    const hooks = await hookMetadata(await m.list(root + "/hooks"));
    await m.resources("hook_change", hooks, { ...context, url: context.url + "/hooks" });
  });
  for (const kind of ["secrets", "variables"]) {
    await m.check(context.scope + " " + kind, async () => {
      const path = root + (environment ? "/" : "/actions/") + kind;
      const items = resourceMetadata(await m.list(path, kind));
      for (const item of items) {
        if (item.visibility === "selected") {
          const repos = await m.list(path + "/" + encodeURIComponent(item.id) + "/repositories", "repositories");
          item.repositories = repos.map(r => r.name).sort();
        }
      }
      await m.resources("actions_" + kind.slice(0, -1), items, context);
    });
  }
}

export async function checkBranches(m, repo) {
  const root = "/repos/" + m.org + "/" + repo.name;
  const context = { scope: "Repository", repo: repo.name, private: repo.private,
    url: "https://github.com/" + m.org + "/" + repo.name + "/settings/branches" };
  const branches = await m.list(root + "/branches?protected=true");
  await m.resources("protection_lost", branches.map(b => ({ id: b.name })), context);
}

export async function scanRepo(m, repo) {
  const root = "/repos/" + m.org + "/" + repo.name;
  const url = "https://github.com/" + m.org + "/" + repo.name + "/settings";
  const context = { scope: "Repository", repo: repo.name, private: repo.private, url };
  await m.check("protected branches", () => checkBranches(m, repo));
  await scanScope(m, root, context);
  await m.check("environments", async () => {
    const envs = await m.list(root + "/environments", "environments");
    for (const e of envs) {
      await scanScope(m, root + "/environments/" + encodeURIComponent(e.name),
        { ...context, scope: "Environment " + e.name }, true);
    }
  });
}
