const GREEN = 0x2da44e;
const RED = 0xcf222e;
const ORANGE = 0xd29922;
const BLUE = 0x0969da;
const GITHUB_AVATAR = "https://avatars.githubusercontent.com/u/9919?s=200";
const DASHBOARD = "https://admin.dashboard.gtnh.app";

const enc = encodeURIComponent;
const clip = (s, n) => {
  const t = String(s ?? "");
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
const md = (s) => String(s ?? "").replace(/([\\`*_~|>[\]()#])/g, "\\$1");
const words = (s) => String(s ?? "").replace(/_/g, " ");
const safe = (url) => {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : null;
  } catch {
    return null;
  }
};
const link = (text, url) => (safe(url) ? `[${md(text)}](${safe(url)})` : md(text));
const profile = (u) => (u?.login ? link(u.login, u.html_url ?? `https://github.com/${u.login}`) : "someone");
const show = (v) => {
  if (v === null || v === undefined || v === "") return "(none)";
  if (Array.isArray(v)) return v.length ? v.map(String).join(", ") : "(none)";
  if (typeof v === "object") return JSON.stringify(v);
  return String(v);
};
const change = (label, from, to) => `**${md(label)}:** ${md(show(from))} → ${md(show(to))}`;

export function level(p) {
  if (!p || typeof p !== "object") return null;
  if (p.admin) return "admin";
  if (p.maintain) return "maintain";
  if (p.push) return "write";
  if (p.triage) return "triage";
  if (p.pull) return "read";
  return "none";
}

const colorOf = (action) => {
  if (/^(created|added|unblocked|approved|enabled|member_added|unarchived|added_to_repository)$/.test(action ?? "")) return GREEN;
  if (/^(deleted|removed|blocked|denied|disabled|member_removed|removed_from_repository|cancelled)$/.test(action ?? "")) return RED;
  if (/^(edited|renamed|transferred|privatized|publicized|archived|updated)$/.test(action ?? "")) return ORANGE;
  return BLUE;
};

function context(payload, env) {
  const repo = payload?.repository ?? null;
  const org = payload?.organization?.login ?? repo?.owner?.login ?? env?.GITHUB_ORG ?? "GTNewHorizons";
  return {
    org,
    repo,
    full: repo?.full_name ?? (repo?.name ? `${org}/${repo.name}` : null),
    repoUrl: repo?.html_url ?? (repo?.name ? `https://github.com/${org}/${repo.name}` : null),
    dashboard: String(env?.DASHBOARD_URL || DASHBOARD).replace(/\/+$/, ""),
  };
}

const changedKeys = (changes) => Object.keys(changes && typeof changes === "object" ? changes : {});

const CARDS = {
  repository(p, c) {
    const a = p.action;
    const vis = p.repository?.private ? "private" : "public";
    if (a === "deleted") return { title: `Repository deleted: ${c.full}`, url: `https://github.com/orgs/${c.org}/repositories`, lines: [`Was ${vis}.`] };
    if (a === "renamed") {
      return { title: `Repository renamed: ${c.full}`, url: c.repoUrl, lines: [change("name", p.changes?.repository?.name?.from, p.repository?.name)] };
    }
    if (a === "transferred") {
      const from = p.changes?.owner?.from?.organization?.login ?? p.changes?.owner?.from?.user?.login;
      return { title: `Repository transferred: ${c.full}`, url: c.repoUrl, lines: [from ? `From **${md(from)}**.` : null, `Now owned by **${md(p.repository?.owner?.login)}**.`] };
    }
    if (a === "publicized") return { title: `Repository made public: ${c.full}`, url: c.repoUrl, lines: ["Private → **public**."], color: RED };
    if (a === "privatized") return { title: `Repository made private: ${c.full}`, url: c.repoUrl, lines: ["Public → **private**."] };
    if (a === "created") {
      return {
        title: `Repository created: ${c.full}`,
        url: c.repoUrl,
        lines: [`${vis[0].toUpperCase()}${vis.slice(1)}${p.repository?.fork ? " fork" : ""}.`, p.repository?.description ? md(clip(p.repository.description, 300)) : null],
      };
    }
    if (a === "edited") {
      return {
        title: `Repository settings changed: ${c.full}`,
        url: c.repoUrl,
        lines: changedKeys(p.changes).map((k) => change(words(k), p.changes[k]?.from, p.repository?.[k])),
      };
    }
    return { title: `Repository ${words(a)}: ${c.full}`, url: c.repoUrl };
  },

  branch_protection_rule(p, c) {
    const rule = p.rule ?? {};
    const url = p.action === "deleted" || !rule.id ? `${c.repoUrl}/settings/branches` : `${c.repoUrl}/settings/branch_protection_rules/${rule.id}`;
    const lines = p.action === "edited" ? changedKeys(p.changes).map((k) => change(words(k), p.changes[k]?.from, rule[k])) : [];
    return { title: `Branch protection ${words(p.action)}: ${c.full} · ${rule.name ?? "?"}`, url, lines };
  },

  branch_protection_configuration(p, c) {
    return { title: `All branch protections ${words(p.action)}: ${c.full}`, url: `${c.repoUrl}/settings/branches` };
  },

  repository_ruleset(p, c) {
    const rs = p.repository_ruleset ?? {};
    const orgLevel = rs.source_type === "Organization" || !c.repoUrl;
    const base = orgLevel ? `https://github.com/organizations/${c.org}/settings/rules` : `${c.repoUrl}/rules`;
    const url = p.action === "deleted" || !rs.id ? (orgLevel ? base : `${c.repoUrl}/settings/rules`) : `${base}/${rs.id}`;
    const lines = [rs.enforcement ? `Enforcement: **${md(rs.enforcement)}**` : null];
    for (const k of changedKeys(p.changes)) {
      const ch = p.changes[k];
      if (k === "rules" || k === "conditions") {
        const n = (key) => (Array.isArray(ch?.[key]) ? ch[key].length : 0);
        const parts = [n("added") && `${n("added")} added`, n("deleted") && `${n("deleted")} removed`, n("updated") && `${n("updated")} changed`].filter(Boolean);
        lines.push(`**${k}:** ${parts.length ? parts.join(", ") : "changed"}`);
      } else if (ch && "from" in ch) lines.push(change(words(k), ch.from, rs[k]));
      else lines.push(`**${md(words(k))}** changed`);
    }
    return { title: `Ruleset ${words(p.action)}: ${orgLevel ? c.org : c.full} · ${rs.name ?? "?"}`, url, lines };
  },

  push(p, c) {
    const branch = String(p.ref ?? "").replace(/^refs\/heads\//, "");
    const head = String(p.head_commit?.message ?? "").split("\n")[0];
    return {
      title: `Force-pushed to ${c.full}:${branch}`,
      url: p.compare,
      lines: [`\`${String(p.before ?? "").slice(0, 7)}\` → \`${String(p.after ?? "").slice(0, 7)}\``, head ? `Head: ${md(clip(head, 200))}` : null],
      color: RED,
    };
  },

  custom_property_values(p, c) {
    const before = new Map((p.old_property_values ?? []).map((v) => [v.property_name, v.value]));
    const after = new Map((p.new_property_values ?? []).map((v) => [v.property_name, v.value]));
    const lines = [];
    for (const name of new Set([...before.keys(), ...after.keys()])) {
      if (JSON.stringify(before.get(name) ?? null) !== JSON.stringify(after.get(name) ?? null)) lines.push(change(name, before.get(name), after.get(name)));
    }
    lines.push(link(`${p.repository?.name} on GitHub`, c.repoUrl));
    return {
      title: `Custom properties changed: ${c.full}`,
      url: `${c.dashboard}/custom-properties?view=overview&repo=${enc(p.repository?.name ?? "")}`,
      lines,
      color: ORANGE,
    };
  },

  label(p, c) {
    const l = p.label ?? {};
    const url = p.action === "deleted" ? `${c.repoUrl}/labels` : `${c.repoUrl}/labels?q=${enc(l.name ?? "")}`;
    const lines = p.action === "edited"
      ? changedKeys(p.changes).map((k) => change(k, p.changes[k]?.from, l[k]))
      : [l.description ? md(clip(l.description, 200)) : null, l.color ? `Colour \`#${md(l.color)}\`` : null];
    return { title: `Label ${words(p.action)}: ${c.full} · ${l.name ?? "?"}`, url, lines };
  },

  org_block(p, c) {
    const u = p.blocked_user ?? {};
    return {
      title: `${p.action === "blocked" ? "Blocked" : "Unblocked"} ${u.login ?? "a user"} in ${c.org}`,
      url: u.html_url ?? (u.login ? `https://github.com/${u.login}` : null),
      lines: [link("Blocked users", `https://github.com/organizations/${c.org}/settings/blocked_users`)],
    };
  },

  member(p, c) {
    const m = p.member ?? {};
    const from = p.changes?.permission?.from ?? p.changes?.old_permission?.from ?? p.changes?.role_name?.from;
    const to = p.changes?.permission?.to ?? p.changes?.role_name?.to;
    const lines = [];
    if (p.action === "edited") lines.push(change("permission", from, to));
    else if (to) lines.push(`Permission: **${md(to)}**`);
    lines.push(`User: ${profile(m)}`);
    return { title: `Collaborator ${words(p.action)}: ${m.login ?? "?"} on ${c.full}`, url: `${c.repoUrl}/settings/access`, lines };
  },

  organization(p, c) {
    const a = p.action;
    if (a === "member_invited") {
      const inv = p.invitation ?? {};
      const who = inv.login ?? "someone (by email)";
      return {
        title: `Invited ${who} to ${c.org}`,
        url: `https://github.com/orgs/${c.org}/people/pending_invitations`,
        lines: [inv.login ? `User: ${profile({ login: inv.login })}` : null, inv.role ? `Role: **${md(words(inv.role))}**` : null, inv.team_count ? `Teams: ${inv.team_count}` : null],
      };
    }
    const u = p.membership?.user ?? {};
    if (a === "member_added") {
      return {
        title: `${u.login ?? "Someone"} joined ${c.org}`,
        url: `https://github.com/orgs/${c.org}/people?query=${enc(u.login ?? "")}`,
        lines: [`User: ${profile(u)}`, p.membership?.role ? `Role: **${md(p.membership.role)}**` : null],
      };
    }
    if (a === "member_removed") return { title: `${u.login ?? "Someone"} removed from ${c.org}`, url: u.html_url, lines: [`User: ${profile(u)}`] };
    if (a === "renamed") return { title: `Organization renamed to ${c.org}`, url: `https://github.com/${c.org}`, lines: [change("name", p.changes?.login?.from, c.org)] };
    return { title: `Organization ${words(a)}: ${c.org}`, url: `https://github.com/${c.org}` };
  },

  team(p, c) {
    const t = p.team ?? {};
    const teamUrl = t.html_url ?? (t.slug ? `https://github.com/orgs/${c.org}/teams/${t.slug}` : `https://github.com/orgs/${c.org}/teams`);
    const access = `${c.repoUrl}/settings/access`;
    if (p.action === "deleted") return { title: `Team deleted: ${t.name ?? "?"}`, url: `https://github.com/orgs/${c.org}/teams` };
    if (p.action === "created") {
      return { title: `Team created: ${t.name ?? "?"}`, url: teamUrl, lines: [t.parent?.name ? `Parent: ${md(t.parent.name)}` : null, t.privacy ? `Visibility: ${md(t.privacy)}` : null] };
    }
    if (p.action === "added_to_repository") {
      return { title: `Team ${t.name ?? "?"} given access to ${c.full}`, url: access, lines: [`Access: **${md(level(p.repository?.permissions) ?? t.permission ?? "?")}**`, `Team: ${link(t.name, teamUrl)}`] };
    }
    if (p.action === "removed_from_repository") {
      return { title: `Team ${t.name ?? "?"} lost access to ${c.full}`, url: access, lines: [`Team: ${link(t.name, teamUrl)}`] };
    }
    if (p.action === "edited" && p.changes?.repository) {
      return {
        title: `Team access changed: ${t.name ?? "?"} on ${c.full}`,
        url: access,
        lines: [change("access", level(p.changes.repository.permissions?.from), level(p.repository?.permissions)), `Team: ${link(t.name, teamUrl)}`],
        color: ORANGE,
      };
    }
    const lines = changedKeys(p.changes).map((k) => change(words(k), p.changes[k]?.from, k === "parent" ? t.parent?.name : t[k]));
    return { title: `Team ${words(p.action)}: ${t.name ?? "?"}`, url: teamUrl, lines };
  },

  membership(p, c) {
    const t = p.team ?? {};
    const m = p.member ?? {};
    const url = t.deleted || !(t.html_url || t.slug) ? `https://github.com/orgs/${c.org}/teams` : `${t.html_url ?? `https://github.com/orgs/${c.org}/teams/${t.slug}`}/members`;
    return {
      title: `${m.login ?? "Someone"} ${p.action === "added" ? "added to" : "removed from"} team ${t.name ?? "?"}`,
      url,
      lines: [`User: ${profile(m)}`],
    };
  },

  personal_access_token_request(p, c) {
    const r = p.personal_access_token_request ?? {};
    const perms = r.permissions_added ?? r.permissions_result ?? {};
    const lines = [`Requested by ${profile(r.owner)}`];
    if (r.token_name) lines.push(`Token: ${md(r.token_name)}`);
    if (r.repository_selection) lines.push(`Repos: ${md(words(r.repository_selection))}${r.repository_count ? ` (${r.repository_count})` : ""}`);
    for (const scope of ["organization", "repository", "other"]) {
      const set = perms[scope];
      if (set && typeof set === "object" && Object.keys(set).length) {
        lines.push(`**${scope}:** ${md(Object.entries(set).map(([k, v]) => `${words(k)} ${v}`).join(", "))}`);
      }
    }
    return { title: `PAT request ${words(p.action)}: ${r.owner?.login ?? "?"}`, url: `https://github.com/organizations/${c.org}/settings/personal-access-token-requests`, lines };
  },

  secret_scanning_alert(p, c) {
    const a = p.alert ?? {};
    const bypassed = a.push_protection_bypassed === true;
    return {
      title: bypassed && p.action === "created" ? `Push protection bypassed: ${c.full}` : `Secret scanning alert ${words(p.action)}: ${c.full}`,
      url: a.html_url ?? `${c.repoUrl}/security/secret-scanning`,
      lines: [
        a.secret_type_display_name || a.secret_type ? `Secret: ${md(a.secret_type_display_name ?? a.secret_type)}` : null,
        bypassed ? `Bypassed by ${profile(a.push_protection_bypassed_by)}` : null,
        a.resolution ? `Resolution: ${md(words(a.resolution))}` : null,
      ],
      color: bypassed ? RED : undefined,
    };
  },
};

function bypassCard(event, p, c) {
  const r = p.exemption_request ?? p.bypass_request ?? {};
  const who = r.requester?.actor_name ?? r.requester_login ?? r.requester?.login;
  return {
    title: `${words(event.replace(/^(exemption|bypass)_request_/, ""))} bypass request ${words(p.action)}: ${c.full ?? c.org}`,
    url: r.html_url ?? (c.repoUrl ? `${c.repoUrl}/security` : `https://github.com/${c.org}`),
    lines: [who ? `Requested by ${profile({ login: who })}` : null, r.status ? `Status: ${md(words(r.status))}` : null],
    color: RED,
  };
}

function fallbackCard(event, p, c) {
  return {
    title: `${words(event)}${p.action ? ` ${words(p.action)}` : ""}${c.full ? `: ${c.full}` : ` in ${c.org}`}`,
    url: c.repoUrl ?? `https://github.com/${c.org}`,
  };
}

const mentions = (ids) => ids.map((id) => `<@${id}>`).join(" ");

export function withPing(message, ids, text = "") {
  if (!ids?.length) return message;
  return { ...message, content: text ? `${mentions(ids)} ${text}` : mentions(ids), allowed_mentions: { parse: [], users: ids } };
}

// The public channel's messages come from Discord's /github endpoint, which can't mention anyone, so the ping follows them.
export function pingMessage(ids, text) {
  return withPing({ username: "GitHub", avatar_url: GITHUB_AVATAR, content: "" }, ids, text && clip(md(text), 300));
}

export function adminCard(event, payload, env = {}) {
  const p = payload ?? {};
  const c = context(p, env);
  let card;
  try {
    card = CARDS[event]
      ? CARDS[event](p, c)
      : /^(exemption|bypass)_request_/.test(event)
        ? bypassCard(event, p, c)
        : fallbackCard(event, p, c);
  } catch {
    card = fallbackCard(event, p, c);
  }
  const title = clip(card.title, 256);
  const url = safe(card.url);
  const sender = p.sender;
  const embed = {
    title,
    color: card.color ?? colorOf(p.action),
    footer: { text: clip(`${event}${p.action ? ` · ${p.action}` : ""}`, 200) },
    timestamp: new Date().toISOString(),
  };
  if (url) embed.url = url;
  const description = clip((card.lines ?? []).filter(Boolean).join("\n"), 4000);
  if (description) embed.description = description;
  if (sender?.login) {
    embed.author = { name: clip(sender.login, 256) };
    if (safe(sender.html_url)) embed.author.url = sender.html_url;
    if (safe(sender.avatar_url)) embed.author.icon_url = sender.avatar_url;
  }
  return {
    text: title,
    url,
    message: { username: "GitHub", avatar_url: GITHUB_AVATAR, allowed_mentions: { parse: [] }, embeds: [embed] },
  };
}

// Only trusted, internally derived alerts use this formatter. User-supplied text
// cannot introduce links, role mentions or extra fields.
export function detectedCard(a) {
  const title = clip([a.headline, a.repo, a.private && "private"].filter(Boolean).join(" · "), 256);
  const url = safe(a.url);
  const embed = {
    title, color: a.danger ? RED : a.action === "recovered" ? GREEN : ORANGE,
    timestamp: new Date().toISOString(),
    footer: { text: words(a.event) },
    description: clip((a.lines ?? []).filter(Boolean).map(md).join("\n"), 4000) || undefined,
  };
  if (a.sender) embed.author = { name: clip(a.sender, 256) };
  if (url) embed.url = url;
  return { text: title, url, message: {
    username: "GitHub", avatar_url: GITHUB_AVATAR, allowed_mentions: { parse: [] }, embeds: [embed],
  } };
}
