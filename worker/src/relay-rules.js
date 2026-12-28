import { BOT_PATTERN } from "../../src/shared/contributor-rules.js";

export const RELAY_NAME = "discord-relay";

export const HOOKS = ["public", "admin"];
export const hookOf = (name) => (name === "admin" ? "admin" : "public");

export const MIRROR_REASONS = ["repos", "events", "actions", "senders", "bots", "branches"];
const REASON_KIND = {
  "repo excluded": "repos",
  "event off": "events",
  "event off for repo": "events",
  "action off": "actions",
  "action off for repo": "actions",
  "sender excluded": "senders",
  bot: "bots",
  "not the default branch": "branches",
};
export const mirrorKind = (reason) => REASON_KIND[reason] ?? null;

export const EMPTY_RULES = Object.freeze({
  repos: [],
  dropRepos: [],
  skipBots: false,
  senders: [],
  pushBranches: "all",
  events: {},
  repoEvents: {},
  mirror: Object.freeze({ on: true, skip: Object.freeze([]) }),
  pings: Object.freeze({}),
});

const NAME = /^[a-z][a-z0-9_]{0,59}$/;
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const MAX_LIST = 2000;
const PING_KEY = /^[a-z][a-z0-9_]{0,59}(:[a-z][a-z0-9_]{0,59})?$/;
export const DISCORD_ID = /^\d{17,20}$/;
export const MAX_PING_IDS = 25;

const strings = (value) =>
  (Array.isArray(value) ? value : [])
    .map((s) => String(s ?? "").trim())
    .filter((s) => s && s.length <= 100)
    .slice(0, MAX_LIST);

const unique = (list) => {
  const seen = new Set();
  return list.filter((s) => {
    const key = s.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export function normalizeEvents(raw) {
  const events = {};
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  for (const name of Object.keys(source).sort()) {
    const rule = source[name];
    if (!NAME.test(name) || !rule || typeof rule !== "object") continue;
    if (rule.off === true) {
      events[name] = { off: true };
      continue;
    }
    const drop = unique(strings(rule.drop).filter((a) => NAME.test(a))).sort();
    if (drop.length) events[name] = { drop };
  }
  return events;
}

export function normalizeMirror(raw) {
  const m = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const skip = new Set(strings(m.skip));
  return { on: m.on !== false, skip: MIRROR_REASONS.filter((k) => skip.has(k)) };
}

// Keyed by "event" (every action) or "event:action"; the values are Discord user IDs.
export function normalizePings(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const pings = {};
  for (const key of Object.keys(source).filter((k) => PING_KEY.test(k)).sort().slice(0, 500)) {
    const ids = [...new Set(strings(source[key]).filter((id) => DISCORD_ID.test(id)))].slice(0, MAX_PING_IDS);
    if (ids.length) pings[key] = ids;
  }
  return pings;
}

export function pingsFor(pings, facts) {
  const ids = [...(pings?.[facts.event] ?? []), ...(facts.action ? pings?.[`${facts.event}:${facts.action}`] ?? [] : [])];
  return [...new Set(ids)];
}

export function normalizeRules(raw) {
  const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const repoEvents = {};
  const overrides = r.repoEvents && typeof r.repoEvents === "object" && !Array.isArray(r.repoEvents) ? r.repoEvents : {};
  const kept = unique(Object.keys(overrides).filter((repo) => REPO.test(repo))).slice(0, MAX_LIST);
  for (const repo of kept.sort((a, b) => a.localeCompare(b))) {
    repoEvents[repo] = { events: normalizeEvents(overrides[repo]?.events) };
  }
  const repos = unique(strings(r.repos).filter((name) => REPO.test(name)));
  // Unticked repos that go nowhere instead of to the admin mirror; a ticked repo can't be on it.
  const unticked = new Set(repos.map((name) => name.toLowerCase()));
  return {
    repos,
    dropRepos: unique(strings(r.dropRepos).filter((name) => unticked.has(name.toLowerCase()))),
    skipBots: r.skipBots === true,
    senders: unique(strings(r.senders)),
    pushBranches: r.pushBranches === "default" ? "default" : "all",
    events: normalizeEvents(r.events),
    repoEvents,
    mirror: normalizeMirror(r.mirror),
    pings: normalizePings(r.pings),
  };
}

export function factsOf(event, payload = {}) {
  const repo = payload?.repository ?? {};
  const sender = payload?.sender ?? {};
  const pr = payload?.pull_request;
  let action = typeof payload?.action === "string" ? payload.action : null;
  if (event === "pull_request" && action === "closed" && (pr?.merged || pr?.merged_at)) action = "merged";
  const ref = event === "push" && typeof payload?.ref === "string" ? payload.ref : null;
  return {
    event,
    action,
    repo: repo.name ?? null,
    private: repo.private === true,
    sender: sender.login ?? null,
    bot: sender.type === "Bot" || (sender.login ? BOT_PATTERN.test(sender.login) : false),
    ref,
    defaultBranch: ref ? repo.default_branch ?? null : null,
  };
}

export const forcedToDefault = (payload) =>
  payload?.forced === true &&
  payload?.deleted !== true &&
  typeof payload?.ref === "string" &&
  Boolean(payload?.repository?.default_branch) &&
  payload.ref === `refs/heads/${payload.repository.default_branch}`;

const SEND = Object.freeze({ send: true, reason: null });
const drop = (reason) => ({ send: false, reason });

export function decider(raw, hook = "public") {
  const rules = normalizeRules(raw);
  const passes = rulesCheck(rules);
  const admin = hookOf(hook) === "admin";
  const dropped = new Set(rules.dropRepos.map((r) => r.toLowerCase()));
  return (facts) => {
    // Preview and delivery must agree even when a PR matches several alerts.
    if (admin && facts.events?.length) {
      const active = facts.events.map(event => ({ ...facts, event })).filter(f => passes(f).send);
      if (active.length) {
        const ping = [...new Set(active.flatMap(f => pingsFor(rules.pings, f)))];
        return { to: "admin", reason: null, event: active[0].event, ping };
      }
    }
    const { send, reason } = passes(facts);
    if (send) return { to: admin ? "admin" : "public", reason: null, ping: pingsFor(rules.pings, facts) };
    if (admin || !rules.mirror.on || rules.mirror.skip.includes(mirrorKind(reason))) return { to: null, reason };
    if (reason === "repo excluded" && dropped.has(facts.repo?.toLowerCase())) return { to: null, reason: "repo dropped" };
    return { to: "admin", reason };
  };
}

function rulesCheck(rules) {
  const excluded = new Set(rules.repos.map((r) => r.toLowerCase()));
  const senders = new Set(rules.senders.map((s) => s.toLowerCase()));
  const overrides = new Map(Object.entries(rules.repoEvents).map(([repo, o]) => [repo.toLowerCase(), o.events]));
  return (facts) => {
    const repo = facts.repo?.toLowerCase();
    if (repo && excluded.has(repo)) return drop("repo excluded");
    const custom = repo ? overrides.get(repo) : undefined;
    const event = (custom ?? rules.events)[facts.event];
    const suffix = custom ? " for repo" : "";
    if (event?.off) return drop(`event off${suffix}`);
    if (facts.action && event?.drop?.includes(facts.action)) return drop(`action off${suffix}`);
    if (facts.sender && senders.has(facts.sender.toLowerCase())) return drop("sender excluded");
    if (rules.skipBots && facts.bot) return drop("bot");
    if (
      rules.pushBranches === "default" &&
      facts.event === "push" &&
      facts.ref?.startsWith("refs/heads/") &&
      facts.defaultBranch &&
      facts.ref !== `refs/heads/${facts.defaultBranch}`
    ) return drop("not the default branch");
    return SEND;
  };
}

export function normalizeHook(raw) {
  if (!raw || typeof raw !== "object") return null;
  const events = Array.isArray(raw.events) ? unique(raw.events.map(String).filter((e) => e === "*" || NAME.test(e))) : null;
  return {
    id: raw.id == null ? null : String(raw.id).slice(0, 30),
    events,
    active: typeof raw.active === "boolean" ? raw.active : null,
    source: raw.source === "github" || raw.source === "ping" ? raw.source : null,
    readAt: typeof raw.readAt === "string" ? raw.readAt : null,
    error: raw.error ? String(raw.error).slice(0, 300) : null,
  };
}
