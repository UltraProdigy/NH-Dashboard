export const WEBHOOK_EVENTS = [
  ["push", "Pushes", []],
  ["pull_request", "Pull requests", [
    "opened", "merged", "closed", "reopened", "ready_for_review", "converted_to_draft", "synchronize", "edited",
    "labeled", "unlabeled", "assigned", "unassigned", "review_requested", "review_request_removed",
    "auto_merge_enabled", "auto_merge_disabled", "milestoned", "demilestoned", "locked", "unlocked",
  ]],
  ["pull_request_review", "PR reviews", ["submitted", "edited", "dismissed"]],
  ["pull_request_review_comment", "PR diff comments", ["created", "edited", "deleted"]],
  ["pull_request_review_thread", "PR review threads", ["resolved", "unresolved"]],
  ["issues", "Issues", [
    "opened", "closed", "reopened", "edited", "labeled", "unlabeled", "assigned", "unassigned",
    "transferred", "deleted", "pinned", "unpinned", "milestoned", "demilestoned", "locked", "unlocked", "typed", "untyped",
  ]],
  ["issue_comment", "Issue & PR comments", ["created", "edited", "deleted"]],
  ["commit_comment", "Commit comments", ["created"]],
  ["create", "Branch or tag created", []],
  ["delete", "Branch or tag deleted", []],
  ["release", "Releases", ["published", "released", "prereleased", "created", "edited", "deleted", "unpublished"]],
  ["discussion", "Discussions", ["created", "edited", "answered", "unanswered", "closed", "reopened", "deleted", "labeled", "unlabeled", "category_changed", "transferred", "pinned", "unpinned", "locked", "unlocked"]],
  ["discussion_comment", "Discussion comments", ["created", "edited", "deleted"]],
  ["fork", "Forks", []],
  ["watch", "Stars", ["started"]],
  ["public", "Repo made public", []],
  ["member", "Collaborators", ["added", "removed", "edited"]],
  ["repository", "Repositories", ["created", "deleted", "archived", "unarchived", "edited", "renamed", "transferred", "publicized", "privatized"]],
  ["gollum", "Wiki edits", []],
  ["check_run", "Check runs", ["created", "completed", "rerequested", "requested_action"]],
  ["check_suite", "Check suites", ["completed", "requested", "rerequested"]],
  ["status", "Commit statuses", []],
  ["workflow_run", "Workflow runs", ["requested", "in_progress", "completed"]],
  ["workflow_job", "Workflow jobs", ["queued", "waiting", "in_progress", "completed"]],
  ["star", "Stars (with unstars)", ["created", "deleted"]],
  ["label", "Labels", ["created", "edited", "deleted"]],
  ["milestone", "Milestones", ["created", "opened", "closed", "edited", "deleted"]],
  ["deployment", "Deployments", ["created"]],
  ["deployment_status", "Deployment statuses", ["created"]],
  ["registry_package", "Packages", ["published", "updated"]],
  ["package", "Packages (legacy)", ["published", "updated"]],
  ["branch_protection_rule", "Branch protection", ["created", "edited", "deleted"]],
  ["repository_ruleset", "Rulesets", ["created", "edited", "deleted"]],
  ["team_add", "Team added to repo", []],
  ["team", "Teams", ["created", "edited", "deleted", "added_to_repository", "removed_from_repository"]],
  ["membership", "Team membership", ["added", "removed"]],
  ["organization", "Organization", ["member_added", "member_removed", "member_invited", "renamed", "deleted"]],
  ["meta", "Webhook deleted", ["deleted"]],
  ["branch_protection_configuration", "All branch protections", ["enabled", "disabled"]],
  ["custom_property_values", "Custom property values", ["updated"]],
  ["org_block", "Blocked users", ["blocked", "unblocked"]],
  ["personal_access_token_request", "PAT requests", ["created", "approved", "denied", "cancelled"]],
  ["secret_scanning_alert", "Secret scanning (push protection bypasses)", ["created", "reopened", "resolved", "publicly_leaked", "validated", "assigned", "unassigned"]],
  ["exemption_request_push_ruleset", "Ruleset bypass requests", ["created", "cancelled", "completed", "response_submitted", "response_dismissed"]],
  ["exemption_request_secret_scanning", "Push protection bypass requests", ["created", "cancelled", "completed", "response_submitted", "response_dismissed"]],
  ["bypass_request_push_ruleset", "Ruleset bypass requests (old name)", ["created", "cancelled", "completed", "response_submitted", "response_dismissed"]],
  ["bypass_request_secret_scanning", "Push protection bypass requests (old name)", ["created", "cancelled", "completed", "response_submitted", "response_dismissed"]],
];

export const DETECTED = [
  ["direct_push", "Direct pushes to default or protected branches", []],
  ["protected_force_push", "Force pushes to other protected branches", []],
  ["private_merge", "Private repository merges", []],
  ["self_merge", "Self-merges without a valid approval", []],
  ["bypass_merge", "Merges past failed or unfinished required checks", []],
  ["self_bypass", "Self-merges past failed or unfinished required checks", []],
  ["review_bypass", "Merges of someone else's PR past a required review", []],
  ["admin_review", "Admin team review requests", []],
  ["team_request", "Dev-Requests review team requests", []],
  ["push_build_failed", "Protected branch push failures", []],
  ["push_build_recovered", "Protected branch build recoveries", []],
  ["protection_lost", "Branch protection lost", []],
  ["org_policy", "Organization and Actions policies", []],
  ["repo_settings", "Repository settings checks", []],
  ["access_settings", "Access and role changes", ["base_permission", "owner_added", "owner_removed", "team_role", "org_role_added", "org_role_removed", "team_notifications"]],
  ["actions_secret", "Actions secrets", ["added", "changed", "removed"]],
  ["actions_variable", "Actions variables", ["added", "changed", "removed"]],
  ["app_change", "GitHub App installations and permissions", ["added", "changed", "removed"]],
  ["hook_change", "Organization and repository webhooks", ["added", "changed", "removed"]],
  ["invitation", "Organization invitations", ["expired", "cancelled", "failed", "ended"]],
  ["monitor_failure", "Monitoring failures", []],
  ["delivery_failure", "Discord delivery failures", []],
];

const catalog = [...WEBHOOK_EVENTS, ...DETECTED];

export const ADMIN_EVENTS = [
  "push", "branch_protection_rule", "branch_protection_configuration", "repository_ruleset", "repository",
  "custom_property_values", "label", "org_block", "member", "organization", "team", "membership",
  "secret_scanning_alert", "exemption_request_push_ruleset", "exemption_request_secret_scanning", "personal_access_token_request",
];

export const MIRROR_REASONS = [
  ["repos", "Unticked repos", "everything from a repo that's unticked"],
  ["events", "Events turned off", "an event unticked, by default or for one repo"],
  ["actions", "Actions turned off", "single actions switched off"],
  ["senders", "Excluded senders", "logins on the sender list"],
  ["bots", "Bots", "dropped by Drop bots"],
  ["branches", "Other branches", "pushes to anything but the default branch"],
];

export const EVENT_ORDER = new Map(catalog.map(([event], i) => [event, i]));

const LABELS = new Map(catalog.map(([event, label]) => [event, label]));

export const REASONS = {
  "event off": "event off",
  "action off": "action off",
  "event off for repo": "event off for this repo",
  "action off for repo": "action off for this repo",
  "repo excluded": "repo unticked",
  "repo dropped": "repo set to drop",
  "sender excluded": "sender excluded",
  bot: "bot",
  "not the default branch": "not default branch",
  "rules unavailable": "rules unreadable, sent to admin",
};

export const actionsOf = (event) => catalog.find(([e]) => e === event)?.[2] ?? [];

export const eventLabel = (event) => LABELS.get(event) ?? event.replace(/_/g, " ");
export const actionLabel = (action) => String(action).replace(/_/g, " ");
