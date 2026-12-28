import { verifySignature } from "./signature.js";
import { summarise } from "./event-log.js";
import { factsOf, forcedToDefault, RELAY_NAME } from "./relay-rules.js";
import { adminCard, pingMessage, withPing } from "./admin-cards.js";
import { DiscordRelay } from "./discord-relay.js";
import { forward, postCard } from "./discord-post.js";

export { DiscordRelay };
export { forward, postCard, discordTarget, plainTarget } from "./discord-post.js";

const FEEDS = {
  "/": { hook: "public", secret: (env) => env.GITHUB_WEBHOOK_SECRET },
  "/admin": { hook: "admin", secret: (env) => env.GITHUB_ADMIN_WEBHOOK_SECRET || env.GITHUB_WEBHOOK_SECRET },
};

const json = (body, status = 200) => Response.json(body, { status });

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
        body: JSON.stringify({ id: delivery, hookId, at: new Date().toISOString(), facts, ...summary, message: card?.message }),
      });
      if (res.ok) decision = await res.json();
      else console.error(JSON.stringify({ at: "decide", feed: feed.hook, delivery, status: res.status }));
    } catch (err) {
      console.error(JSON.stringify({ at: "decide", feed: feed.hook, delivery, error: String(err) }));
    }
  }

  const base = { feed: feed.hook, event, action: facts.action, repo: facts.repo, delivery };
  if (decision.queued) return json({ ok: true, queued: true, to: "admin" });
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
    if (!out.ok || pinged?.ok === false) {
      const retry = {
        id: decision.id, event, to: decision.to, repo: facts.repo, ping,
        text: summary.text, pingOnly: out.ok,
        message: inCard ? withPing(card.message, ping) : null,
        // Avoid retaining oversized public payloads in SQLite.
        github: !inCard && !out.ok && raw.length < 200000 ? { event, delivery, raw } : null,
      };
      const res = await stub.fetch("https://relay/retry", { method: "POST", body: JSON.stringify(retry) });
      if (res.ok) return json({ ok: true, queued: true, to: decision.to });
    }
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
