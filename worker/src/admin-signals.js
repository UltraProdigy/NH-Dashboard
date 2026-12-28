import { requestKind } from "./dev-requests/worker/dev-request-teams.mjs";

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
      self: Boolean(who?.id && who.id === pr.user?.id), sha: pr.merge_commit_sha,
      branch: pr.base?.ref, labels: (pr.labels ?? []).map(l => l.name) };
  }
  if (event === "push" && p.ref?.startsWith("refs/heads/") && !p.deleted && !p.created) {
    const branch = p.ref.slice(11);
    const primary = branch === r.default_branch;
    // The existing admin org hook already handles default branch force pushes.
    if (primary && p.forced) return null;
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

export function prAlerts(s, suite) {
  const events = [];
  if (s.kind === "admin_review") events.push("admin_review");
  else {
    if (s.private) events.push("private_merge");
    if (s.self) events.push("self_merge");
    if (suite) events.push("bypass_merge");
    if (suite && s.self) events.push("self_bypass");
  }
  if (!events.length) return [];
  const headline = s.kind === "admin_review" ? "Admin review requested"
    : suite ? (s.self ? "Self-merge with bypass" : "Merge with bypass")
    : s.self ? "Self-merge" : "Private PR merged";
  const lines = [s.title, "Author — " + s.author];
  if (s.kind === "merge") {
    lines.push("Merged by — " + s.sender, "Branch — " + s.branch, "Labels — " + (s.labels.join(", ") || "None"));
    if (suite) {
      const rules = (suite.rule_evaluations ?? []).filter(r => r.enforcement !== "evaluate" && ["fail", "bypass"].includes(r.result));
      lines.push("Bypassed — " + (rules.map(r => r.details || r.rule_type).join(", ") || "GitHub confirmed a bypass"));
    }
  }
  return [{ ...s, event: events[0], events, headline: headline + " · #" + s.number, lines, danger: Boolean(suite) }];
}

export function matchedSuite(s, list) {
  return list.find(x => x.result === "bypass" && x.after_sha === s.sha && x.ref === "refs/heads/" + s.branch);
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
