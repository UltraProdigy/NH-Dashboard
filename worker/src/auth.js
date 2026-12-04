/**
 * The main dashboard's own GitHub sign-in.
 *
 * GitHub only says who someone is. What they may see comes from member_access,
 * which the recompute keeps in step with the Permissions snapshot, matched on
 * the numeric GitHub user id so a renamed or reused login can't inherit a tier.
 * The OAuth App asks for no scopes, and its token is revoked as soon as /user
 * has answered; it is never stored. A session is a random token in a __Host-
 * cookie, and D1 holds only its SHA-256.
 */

import { TIERS } from "./access-sets.js";

const SESSION_MS = 7 * 24 * 3600_000;
const SIGNIN_MS = 10 * 60_000;
const FRESH_MS = 24 * 3600_000;
const MAX_SESSIONS = 5;
const SESSION = "__Host-session";
const SIGNIN = "__Host-signin";
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
const LOGIN = /^(?!-)[A-Za-z0-9-]{1,39}(?<!-)$/;
const UA = "nh-dashboard";

export const PUBLIC_VIEWER = Object.freeze({ tier: "public", login: null, signedIn: false });

const encoder = new TextEncoder();
const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const random = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const sha256 = async (text) => new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
const hex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
export const sessionId = async (token) => hex(await sha256(token));

function sameText(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function readCookie(request, name) {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return null;
}

const setCookie = (name, value, ms) =>
  `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ms / 1000)}`;
export const clearSession = () => setCookie(SESSION, "", 0);

function redirect(to, cookies = [], status = 302) {
  const headers = new Headers({ location: to, "cache-control": "private, no-store", "referrer-policy": "no-referrer" });
  for (const c of cookies) headers.append("set-cookie", c);
  return new Response(null, { status, headers });
}

const oauthReady = (env) => Boolean(env.GITHUB_OAUTH_CLIENT_ID && env.GITHUB_OAUTH_CLIENT_SECRET);

let fresh = null;

export function resetAuth() {
  fresh = null;
}

// Signing in counts only while the snapshot behind member_access is under a
// day old. Kept a minute per isolate.
async function accessFresh(DB, now) {
  if (!fresh || now - fresh.at > 60_000 || now < fresh.at) {
    const row = await DB.prepare("SELECT value FROM meta WHERE key = 'access_read_at'").first();
    fresh = { at: now, readAt: Date.parse(row?.value ?? "") };
  }
  return now - fresh.readAt < FRESH_MS;
}

/**
 * Who is asking: `{ tier, login, signedIn, admin?, setKey?, note?, stale? }`.
 * Anything doubtful is the public tier. `stale` means the cookie should go.
 */
export async function viewerOf(request, env, now = Date.now()) {
  const token = readCookie(request, SESSION);
  if (token == null) return PUBLIC_VIEWER;
  if (!TOKEN.test(token)) return { ...PUBLIC_VIEWER, stale: true };
  const row = await env.DB.prepare(
    `SELECT s.login, s.expires_at, m.tier, m.set_key
       FROM sessions s LEFT JOIN member_access m ON m.user_id = s.user_id AND m.tier IS NOT NULL
      WHERE s.id = ? LIMIT 1`,
  ).bind(await sessionId(token)).first();
  if (!row || !(Date.parse(row.expires_at) > now)) return { ...PUBLIC_VIEWER, stale: true };
  const signedIn = { login: row.login, signedIn: true };
  if (!TIERS.includes(row.tier)) return { ...signedIn, tier: "public", note: "not-member" };
  if (!(await accessFresh(env.DB, now))) return { ...signedIn, tier: "public", note: "unavailable" };
  const admin = row.tier === "admin";
  return { ...signedIn, tier: admin ? "developer" : row.tier, ...(admin && { admin: true }), setKey: row.set_key };
}

async function login(env, url) {
  if (!oauthReady(env)) return redirect("/?signin=unavailable");
  const state = random();
  const verifier = random();
  const to = new URL("https://github.com/login/oauth/authorize");
  to.search = new URLSearchParams({
    client_id: env.GITHUB_OAUTH_CLIENT_ID,
    redirect_uri: `${url.origin}/auth/callback`,
    state,
    code_challenge: b64url(await sha256(verifier)),
    code_challenge_method: "S256",
    allow_signup: "false",
  });
  return redirect(to.href, [setCookie(SIGNIN, `${state}.${verifier}`, SIGNIN_MS)]);
}

async function revoke(env, token, fetchImpl) {
  await fetchImpl(`https://api.github.com/applications/${env.GITHUB_OAUTH_CLIENT_ID}/token`, {
    method: "DELETE",
    headers: {
      authorization: `Basic ${btoa(`${env.GITHUB_OAUTH_CLIENT_ID}:${env.GITHUB_OAUTH_CLIENT_SECRET}`)}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": UA,
    },
    body: JSON.stringify({ access_token: token }),
  });
}

async function gitHubUser(env, ctx, code, verifier, redirectUri, fetchImpl) {
  const res = await fetchImpl("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": UA },
    body: JSON.stringify({
      client_id: env.GITHUB_OAUTH_CLIENT_ID,
      client_secret: env.GITHUB_OAUTH_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || typeof out.access_token !== "string") throw new Error(`token ${res.status} ${out.error ?? ""}`);
  try {
    const me = await fetchImpl("https://api.github.com/user", {
      headers: {
        authorization: `Bearer ${out.access_token}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": UA,
      },
    });
    if (!me.ok) throw new Error(`user ${me.status}`);
    const user = await me.json();
    if (!Number.isInteger(user.id) || user.id <= 0 || !LOGIN.test(user.login ?? "")) throw new Error("user without id or login");
    return { id: user.id, login: user.login };
  } finally {
    ctx.waitUntil(revoke(env, out.access_token, fetchImpl).catch(() => {}));
  }
}

async function callback(request, env, ctx, url, now, fetchImpl) {
  const clear = setCookie(SIGNIN, "", 0);
  const fail = (why) => redirect(`/?signin=${why}`, [clear]);
  const [state, verifier, extra] = (readCookie(request, SIGNIN) ?? "").split(".");
  if (extra !== undefined || !TOKEN.test(state ?? "") || !TOKEN.test(verifier ?? "")) return fail("failed");
  if (!sameText(state, url.searchParams.get("state") ?? "")) return fail("failed");
  const code = url.searchParams.get("code");
  if (url.searchParams.has("error") || !code) return fail("cancelled");
  if (!oauthReady(env)) return fail("unavailable");

  let user;
  try {
    user = await gitHubUser(env, ctx, code, verifier, `${url.origin}/auth/callback`, fetchImpl);
  } catch (err) {
    console.error(JSON.stringify({ at: "auth", step: "callback", error: String(err) }));
    return fail("failed");
  }
  if (!(await accessFresh(env.DB, now))) return fail("unavailable");
  const member = await env.DB.prepare("SELECT tier FROM member_access WHERE user_id = ? AND tier IS NOT NULL LIMIT 1")
    .bind(user.id).first();
  if (!member || !TIERS.includes(member.tier)) return fail("not-member");

  const token = random();
  const old = readCookie(request, SESSION);
  const at = new Date(now).toISOString();
  const statements = [
    env.DB.prepare("INSERT INTO sessions (id, user_id, login, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .bind(await sessionId(token), user.id, user.login, at, new Date(now + SESSION_MS).toISOString()),
    env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(at),
    env.DB.prepare(
      `DELETE FROM sessions WHERE user_id = ? AND id NOT IN
         (SELECT id FROM sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT ${MAX_SESSIONS})`,
    ).bind(user.id, user.id),
  ];
  if (old && TOKEN.test(old)) statements.push(env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(await sessionId(old)));
  for (const s of statements) await s.run();
  return redirect("/", [clear, setCookie(SESSION, token, SESSION_MS)]);
}

async function logout(request, env, url) {
  if (request.headers.get("origin") !== url.origin) {
    return new Response(JSON.stringify({ error: "cross-origin" }), {
      status: 403,
      headers: { "content-type": "application/json", "cache-control": "private, no-store" },
    });
  }
  const token = readCookie(request, SESSION);
  if (token && TOKEN.test(token)) await env.DB.prepare("DELETE FROM sessions WHERE id = ?").bind(await sessionId(token)).run();
  return redirect("/", [clearSession()], 303);
}

const AUTH_ROUTES = { "/auth/login": "GET", "/auth/callback": "GET", "/auth/logout": "POST" };

export async function handleAuth(request, env, ctx, { now = Date.now(), fetchImpl = fetch } = {}) {
  const url = new URL(request.url);
  const method = AUTH_ROUTES[url.pathname];
  const plain = (body, status) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "private, no-store" } });
  if (!method) return plain({ error: "not found" }, 404);
  if (request.method !== method) return plain({ error: `${method} only` }, 405);
  if (url.pathname === "/auth/login") return login(env, url);
  if (url.pathname === "/auth/logout") return logout(request, env, url);
  return callback(request, env, ctx, url, now, fetchImpl);
}
