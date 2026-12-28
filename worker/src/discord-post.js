const MAX_WAIT_MS = 4000;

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
    return { ok: false, discord: res.status, wait, detail: parsed?.message ?? text.slice(0, 200) };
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
