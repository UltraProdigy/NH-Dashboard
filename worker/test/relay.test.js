/**
 *   node --experimental-sqlite worker/test/relay.test.js
 */

import { DatabaseSync } from "node:sqlite";
import { decider, EMPTY_RULES, factsOf, forcedToDefault, normalizePings, normalizeRules, RELAY_NAME } from "../src/relay-rules.js";
import { adminCard, level } from "../src/admin-cards.js";
import { DiscordRelay, KEEP_DELIVERIES } from "../src/discord-relay.js";
import { discordTarget, forward, handleRelay, plainTarget } from "../src/relay.js";
import { handleApp } from "../src/app.js";
import { HOOK_TTL_MS, readHook, webhookState } from "../src/webhook-admin.js";

let pass = 0, fail = 0;
const check = (n, ok, d = "") => {
  ok ? (pass++, console.log("  ok    " + n))
     : (fail++, console.log("  FAIL  " + n + (d ? " — " + d : "")));
};

const REPO = { name: "GT5-Unofficial", private: false, default_branch: "master", html_url: "https://github.com/GTNewHorizons/GT5-Unofficial" };
const HUMAN = { login: "Dream-Master", type: "User" };
const pr = (action, extra = {}) => ({ action, repository: REPO, sender: HUMAN, pull_request: { number: 1, title: "Fix", html_url: "https://github.com/x/1", ...extra } });

console.log("\nrules\n");
{
  const n = normalizeRules({
    repos: [" Foo-Bar ", "", "foo-bar", "Not a repo!", "Angelica"],
    senders: ["Renovate[bot]", "renovate[bot]", " "],
    skipPrivate: true,
    skipBots: "yes",
    pushBranches: "nonsense",
    events: { push: { off: true }, pull_request: { drop: ["labeled", "labeled", "BAD ACTION", "edited"] }, "Not An Event": { off: true }, issues: { drop: [] } },
    repoEvents: { Angelica: { events: { release: { off: true }, issues: { drop: ["labeled"] } } }, angelica: { events: {} }, "bad name!": { events: {} }, Empty: {} },
  });
  check("excluded repos are trimmed, deduped regardless of case, and must be repo names", JSON.stringify(n.repos) === JSON.stringify(["Foo-Bar", "Angelica"]), JSON.stringify(n.repos));
  check("senders are deduped regardless of case", n.senders.length === 1, JSON.stringify(n.senders));
  check("only a real true turns a switch on", n.skipBots === false);
  check("the private-repo switch is gone", !("skipPrivate" in n));
  check("an unknown push setting falls back to all branches", n.pushBranches === "all");
  check("bad event and action names are dropped", !("Not An Event" in n.events) && JSON.stringify(n.events.pull_request.drop) === JSON.stringify(["edited", "labeled"]));
  check("an event with nothing dropped isn't stored", !("issues" in n.events));
  check("a repo's own events are normalised the same way", JSON.stringify(n.repoEvents.Angelica) === JSON.stringify({ events: { issues: { drop: ["labeled"] }, release: { off: true } } }), JSON.stringify(n.repoEvents));
  check("one override per repo, whatever the case, and only for real repo names", Object.keys(n.repoEvents).join() === "Angelica,Empty", Object.keys(n.repoEvents).join());
  check("an override with no changes is kept, so the repo can be left on its own list", JSON.stringify(n.repoEvents.Empty) === JSON.stringify({ events: {} }));
  check("junk normalises to the empty rules", JSON.stringify(normalizeRules("junk")) === JSON.stringify(normalizeRules(EMPTY_RULES)));
}

console.log("\nfacts\n");
{
  check("a merged PR is action merged", factsOf("pull_request", pr("closed", { merged: true })).action === "merged");
  check("a closed unmerged PR stays closed", factsOf("pull_request", pr("closed", { merged: false })).action === "closed");
  check("an App sender is a bot", factsOf("issues", { action: "opened", repository: REPO, sender: { login: "nh-org-manager[bot]", type: "Bot" } }).bot);
  check("renovate is a bot by name", factsOf("issues", { action: "opened", repository: REPO, sender: { login: "renovate", type: "User" } }).bot);
  check("a person isn't", !factsOf("issues", { action: "opened", repository: REPO, sender: HUMAN }).bot);
  const p = factsOf("push", { ref: "refs/heads/feature", repository: REPO, sender: HUMAN });
  check("a push carries its ref and the default branch", p.ref === "refs/heads/feature" && p.defaultBranch === "master" && p.action === null);
  check("a private repo is flagged", factsOf("push", { ref: "refs/heads/master", repository: { ...REPO, private: true } }).private);
}

console.log("\ndecisions\n");
{
  const f = (event, payload) => factsOf(event, payload);
  const everything = decider(EMPTY_RULES);
  check("with no rules everything is sent", everything(f("pull_request", pr("labeled"))).to === "public" && everything(f("watch", { action: "started", repository: REPO })).to === "public");

  const d = decider({
    repos: ["Foo-Bar"],
    skipBots: true,
    senders: ["Some-Spammer"],
    pushBranches: "default",
    events: { watch: { off: true }, pull_request: { drop: ["labeled", "closed"] } },
    repoEvents: { Angelica: { events: { issues: { off: true } } }, "Quiet-Repo": { events: { pull_request: { drop: ["opened"] } } } },
  });
  const reason = (event, payload) => d(f(event, payload)).reason;
  const at = (name) => ({ ...REPO, name });
  check("an event turned off is dropped", reason("watch", { action: "started", repository: REPO, sender: HUMAN }) === "event off");
  check("a dropped action is dropped", reason("pull_request", pr("labeled")) === "action off");
  check("dropping closed doesn't drop merges", d(f("pull_request", pr("closed", { merged: true }))).to === "public");
  check("an unmentioned action is sent", d(f("pull_request", pr("opened"))).to === "public");
  check("an unticked repo is dropped", reason("issues", { action: "opened", repository: at("Foo-Bar"), sender: HUMAN }) === "repo excluded");
  check("repo names ignore case", reason("issues", { action: "opened", repository: at("foo-bar"), sender: HUMAN }) === "repo excluded");
  check("an unticked repo name is matched exactly, not as a prefix", d(f("issues", { action: "opened", repository: at("Foo-Bar-Two"), sender: HUMAN })).to === "public");
  check("a repo with its own events uses them", reason("issues", { action: "opened", repository: at("Angelica"), sender: HUMAN }) === "event off for repo");
  check("its own list replaces the default one", d(f("watch", { action: "started", repository: at("Angelica"), sender: HUMAN })).to === "public" && d(f("pull_request", { ...pr("labeled"), repository: at("Angelica") })).to === "public");
  check("an action off for one repo", reason("pull_request", { ...pr("opened"), repository: at("quiet-repo") }) === "action off for repo");
  check("other repos still use the default", d(f("issues", { action: "opened", repository: REPO, sender: HUMAN })).to === "public");
  check("a private repo isn't dropped for being private", d(f("issues", { action: "opened", repository: { ...REPO, private: true }, sender: HUMAN })).to === "public");
  check("a listed sender is dropped, whatever the case", reason("issues", { action: "opened", repository: REPO, sender: { login: "some-spammer" } }) === "sender excluded");
  check("a bot is dropped", reason("issues", { action: "opened", repository: REPO, sender: { login: "dependabot[bot]", type: "Bot" } }) === "bot");
  check("a push to another branch is dropped", reason("push", { ref: "refs/heads/feature", repository: REPO, sender: HUMAN }) === "not the default branch");
  check("a push to the default branch is sent", d(f("push", { ref: "refs/heads/master", repository: REPO, sender: HUMAN })).to === "public");
  check("a tag push is sent", d(f("push", { ref: "refs/tags/2.8.0", repository: REPO, sender: HUMAN })).to === "public");
  check("an event with no repo isn't dropped by repo rules", d(f("organization", { action: "member_added", sender: HUMAN })).to === "public");
  check("an event nobody listed is sent", d(f("sponsorship", { action: "created", repository: REPO, sender: HUMAN })).to === "public");
}

function fakeRelay() {
  const db = new DatabaseSync(":memory:");
  const ctx = {
    storage: {
      sql: {
        exec(q, ...b) {
          const st = db.prepare(q);
          if (/^\s*SELECT/i.test(q)) { const rows = st.all(...b); return { toArray: () => rows }; }
          st.run(...b);
          return { toArray: () => [] };
        },
      },
    },
  };
  return new DiscordRelay(ctx, {});
}

const stubFor = (obj) => ({ fetch: (url, init) => obj.fetch(new Request(url, init)) });

const call = (obj, path, method = "GET", body) =>
  obj.fetch(new Request(`https://relay${path}`, { method, body: body === undefined ? undefined : JSON.stringify(body) }));

console.log("\nthe Durable Object\n");
{
  const obj = fakeRelay();
  let state = await (await call(obj, "/state")).json();
  check("it starts with no rules and nothing logged", state.updatedAt === null && state.deliveries.length === 0 && JSON.stringify(state.rules) === JSON.stringify(normalizeRules(EMPTY_RULES)));

  const facts = factsOf("pull_request", pr("labeled"));
  let res = await (await call(obj, "/decide", "POST", { id: "d1", at: "2026-11-14T12:00:00Z", facts, text: "labeled PR #1", url: "https://github.com/x/1" })).json();
  check("with no rules it goes to the public channel", res.to === "public" && res.logged === true && res.id === "d1");

  const saved = await call(obj, "/rules", "PUT", { rules: { events: { pull_request: { drop: ["labeled"] } } }, base: null, by: "admin@example.com", at: "2026-11-14T12:01:00Z" });
  state = await saved.json();
  check("saving returns the new rules and who saved them", saved.status === 200 && state.updatedBy === "admin@example.com" && state.rules.events.pull_request.drop[0] === "labeled");

  const stale = await call(obj, "/rules", "PUT", { rules: {}, base: null, by: "someone-else" });
  const staleBody = await stale.json();
  check("saving over someone else's change is refused", stale.status === 409 && staleBody.updatedBy === "admin@example.com");

  res = await (await call(obj, "/decide", "POST", { id: "d2", facts })).json();
  check("a saved rule applies to the very next delivery, mirrored to admin", res.to === "admin" && res.reason === "action off");

  await call(obj, "/outcome", "POST", { id: "d1", discord: 429, detail: "You are being rate limited." });
  state = await (await call(obj, "/state")).json();
  const d1 = state.deliveries.find((d) => d.id === "d1");
  check("deliveries come back newest first", state.deliveries[0].id === "d2");
  check("Discord's answer is recorded on the delivery", d1.discord === 429 && d1.detail === "You are being rate limited.");
  check("a mirrored delivery waits on Discord too", state.deliveries[0].discord === "pending" && state.deliveries[0].reason === "action off" && state.deliveries[0].to === "admin");
  check("the entry keeps the facts the preview needs", d1.event === "pull_request" && d1.action === "labeled" && d1.repo === "GT5-Unofficial" && d1.text === "labeled PR #1");

  for (let i = 0; i < KEEP_DELIVERIES + 20; i++) await call(obj, "/decide", "POST", { id: `bulk-${i}`, facts });
  state = await (await call(obj, "/state")).json();
  check(`only the last ${KEEP_DELIVERIES} are kept`, state.deliveries.length === KEEP_DELIVERIES && state.deliveries[0].id === `bulk-${KEEP_DELIVERIES + 19}`);

  res = await (await call(obj, "/decide", "POST", { facts: null })).json();
  check("a malformed decide request goes to admin, never public", res.to === "admin" && res.logged === false);
}

console.log("\nDiscord\n");
{
  check("/github is added to the URL", discordTarget("https://discord.com/api/webhooks/1/abc") === "https://discord.com/api/webhooks/1/abc/github");
  check("an URL that already ends in /github is left alone", discordTarget("https://discord.com/api/webhooks/1/abc/github/") === "https://discord.com/api/webhooks/1/abc/github");
  check("a thread id survives", discordTarget("https://discord.com/api/webhooks/1/abc?thread_id=9") === "https://discord.com/api/webhooks/1/abc/github?thread_id=9");
  check("no URL is no target", discordTarget("") === null && discordTarget("not a url") === null);

  const env = { DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/abc" };
  let calls = [];
  let slept = 0;
  const responses = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return responses.shift() ?? new Response(null, { status: 204 });
  };
  const sleep = async (ms) => { slept += ms; };

  responses.push(Response.json({ message: "You are being rate limited.", retry_after: 1.2 }, { status: 429 }));
  let out = await forward(env.DISCORD_WEBHOOK_URL, { event: "push", delivery: "x", raw: "{}" }, { fetchImpl, sleep });
  check("a short rate limit is waited out and retried once", out.ok && calls.length === 2 && slept === 1200, JSON.stringify(out));

  calls = []; slept = 0;
  responses.push(Response.json({ message: "slow down", retry_after: 30 }, { status: 429 }));
  out = await forward(env.DISCORD_WEBHOOK_URL, { event: "push", delivery: "x", raw: "{}" }, { fetchImpl, sleep });
  check("a long rate limit is reported instead of waited out", !out.ok && out.discord === 429 && calls.length === 1 && slept === 0);

  calls = [];
  responses.push(Response.json({ message: "slow down", retry_after: 1 }, { status: 429 }), Response.json({ message: "still" , retry_after: 1 }, { status: 429 }));
  out = await forward(env.DISCORD_WEBHOOK_URL, { event: "push", delivery: "x", raw: "{}" }, { fetchImpl, sleep });
  check("it only retries once", !out.ok && calls.length === 2);

  out = await forward(undefined, { event: "push", raw: "{}" }, { fetchImpl, sleep });
  check("without a Discord URL it says so", !out.ok && out.discord === "no url");
}

const SECRET = "relay-secret";
const ADMIN_URL = "https://discord.com/api/webhooks/2/admin";
async function sign(body) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return "sha256=" + [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function relayEnv(obj, extra = {}) {
  return {
    GITHUB_WEBHOOK_SECRET: SECRET,
    DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/abc",
    RELAY: obj && { idFromName: (n) => n, get: (id) => (id === RELAY_NAME ? stubFor(obj) : null) },
    ...extra,
  };
}

async function deliver(env, event, payload, { signature, fetchImpl, path = "/" } = {}) {
  const raw = JSON.stringify(payload);
  const waits = [];
  const req = new Request(`https://nh-discord-relay.gtnh.workers.dev${path}`, {
    method: "POST",
    headers: { "x-github-event": event, "x-github-delivery": `del-${Math.random()}`, "x-hub-signature-256": signature ?? (await sign(raw)), "user-agent": "GitHub-Hookshot/abc123" },
    body: raw,
  });
  const res = await handleRelay(req, env, { waitUntil: (p) => waits.push(p) }, { fetchImpl, sleep: async () => {} });
  await Promise.all(waits);
  return { status: res.status, body: await res.json(), raw };
}

console.log("\nthe relay Worker\n");
{
  const obj = fakeRelay();
  await call(obj, "/rules", "PUT", { rules: { events: { watch: { off: true } } }, base: null, by: "a" });
  let sent = [];
  const fetchImpl = async (url, init) => { sent.push({ url, init }); return new Response(null, { status: 204 }); };
  const env = relayEnv(obj);

  let r = await deliver(env, "issues", { action: "opened", repository: REPO, sender: HUMAN, issue: { number: 3, title: "Crash" } }, { signature: "sha256=" + "0".repeat(64), fetchImpl });
  check("a bad signature is a 401 and nothing is sent", r.status === 401 && sent.length === 0);

  r = await deliver(env, "ping", { zen: "Keep it logically awesome.", hook_id: 4242, hook: { events: ["push", "pull_request", "issues"], active: true } }, { fetchImpl });
  check("a ping is answered and not forwarded", r.status === 200 && r.body.pong && sent.length === 0);
  let hookState = (await (await call(obj, "/state")).json()).hook;
  check("the ping's event list is kept as the webhook's events", hookState?.source === "ping" && hookState.id === "4242" && hookState.events.join() === "push,pull_request,issues", JSON.stringify(hookState));

  r = await deliver(env, "watch", { action: "started", repository: REPO, sender: HUMAN }, { fetchImpl });
  check("with no admin channel set, a dropped event goes nowhere", r.status === 200 && r.body.sent === false && r.body.reason === undefined && r.body.to === "admin" && sent.length === 0, JSON.stringify(r.body));

  r = await deliver(env, "issues", { action: "opened", repository: REPO, sender: HUMAN, issue: { number: 3, title: "Crash", html_url: "https://github.com/GTNewHorizons/GT5-Unofficial/issues/3" } }, { fetchImpl });
  const hit = sent[0];
  check("an allowed event is forwarded to /github", r.status === 200 && r.body.sent && hit?.url === "https://discord.com/api/webhooks/1/abc/github");
  check("the body is GitHub's bytes, untouched", hit?.init.body === r.raw);
  check("the event and user agent headers go with it", hit?.init.headers["x-github-event"] === "issues" && hit?.init.headers["user-agent"] === "GitHub-Hookshot/abc123");

  const state = await (await call(obj, "/state")).json();
  const top = state.deliveries[0];
  check("the delivery is logged with Discord's answer", top.event === "issues" && top.to === "public" && top.discord === 204);
  check("and with a readable summary", /opened issue #3/.test(top.text ?? ""), top.text);

  r = await deliver(env, "issues", { action: "opened", repository: REPO, sender: HUMAN }, { fetchImpl: async () => new Response("bad", { status: 400 }) });
  check("a Discord failure is a failure for GitHub too", r.status === 502 && r.body.discord === 400);

  sent = [];
  const broken = { fetch: async () => { throw new Error("object reset"); } };
  r = await deliver(relayEnv(broken), "watch", { action: "started", repository: REPO, sender: HUMAN }, { fetchImpl });
  check("if the rules can't be read and there's no admin channel, nothing is sent", r.status === 200 && !r.body.sent && r.body.reason === "rules unavailable" && sent.length === 0);

  sent = [];
  r = await deliver(relayEnv(broken, { DISCORD_ADMIN_WEBHOOK_URL: ADMIN_URL }), "watch", { action: "started", repository: REPO, sender: HUMAN }, { fetchImpl });
  check("with one, it goes to the admin channel and never the public one", r.status === 200 && r.body.to === "admin" && sent.length === 1 && sent[0].url === `${ADMIN_URL}/github`);

  sent = [];
  r = await deliver(relayEnv(null, { DISCORD_ADMIN_WEBHOOK_URL: ADMIN_URL }), "watch", { action: "started", repository: REPO, sender: HUMAN }, { fetchImpl });
  check("and the same without the binding", r.status === 200 && sent.length === 1 && sent[0].url === `${ADMIN_URL}/github`);

  r = await deliver(env, "issues", { action: "opened", repository: REPO }, { fetchImpl, path: "/other" });
  check("only / and /admin are served", r.status === 404);

  const res = await handleRelay(new Request("https://nh-discord-relay.gtnh.workers.dev/"), env, {});
  check("GET is refused", res.status === 405);
  const noSecret = await deliver(relayEnv(obj, { GITHUB_WEBHOOK_SECRET: "" }), "issues", { action: "opened" }, { fetchImpl });
  check("without a secret nothing is accepted", noSecret.status === 500);
}

console.log("\nthe dashboard's API\n");
{
  const obj = fakeRelay();
  await call(obj, "/decide", "POST", { id: "a", facts: factsOf("pull_request", pr("labeled")) });
  await call(obj, "/decide", "POST", { id: "b", facts: factsOf("issues", { action: "opened", repository: REPO, sender: HUMAN }) });
  const ns = { idFromName: (n) => n, get: () => stubFor(obj) };
  const env = (role, extra = {}) => ({ DEV_ROLE: role, DISCORD_RELAY: ns, ...extra });
  const app = async (path, { role = "admin", method = "GET", body, origin = "http://localhost:8787", e } = {}) => {
    const headers = { origin };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await handleApp(new Request(`http://localhost:8787${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), e ?? env(role), { waitUntil() {} });
    return { status: res.status, body: await res.json().catch(() => null) };
  };

  check("a member can't read the webhook rules", (await app("/api/webhook", { role: "member" })).status === 403);
  check("a member can't save them", (await app("/api/webhook/rules", { role: "member", method: "POST", body: { rules: {} } })).status === 403);
  const got = await app("/api/webhook");
  check("an admin gets the rules and the log", got.status === 200 && got.body.deliveries.length === 2 && got.body.rules.pushBranches === "all");
  check("and is told why the webhook's events couldn't be read", /GH_APP_PRIVATE_KEY/.test(got.body.hook?.error ?? ""), JSON.stringify(got.body.hook));
  check("re-reading the webhook is POST only", (await app("/api/webhook/hook")).status === 405);
  check("an admin can ask for a re-read", (await app("/api/webhook/hook", { method: "POST" })).status === 200);

  const pv = await app("/api/webhook/preview", { method: "POST", body: { rules: { events: { pull_request: { drop: ["labeled"] } } } } });
  check("the preview re-decides the log against unsaved rules", pv.status === 200 && pv.body.decisions.a.to === "admin" && pv.body.decisions.b.to === "public", JSON.stringify(pv.body.decisions));
  const after = await app("/api/webhook");
  check("and saves nothing", after.body.updatedAt === null);

  check("a save from another origin is refused", (await app("/api/webhook/rules", { method: "POST", body: { rules: {} }, origin: "https://evil.example" })).status === 403);
  check("saving is POST only", (await app("/api/webhook/rules", { method: "PUT", body: { rules: {} } })).status === 405);
  const saved = await app("/api/webhook/rules", { method: "POST", body: { rules: { skipBots: true }, base: null } });
  check("an admin can save, and the save is signed", saved.status === 200 && saved.body.rules.skipBots === true && saved.body.updatedBy === "dev@localhost");
  const again = await app("/api/webhook/rules", { method: "POST", body: { rules: { skipBots: false }, base: null } });
  check("a save on stale rules is a 409", again.status === 409);
  check("an empty save is a 400", (await app("/api/webhook/rules", { method: "POST", body: {} })).status === 400);
  check("without the binding the API says so", (await app("/api/webhook", { e: { DEV_ROLE: "admin" } })).status === 503);
  check("an unknown webhook path is a 404", (await app("/api/webhook/nope", { method: "POST", body: {} })).status === 404);
}

console.log("\nreading the webhook's events\n");
{
  const obj = fakeRelay();
  await call(obj, "/decide", "POST", { id: "x", hookId: 777, facts: factsOf("push", { ref: "refs/heads/master", repository: REPO }) });
  let hook = (await (await call(obj, "/state")).json()).hook;
  check("a delivery's hook id is remembered", hook?.id === "777" && hook.events === null, JSON.stringify(hook));

  const HOOK = { id: 777, active: true, events: ["push", "release"], config: { url: "https://nh-discord-relay.gtnh.workers.dev/" } };
  const calls = [];
  const github = (routes) => async (url, init) => {
    calls.push(url);
    for (const [pattern, res] of routes) if (url.includes(pattern)) return typeof res === "function" ? res() : res;
    return new Response("", { status: 404 });
  };
  const env = { GITHUB_ORG: "GTNewHorizons", DISCORD_RELAY: { idFromName: (n) => n, get: () => stubFor(obj) } };

  let read = await readHook(env, "777", { token: "t", fetchImpl: github([["/hooks/777", () => Response.json(HOOK)]]) });
  check("the hook is read by id when one is known", read.source === "github" && read.events.join() === "push,release" && read.id === "777");

  calls.length = 0;
  read = await readHook(env, null, { token: "t", fetchImpl: github([["/hooks?", () => Response.json([{ id: 1, config: { url: "https://discord.com/api/webhooks/1/x/github" }, events: ["*"] }, HOOK])]]) });
  check("without an id it finds the hook pointing at the relay", read.id === "777" && calls.length === 1);

  read = await readHook(env, null, { token: "t", fetchImpl: github([["/hooks?", () => Response.json([{ id: 1, config: { url: "https://discord.com/x" } }])]]) });
  check("no hook pointing at the relay says so", /No org webhook points/.test(read.error ?? ""));
  const both = github([["/hooks?", () => Response.json([{ id: 8, config: { url: "https://nh-discord-relay.gtnh.workers.dev/admin" }, events: ["label"] }, HOOK])]]);
  read = await readHook(env, null, { token: "t", fetchImpl: both, feed: "admin" });
  check("the admin feed finds the hook pointing at /admin", read.id === "8" && read.events.join() === "label");
  read = await readHook(env, null, { token: "t", fetchImpl: both });
  check("and the public feed doesn't mistake it for its own", read.id === "777");

  read = await readHook(env, "777", { token: "t", fetchImpl: github([["/hooks", () => new Response("{}", { status: 403 })]]) });
  check("a 403 names the permission DashBot needs", /Webhooks: Read-only/.test(read.error ?? ""), read.error);

  read = await readHook(env, null);
  check("without the App key it says so", /GH_APP_PRIVATE_KEY/.test(read.error ?? ""));

  const t0 = new Date("2026-11-14T12:00:00Z");
  calls.length = 0;
  const ok = github([["/hooks/777", () => Response.json(HOOK)]]);
  let st = await webhookState(env, { token: "t", fetchImpl: ok, now: t0 });
  check("the first page load reads the hook and stores it", st.body.hook.source === "github" && st.body.hook.events.join() === "push,release" && st.body.hook.readAt === t0.toISOString() && calls.length === 1);
  st = await webhookState(env, { token: "t", fetchImpl: ok, now: new Date(t0.getTime() + 60_000) });
  check("a page load within ten minutes doesn't call GitHub again", calls.length === 1 && st.body.hook.events.length === 2);
  st = await webhookState(env, { token: "t", fetchImpl: github([["/hooks", () => new Response("{}", { status: 403 })]]), now: new Date(t0.getTime() + HOOK_TTL_MS + 1) });
  check("a failed re-read keeps the last known events and shows the error", st.body.hook.events.join() === "push,release" && /Webhooks/.test(st.body.hook.error ?? ""));
  st = await webhookState(env, { token: "t", fetchImpl: ok, forceHook: true, now: new Date(t0.getTime() + HOOK_TTL_MS + 2) });
  check("a forced re-read clears the error", st.body.hook.error === null && st.body.hook.source === "github");
}


console.log("\nthe admin mirror\n");
{
  const n = normalizeRules({ mirror: { on: "no", skip: ["bots", "nonsense", "repos", "bots"] } });
  check("the mirror is on unless switched off with a real false", n.mirror.on === true && normalizeRules({ mirror: { on: false } }).mirror.on === false);
  check("skipped reasons are known ones, once each, in a fixed order", JSON.stringify(n.mirror.skip) === JSON.stringify(["repos", "bots"]));
  check("rules saved before the mirror existed mirror everything", JSON.stringify(normalizeRules({ repos: ["A"] }).mirror) === JSON.stringify({ on: true, skip: [] }));

  const f = (event, payload) => factsOf(event, payload);
  const rules = { repos: ["Secret-Repo"], skipBots: true, events: { watch: { off: true } } };
  const d = decider(rules);
  const at = (name) => ({ ...REPO, name });
  check("a delivery the rules keep goes public", d(f("issues", { action: "opened", repository: REPO, sender: HUMAN })).to === "public");
  check("an unticked repo goes to admin instead", d(f("issues", { action: "opened", repository: at("Secret-Repo"), sender: HUMAN })).to === "admin");
  check("and says why", d(f("issues", { action: "opened", repository: at("Secret-Repo"), sender: HUMAN })).reason === "repo excluded");
  const skipBots = decider({ ...rules, mirror: { skip: ["bots"] } });
  check("a skipped reason still goes nowhere", skipBots(f("issues", { action: "opened", repository: REPO, sender: { login: "renovate[bot]", type: "Bot" } })).to === null);
  check("other reasons are still mirrored", skipBots(f("watch", { action: "started", repository: REPO, sender: HUMAN })).to === "admin");
  const off = decider({ ...rules, mirror: { on: false } });
  check("with the mirror off, a drop is a drop", off(f("watch", { action: "started", repository: REPO, sender: HUMAN })).to === null);
  const admin = decider({ repos: ["Secret-Repo"] }, "admin");
  check("on the admin feed a pass goes to admin", admin(f("label", { action: "created", repository: REPO, sender: HUMAN })).to === "admin");
  check("and a drop goes nowhere, mirror or not", admin(f("label", { action: "created", repository: at("Secret-Repo"), sender: HUMAN })).to === null);

  const both = { ...rules, repos: ["Secret-Repo", "Quiet-Repo"], dropRepos: ["quiet-repo", "Not-Unticked", "Quiet-Repo"], pings: { issues: ["123456789012345678"] } };
  check("only unticked repos can be set to drop, once each", JSON.stringify(normalizeRules(both).dropRepos) === JSON.stringify(["quiet-repo"]));
  check("rules saved before the choice existed send every unticked repo to admin", JSON.stringify(normalizeRules({ repos: ["A"] }).dropRepos) === "[]");
  const choose = decider(both);
  const quiet = choose(f("issues", { action: "opened", repository: at("Quiet-Repo"), sender: HUMAN }));
  check("a repo set to drop goes nowhere and pings no one", quiet.to === null && quiet.reason === "repo dropped" && quiet.ping === undefined);
  check("an unticked repo left on admin still goes there", choose(f("issues", { action: "opened", repository: at("Secret-Repo"), sender: HUMAN })).to === "admin");
  check("a ticked repo still goes public", choose(f("issues", { action: "opened", repository: REPO, sender: HUMAN })).to === "public");
  check("ticked repos still ping", choose(f("issues", { action: "opened", repository: REPO, sender: HUMAN })).ping.length === 1);
}

console.log("\nforce pushes\n");
{
  const push = (extra) => ({ ref: "refs/heads/master", forced: true, repository: REPO, ...extra });
  check("a forced push to the default branch counts", forcedToDefault(push()));
  check("an ordinary push doesn't", !forcedToDefault(push({ forced: false })));
  check("a forced push to another branch doesn't", !forcedToDefault(push({ ref: "refs/heads/feature" })));
  check("deleting the branch doesn't", !forcedToDefault(push({ deleted: true })));
  check("a tag doesn't", !forcedToDefault(push({ ref: "refs/tags/master" })));
}

console.log("\none object, two feeds\n");
{
  const obj = fakeRelay();
  await call(obj, "/rules?hook=admin", "PUT", { rules: { skipBots: true }, base: null, by: "a" });
  const pub = await (await call(obj, "/state")).json();
  const adm = await (await call(obj, "/state?hook=admin")).json();
  check("each feed has its own rules", pub.rules.skipBots === false && adm.rules.skipBots === true && pub.feed === "public" && adm.feed === "admin");
  const facts = factsOf("label", { action: "created", repository: REPO, sender: { login: "label-sync[bot]", type: "Bot" } });
  await call(obj, "/decide?hook=admin", "POST", { id: "x1", facts });
  await call(obj, "/decide", "POST", { id: "p1", facts });
  const a = await (await call(obj, "/state?hook=admin")).json();
  const p = await (await call(obj, "/state")).json();
  check("and its own log", a.deliveries.length === 1 && a.deliveries[0].id === "x1" && p.deliveries.length === 1 && p.deliveries[0].id === "p1");
  check("a bot on the admin feed is dropped there", a.deliveries[0].to === null && a.deliveries[0].reason === "bot");
  await call(obj, "/hook?hook=admin", "PUT", { id: "99", events: ["label"], source: "ping" });
  check("and its own hook", (await (await call(obj, "/state?hook=admin")).json()).hook.id === "99" && (await (await call(obj, "/state")).json()).hook === null);
  const stale = await call(obj, "/rules?hook=admin", "PUT", { rules: {}, base: null, by: "b" });
  check("a stale save on one feed is a 409 there", stale.status === 409);
  const fresh = await call(obj, "/rules", "PUT", { rules: {}, base: null, by: "b" });
  check("without touching the other", fresh.status === 200);
  for (let i = 0; i < KEEP_DELIVERIES + 5; i++) await call(obj, "/decide?hook=admin", "POST", { id: `a-${i}`, facts });
  check("trimming one feed's log leaves the other's alone", (await (await call(obj, "/state")).json()).deliveries.length === 1 && (await (await call(obj, "/state?hook=admin")).json()).deliveries.length === KEEP_DELIVERIES);
}

console.log("\nmoving the old single feed over\n");
{
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE rules (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL, updated_at TEXT, updated_by TEXT)");
  db.exec("CREATE TABLE deliveries (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, entry TEXT NOT NULL)");
  db.exec("CREATE TABLE hook (id INTEGER PRIMARY KEY CHECK (id = 1), json TEXT NOT NULL)");
  db.prepare("INSERT INTO rules VALUES (1, ?, ?, ?)").run(JSON.stringify({ repos: ["Old-Secret"] }), "2026-11-14T00:00:00Z", "admin@example.com");
  db.prepare("INSERT INTO hook VALUES (1, ?)").run(JSON.stringify({ id: "4242", events: ["push"] }));
  db.prepare("INSERT INTO deliveries (id, entry) VALUES (?, ?)").run("old", JSON.stringify({ id: "old", event: "push", send: true }));
  const ctx = { storage: { sql: { exec(q, ...b) { const st = db.prepare(q); if (/^\s*SELECT/i.test(q)) { const rows = st.all(...b); return { toArray: () => rows }; } st.run(...b); return { toArray: () => [] }; } } } };
  const obj = new DiscordRelay(ctx, {});
  const st = await (await call(obj, "/state")).json();
  check("the saved rules become the public feed's", st.rules.repos[0] === "Old-Secret" && st.updatedBy === "admin@example.com" && st.updatedAt === "2026-11-14T00:00:00Z");
  check("so does the hook", st.hook?.id === "4242");
  check("and the log", st.deliveries.length === 1 && st.deliveries[0].id === "old");
  check("the admin feed starts empty", (await (await call(obj, "/state?hook=admin")).json()).deliveries.length === 0);
  const again = new DiscordRelay(ctx, {});
  check("starting again changes nothing", (await (await call(again, "/state")).json()).rules.repos[0] === "Old-Secret");
}

console.log("\ncards\n");
{
  const org = { login: "GTNewHorizons" };
  const card = (event, payload) => adminCard(event, { organization: org, sender: HUMAN, ...payload }, {});
  const e = (c) => c.message.embeds[0];

  let c = card("repository", { action: "created", repository: { ...REPO, full_name: "GTNewHorizons/New-Mod", name: "New-Mod", html_url: "https://github.com/GTNewHorizons/New-Mod", private: true } });
  check("a new repo links to it", e(c).url === "https://github.com/GTNewHorizons/New-Mod" && /created/.test(e(c).title) && /Private/.test(e(c).description));
  c = card("repository", { action: "deleted", repository: { ...REPO, full_name: "GTNewHorizons/Gone" } });
  check("a deleted repo links to the org's repo list", e(c).url === "https://github.com/orgs/GTNewHorizons/repositories");
  c = card("repository", { action: "transferred", repository: { ...REPO, full_name: "GTNewHorizons/GT5-Unofficial", owner: { login: "GTNewHorizons" } }, changes: { owner: { from: { user: { login: "someone" } } } } });
  check("a transfer says where from", /someone/.test(e(c).description));

  c = card("branch_protection_rule", { action: "edited", repository: { ...REPO, full_name: "GTNewHorizons/GT5-Unofficial" }, rule: { id: 7, name: "master", required_approving_review_count: 2 }, changes: { required_approving_review_count: { from: 1 } } });
  check("a branch protection change links to the rule and says what changed", e(c).url === `${REPO.html_url}/settings/branch_protection_rules/7` && /1.*→.*2/.test(e(c).description));
  c = card("repository_ruleset", { action: "created", repository: { ...REPO, full_name: "GTNewHorizons/GT5-Unofficial" }, repository_ruleset: { id: 12, name: "Protect master", source_type: "Repository", enforcement: "active" } });
  check("a repo ruleset links to it", e(c).url === `${REPO.html_url}/rules/12`);

  c = card("push", { ref: "refs/heads/master", forced: true, before: "aaaaaaaaaa", after: "bbbbbbbbbb", compare: "https://github.com/GTNewHorizons/GT5-Unofficial/compare/aaa...bbb", repository: { ...REPO, full_name: "GTNewHorizons/GT5-Unofficial" } });
  check("a force push links to the compare", e(c).url.endsWith("/compare/aaa...bbb") && /Force-pushed/.test(e(c).title) && /aaaaaaa/.test(e(c).description));

  c = card("custom_property_values", { action: "updated", repository: { ...REPO, full_name: "GTNewHorizons/GT5-Unofficial" }, old_property_values: [{ property_name: "Tier", value: "Core" }], new_property_values: [{ property_name: "Tier", value: "Addon" }, { property_name: "Same", value: "x" }] });
  check("custom property changes link to the dashboard's page for the repo", e(c).url === "https://admin.dashboard.gtnh.app/custom-properties?view=overview&repo=GT5-Unofficial");
  check("and list what changed", /Tier.*Core.*→.*Addon/.test(e(c).description) && /Same/.test(e(c).description));

  c = card("label", { action: "edited", repository: { ...REPO, full_name: "GTNewHorizons/GT5-Unofficial" }, label: { name: "Bug Fix", color: "ff0000" }, changes: { name: { from: "bug" } } });
  check("a label links to that label", e(c).url === `${REPO.html_url}/labels?q=Bug%20Fix` && /bug.*→.*Bug Fix/.test(e(c).description));

  c = card("org_block", { action: "blocked", blocked_user: { login: "spammer", html_url: "https://github.com/spammer" } });
  check("a block links to the user", e(c).url === "https://github.com/spammer" && /Blocked spammer/.test(e(c).title));

  c = card("member", { action: "edited", repository: { ...REPO, full_name: "GTNewHorizons/GT5-Unofficial" }, member: { login: "dev" }, changes: { old_permission: { from: "read" }, permission: { to: "write" } } });
  check("a collaborator's permission change links to repo access", e(c).url === `${REPO.html_url}/settings/access` && /read.*→.*write/.test(e(c).description));

  c = card("organization", { action: "member_invited", invitation: { login: null, email: "someone@example.com", role: "direct_member" } });
  check("an invite by email never shows the email", !JSON.stringify(c).includes("someone@example.com") && e(c).url.endsWith("/people/pending_invitations"));

  c = card("team", { action: "edited", team: { name: "Developers", slug: "developers", html_url: "https://github.com/orgs/GTNewHorizons/teams/developers" }, repository: { ...REPO, full_name: "GTNewHorizons/GT5-Unofficial", permissions: { pull: true, triage: true, push: true, maintain: false, admin: false } }, changes: { repository: { permissions: { from: { pull: true, triage: false, push: false, maintain: false, admin: false } } } } });
  check("a team's repo permission change says from and to", /read.*→.*write/.test(e(c).description) && e(c).url === `${REPO.html_url}/settings/access`);
  check("permission levels", level({ admin: true }) === "admin" && level({ pull: true, push: true }) === "write" && level({}) === "none" && level(null) === null);

  c = card("membership", { action: "removed", scope: "team", member: { login: "dev" }, team: { name: "Developers", html_url: "https://github.com/orgs/GTNewHorizons/teams/developers" } });
  check("a team membership change links to the team's members", e(c).url === "https://github.com/orgs/GTNewHorizons/teams/developers/members" && /removed from team Developers/.test(e(c).title));

  c = card("secret_scanning_alert", { action: "created", repository: { ...REPO, full_name: "GTNewHorizons/GT5-Unofficial" }, alert: { html_url: "https://github.com/GTNewHorizons/GT5-Unofficial/security/secret-scanning/3", push_protection_bypassed: true, push_protection_bypassed_by: { login: "dev" }, secret_type_display_name: "GitHub Token" } });
  check("a push protection bypass links to the alert", /bypassed/.test(e(c).title) && e(c).url.endsWith("/secret-scanning/3"));

  c = card("personal_access_token_request", { action: "created", personal_access_token_request: { id: 5, owner: { login: "dev" }, permissions_added: { repository: { contents: "write" } } } });
  check("a PAT request links to the org's requests", e(c).url === "https://github.com/organizations/GTNewHorizons/settings/personal-access-token-requests" && /contents write/.test(e(c).description));

  c = card("something_new", { action: "happened", repository: { ...REPO, full_name: "GTNewHorizons/GT5-Unofficial" } });
  check("an event with no card of its own still gets one", /something new happened/.test(e(c).title) && e(c).url === REPO.html_url);
  c = card("team", { action: "edited", team: null, changes: "junk" });
  check("a payload a card chokes on still gets the generic one", typeof e(c).title === "string");

  c = card("label", { action: "created", repository: { ...REPO, full_name: "GTNewHorizons/GT5-Unofficial" }, label: { name: "@everyone [x](https://evil)", description: "a".repeat(5000) } });
  check("cards never ping anyone", JSON.stringify(c.message.allowed_mentions) === JSON.stringify({ parse: [] }));
  check("and stay inside Discord's limits", e(c).title.length <= 256 && (e(c).description ?? "").length <= 4096);
  check("the sender is the card's author", e(c).author?.name === "Dream-Master");
}

console.log("\nthe admin feed\n");
{
  const obj = fakeRelay();
  let sent = [];
  const fetchImpl = async (url, init) => { sent.push({ url, init }); return new Response(null, { status: 204 }); };
  const env = relayEnv(obj, { DISCORD_ADMIN_WEBHOOK_URL: `${ADMIN_URL}/github` });
  check("the admin URL loses any /github for cards", plainTarget(`${ADMIN_URL}/github/`) === ADMIN_URL);

  let r = await deliver(env, "ping", { zen: "z", hook_id: 55, hook: { events: ["label", "push"], active: true } }, { fetchImpl, path: "/admin" });
  check("its ping is kept as the admin feed's hook", r.status === 200 && (await (await call(obj, "/state?hook=admin")).json()).hook.id === "55" && (await (await call(obj, "/state")).json()).hook === null);

  r = await deliver(env, "label", { action: "created", repository: { ...REPO, full_name: "GTNewHorizons/GT5-Unofficial" }, sender: HUMAN, label: { name: "Bug" } }, { fetchImpl, path: "/admin" });
  const hit = sent[0];
  const body = JSON.parse(hit?.init.body ?? "{}");
  check("an admin event is posted as a card to the plain URL", r.status === 200 && r.body.to === "admin" && hit?.url === ADMIN_URL && body.embeds?.[0]?.title?.includes("Label created"));
  const logged = (await (await call(obj, "/state?hook=admin")).json()).deliveries[0];
  check("and logged with the card's title and link", logged.text.includes("Label created") && logged.url === `${REPO.html_url}/labels?q=Bug` && logged.discord === 204);

  sent = [];
  r = await deliver(env, "push", { ref: "refs/heads/master", forced: false, repository: REPO, sender: HUMAN }, { fetchImpl, path: "/admin" });
  check("an ordinary push on the admin feed is ignored before the rules", r.status === 200 && !r.body.sent && sent.length === 0 && (await (await call(obj, "/state?hook=admin")).json()).deliveries.length === 1);
  r = await deliver(env, "push", { ref: "refs/heads/master", forced: true, before: "a", after: "b", compare: "https://github.com/x/compare", repository: REPO, sender: HUMAN }, { fetchImpl, path: "/admin/" });
  check("a forced one goes through", r.body.to === "admin" && sent.length === 1);

  r = await deliver(relayEnv(obj, { GITHUB_ADMIN_WEBHOOK_SECRET: "other" }), "label", { action: "created", repository: REPO }, { fetchImpl, path: "/admin" });
  check("the admin feed checks its own secret when it has one", r.status === 401);

  await call(obj, "/rules?hook=admin", "PUT", { rules: { senders: ["Dream-Master"] }, base: null, by: "a" });
  sent = [];
  r = await deliver(env, "label", { action: "deleted", repository: REPO, sender: HUMAN, label: { name: "Bug" } }, { fetchImpl, path: "/admin" });
  check("the admin feed's own rules apply", !r.body.sent && r.body.reason === "sender excluded" && sent.length === 0);

  sent = [];
  r = await deliver(env, "watch", { action: "started", repository: { ...REPO, name: "Secret" }, sender: HUMAN }, { fetchImpl });
  await call(obj, "/rules", "PUT", { rules: { repos: ["Secret"] }, base: null, by: "a" });
  sent = [];
  r = await deliver(env, "issues", { action: "opened", repository: { ...REPO, name: "Secret" }, sender: HUMAN }, { fetchImpl });
  check("a public delivery the rules drop is mirrored to admin with Discord's formatting", r.body.to === "admin" && sent.length === 1 && sent[0].url === `${ADMIN_URL}/github` && sent[0].init.body === r.raw);
}

console.log("\npings\n");
{
  const ME = "123456789012345678";
  const YOU = "876543210987654321";
  const n = normalizePings({ push: [ME, ME, "not-an-id", "12"], "repository:created": [` ${YOU} `], "Bad Key": [ME], "issues:": [ME], release: [] });
  check("pings keep real IDs, deduped, under valid event or event:action keys", JSON.stringify(n) === JSON.stringify({ push: [ME], "repository:created": [YOU] }), JSON.stringify(n));

  const d = decider({ pings: { repository: [ME], "repository:created": [YOU, ME] }, repos: ["Secret"] });
  const f = (action, name = REPO.name) => factsOf("repository", { action, repository: { ...REPO, name }, sender: HUMAN });
  check("an event key and its action key add up, without repeats", d(f("created")).ping.join() === `${ME},${YOU}`);
  check("an action key only pings for that action", d(f("edited")).ping.join() === ME);
  check("a mirrored delivery pings no one", d(f("created", "Secret")).ping === undefined && d(f("created", "Secret")).to === "admin");

  const obj = fakeRelay();
  let sent = [];
  const fetchImpl = async (url, init) => { sent.push({ url, init }); return new Response(null, { status: 204 }); };
  const env = relayEnv(obj, { DISCORD_ADMIN_WEBHOOK_URL: ADMIN_URL });
  await call(obj, "/rules?hook=admin", "PUT", { rules: { pings: { push: [ME] } }, base: null, by: "a" });
  await call(obj, "/rules", "PUT", { rules: { pings: { "issues:opened": [YOU] } }, base: null, by: "a" });

  let r = await deliver(env, "push", { ref: "refs/heads/master", forced: true, before: "a", after: "b", repository: REPO, sender: HUMAN }, { fetchImpl, path: "/admin" });
  let body = JSON.parse(sent[0]?.init.body ?? "{}");
  check("an admin card carries the ping in the same message", r.body.sent && sent.length === 1 && body.content === `<@${ME}>` && body.allowed_mentions.users.join() === ME && body.allowed_mentions.parse.length === 0);
  let logged = (await (await call(obj, "/state?hook=admin")).json()).deliveries[0];
  check("the log records who was pinged and Discord's answer", logged.ping?.ids.join() === ME && logged.ping.discord === 204, JSON.stringify(logged.ping));

  sent = [];
  r = await deliver(env, "issues", { action: "opened", repository: REPO, sender: HUMAN, issue: { number: 3, title: "Crash @everyone" } }, { fetchImpl });
  body = JSON.parse(sent[1]?.init.body ?? "{}");
  check("a public notification is followed by a ping to the plain URL", sent.length === 2 && sent[0].url.endsWith("/github") && sent[1].url === "https://discord.com/api/webhooks/1/abc" && body.content.startsWith(`<@${YOU}> `));
  check("the ping can't mention anyone else", body.allowed_mentions.parse.length === 0 && body.allowed_mentions.users.join() === YOU);

  sent = [];
  r = await deliver(env, "issues", { action: "closed", repository: REPO, sender: HUMAN }, { fetchImpl });
  check("no ping rule, no ping", sent.length === 1);

  sent = [];
  const pingFails = async (url, init) => { sent.push({ url, init }); return url.endsWith("/github") ? new Response(null, { status: 204 }) : new Response("no", { status: 400 }); };
  r = await deliver(env, "issues", { action: "opened", repository: REPO, sender: HUMAN, issue: { number: 4, title: "Again" } }, { fetchImpl: pingFails });
  logged = (await (await call(obj, "/state")).json()).deliveries[0];
  check("a failed ping doesn't fail the delivery", r.status === 200 && r.body.sent && logged.discord === 204 && logged.ping.discord === 400);
}

console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
