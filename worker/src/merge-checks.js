const CHECK_RULES = new Set(["required_status_checks", "workflows", "code_scanning", "code_quality"]);
const PASSED = new Set(["success", "neutral", "skipped"]);
const RUNNING = new Set(["queued", "in_progress", "pending", "waiting", "requested", "expected"]);
const LABEL_TEST = /(^|\/ )label-test$/;

export const isLabelTest = name => LABEL_TEST.test(name);

const newest = (rows, key, at) => {
  const latest = new Map();
  for (const row of [...rows].sort((a, b) => a.start - b.start || a.id - b.id)) {
    if (row.start <= at) latest.set(row[key], row);
  }
  return [...latest.values()];
};

// What every check looked like at a moment, whatever has rerun or finished since.
export function checksAt(runs, statuses, time) {
  const at = Date.parse(time);
  const checks = runs.map(r => ({ id: r.id, name: r.name, key: r.app?.slug + "/" + r.name,
    start: Date.parse(r.started_at ?? 0),
    state: r.completed_at && Date.parse(r.completed_at) <= at ? r.conclusion : r.status === "queued" ? "queued" : "in_progress" }));
  const contexts = statuses.map(s => ({ id: s.id, name: s.context, start: Date.parse(s.created_at), state: s.state, status: true }));
  return [...newest(checks, "key", at), ...newest(contexts, "name", at)]
    .map(({ id, name, state, status }) => ({ id: status ? null : id, name, state }));
}

export function bypassed(suite, contexts, checks) {
  const required = new Map();
  const other = [];
  const unnamed = [];
  let review = null;
  for (const rule of suite?.rule_evaluations ?? []) {
    const r = { ...rule, details: rule.details?.replace(/\.$/, "") };
    if (r.enforcement === "evaluate" || r.result === "pass") continue;
    if (CHECK_RULES.has(r.rule_type)) {
      for (const c of r.metadata?.checks ?? []) {
        if (!PASSED.has(c.state)) required.set(c.context, { id: c.type === "check_run" ? c.id : null, name: c.context, state: c.state });
      }
      const [, name, state] = r.details?.match(/"([^"]+)" is ([a-z ]+)/) ?? [];
      if (!name) unnamed.push(r.details ?? r.rule_type.replaceAll("_", " "));
      else if (!required.has(name)) required.set(name, { name, state: state.replaceAll(" ", "_") });
    } else if (r.rule_type === "pull_request" && !/merge method|conversation/i.test(r.details ?? "")) {
      review = r.details || "Review requirement not met";
    } else other.push(r.details || r.rule_type.replaceAll("_", " "));
  }
  for (const name of contexts) {
    if (required.has(name)) continue;
    const found = checks.filter(c => c.name === name);
    const bad = found.length ? found.find(c => !PASSED.has(c.state)) : { name, state: "expected" };
    if (bad) required.set(name, bad);
  }
  const named = required.size > 0;
  return { required: named ? [...required.values()] : unnamed.map(name => ({ name })), review, other: named ? [...other, ...unnamed] : other,
    optional: checks.filter(c => !PASSED.has(c.state) && !required.has(c.name)) };
}

const describe = ({ name, state }) => {
  if (!state) return name;
  const word = state === "expected" ? "not reported" : RUNNING.has(state) ? state.replaceAll("_", " ")
    : state === "failure" || state === "failing" ? "failed" : state.replaceAll("_", " ");
  return name + " (" + word + ")";
};
export const listChecks = checks => checks.map(describe).join(", ");
export const unfinished = check => RUNNING.has(check.state);

export function labelReasons(log) {
  const lines = log.replace(/\x1b\[[0-9;]*m/g, "").split(/\r?\n/).map(l => l.replace(/^\uFEFF?\S+Z /, ""));
  const start = lines.indexOf("Label Test failed:");
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex(l => !l.startsWith("- "));
  return rest.slice(0, end < 0 ? undefined : end).map(l => l.slice(2, 402));
}

export function currentApprovals(reviews, author, time) {
  const latest = new Map();
  for (const r of reviews) {
    if (!r.user || r.user.login === author || Date.parse(r.submitted_at) > Date.parse(time)) continue;
    if (["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(r.state)) latest.set(r.user.login, r.state);
  }
  return [...latest].filter(([, state]) => state === "APPROVED").map(([login]) => login);
}
