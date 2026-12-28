import { appJwt, installationToken, nextPage } from "./github.js";
import { buildTransition, matchedSuite, prAlerts, sendAlerts, signalOf } from "./admin-signals.js";
import { changes, hookMetadata, scanOrg, scanRepo, checkBranches } from "./admin-settings.js";

const minute = 60000;
const keyOf = (...parts) => JSON.stringify(parts);

export async function monitor(env, path, data = {}) {
  if (!env.ADMIN_MONITOR) return;
  const stub = env.ADMIN_MONITOR.get(env.ADMIN_MONITOR.idFromName("admin"));
  const res = await stub.fetch("https://monitor/" + path, { method: "POST", body: JSON.stringify(data) });
  if (!res.ok) throw new Error("Admin monitor HTTP " + res.status);
}

export async function capture(env, event, payload, delivery) {
  if (!env.ADMIN_MONITOR) return;
  const signal = signalOf(event, payload, env);
  if (signal) await monitor(env, "signal", { ...signal, id: delivery || crypto.randomUUID() });
}

// One private Durable Object serializes observations across cron ticks. The App
// webhook only enqueues compact signals, never waits for GitHub API calls.
export class AdminMonitor {
  constructor(ctx, env) {
    this.env = env;
    this.org = env.GITHUB_ORG ?? "GTNewHorizons";
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS snapshots (k TEXT PRIMARY KEY, value TEXT, expires INTEGER)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS snapshot_expiry ON snapshots(expires)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS signals (id TEXT PRIMARY KEY, body TEXT, due INTEGER, tries INTEGER DEFAULT 0)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS due_signals ON signals(due)");
  }

  read(key) {
    const row = this.sql.exec("SELECT value FROM snapshots WHERE k = ?", key).toArray()[0];
    return row ? JSON.parse(row.value) : null;
  }

  write(key, value, expires = null) {
    this.sql.exec("INSERT OR REPLACE INTO snapshots VALUES (?, ?, ?)", key, JSON.stringify(value), expires);
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    const s = await request.json();
    if (path === "/signal") {
      if (s.kind === "merge" && s.sha) {
        this.write(keyOf("merge", s.repo, s.branch, s.sha), s.number, Date.now() + 86400000);
      }
      const delay = ["direct", "merge"].includes(s.kind) ? 20000 : 0;
      this.sql.exec("INSERT OR IGNORE INTO signals (id, body, due) VALUES (?, ?, ?)", s.id, JSON.stringify(s), Date.now() + delay);
    } else if (path === "/error") {
      await this.warn(s.scope, s.status);
    } else if (path === "/tick" && !this.running) {
      this.running = true;
      try {
        await this.tick();
        const relay = this.env.DISCORD_RELAY;
        const res = await relay.get(relay.idFromName("discord-relay")).fetch("https://relay/heartbeat", { method: "POST", body: "{}" });
        if (!res.ok) throw new Error("Monitor heartbeat failed");
      } finally { this.running = false; }
    }
    return new Response(null, { status: 204 });
  }

  async warn(scope, status) {
    // Collapse repeated permission failures across hundreds of repositories.
    const key = keyOf("warning", scope, status);
    if (this.read(key) > Date.now()) return;
    await sendAlerts(this.env, [{ event: "monitor_failure", headline: "Monitoring incomplete", danger: true,
      lines: [scope, status ? "GitHub HTTP " + status : "Check the dashboard worker and its GitHub App permissions."] }]);
    this.write(key, Date.now() + 86400000, Date.now() + 86400000);
  }

  async check(scope, fn) {
    try { return await fn(); }
    catch (err) {
      console.error("Admin monitor", scope, err.status ?? "check failed");
      await this.warn(scope, err.status);
    }
  }

  async request(path, token) {
    const url = new URL(path, "https://api.github.com");
    if (url.origin !== "https://api.github.com") throw new Error("Invalid pagination origin");
    if (this.remaining < 500) throw new Error("API reserve");
    const res = await fetch(url, { headers: {
      Authorization: "Bearer " + (token ?? await installationToken(this.env)), "User-Agent": "nh-dashboard",
      Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10",
    } });
    const left = res.headers.get("x-ratelimit-remaining");
    if (left != null) this.remaining = Number(left);
    if (!res.ok) throw Object.assign(new Error("GitHub API error"), { status: res.status });
    return res;
  }

  async get(path) {
    return (await this.request(path)).json();
  }

  async list(path, field) {
    const items = [];
    let page = path + (path.includes("?") ? "&" : "?") + "per_page=100";
    for (let n = 0; page && n < 50; n++) {
      const res = await this.request(page);
      const body = await res.json();
      const rows = field ? body[field] : body;
      if (!Array.isArray(rows)) throw new Error("Incomplete response");
      items.push(...rows);
      page = nextPage(res.headers.get("link"));
    }
    if (page) throw new Error("Partial snapshot");
    return items;
  }

  async compare(key, next, diff, context) {
    const previous = this.read(key);
    const alerts = diff(previous, next, context);
    await sendAlerts(this.env, alerts);
    if (JSON.stringify(previous) !== JSON.stringify(next)) this.write(key, next);
  }

  resources(event, items, context) {
    return this.compare(keyOf(event, context.repo, context.scope), items, (a, b) => changes(event, a, b, context));
  }

  async tick() {
    this.remaining = Infinity;
    const now = Date.now();
    this.sql.exec("DELETE FROM snapshots WHERE expires < ?", now);
    const jobs = this.sql.exec("SELECT * FROM signals WHERE due <= ? ORDER BY due LIMIT 40", now).toArray();
    for (const row of jobs) {
      const signal = JSON.parse(row.body);
      try {
        await this.process(signal, row.tries >= 2);
      } catch (err) {
        if (row.tries < 2) {
          this.sql.exec("UPDATE signals SET tries = tries + 1, due = ? WHERE id = ?", now + minute, row.id);
          continue;
        }
        await this.warn(signal.kind + " checks in " + signal.repo, err.status);
      }
      this.sql.exec("DELETE FROM signals WHERE id = ?", row.id);
    }
    if (this.remaining < 500) return this.warn("GitHub API budget");
    if (now - this.read("orgScan") >= 10 * minute) {
      await this.check("GitHub App repository access", async () => {
        const repos = await this.list("/installation/repositories", "repositories");
        const list = repos.map(r => ({ name: r.name, private: r.private })).sort((a, b) => a.name.localeCompare(b.name));
        const current = new Set(list.map(r => r.name));
        const lost = (this.read("repos") ?? []).filter(r => !current.has(r.name));
        if (lost.length) await this.warn("Repositories removed, renamed or no longer visible — " + lost.map(r => r.name).join(", ").slice(0, 500));
        this.write("repos", list);
      });
      await this.check("NH-Dashbot webhook", async () => {
        const jwt = await appJwt(this.env);
        const app = await (await this.request("/app", jwt)).json();
        const config = await (await this.request("/app/hook/config", jwt)).json();
        const missing = ["push", "pull_request", "issues", "workflow_run"].filter(e => !app.events.includes(e));
        if (missing.length) await this.warn("NH-Dashbot missing subscriptions — " + missing.join(", "));
        const hooks = await hookMetadata([{ id: app.id, events: app.events, config }]);
        await this.resources("hook_change", hooks, { scope: "NH-Dashbot" });
      });
      await scanOrg(this);
      this.write("orgScan", now);
    }
    const repos = this.read("repos") ?? [];
    // Bound the background work independently of webhook volume.
    for (let i = 0; i < Math.min(4, repos.length) && this.remaining >= 500; i++) {
      const index = (this.read("cursor") ?? 0) % repos.length;
      await scanRepo(this, repos[index]);
      this.write("cursor", index + 1);
    }
  }

  async process(s, last) {
    const root = "/repos/" + this.org + "/" + s.repo;
    const send = a => sendAlerts(this.env, [{ ...s, ...a }]);
    if (s.kind === "protection") return checkBranches(this, { name: s.repo, private: s.private });
    if (s.kind === "team_request") return send({ event: "team_request", headline: "Review team membership requested", lines: [s.teams] });
    if (s.kind === "admin_review") return sendAlerts(this.env, prAlerts(s));
    const associated = () => this.read(keyOf("merge", s.repo, s.branch, s.sha));
    if (s.kind === "merge") {
      let suite;
      try {
        const path = root + "/rulesets/rule-suites";
        const query = "?time_period=day&rule_suite_result=bypass&ref=" + encodeURIComponent("refs/heads/" + s.branch);
        const match = matchedSuite(s, await this.list(path + query));
        if (match) {
          suite = match;
          suite = await this.get(path + "/" + match.id);
        }
      } catch (err) {
        if (!last && err.status !== 403 && err.status !== 404) throw err;
        await this.warn("Merge bypass checks in " + s.repo, err.status);
      }
      return sendAlerts(this.env, prAlerts(s, suite));
    }
    if (s.kind === "direct" && associated()) return;
    const stateKey = keyOf("workflow", s.repo, s.branch, s.workflow);
    const transition = s.kind === "build" ? buildTransition(this.read(stateKey), s) : null;
    if (s.kind === "build" && !transition?.event) {
      if (transition) this.write(stateKey, transition.next, Date.now() + 90 * 86400000);
      return;
    }
    if (!s.primary) {
      let branch;
      try {
        branch = await this.get(root + "/branches/" + encodeURIComponent(s.branch));
      } catch (err) {
        // Tag workflows also say "push". A tag is not a protected branch.
        if (s.kind === "build" && err.status === 404) {
          const tag = await this.get(root + "/git/ref/tags/" + encodeURIComponent(s.branch));
          if (tag.ref === "refs/tags/" + s.branch) return;
        }
        throw err;
      }
      if (!branch.protected || branch.name !== s.branch) return;
    }
    if (s.kind === "build") {
      const failed = transition.next.failed;
      const lines = [s.name, s.branch + " · " + s.sha.slice(0, 8)];
      const number = associated();
      if (number) lines.push("PR #" + number);
      if (failed) {
        await this.check("Failed job names", async () => {
          const jobs = await this.list(root + "/actions/runs/" + s.runId + "/attempts/" + s.order[1] + "/jobs", "jobs");
          lines.push(...jobs.filter(j => j.conclusion === "failure").map(j => j.name));
        });
      }
      await send({ event: transition.event, headline: failed ? "Protected branch build failed" : "Protected branch build recovered", lines, danger: failed });
      this.write(stateKey, transition.next, Date.now() + 90 * 86400000);
      return;
    }
    const forced = s.kind === "forced";
    if (!forced) {
      const pulls = await this.list(root + "/commits/" + s.sha + "/pulls");
      if (pulls.some(pr => pr.merged_at && pr.base?.ref === s.branch && pr.merge_commit_sha === s.sha)) return;
    }
    return send({ event: forced ? "protected_force_push" : "direct_push", danger: true,
      headline: forced ? "Force-push to protected branch" : "Direct push",
      lines: [s.branch, s.before.slice(0, 8) + " → " + s.sha.slice(0, 8), s.count && s.count + " commits"] });
  }
}
