import { decider, EMPTY_RULES, hookOf, normalizeHook, normalizeRules } from "./relay-rules.js";

export const KEEP_DELIVERIES = 500;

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

  async fetch(request) {
    const url = new URL(request.url);
    const hook = hookOf(url.searchParams.get("hook"));
    const sent = request.method === "GET" ? null : await request.json().catch(() => null);
    if (url.pathname === "/decide" && request.method === "POST") return Response.json(this.decide(hook, sent));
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
    return { feed: hook, rules, updatedAt, updatedBy, keep: KEEP_DELIVERIES, hook: this.hook(hook), deliveries };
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
