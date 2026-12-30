import { requestKind } from "./dev-requests/worker/dev-request-teams.mjs";
import { listChecks } from "./merge-checks.js";

// Keep only the fields needed for correlation. Never persist raw webhook bodies here.
export function signalOf(event, p, env) {
  const r = p.repository;
  if (!r?.name || r.owner?.login?.toLowerCase() !== (env.GITHUB_ORG ?? "GTNewHorizons").toLowerCase()) return null;
  const base = { repo: r.name, private: r.private, sender: p.sender?.login, bot: p.sender?.type === "Bot" };
  if (["repository_ruleset", "branch_protection_rule", "branch_protection_configuration"].includes(event)) {
    return { ...base, kind: "protection" };
  }
  const pr = p.pull_request;
  if (event === "pull_request" && pr) {
    const info = { ...base, number: pr.number, title: pr.title, url: pr.html_url, author: pr.user?.login };
    if (p.action === "review_requested" && p.requested_team?.slug === (env.ADMIN_TEAM || "admin")) {
      return { ...info, kind: "admin_review" };
    }
    if (p.action !== "closed" || !pr.merged) return null;
    const who = pr.merged_by ?? p.sender;
    return { ...info, kind: "merge", sender: who?.login, bot: who?.type === "Bot",
      self: Boolean(who?.id && who.id === pr.user?.id), sha: pr.merge_commit_sha, head: pr.head?.sha, mergedAt: pr.merged_at,
      branch: pr.base?.ref, labels: (pr.labels ?? []).map(l => l.name) };
  }
  if (event === "push" && p.ref?.startsWith("refs/heads/") && !p.deleted && !p.created) {
    const branch = p.ref.slice(11);
    const primary = branch === r.default_branch;
    // The existing admin org hook already handles default branch force pushes.
    if (primary && p.forced) return null;
    if (!p.forced && (!primary || base.bot)) return null;
    return { ...base, kind: p.forced ? "forced" : "direct", branch, primary,
      sha: p.after, before: p.before, url: p.compare, count: p.size ?? p.commits?.length };
  }
  const run = p.workflow_run;
  if (event === "workflow_run" && p.action === "completed" && run?.event === "push" &&
      run.head_branch && ["success", "failure"].includes(run.conclusion)) {
    return { ...base, kind: "build", branch: run.head_branch, workflow: run.workflow_id,
      name: run.name, sha: run.head_sha, url: run.html_url, conclusion: run.conclusion,
      order: [run.run_number, run.run_attempt ?? 1], runId: run.id };
  }
  if (event === "issues" && p.action === "opened" && r.name === "Dev-Requests" && requestKind(p.issue?.title) === "review") {
    const [heading, ...lines] = (p.issue.body ?? "").trim().split(/\r?\n/);
    const value = heading?.trim() === "### Review teams I want to be a part of:" ? lines.join("\n").trim() : "";
    const teams = value === "_No response_" ? "None" : value.split(/\r?\n/, 1)[0].slice(0, 500) || "See request";
    return { ...base, kind: "team_request", teams, url: p.issue.html_url };
  }
  return null;
}

export function reviewAlert(s) {
  return { ...s, event: "admin_review", headline: "Admin review requested · #" + s.number, lines: [s.title, "Author — " + s.author] };
}

export function mergeAlerts(s, { required, optional, review, other, approvers, label }) {
  const events = [];
  if (s.private) events.push("private_merge");
  if (required.length) {
    events.push("bypass_merge");
    if (s.self) events.push("self_bypass");
  } else if (s.self && (review || (!approvers.length && !s.bot))) events.push("self_merge");
  else if (review) events.push("review_bypass");
  if (!events.length) return [];
  const only = events.at(-1);
  const headline = label ? "Merged past the label test" : required.length ? "Merged past required checks"
    : only === "self_merge" ? "Self-merge without approval" : only === "review_bypass" ? "Merged past a required review" : "Private PR merged";
  const lines = [s.title, "Author — " + s.author, "Merged by — " + s.sender, "Branch — " + s.branch,
    "Labels — " + (s.labels.join(", ") || "None")];
  if (label) lines.push("Label test — " + label);
  if (required.length) lines.push("Required checks bypassed — " + listChecks(required));
  if (optional.length) lines.push("Other checks not passing — " + listChecks(optional));
  lines.push("Approved by — " + (approvers.join(", ") || "Nobody with write access"));
  if (review) lines.push("Review bypassed — " + review);
  if (other.length) lines.push("Also bypassed — " + other.join(", "));
  return [{ ...s, event: events[0], events, headline: headline + " · #" + s.number, lines, danger: only !== "private_merge" }];
}

// GitHub can record a merge under the PR's temporary merge commit instead of the final one,
// so suites from the same person and minute are kept for a closer look.
export function matchedSuites(s, list) {
  const onBranch = list.filter(x => x.ref === "refs/heads/" + s.branch);
  const exact = onBranch.filter(x => x.after_sha === s.sha);
  return exact.length ? exact : onBranch.filter(x => x.actor_name === s.sender &&
    Math.abs(Date.parse(x.pushed_at) - Date.parse(s.mergedAt)) <= 60000);
}

export function buildTransition(previous, s) {
  const [run, attempt] = s.order;
  const stale = previous && (previous.order[0] > run ||
    (previous.order[0] === run && previous.order[1] >= attempt));
  if (stale) return null;
  const failed = s.conclusion === "failure";
  const event = failed ? "push_build_failed" : previous?.failed ? "push_build_recovered" : null;
  return { next: { order: s.order, failed }, event };
}

export async function sendAlerts(env, alerts) {
  if (!alerts.length || !env.DISCORD_RELAY) return;
  const stub = env.DISCORD_RELAY.get(env.DISCORD_RELAY.idFromName("discord-relay"));
  const res = await stub.fetch("https://relay/alerts", { method: "POST", body: JSON.stringify(alerts) });
  if (!res.ok) throw new Error("Admin alert queue HTTP " + res.status);
}

export async function sendChanges(env, entries) {
  const alerts = entries.filter(e => e.event === "repo_settings" ||
    ["owner_added", "owner_removed", "team_role", "base_permission", "org_role_added", "org_role_removed", "team_notifications"].includes(e.action))
    .map(e => ({ id: e.id, event: e.event === "repo_settings" ? "repo_settings" : "access_settings",
      action: e.action, repo: e.repo, url: e.url, headline: e.repo ? "Repository settings" : "Access changed", lines: [e.text] }));
  await sendAlerts(env, alerts);
}
