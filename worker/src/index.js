/**
 * Webhook receiver and the cron recompute.
 *
 * This Worker is not behind Cloudflare Access, because GitHub cannot log in to
 * deliver a webhook, so it serves no dashboard data. The pages and the read API
 * are the app Worker's (app.js), which is. /api/health returns row counts only,
 * for the deploy check.
 *
 * GitHub gives a delivery ten seconds before it counts as failed, and a failing
 * endpoint eventually gets its subscription disabled. So the handler verifies,
 * writes, and returns.
 *
 * The cheap panels this delivery can move are then rebuilt through
 * `ctx.waitUntil`, which runs after the response has already gone back — so
 * they cost the delivery nothing and cannot fail one. Everything expensive
 * stays on the debounced cron. The line is drawn by measurement rather than by
 * category: ~68ms, ~55ms and ~12ms for the three of them against ~2.6 seconds
 * for analytics alone.
 */

import { handleEvent } from "./handlers.js";
import { INSTANT_EVENTS, markWritten, recompute, refreshInstant, TABLES } from "./recompute.js";
import { handleHealth, json } from "./reads.js";
import { redeliverFailed } from "./github.js";
import { verifyDreamPanel, verifyReleasePush } from "./verify.js";
import { checkRepoSettings, EventLog, logDelivery } from "./event-log.js";
import { checkPermissions, PERMISSION_EVENTS, Permissions, recordPermissionDelivery } from "./permissions.js";
import { verifySignature } from "./signature.js";
import { enqueueDevRequest } from "./dev-requests/worker/gtnh-dev-requests.mjs";
import { forwardReviewRequest } from "./dev-requests/worker/gtnh-review-requests.mjs";
import { PROPERTY_EVENTS, propertyAttribution } from "./property-history.js";
import { scanIfStale } from "./build-updates.js";
import { AdminMonitor, capture, monitor } from "./admin-monitor.js";

export { EventLog, Permissions, AdminMonitor };

// Cloudflare documents these D1 errors as transient and safe to retry. Every
// handler is an upsert, so running one twice writes the same rows.
const TRANSIENT = /network connection lost|storage caused object to be reset|reset because its code was updated|overloaded|internal error/i;

export async function withRetry(fn, attempts = 3, wait = (n) => 150 * n) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt >= attempts || !TRANSIENT.test(String(err))) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait(attempt)));
    }
  }
}

async function handleWebhook(request, env, ctx) {
  const secret = env.GITHUB_WEBHOOK_SECRET;
  if (!secret) return json({ error: "webhook secret not configured" }, 500);

  const rawBody = await request.text();
  const signature = request.headers.get("x-hub-signature-256");

  if (!(await verifySignature(secret, signature, rawBody))) {
    return json({ error: "bad signature" }, 401);
  }

  const event = request.headers.get("x-github-event") ?? "unknown";
  const delivery = request.headers.get("x-github-delivery") ?? "";

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return json({ error: "unparseable payload" }, 400);
  }

  // The ping GitHub sends when a webhook is first configured. Answering it is
  // how the App's settings page shows a green tick.
  if (event === "ping") {
    return json({ ok: true, pong: payload.zen ?? null });
  }

  // The permissions object goes first: if the delivery is from a change made on the
  // Permissions page, it says who made it, and the GitHub Logs line names them.
  const permission = Boolean(env.PERMISSIONS) && PERMISSION_EVENTS.has(event);
  if (ctx && (env.EVENT_LOG || permission)) {
    ctx.waitUntil((async () => {
      let by = null;
      if (permission) {
        by = await recordPermissionDelivery(env, event, payload, delivery)
          .then((r) => r?.attributed ?? null)
          .catch((err) => (console.error(JSON.stringify({ at: "permissions", delivery, error: String(err) })), null));
      } else if (PROPERTY_EVENTS.has(event)) {
        by = await propertyAttribution(env.DB, event, payload);
      }
      if (env.EVENT_LOG) {
        await logDelivery(env, event, payload, delivery, by ? { actor: `${by} via dashboard` } : {}).catch((err) =>
          console.error(JSON.stringify({ at: "eventLog", delivery, error: String(err) })),
        );
      }
    })());
  }

  const repo = payload.repository?.name ?? null;
  const action = payload.action ?? null;

  let result;
  let failure = null;
  try {
    result = await withRetry(() => handleEvent(env.DB, event, payload));
  } catch (err) {
    failure = String(err);
  }

  // A handler that threw partway may have written any of its tables, so a
  // failure stamps all of them. A skipped or ignored delivery only refreshed its
  // repo row, and the columns panels read there move through `repository`
  // deliveries. Letting those through kept the full recompute running on
  // nearly every cron tick.
  const wrote = failure !== null || !(result?.skipped || result?.ignored);

  if (wrote) {
    const tables = failure !== null ? TABLES : [result?.table ?? "repos"];
    await markWritten(env.DB, tables).catch((err) =>
      console.error(
        JSON.stringify({ at: "markWritten", delivery, error: String(err) }),
      ),
    );
  }

  if (failure) {
    // A 500, so GitHub records the delivery as failed. It used to be a 200, which
    // showed green on the App's delivery page while the row stayed wrong, and
    // nothing ever looked at it again. GitHub does not retry on its own;
    // `redeliverFailed` in the cron does, and it can only find what GitHub was
    // told had failed.
    console.error(
      JSON.stringify({ event, action, repo, delivery, error: failure }),
    );
    return json({ ok: false, event, error: "handler failed" }, 500);
  }

  console.log(JSON.stringify({ event, action, repo, delivery, result }));

  // The cards an admin watches while merging cost tens of milliseconds each, so
  // they are rebuilt now rather than at the next cron tick. `waitUntil` runs it
  // after this response has gone back to GitHub, so it cannot delay the
  // delivery or fail it — a webhook that keeps failing gets disabled, and
  // silently.
  //
  // The event is passed through rather than only gating on it: `refreshInstant`
  // rebuilds the panels this event can move and leaves the rest alone. A
  // `workflow_run` fires constantly and moves none of them.
  if (ctx && wrote && INSTANT_EVENTS.has(event)) {
    ctx.waitUntil(
      (async () => {
        if (event === "push" || event === "release") {
          await verifyReleasePush(env, repo).catch((err) =>
            console.warn(JSON.stringify({ compare: "pending", delivery, error: String(err) })),
          );
        }
        return refreshInstant(env, event, delivery);
      })().catch((err) =>
        console.error(
          JSON.stringify({ instant: "failed", delivery, error: String(err) }),
        ),
      ),
    );
  }

  // A 503 marks the delivery failed, so the cron's redelivery retries the queue.
  try {
    await withRetry(() => enqueueDevRequest(event, payload, env));
  } catch (err) {
    console.error(JSON.stringify({ at: "devRequests", delivery, error: String(err) }));
    return json({ ok: false, event, error: "Dev Requests queue unavailable" }, 503);
  }

  try {
    await forwardReviewRequest(event, payload, env);
  } catch (err) {
    console.error(JSON.stringify({ at: "reviewRequests", delivery, error: String(err) }));
    return json({ ok: false, event, error: "review requests failed" }, 503);
  }

  try {
    await withRetry(() => capture(env, event, payload, delivery));
  } catch {
    return json({ ok: false, error: "admin monitor unavailable" }, 503);
  }

  return json({ ok: true, event, action, repo, result });
}

// Each step runs whatever the one before it did, so a GitHub outage that stops
// the first two still leaves the panels being rebuilt.
export async function runCron(env) {
  const step = async (name, fn) => {
    try {
      const result = await fn();
      const log = result?.gaveUp ? console.error : console.log;
      log(JSON.stringify({ cron: name, result }));
    } catch (err) {
      console.error(JSON.stringify({ cron: name, error: String(err) }));
      if (["permissions", "settings", "redeliver"].includes(name)) {
        await monitor(env, "error", { scope: name }).catch(() => console.error("Monitor unavailable"));
      }
    }
  };
  await step("redeliver", () => redeliverFailed(env));
  await step("verify", () => verifyDreamPanel(env));
  await step("settings", () => checkRepoSettings(env));
  await step("recompute", () => recompute(env));
  await step("permissions", () => checkPermissions(env));
  await step("updates", () => scanIfStale(env));
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/webhook") {
      if (request.method !== "POST") return json({ error: "POST only" }, 405);
      return handleWebhook(request, env, ctx);
    }

    if (url.pathname === "/api/health") return handleHealth(env);

    return json({ error: "not found" }, 404);
  },

  async scheduled(event, env, ctx) {
    if (event.cron === "* * * * *") ctx.waitUntil(monitor(env, "tick"));
    else ctx.waitUntil(runCron(env));
  },
};
