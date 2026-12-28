import { detectedCard, pingMessage, withPing } from "./admin-cards.js";
import { forward, postCard } from "./discord-post.js";
import { factsOf, decider, EMPTY_RULES, hookOf, normalizeHook, normalizeRules } from "./relay-rules.js";

export const KEEP_DELIVERIES = 500;
const STALE_MS = 15 * 60_000;

export class DiscordRelay {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS hook_rules (hook TEXT PRIMARY KEY, json TEXT NOT NULL, updated_at TEXT, updated_by TEXT)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS hook_info (hook TEXT PRIMARY KEY, json TEXT NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS deliveries (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, entry TEXT NOT NULL, hook TEXT NOT NULL DEFAULT 'public')");
    this.sql.exec("CREATE INDEX IF NOT EXISTS idx_deliveries_id ON deliveries (id)");
    this.migrate();
    this.sql.exec("CREATE INDEX IF NOT EXISTS idx_deliveries_hook ON deliveries (hook, seq)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, job TEXT, due INTEGER DEFAULT 0)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox (due)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, at INTEGER)");
    this.sql.exec("CREATE INDEX IF NOT EXISTS idx_receipts_at ON receipts (at)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS heartbeat (id INTEGER PRIMARY KEY, at INTEGER, stale INTEGER)");
    this.loaded = new Map();
  }

  // Before the admin feed there was one set of rules, one hook and one log; they become the public feed's.
  migrate() {
    const has = (q) => {
      try {
        this.sql.exec(q);
        return true;
      } catch {
        return false;
      }
    };
    if (has("SELECT id FROM rules LIMIT 0")) {
      this.sql.exec("INSERT OR IGNORE INTO hook_rules (hook, json, updated_at, updated_by) SELECT 'public', json, updated_at, updated_by FROM rules WHERE id = 1");
      this.sql.exec("DROP TABLE rules");
    }
    if (has("SELECT id FROM hook LIMIT 0")) {
      this.sql.exec("INSERT OR IGNORE INTO hook_info (hook, json) SELECT 'public', json FROM hook WHERE id = 1");
      this.sql.exec("DROP TABLE hook");
    }
    if (!has("SELECT hook FROM deliveries LIMIT 0")) {
      this.sql.exec("ALTER TABLE deliveries ADD COLUMN hook TEXT NOT NULL DEFAULT 'public'");
    }
  }

  async schedule(delay = 0) {
    const wake = Math.max(Date.now() + delay, this.nextSend ?? 0);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > wake) await this.ctx.storage.setAlarm(wake);
  }

  queue(job) {
    this.sql.exec("INSERT OR IGNORE INTO outbox (id, job) VALUES (?, ?)", job.id, JSON.stringify(job));
  }

  // A private self-merge with a bypass is one notification. Any enabled
  // matching rule can send it and all matching ping lists are combined.
  alert(a) {
    const id = "alert-" + (a.id || crypto.randomUUID());
    if (this.sql.exec("SELECT id FROM receipts WHERE id = ?", id).toArray().length) return;
    this.sql.exec("INSERT INTO receipts VALUES (?, ?)", id, Date.now());
    const facts = factsOf(a.event, {
      action: a.action, repository: { name: a.repo, private: a.private },
      sender: { login: a.sender, type: a.bot ? "Bot" : "User" },
    });
    if (a.events?.length) facts.events = a.events;
    const event = this.current("admin").decide(facts).event ?? a.event;
    facts.event = event;
    const card = detectedCard({ ...a, event });
    const decision = this.decide("admin", { id, facts, text: card.text, url: card.url });
    if (decision.to) this.queue({ id, event, repo: a.repo, to: "admin", message: withPing(card.message, decision.ping) });
  }

  health() {
    return this.sql.exec("SELECT at, stale FROM heartbeat WHERE id = 1").toArray()[0] ?? null;
  }

  async alarm() {
    const health = this.health();
    if (health && !health.stale) {
      const delay = health.at + STALE_MS - Date.now();
      if (delay > 0) await this.schedule(delay);
      else {
        this.alert({ id: "stale-" + health.at, event: "monitor_failure", danger: true,
          headline: "Admin monitor stopped reporting", lines: ["No completed checks for 15 minutes."] });
        this.sql.exec("UPDATE heartbeat SET stale = 1 WHERE at = ?", health.at);
      }
    }
    if (this.nextSend > Date.now()) return this.schedule();
    this.sql.exec("DELETE FROM receipts WHERE at < ?", Date.now() - 7 * 86400000);
    const first = this.sql.exec("SELECT job, due FROM outbox ORDER BY due, rowid LIMIT 1").toArray()[0];
    if (!first) return;
    if (first.due > Date.now()) return this.schedule(first.due - Date.now());
    const job = JSON.parse(first.job);
    const target = job.to === "admin" ? this.env.DISCORD_ADMIN_WEBHOOK_URL : this.env.DISCORD_WEBHOOK_URL;
    let result;
    if (!job.pingOnly) {
      result = job.message ? await postCard(target, job.message)
        : job.github ? await forward(target, job.github) : { discord: "too large", ok: false };
      if (result.ok && job.github && job.ping?.length) {
        job.pingOnly = true;
        delete job.github;
      }
    }
    if (job.pingOnly) result = await postCard(target, pingMessage(job.ping, job.text));
    const attempts = (job.attempts ?? 0) + 1;
    if (!result.ok && attempts < 5 && (result.discord === 429 || result.discord === "error" || result.discord >= 500)) {
      const delay = Math.max(result.wait ?? 0, 1000 * 2 ** attempts);
      this.sql.exec("UPDATE outbox SET job = ?, due = ? WHERE id = ?", JSON.stringify({ ...job, attempts }), Date.now() + delay, job.id);
    } else {
      this.outcome({ id: job.id, discord: job.pingOnly ? 204 : result.discord,
        detail: result.ok ? null : "Discord delivery failed", ping: { discord: result.discord } });
      this.sql.exec("DELETE FROM outbox WHERE id = ?", job.id);
      if (!result.ok) {
        console.error("Discord delivery failed", job.id, result.discord);
        if (job.event !== "delivery_failure") this.alert({ id: "failed-" + job.id, event: "delivery_failure",
          headline: "Discord delivery failed", danger: true, repo: job.repo,
          lines: [job.to + " channel · " + job.event, "Discord " + result.discord, job.id] });
      }
    }
    // Pace the queue even on bursts of label changes.
    this.nextSend = Date.now() + Math.max(600, result.wait ?? 0);
    const next = this.sql.exec("SELECT min(due) AS due FROM outbox").toArray()[0]?.due;
    if (next != null) await this.schedule(next - Date.now());
  }

  async fetch(request) {
    const url = new URL(request.url);
    const hook = hookOf(url.searchParams.get("hook"));
    const sent = request.method === "GET" ? null : await request.json().catch(() => null);
    if (url.pathname === "/heartbeat" && request.method === "POST") {
      this.sql.exec("INSERT OR REPLACE INTO heartbeat VALUES (1, ?, 0)", Date.now());
      await this.schedule(STALE_MS);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/alerts" && request.method === "POST") {
      for (const a of sent) this.alert(a);
      await this.schedule();
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/retry" && request.method === "POST" && this.ctx.storage.setAlarm) {
      if (!sent.pingOnly && !sent.message && !sent.github) {
        this.alert({ id: "failed-" + sent.id, event: "delivery_failure", repo: sent.repo, danger: true,
          headline: "Discord delivery failed", lines: ["Too large for automatic retry. Redeliver from GitHub.", sent.id] });
        await this.schedule();
        return new Response(null, { status: 413 });
      }
      this.queue(sent);
      await this.schedule(2000);
      return new Response(null, { status: 202 });
    }
    if (url.pathname === "/decide" && request.method === "POST") {
      const decision = this.decide(hook, sent);
      if (hook === "admin" && decision.to && sent.message && this.ctx.storage.setAlarm) {
        this.queue({ id: decision.id, to: "admin", repo: sent.facts.repo, event: sent.facts.event,
          message: withPing(sent.message, decision.ping) });
        await this.schedule();
        decision.queued = true;
      }
      return Response.json(decision);
    }
    if (url.pathname === "/outcome" && request.method === "POST") {
      this.outcome(sent);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/state" && request.method === "GET") return Response.json(this.state(hook));
    if (url.pathname === "/hook" && request.method === "PUT") return Response.json(this.saveHook(hook, sent));
    if (url.pathname === "/rules" && request.method === "PUT") {
      const { status, body } = this.save(hook, sent);
      return Response.json(body, { status });
    }
    return new Response("not found", { status: 404 });
  }

  current(hook) {
    if (this.loaded.has(hook)) return this.loaded.get(hook);
    const row = this.sql.exec("SELECT json, updated_at, updated_by FROM hook_rules WHERE hook = ?", hook).toArray()[0];
    let rules = normalizeRules(EMPTY_RULES);
    try {
      if (row) rules = normalizeRules(JSON.parse(row.json));
    } catch {}
    const loaded = { rules, updatedAt: row?.updated_at ?? null, updatedBy: row?.updated_by ?? null, decide: decider(rules, hook) };
    this.loaded.set(hook, loaded);
    return loaded;
  }

  hook(hook) {
    const row = this.sql.exec("SELECT json FROM hook_info WHERE hook = ?", hook).toArray()[0];
    try {
      return row ? normalizeHook(JSON.parse(row.json)) : null;
    } catch {
      return null;
    }
  }

  saveHook(hook, sent) {
    const before = this.hook(hook) ?? {};
    const next = normalizeHook({ ...before, ...(sent ?? {}) });
    this.sql.exec(
      "INSERT INTO hook_info (hook, json) VALUES (?, ?) ON CONFLICT (hook) DO UPDATE SET json = excluded.json",
      hook, JSON.stringify(next),
    );
    return next;
  }

  decide(hook, sent) {
    if (sent?.hookId && String(sent.hookId) !== this.hook(hook)?.id) this.saveHook(hook, { id: sent.hookId });
    const facts = sent?.facts;
    if (!facts || typeof facts.event !== "string") return { to: "admin", reason: "rules unavailable", logged: false };
    const { to, reason, ping = [] } = this.current(hook).decide(facts);
    const id = String(sent.id || `${facts.event}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    const entry = {
      id,
      at: sent.at ?? new Date().toISOString(),
      ...facts,
      text: sent.text ?? null,
      url: sent.url ?? null,
      to,
      reason,
      discord: to ? "pending" : null,
    };
    if (ping.length) entry.ping = { ids: ping, discord: "pending" };
    this.sql.exec("INSERT INTO deliveries (id, entry, hook) VALUES (?, ?, ?)", id, JSON.stringify(entry), hook);
    this.sql.exec(
      "DELETE FROM deliveries WHERE hook = ? AND seq <= (SELECT seq FROM deliveries WHERE hook = ? ORDER BY seq DESC LIMIT 1 OFFSET ?)",
      hook, hook, KEEP_DELIVERIES,
    );
    return { to, reason, ping, logged: true, id };
  }

  outcome(sent) {
    if (!sent?.id) return;
    const row = this.sql.exec("SELECT seq, entry FROM deliveries WHERE id = ? ORDER BY seq DESC LIMIT 1", String(sent.id)).toArray()[0];
    if (!row) return;
    const entry = JSON.parse(row.entry);
    entry.discord = sent.discord ?? null;
    if (sent.detail) entry.detail = String(sent.detail).slice(0, 200);
    if (entry.ping) {
      entry.ping.discord = sent.ping?.discord ?? null;
      if (sent.ping?.detail) entry.ping.detail = String(sent.ping.detail).slice(0, 200);
    }
    this.sql.exec("UPDATE deliveries SET entry = ? WHERE seq = ?", JSON.stringify(entry), row.seq);
  }

  state(hook) {
    const { rules, updatedAt, updatedBy } = this.current(hook);
    const deliveries = this.sql.exec("SELECT entry FROM deliveries WHERE hook = ? ORDER BY seq DESC", hook).toArray().map((row) => JSON.parse(row.entry));
    const monitor = hook === "admin" ? this.health() : null;
    return { feed: hook, rules, updatedAt, updatedBy, keep: KEEP_DELIVERIES, hook: this.hook(hook), deliveries, monitor };
  }

  save(hook, sent) {
    if (!sent?.rules || typeof sent.rules !== "object") return { status: 400, body: { error: "no rules sent" } };
    const now = this.current(hook);
    if ((sent.base ?? null) !== now.updatedAt) {
      return { status: 409, body: { error: "the rules were changed by someone else", ...this.state(hook) } };
    }
    const rules = normalizeRules(sent.rules);
    const at = sent.at ?? new Date().toISOString();
    this.sql.exec(
      "INSERT INTO hook_rules (hook, json, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT (hook) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
      hook, JSON.stringify(rules), at, sent.by ?? null,
    );
    this.loaded.delete(hook);
    return { status: 200, body: this.state(hook) };
  }
}
