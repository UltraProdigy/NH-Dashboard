import { verifySignature } from "./signature.js";
import { summarise } from "./event-log.js";
import { factsOf, forcedToDefault, RELAY_NAME } from "./relay-rules.js";
import { adminCard, pingMessage, withPing } from "./admin-cards.js";
import { DiscordRelay } from "./discord-relay.js";

export { DiscordRelay };

const MAX_WAIT_MS = 4000;

const FEEDS = {
  "/": { hook: "public", secret: (env) => env.GITHUB_WEBHOOK_SECRET },
  "/admin": { hook: "admin", secret: (env) => env.GITHUB_ADMIN_WEBHOOK_SECRET || env.GITHUB_WEBHOOK_SECRET },
};

const json = (body, status = 200) => Response.json(body, { status });

function cleanUrl(base) {
  if (!base) return null;
  try {
    const url = new URL(base);
    url.pathname = url.pathname.replace(/\/+$/, "");
    return url;
  } catch {
    return null;
  }
}

export function discordTarget(base) {
  const url = cleanUrl(base);
  if (!url) return null;
  if (!url.pathname.endsWith("/github")) url.pathname += "/github";
  return url.toString();
}

export function plainTarget(base) {
  const url = cleanUrl(base);
  if (!url) return null;
  url.pathname = url.pathname.replace(/\/github$/, "");
  return url.toString();
}

function retryAfterMs(res, body) {
  const header = Number(res.headers.get("retry-after"));
  const seconds = Number.isFinite(body?.retry_after) ? body.retry_after : Number.isFinite(header) ? header : null;
  return seconds === null ? null : Math.ceil(seconds * 1000);
}

async function post(target, headers, body, { fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetchImpl(target, { method: "POST", headers, body });
    } catch (err) {
      return { ok: false, discord: "error", detail: String(err) };
    }
    if (res.ok) return { ok: true, discord: res.status };
    const text = await res.text().catch(() => "");
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    const wait = res.status === 429 ? retryAfterMs(res, parsed) : null;
    if (attempt === 1 && wait !== null && wait <= MAX_WAIT_MS) {
      await sleep(wait);
      continue;
    }
    return { ok: false, discord: res.status, detail: parsed?.message ?? text.slice(0, 200) };
  }
}

export async function forward(base, { event, delivery, userAgent, raw }, opts = {}) {
  const target = discordTarget(base);
  if (!target) return { ok: false, discord: "no url", detail: "no Discord webhook URL is set" };
  const headers = { "content-type": "application/json", "x-github-event": event };
  if (delivery) headers["x-github-delivery"] = delivery;
  if (userAgent) headers["user-agent"] = userAgent;
  return post(target, headers, raw, opts);
}

export async function postCard(base, message, opts = {}) {
  const target = plainTarget(base);
  if (!target) return { ok: false, discord: "no url", detail: "no Discord webhook URL is set" };
  return post(target, { "content-type": "application/json" }, JSON.stringify(message), opts);
}

function describe(event, payload) {
  let line = null;
  try {
    line = summarise(event, payload);
  } catch {}
  return {
    text: line?.text ?? `${event.replace(/_/g, " ")}${payload.action ? ` ${String(payload.action).replace(/_/g, " ")}` : ""}`,
    url: line?.url ?? (typeof payload.repository?.html_url === "string" ? payload.repository.html_url : null),
  };
}

export async function handleRelay(request, env, ctx, opts = {}) {
  const url = new URL(request.url);
  const feed = FEEDS[url.pathname.replace(/(.)\/+$/, "$1")];
  if (!feed) return json({ error: "not found" }, 404);
  if (request.method !== "POST") return json({ error: "POST only" }, 405);
  const secret = feed.secret(env);
  if (!secret) return json({ error: "webhook secret not configured" }, 500);

  const raw = await request.text();
  if (!(await verifySignature(secret, request.headers.get("x-hub-signature-256"), raw))) {
    return json({ error: "bad signature" }, 401);
  }

  const event = request.headers.get("x-github-event") ?? "unknown";
  const delivery = request.headers.get("x-github-delivery") ?? "";
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return json({ error: "unparseable payload" }, 400);
  }
  const stub = env.RELAY?.get(env.RELAY.idFromName(RELAY_NAME));
  const hookId = request.headers.get("x-github-hook-id") ?? payload.hook_id ?? null;
  const later = (promise, at) => {
    const p = promise.catch((err) => console.error(JSON.stringify({ at, feed: feed.hook, delivery, error: String(err) })));
    if (ctx?.waitUntil) ctx.waitUntil(p);
  };

  if (event === "ping") {
    if (stub && Array.isArray(payload.hook?.events)) {
      later(stub.fetch(`https://relay/hook?hook=${feed.hook}`, {
        method: "PUT",
        body: JSON.stringify({ id: hookId, events: payload.hook.events, active: payload.hook.active, source: "ping", readAt: new Date().toISOString(), error: null }),
      }), "ping");
    }
    return json({ ok: true, pong: payload.zen ?? null });
  }

  // The admin feed only wants force pushes to the default branch; the rest never reach the rules or the log.
  if (feed.hook === "admin" && event === "push" && !forcedToDefault(payload)) {
    return json({ ok: true, sent: false, reason: "not a forced push to the default branch" });
  }

  const facts = factsOf(event, payload);
  const card = feed.hook === "admin" ? adminCard(event, payload, env) : null;
  const summary = card ? { text: card.text, url: card.url } : describe(event, payload);
  // If the rules can't be read, nothing goes to the public channel: it's the rules that keep things out of it.
  let decision = { to: env.DISCORD_ADMIN_WEBHOOK_URL ? "admin" : null, reason: "rules unavailable", logged: false };
  if (stub) {
    try {
      const res = await stub.fetch(`https://relay/decide?hook=${feed.hook}`, {
        method: "POST",
        body: JSON.stringify({ id: delivery, hookId, at: new Date().toISOString(), facts, ...summary }),
      });
      if (res.ok) decision = await res.json();
      else console.error(JSON.stringify({ at: "decide", feed: feed.hook, delivery, status: res.status }));
    } catch (err) {
      console.error(JSON.stringify({ at: "decide", feed: feed.hook, delivery, error: String(err) }));
    }
  }

  const base = { feed: feed.hook, event, action: facts.action, repo: facts.repo, delivery };
  if (!decision.to) {
    console.log(JSON.stringify({ ...base, to: null, reason: decision.reason }));
    return json({ ok: true, sent: false, to: null, reason: decision.reason });
  }

  const ping = Array.isArray(decision.ping) ? decision.ping : [];
  const target = decision.to === "public" ? env.DISCORD_WEBHOOK_URL : env.DISCORD_ADMIN_WEBHOOK_URL;
  const inCard = Boolean(card) && decision.to === "admin";
  const out = inCard
    ? await postCard(target, withPing(card.message, ping), opts)
    : await forward(target, { event, delivery, userAgent: request.headers.get("user-agent"), raw }, opts);
  (out.ok ? console.log : console.error)(JSON.stringify({ ...base, to: decision.to, sent: out.ok, discord: out.discord, detail: out.detail }));

  // A failed ping is logged but never fails the delivery, or GitHub's redelivery would post the event twice.
  let pinged = null;
  if (ping.length) {
    pinged = !out.ok ? { discord: "not sent", detail: "the notification itself failed" }
      : inCard ? { discord: out.discord }
      : await postCard(target, pingMessage(ping, summary.text), opts);
    if (pinged.ok === false) console.error(JSON.stringify({ ...base, at: "ping", discord: pinged.discord, detail: pinged.detail }));
  }

  if (stub && decision.logged) {
    const outcome = { id: decision.id, discord: out.discord, detail: out.detail };
    if (pinged) outcome.ping = { discord: pinged.discord, detail: pinged.detail };
    later(stub.fetch("https://relay/outcome", { method: "POST", body: JSON.stringify(outcome) }), "outcome");
  }

  // A missing admin URL is a setting, not something GitHub redelivering would fix.
  if (!out.ok && out.discord === "no url" && decision.to === "admin") return json({ ok: true, sent: false, to: "admin", discord: out.discord, detail: out.detail });
  if (!out.ok) return json({ ok: false, sent: false, to: decision.to, discord: out.discord, detail: out.detail ?? null }, 502);
  return json({ ok: true, sent: true, to: decision.to, discord: out.discord, reason: decision.reason ?? null });
}

export default {
  fetch: (request, env, ctx) => handleRelay(request, env, ctx),
};
