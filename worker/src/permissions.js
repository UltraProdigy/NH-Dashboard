import { sendChanges } from "./admin-signals.js";
/**
 * The permissions snapshot, in its own Durable Object for the reason the event
 * log has one: nothing here may stamp a D1 table or spend the rows-read budget.
 *
 * Stored one row per org, team and repo, so a tick only rewrites what moved.
 */

import { matchesAny } from "../../src/shared/repo-rules.js";
import { KEEP_PER_BOX } from "../../web/js/log-boxes.js";
import { directTeamRepos, levelOf, rank } from "../../web/js/permissions-calc.js";
import { deliveryKey, describe, isRemoval, keyOf, NOTIFY_LABEL, PRIVACY_LABEL } from "../../web/js/permission-changes.js";
import { excludeRules, LOG_NAME, summarise } from "./event-log.js";
import { appReady, installationToken } from "./github.js";
import { fetchPermissions, fetchRepoInvites, notifications } from "./permissions-read.js";

export const PERMISSIONS_NAME = "permissions";

const TICKS_PER_DAY = 144;

const teamKey = (id) => `team:${id}`;
const repoKey = (id) => `repo:${id}`;

export const permissionsStub = (env) => env.PERMISSIONS.get(env.PERMISSIONS.idFromName(PERMISSIONS_NAME));

const VIA = "10-min check";

export const KEEP_HISTORY = 5000;

// What a team line did to a member, if anything: added, removed, role, or team for the rest.
export function historyKind(entry) {
  if (entry.member) return entry.member;
  const a = entry.action;
  if (a === "team_member_added" || (entry.event === "membership" && a === "added")) return "added";
  if (a === "team_member_removed" || (entry.event === "membership" && a === "removed")) return "removed";
  if (a === "team_role") return "role";
  return "team";
}

const lineMaker = ({ at, org }) => {
  let n = 0;
  return (fields) => ({
    id: `perm-${at}-${n++}`,
    at,
    box: "org",
    event: "permissions",
    action: fields.action,
    repo: fields.repo ?? null,
    team: fields.team ?? null,
    teamId: fields.teamId ?? null,
    login: fields.login ?? null,
    actor: null,
    via: VIA,
    text: fields.text,
    url: fields.url ?? `https://github.com/orgs/${org}/people`,
    tone: fields.tone ?? null,
  });
};

const known = (a, b) => a != null && b != null;

export function diffPermissions(before, after, { at, org }) {
  const line = lineMaker({ at, org });
  const out = [];
  const teamUrl = (t) => `https://github.com/orgs/${org}/teams/${encodeURIComponent(t.slug)}`;
  const repoUrl = (r) => `https://github.com/${org}/${encodeURIComponent(r.name)}/settings/access`;
  const repoName = (id) => after.repos?.[id]?.name ?? before.repos?.[id]?.name ?? `repo ${id}`;

  if (before.org && after.org) {
    if (before.org.base !== after.org.base && known(before.org.base, after.org.base)) {
      out.push(line({ action: "base_permission", tone: "warn", url: `https://github.com/orgs/${org}/settings/member_privileges`,
        text: `changed the base permission: ${before.org.base} → ${after.org.base}` }));
    }
    const was = before.org.members ?? {};
    const now = after.org.members ?? {};
    for (const [login, role] of Object.entries(now)) {
      if (!(login in was)) out.push(line({ action: "member_added", login, text: `${login} joined the org${role === "owner" ? " as an owner" : ""}` }));
      else if (known(was[login], role) && was[login] !== role) {
        out.push(line({ action: role === "owner" ? "owner_added" : "owner_removed", login, tone: "warn",
          text: role === "owner" ? `made ${login} an owner` : `made ${login} a member instead of an owner` }));
      }
    }
    for (const login of Object.keys(was)) {
      if (!(login in now)) out.push(line({ action: "member_removed", login, tone: "warn", text: `${login} left the org` }));
    }
    if (before.org.roles && after.org.roles) {
      const url = `https://github.com/organizations/${org}/settings/org_role_assignments`;
      const teamName = (id) => after.teams?.[id]?.name ?? before.teams?.[id]?.name ?? `team ${id}`;
      const ids = new Set([...Object.keys(before.org.roles), ...Object.keys(after.org.roles)]);
      for (const id of ids) {
        const old = before.org.roles[id] ?? { teams: [], users: {} };
        const cur = after.org.roles[id] ?? { teams: [], users: {} };
        const label = cur.label ?? old.label ?? `role ${id}`;
        const strong = ["admin", "maintain"].includes(cur.level ?? old.level) ? "warn" : null;
        const oldTeams = new Set((old.teams ?? []).map(String));
        const curTeams = new Set((cur.teams ?? []).map(String));
        for (const t of curTeams) if (!oldTeams.has(t)) out.push(line({ teamId: Number(t), action: "org_role_added", team: after.teams?.[t]?.slug ?? null, url, tone: strong, text: `gave team ${teamName(t)} the ${label} org role` }));
        for (const t of oldTeams) if (!curTeams.has(t)) out.push(line({ teamId: Number(t), action: "org_role_removed", team: before.teams?.[t]?.slug ?? null, url, text: `took the ${label} org role from team ${teamName(t)}` }));
        const direct = (r) => new Set(Object.entries(r.users ?? {}).filter(([, u]) => u.direct).map(([l]) => l));
        const oldUsers = direct(old);
        const curUsers = direct(cur);
        for (const l of curUsers) if (!oldUsers.has(l)) out.push(line({ action: "org_role_added", login: l, url, tone: strong, text: `gave ${l} the ${label} org role` }));
        for (const l of oldUsers) if (!curUsers.has(l)) out.push(line({ action: "org_role_removed", login: l, url, text: `took the ${label} org role from ${l}` }));
      }
    }
  }

  const directBefore = directTeamRepos(before.teams);
  const directAfter = directTeamRepos(after.teams);
  for (const [id, team] of Object.entries(after.teams ?? {})) {
    const old = before.teams?.[id];
    const url = teamUrl(team);
    const t = team.slug;
    if (!old) {
      out.push(line({ teamId: team.id, action: "team_created", team: t, url, text: `created team ${team.name}` }));
      continue;
    }
    if (old.name !== team.name) out.push(line({ teamId: team.id, action: "team_renamed", team: t, url, text: `renamed team ${old.name} to ${team.name}` }));
    if ((old.parent ?? null) !== (team.parent ?? null)) {
      const parent = team.parent != null ? after.teams[team.parent] : null;
      out.push(line({ teamId: team.id, action: "team_parent", team: t, url,
        text: parent ? `moved team ${team.name} under ${parent.name}` : `moved team ${team.name} to the top level` }));
    }
    if (known(old.description, team.description) && old.description !== team.description) {
      out.push(line({ teamId: team.id, action: "team_description", team: t, url, text: team.description ? `changed the description of team ${team.name}` : `cleared the description of team ${team.name}` }));
    }
    if (known(old.privacy, team.privacy) && old.privacy !== team.privacy) {
      out.push(line({ teamId: team.id, action: "team_privacy", team: t, url, text: `made team ${team.name} ${PRIVACY_LABEL[team.privacy] ?? team.privacy}` }));
    }
    if (known(old.notifications, team.notifications) && old.notifications !== team.notifications) {
      out.push(line({ teamId: team.id, action: "team_notifications", team: t, url, text: `turned ${NOTIFY_LABEL[team.notifications] ?? team.notifications} notifications for team ${team.name}` }));
    }
    const was = old.members ?? {};
    const now = team.members ?? {};
    for (const [login, role] of Object.entries(now)) {
      if (!(login in was)) out.push(line({ teamId: team.id, action: "team_member_added", team: t, login, url, text: `added ${login} to team ${team.name}` }));
      else if (known(was[login], role) && was[login] !== role) {
        out.push(line({ teamId: team.id, action: "team_role", team: t, login, url,
          text: role === "maintainer" ? `made ${login} a maintainer of team ${team.name}` : `made ${login} a member of team ${team.name} instead of a maintainer` }));
      }
    }
    for (const login of Object.keys(was)) {
      if (!(login in now)) out.push(line({ teamId: team.id, action: "team_member_removed", team: t, login, url, tone: "warn", text: `removed ${login} from team ${team.name}` }));
    }
    const gave = directBefore[id] ?? {};
    const has = directAfter[id] ?? {};
    for (const [repo, level] of Object.entries(has)) {
      if (!(repo in gave)) out.push(line({ teamId: team.id, action: "team_repo_added", team: t, repo: repoName(repo), url, text: `gave team ${team.name} ${level ?? "access"}` }));
      else if (known(gave[repo], level) && gave[repo] !== level) {
        out.push(line({ teamId: team.id, action: "team_repo_changed", team: t, repo: repoName(repo), url, tone: rank(level) > rank(gave[repo]) ? "warn" : null,
          text: `changed team ${team.name}: ${gave[repo]} → ${level}` }));
      }
    }
    for (const repo of Object.keys(gave)) {
      if (!(repo in has)) out.push(line({ teamId: team.id, action: "team_repo_removed", team: t, repo: repoName(repo), url, tone: "warn", text: `removed team ${team.name}` }));
    }
  }
  for (const [id, team] of Object.entries(before.teams ?? {})) {
    if (!after.teams?.[id]) out.push(line({ teamId: team.id, action: "team_deleted", team: team.slug, url: `https://github.com/orgs/${org}/teams`, tone: "warn", text: `deleted team ${team.name}` }));
  }

  for (const [id, repo] of Object.entries(after.repos ?? {})) {
    const old = before.repos?.[id];
    if (!old) continue;
    const url = repoUrl(repo);
    if (old.visibility !== repo.visibility && known(old.visibility, repo.visibility)) {
      out.push(line({ action: "visibility", repo: repo.name, url, tone: repo.visibility === "public" ? "warn" : null, text: `made the repository ${repo.visibility}` }));
    }
    if (old.archived !== repo.archived) {
      out.push(line({ action: repo.archived ? "archived" : "unarchived", repo: repo.name, url, tone: "muted", text: repo.archived ? "archived the repository" : "unarchived the repository" }));
    }
    const was = old.collaborators ?? {};
    const now = repo.collaborators ?? {};
    for (const [login, level] of Object.entries(now)) {
      if (!(login in was)) out.push(line({ action: "collaborator_added", repo: repo.name, login, url, tone: "warn", text: `added collaborator ${login}${level ? ` (${level})` : ""}` }));
      else if (known(was[login], level) && was[login] !== level) {
        out.push(line({ action: "collaborator_changed", repo: repo.name, login, url, tone: rank(level) > rank(was[login]) ? "warn" : null,
          text: `changed collaborator ${login}: ${was[login]} → ${level}` }));
      }
    }
    for (const login of Object.keys(was)) {
      if (!(login in now)) out.push(line({ action: "collaborator_removed", repo: repo.name, login, url, tone: "warn", text: `removed collaborator ${login}` }));
    }
  }
  return out;
}

const PATCHED_LINES = {
  member: null,
  membership: null,
  team: null,
  team_add: null,
  organization: new Set(["member_added", "member_removed", "member_invited"]),
  repository: new Set(["publicized", "privatized", "archived", "unarchived"]),
};

export const PERMISSION_EVENTS = new Set(Object.keys(PATCHED_LINES));

export const logsPermissionLine = (event, action) =>
  PERMISSION_EVENTS.has(event) && (PATCHED_LINES[event] === null || PATCHED_LINES[event].has(action));

function trimRepo(r) {
  if (!r) return null;
  return { id: r.id, name: r.name, html_url: r.html_url, private: r.private, visibility: r.visibility, archived: r.archived, permissions: r.permissions, owner: r.owner ? { login: r.owner.login } : null };
}

function trimTeam(t) {
  if (!t) return null;
  return { id: t.id, slug: t.slug, name: t.name, privacy: t.privacy, html_url: t.html_url, parent: t.parent ? { id: t.parent.id } : null,
    ...("description" in t ? { description: t.description ?? "" } : {}),
    ...("notification_setting" in t ? { notification_setting: t.notification_setting } : {}) };
}

const who = (u) => (u ? { login: u.login } : null);

export function trimPayload(p) {
  return {
    action: p.action ?? null,
    changes: p.changes ?? null,
    repository: trimRepo(p.repository),
    team: trimTeam(p.team),
    member: who(p.member),
    sender: who(p.sender),
    organization: p.organization ? { login: p.organization.login } : null,
    membership: p.membership ? { role: p.membership.role, user: p.membership.user ? { login: p.membership.user.login, id: p.membership.user.id ?? null } : null } : null,
    invitation: p.invitation ? { login: p.invitation.login ?? null, email: p.invitation.email ?? null, role: p.invitation.role ?? null,
      created_at: p.invitation.created_at ?? null, inviter: who(p.invitation.inviter) } : null,
  };
}

const collaboratorLevel = (changes) =>
  levelOf(changes?.permission?.to) ?? levelOf(changes?.role_name?.to) ?? null;

export function applyDelivery(snap, event, p) {
  const touched = new Set();
  const org = snap.org;
  const team = p.team?.id != null ? snap.teams[p.team.id] : null;
  const repo = p.repository?.id != null ? snap.repos[p.repository.id] : null;
  const touchTeam = (t) => touched.add(`team:${t.id}`);
  const touchRepo = (r) => touched.add(`repo:${r.id}`);

  if (event === "organization" && org) {
    const login = p.membership?.user?.login ?? null;
    if (p.action === "member_added" && login) {
      org.members[login] = p.membership.role === "admin" ? "owner" : "member";
      const id = p.membership.user?.id;
      if (Number.isInteger(id)) org.ids = { ...org.ids, [login]: id };
      org.invites = (org.invites ?? []).filter((i) => i.login !== login);
      touched.add("org");
    } else if (p.action === "member_removed" && login) {
      delete org.members[login];
      if (org.ids) delete org.ids[login];
      touched.add("org");
      for (const t of Object.values(snap.teams)) if (login in t.members) { delete t.members[login]; touchTeam(t); }
    } else if (p.action === "member_invited" && p.invitation) {
      const i = p.invitation;
      const same = (x) => (i.login && x.login === i.login) || (i.email && x.email === i.email);
      if (!(org.invites ?? []).some(same)) {
        org.invites = [...(org.invites ?? []), { login: i.login, email: i.email, role: i.role, at: i.created_at, by: i.inviter?.login ?? null }];
        touched.add("org");
      }
    }
  } else if (event === "membership" && team && p.member?.login) {
    const login = p.member.login;
    if (p.action === "added" && !(login in team.members)) { team.members[login] = null; touchTeam(team); }
    if (p.action === "removed" && login in team.members) { delete team.members[login]; touchTeam(team); }
  } else if (event === "team" || event === "team_add") {
    const a = event === "team_add" ? "added_to_repository" : p.action;
    if (a === "created" && p.team && !team) {
      snap.teams[p.team.id] = { id: p.team.id, slug: p.team.slug, name: p.team.name, privacy: p.team.privacy ?? null,
        description: p.team.description ?? "", notifications: notifications(p.team.notification_setting),
        parent: p.team.parent?.id ?? null, members: {}, repos: {} };
      touched.add(`team:${p.team.id}`);
    } else if (a === "deleted" && team) {
      delete snap.teams[team.id];
      touchTeam(team);
    } else if (team) {
      if (a === "edited") {
        Object.assign(team, { slug: p.team.slug ?? team.slug, name: p.team.name ?? team.name, privacy: p.team.privacy ?? team.privacy, parent: p.team.parent?.id ?? null });
        if ("description" in p.team) team.description = p.team.description ?? "";
        if (p.team.notification_setting) team.notifications = notifications(p.team.notification_setting) ?? team.notifications;
        touchTeam(team);
      }
      const repoId = p.repository?.id;
      if (repoId != null && (a === "added_to_repository" || (a === "edited" && p.changes?.repository))) {
        team.repos[repoId] = levelOf(p.repository.permissions) ?? null;
        touchTeam(team);
      } else if (repoId != null && a === "removed_from_repository") {
        delete team.repos[repoId];
        touchTeam(team);
      }
    }
  } else if (event === "member" && repo && p.member?.login) {
    const login = p.member.login;
    if (p.action === "added" || p.action === "edited") repo.collaborators[login] = collaboratorLevel(p.changes);
    else if (p.action === "removed") delete repo.collaborators[login];
    touchRepo(repo);
  } else if (event === "repository" && p.repository) {
    const r = p.repository;
    if (p.action === "created" && !repo) {
      snap.repos[r.id] = { id: r.id, name: r.name, visibility: r.visibility ?? (r.private ? "private" : "public"), archived: Boolean(r.archived), collaborators: {} };
      touched.add(`repo:${r.id}`);
    } else if (repo) {
      if (p.action === "deleted" || (p.action === "transferred" && r.owner?.login && r.owner.login !== org?.login)) delete snap.repos[repo.id];
      else if (p.action === "publicized") repo.visibility = "public";
      else if (p.action === "privatized") repo.visibility = r.visibility && r.visibility !== "public" ? r.visibility : "private";
      else if (p.action === "archived") repo.archived = true;
      else if (p.action === "unarchived") repo.archived = false;
      else if (p.action === "renamed") repo.name = r.name;
      else return touched;
      touchRepo(repo);
    }
  }
  return touched;
}

const findLogin = (obj, login) => Object.keys(obj ?? {}).find((k) => k.toLowerCase() === String(login).toLowerCase()) ?? login;

export function applyChange(snap, c, result = {}) {
  const touched = new Set();
  const team = c.team ? snap.teams[c.team.id] : null;
  const repo = c.repo ? snap.repos[c.repo.id] : null;
  const touchTeam = (t) => touched.add(teamKey(t.id));
  const touchRepo = (r) => touched.add(repoKey(r.id));
  switch (c.kind) {
    case "team_member":
      if (!team || result.invited) break;
      if (c.to == null) delete team.members[findLogin(team.members, c.login)];
      else team.members[findLogin(team.members, c.login)] = c.to;
      touchTeam(team);
      break;
    case "team_repo":
      if (!team) break;
      if (c.to == null) delete team.repos[c.repo.id];
      else team.repos[c.repo.id] = c.to;
      touchTeam(team);
      break;
    case "collaborator":
      if (!repo || result.invited) break;
      if (c.to == null) delete repo.collaborators[findLogin(repo.collaborators, c.login)];
      else repo.collaborators[findLogin(repo.collaborators, c.login)] = c.to;
      touchRepo(repo);
      break;
    case "visibility":
    case "archived":
      if (!repo) break;
      repo[c.kind] = c.to;
      touchRepo(repo);
      break;
    case "team_create":
      if (result.team?.id == null) break;
      snap.teams[result.team.id] = { id: result.team.id, slug: result.team.slug, name: result.team.name, privacy: "closed",
        parent: result.team.parent ?? null, members: {}, repos: {} };
      touched.add(teamKey(result.team.id));
      break;
    case "team_rename":
      if (!team) break;
      team.name = c.to;
      if (result.slug) team.slug = result.slug;
      touchTeam(team);
      break;
    case "team_parent":
      if (!team) break;
      team.parent = c.to;
      touchTeam(team);
      break;
    case "team_description":
    case "team_privacy":
    case "team_notifications":
      if (!team) break;
      team[c.kind.slice(5)] = c.to;
      touchTeam(team);
      break;
    case "team_delete": {
      if (!team) break;
      const gone = new Set([String(team.id)]);
      for (let grew = true; grew;) {
        grew = false;
        for (const t of Object.values(snap.teams)) {
          if (t.parent != null && gone.has(String(t.parent)) && !gone.has(String(t.id))) { gone.add(String(t.id)); grew = true; }
        }
      }
      for (const id of gone) { delete snap.teams[id]; touched.add(teamKey(id)); }
      break;
    }
    case "owner":
      if (!snap.org?.members) break;
      snap.org.members[findLogin(snap.org.members, c.login)] = c.to;
      touched.add("org");
      break;
  }
  return touched;
}

// GitHub sends no webhook for these, so the dashboard's own line is the only one GitHub Logs gets.
export const noWebhook = (c) => c.kind === "owner" || (c.kind === "team_member" && c.from != null && c.from !== "unknown" && c.to != null);

export function appliedLine(c, { by, at, org, result = {}, teamName }) {
  let text = describe(c, { teamName, past: true });
  if (result.invited && c.kind === "team_member") text = `invited ${c.login} to the org to join team ${c.team.name} as ${c.to}`;
  if (result.invited && c.kind === "collaborator") text = `invited ${c.login} to ${c.repo.name} as ${c.to}`;
  const slug = c.team?.slug ?? result.team?.slug ?? null;
  const member = c.kind !== "team_member" ? null
    : c.to == null ? "removed" : c.from == null && !result.invited ? "added" : c.from == null ? "invited" : "role";
  const url = c.kind === "owner" ? `https://github.com/orgs/${org}/people`
    : c.repo ? `https://github.com/${org}/${encodeURIComponent(c.repo.name)}/settings/access`
      : slug ? `https://github.com/orgs/${org}/teams/${encodeURIComponent(slug)}` : `https://github.com/orgs/${org}/teams`;
  return {
    id: `dash-${at}-${keyOf(c)}`,
    at,
    box: "org",
    event: "permissions",
    action: c.kind,
    repo: c.repo?.name ?? null,
    team: slug,
    teamId: c.team?.id ?? result.team?.id ?? null,
    ...(member ? { member } : {}),
    login: c.login ?? null,
    actor: by,
    via: "dashboard",
    text,
    url,
    tone: isRemoval(c) || c.to === "admin" || ["team_delete", "owner", "visibility"].includes(c.kind) ? "warn" : null,
  };
}

export function snapshotRows(snapshot) {
  const rows = new Map([["org", snapshot.org]]);
  for (const team of Object.values(snapshot.teams ?? {})) rows.set(teamKey(team.id), team);
  for (const repo of Object.values(snapshot.repos ?? {})) rows.set(repoKey(repo.id), repo);
  return rows;
}

export function rowsSnapshot(rows) {
  const out = { org: null, teams: {}, repos: {} };
  for (const [key, value] of rows) {
    if (key === "org") out.org = value;
    else if (key.startsWith("team:")) out.teams[value.id] = value;
    else if (key.startsWith("repo:")) out.repos[value.id] = value;
  }
  return out;
}

export function completeSnapshot(snapshot) {
  if (!snapshot?.org || typeof snapshot.org.members !== "object") return "no org";
  if (!Object.keys(snapshot.org.members).length) return "no members";
  if (!Object.keys(snapshot.repos ?? {}).length) return "no repos";
  if (typeof snapshot.teams !== "object") return "no teams";
  return null;
}

export async function checkPermissions(env, { token, query, request, now = new Date() } = {}) {
  if (!env?.PERMISSIONS) return { skipped: "PERMISSIONS not bound" };
  if (!token && !appReady(env)) return { skipped: "GH_APP_ID or GH_APP_PRIVATE_KEY not set" };
  const org = env.GITHUB_ORG ?? "GTNewHorizons";
  const t = token ?? (await installationToken(env));
  const startedAt = now.toISOString();
  const snapshot = await fetchPermissions(t, org, { ...(query && { query }), ...(request && { request }) });
  const stub = permissionsStub(env);
  const res = await stub.fetch("https://permissions/snapshot", {
    method: "POST",
    body: JSON.stringify({ at: startedAt, startedAt, snapshot }),
  });
  if (!res.ok) throw new Error(`permissions ${res.status} ${await res.text().catch(() => "")}`);
  const stored = await res.json();
  const { results, failed } = await fetchRepoInvites(t, org, stored.invitesDue ?? [], request ? { request } : {});
  if (Object.keys(results).length) {
    const saved = await stub.fetch("https://permissions/invites", {
      method: "POST",
      body: JSON.stringify({ at: startedAt, results }),
    });
    if (!saved.ok) throw new Error(`permissions invites ${saved.status}`);
  }
  const rules = excludeRules(env);
  const shown = (stored.entries ?? []).filter((e) => !(e.repo && rules.length && matchesAny(rules, e.repo)));
  if (shown.length && env.EVENT_LOG) {
    const log = await env.EVENT_LOG.get(env.EVENT_LOG.idFromName(LOG_NAME)).fetch("https://event-log/record", {
      method: "POST",
      body: JSON.stringify(shown),
    });
    if (!log.ok) throw new Error(`event log ${log.status}`);
  }
  await sendChanges(env, stored.entries ?? []);
  const { invitesDue, entries, ...rest } = stored;
  return { ...rest, logged: entries?.length ?? 0, invitesChecked: Object.keys(results).length, invitesFailed: failed };
}

export async function recordPermissionDelivery(env, event, payload, delivery, at = new Date().toISOString()) {
  if (!env?.PERMISSIONS || !PERMISSION_EVENTS.has(event) || !payload) return null;
  const res = await permissionsStub(env).fetch("https://permissions/delivery", {
    method: "POST",
    body: JSON.stringify({ event, payload: trimPayload(payload), delivery, at }),
  });
  if (!res.ok) throw new Error(`permissions ${res.status}`);
  return res.json();
}

export class Permissions {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS entities (key TEXT PRIMARY KEY, json TEXT NOT NULL, patched_at TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS repo_invites (repo INTEGER PRIMARY KEY, json TEXT NOT NULL, checked_at TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, entry TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS expected (key TEXT PRIMARY KEY, by TEXT NOT NULL, until TEXT NOT NULL)");
    this.sql.exec(`CREATE TABLE IF NOT EXISTS team_history (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
      at TEXT NOT NULL, team INTEGER NOT NULL, login TEXT, kind TEXT NOT NULL, entry TEXT NOT NULL)`);
    this.sql.exec("CREATE INDEX IF NOT EXISTS idx_team_history_member ON team_history (kind, team, login)");
    if (this.meta("history_since") == null) this.seedHistory();
  }

  // Starts the history from whatever team lines `changes` still holds, so it doesn't begin empty.
  seedHistory(now = new Date().toISOString()) {
    const bySlug = new Map(Object.values(this.snapshot().teams).map((t) => [t.slug, t.id]));
    const old = this.sql.exec("SELECT entry FROM changes ORDER BY seq").toArray().map((row) => JSON.parse(row.entry));
    for (const entry of old) {
      const teamId = entry.teamId ?? bySlug.get(entry.team);
      if (teamId != null) this.recordHistory({ ...entry, teamId });
    }
    this.setMeta("history_since", old[0]?.at ?? now);
  }

  recordHistory(entry) {
    this.sql.exec("INSERT OR IGNORE INTO team_history (id, at, team, login, kind, entry) VALUES (?, ?, ?, ?, ?, ?)",
      String(entry.id), entry.at, Number(entry.teamId), entry.login ?? null, historyKind(entry), JSON.stringify(entry));
    this.sql.exec("DELETE FROM team_history WHERE seq <= (SELECT seq FROM team_history ORDER BY seq DESC LIMIT 1 OFFSET ?)", KEEP_HISTORY);
  }

  teamHistory({ limit = 1000 } = {}) {
    const history = this.sql.exec("SELECT kind, entry FROM team_history ORDER BY seq DESC LIMIT ?", limit).toArray()
      .map((row) => ({ ...JSON.parse(row.entry), kind: row.kind }));
    const since = {};
    for (const row of this.sql.exec("SELECT team, login, MAX(at) AS at FROM team_history WHERE kind = 'added' AND login IS NOT NULL GROUP BY team, lower(login)").toArray()) {
      (since[row.team] ??= {})[row.login.toLowerCase()] = row.at;
    }
    return { historySince: this.meta("history_since"), history, since };
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/snapshot" && request.method === "POST") {
      const body = await request.json();
      const problem = completeSnapshot(body.snapshot);
      if (problem) return Response.json({ error: `incomplete snapshot: ${problem}` }, { status: 400 });
      return Response.json(this.store(body.snapshot, body));
    }
    if (url.pathname === "/invites" && request.method === "POST") {
      const { at, results } = await request.json();
      this.storeInvites(results ?? {}, at);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/delivery" && request.method === "POST") {
      return Response.json(this.delivery(await request.json()));
    }
    if (url.pathname === "/expect" && request.method === "POST") {
      const { keys, by, until } = await request.json();
      for (const key of keys ?? []) {
        this.sql.exec("INSERT INTO expected (key, by, until) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET by = excluded.by, until = excluded.until", key, by, until);
      }
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/applied" && request.method === "POST") {
      return Response.json(await this.applied(await request.json()));
    }
    if (url.pathname === "/snapshot" && request.method === "GET") {
      return Response.json(this.read());
    }
    if (url.pathname === "/entities" && request.method === "GET") {
      return Response.json({ readAt: this.meta("read_at"), ...this.snapshot() });
    }
    if (url.pathname === "/teams" && request.method === "GET") {
      return Response.json(this.teamHistory());
    }
    return new Response("not found", { status: 404 });
  }

  rows() {
    return new Map(
      this.sql.exec("SELECT key, json, patched_at FROM entities").toArray()
        .map((row) => [row.key, { value: JSON.parse(row.json), json: row.json, patchedAt: row.patched_at }]),
    );
  }

  meta(key) {
    return this.sql.exec("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value ?? null;
  }

  setMeta(key, value) {
    this.sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, value);
  }

  store(snapshot, { at, startedAt = at }) {
    const previous = this.rows();
    const baseline = previous.size === 0;
    const patchedSince = (row) => Boolean(row?.patchedAt && row.patchedAt > startedAt);
    const next = new Map();
    for (const [key, value] of snapshotRows(snapshot)) {
      next.set(key, patchedSince(previous.get(key)) ? previous.get(key).value : value);
    }
    for (const [key, row] of previous) if (!next.has(key) && patchedSince(row)) next.set(key, row.value);

    let changed = 0;
    for (const [key, value] of next) {
      const json = JSON.stringify(value);
      if (previous.get(key)?.json === json) continue;
      changed++;
      this.sql.exec(
        "INSERT INTO entities (key, json, patched_at) VALUES (?, ?, NULL) ON CONFLICT (key) DO UPDATE SET json = excluded.json, patched_at = NULL",
        key, json,
      );
    }
    for (const key of previous.keys()) {
      if (next.has(key)) continue;
      changed++;
      this.sql.exec("DELETE FROM entities WHERE key = ?", key);
    }
    this.setMeta("read_at", at);

    const before = rowsSnapshot([...previous].map(([key, row]) => [key, row.value]));
    const entries = baseline ? [] : diffPermissions(before, rowsSnapshot(next), { at, org: snapshot.org.login });
    for (const entry of entries) this.record(entry);
    return {
      baseline,
      changed: baseline ? 0 : changed,
      members: Object.keys(snapshot.org.members).length,
      teams: Object.keys(snapshot.teams).length,
      repos: Object.keys(snapshot.repos).length,
      entries,
      invitesDue: this.invitesDue(snapshot.repos),
    };
  }

  persist(snap, touched, at) {
    const current = snapshotRows({ org: snap.org ?? {}, teams: snap.teams, repos: snap.repos });
    for (const key of touched) {
      if (current.has(key)) {
        this.sql.exec(
          "INSERT INTO entities (key, json, patched_at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET json = excluded.json, patched_at = excluded.patched_at",
          key, JSON.stringify(current.get(key)), at,
        );
      } else {
        this.sql.exec("DELETE FROM entities WHERE key = ?", key);
      }
    }
  }

  attributed(event, payload, at) {
    if (!String(payload.sender?.login ?? "").endsWith("[bot]")) return null;
    const key = deliveryKey(event, payload);
    if (!key) return null;
    this.sql.exec("DELETE FROM expected WHERE until < ?", at);
    return this.sql.exec("SELECT by FROM expected WHERE key = ?", key).toArray()[0]?.by ?? null;
  }

  delivery({ event, payload, delivery, at }) {
    const rows = this.rows();
    const snap = rowsSnapshot([...rows].map(([key, row]) => [key, row.value]));
    const leaving = event === "organization" && payload.action === "member_removed" ? payload.membership?.user?.login : null;
    const leftTeams = leaving ? Object.values(snap.teams).filter((t) => leaving in (t.members ?? {})) : [];
    const touched = rows.size ? applyDelivery(snap, event, payload) : new Set();
    this.persist(snap, touched, at);
    const by = this.attributed(event, payload, at);
    let entry = null;
    if (!by && logsPermissionLine(event, payload.action)) {
      entry = summarise(event, payload, { delivery, at });
      if (entry) {
        entry.login = payload.member?.login ?? payload.membership?.user?.login ?? payload.invitation?.login ?? null;
        entry.team = payload.team?.slug ?? null;
        entry.teamId = payload.team?.id ?? null;
        this.record(entry);
        for (const t of leftTeams) {
          this.recordHistory({ ...entry, id: `${entry.id}:team:${t.id}`, team: t.slug, teamId: t.id, member: "removed",
            text: `removed ${leaving} from team ${t.name} by leaving the org` });
        }
      }
    }
    return { patched: [...touched], logged: Boolean(entry), attributed: by };
  }

  async applied({ change, by, at, result }) {
    const rows = this.rows();
    const snap = rowsSnapshot([...rows].map(([key, row]) => [key, row.value]));
    const teamName = (id) => snap.teams[id]?.name ?? `team ${id}`;
    const org = snap.org?.login ?? this.env?.GITHUB_ORG ?? "GTNewHorizons";
    const line = appliedLine(change, { by, at, org, result, teamName });
    const touched = rows.size ? applyChange(snap, change, result) : new Set();
    this.persist(snap, touched, at);
    this.record(line);
    if (noWebhook(change) && this.env?.DISCORD_RELAY) {
      const action = change.kind === "team_member" ? "team_role" : change.to === "owner" ? "owner_added" : "owner_removed";
      await sendChanges(this.env, [{ ...line, action }]).catch(() => console.error("Access notification failed"));
    }
    if (noWebhook(change) && this.env?.EVENT_LOG) {
      const res = await this.env.EVENT_LOG.get(this.env.EVENT_LOG.idFromName(LOG_NAME)).fetch("https://event-log/record", {
        method: "POST",
        body: JSON.stringify({ ...line, actor: `${by} via dashboard`, via: null }),
      }).catch((err) => ({ ok: false, err }));
      if (!res.ok) console.error(JSON.stringify({ at: "permissions", error: `GitHub Logs line not posted: ${res.err ?? res.status}` }));
    }
    return { patched: [...touched], logged: true };
  }

  record(entry) {
    if (entry.teamId != null) this.recordHistory(entry);
    this.sql.exec("INSERT OR IGNORE INTO changes (id, entry) VALUES (?, ?)", String(entry.id), JSON.stringify(entry));
    this.sql.exec(
      "DELETE FROM changes WHERE seq <= (SELECT seq FROM changes ORDER BY seq DESC LIMIT 1 OFFSET ?)",
      KEEP_PER_BOX,
    );
  }

  changes() {
    return this.sql.exec("SELECT entry FROM changes ORDER BY seq DESC").toArray().map((row) => JSON.parse(row.entry));
  }

  invitesDue(repos) {
    const ids = new Set(Object.keys(repos).map(Number));
    for (const { repo } of this.sql.exec("SELECT repo FROM repo_invites").toArray()) {
      if (!ids.has(repo)) this.sql.exec("DELETE FROM repo_invites WHERE repo = ?", repo);
    }
    const checked = new Map(this.sql.exec("SELECT repo, checked_at FROM repo_invites").toArray().map((r) => [r.repo, r.checked_at]));
    const slice = Math.max(1, Math.ceil(ids.size / TICKS_PER_DAY));
    return Object.values(repos)
      .sort((a, b) => String(checked.get(a.id) ?? "").localeCompare(String(checked.get(b.id) ?? "")) || a.id - b.id)
      .slice(0, slice)
      .map(({ id, name }) => ({ id, name }));
  }

  storeInvites(results, at) {
    for (const [repo, list] of Object.entries(results)) {
      this.sql.exec(
        "INSERT INTO repo_invites (repo, json, checked_at) VALUES (?, ?, ?) ON CONFLICT (repo) DO UPDATE SET json = excluded.json, checked_at = excluded.checked_at",
        Number(repo), JSON.stringify(list), at,
      );
    }
  }

  snapshot() {
    return rowsSnapshot([...this.rows()].map(([key, row]) => [key, row.value]));
  }

  read() {
    const snapshot = this.snapshot();
    const invites = this.sql.exec("SELECT repo, json, checked_at FROM repo_invites").toArray();
    return {
      readAt: this.meta("read_at"),
      ...snapshot,
      repoInvites: Object.fromEntries(invites.map((r) => [r.repo, { checkedAt: r.checked_at, invites: JSON.parse(r.json) }])),
      changes: this.changes(),
    };
  }
}
