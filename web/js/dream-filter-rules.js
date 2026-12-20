export const DREAM_EXCL_KINDS = {
  approvedUnmerged: ["repos", "labels", "custom"],
  changesRequested: ["repos", "custom"],
  needsRelease: ["repos", "directCommits", "custom"],
  byLabel: ["repos", "labels", "custom"],
  updates: ["repos"],
};

const MAX_NAME = 200;
const MAX_LIST = 1000;
const MAX_RULES = 50;

const clean = (s) => (typeof s === "string" ? s.trim() : "");

export function normaliseRule(raw) {
  const author = clean(raw?.author).replace(/^@/, "");
  const title = clean(raw?.title);
  if ((!author && !title) || author.length > MAX_NAME || title.length > MAX_NAME) return null;
  return { author, title };
}

export const ruleKey = (r) => `${r.author.toLowerCase()}\n${r.title.toLowerCase()}`;

export function matchesRule(rule, pr) {
  if (rule.author && String(pr?.author ?? "").toLowerCase() !== rule.author.toLowerCase()) return false;
  if (rule.title && !String(pr?.title ?? "").toLowerCase().includes(rule.title.toLowerCase())) return false;
  return true;
}

function normaliseRules(list) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const rule = normaliseRule(raw);
    if (!rule || seen.has(ruleKey(rule)) || out.length >= MAX_RULES) continue;
    seen.add(ruleKey(rule));
    out.push(rule);
  }
  return out;
}

export function normaliseFilters(raw) {
  const out = {};
  for (const [panel, kinds] of Object.entries(DREAM_EXCL_KINDS)) {
    out[panel] = { repos: [], labels: [], custom: [] };
    for (const kind of kinds) {
      const list = raw?.[panel]?.[kind];
      if (kind === "directCommits") out[panel].directCommits = list !== false;
      else if (kind === "custom") out[panel].custom = normaliseRules(list);
      else if (Array.isArray(list)) out[panel][kind] = [...new Set(list.filter((x) => typeof x === "string" && x && x.length <= MAX_NAME))];
    }
  }
  return out;
}

export function checkFilterOp(op) {
  const kinds = DREAM_EXCL_KINDS[op?.panel];
  if (!kinds || !kinds.includes(op.kind)) return "unknown card or filter";
  if (op.clear === true) return null;
  if (typeof op.on !== "boolean") return "on must be true or false";
  if (op.kind === "directCommits") return null;
  if (op.kind === "custom") return normaliseRule(op.rule) ? null : "a rule needs an author, a title word, or both";
  if (typeof op.name !== "string" || !op.name || op.name.length > MAX_NAME) return "bad name";
  return null;
}

export function applyFilterOp(filters, op) {
  const next = normaliseFilters(filters);
  if (op.kind === "directCommits") {
    next[op.panel].directCommits = op.clear ? false : op.on;
    return next;
  }
  if (op.clear) {
    next[op.panel][op.kind] = [];
    return next;
  }
  if (op.kind === "custom") {
    const rule = normaliseRule(op.rule);
    const list = next[op.panel].custom;
    const has = list.some((r) => ruleKey(r) === ruleKey(rule));
    if (op.on && !has && list.length < MAX_RULES) list.push(rule);
    else if (!op.on) next[op.panel].custom = list.filter((r) => ruleKey(r) !== ruleKey(rule));
    return next;
  }
  const list = next[op.panel][op.kind];
  if (op.on && !list.includes(op.name) && list.length < MAX_LIST) list.push(op.name);
  else if (!op.on) next[op.panel][op.kind] = list.filter((x) => x !== op.name);
  return next;
}
