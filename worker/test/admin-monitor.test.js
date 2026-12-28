import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { AdminMonitor, capture } from "../src/admin-monitor.js";
import { appMetadata, changes, hookMetadata, inviteChanges, resourceMetadata, scanRepo, scanOrg } from "../src/admin-settings.js";
import { signalOf, sendChanges } from "../src/admin-signals.js";
import { decider } from "../src/relay-rules.js";
import { DiscordRelay } from "../src/discord-relay.js";
import { DETECTED } from "../../web/js/webhook-catalog.js";

function context() {
  const db = new DatabaseSync(":memory:");
  return { storage: {
    at: null,
    async setAlarm(at) { this.at = at; },
    async getAlarm() { return this.at; },
    sql: { exec(query, ...args) {
      const rows = db.prepare(query).all(...args);
      return { toArray: () => rows };
    } },
  } };
}

const binding = obj => ({ idFromName: n => n, get: () => ({ fetch: (url, init) => obj.fetch(new Request(url, init)) }) });
function setup() {
  const relay = new DiscordRelay(context(), { DISCORD_ADMIN_WEBHOOK_URL: "https://discord.example/admin" });
  const env = { GITHUB_ORG: "GTNewHorizons", DISCORD_RELAY: binding(relay) };
  const monitor = new AdminMonitor(context(), env);
  env.ADMIN_MONITOR = binding(monitor);
  const jobs = () => relay.sql.exec("SELECT job FROM outbox ORDER BY rowid").toArray().map(r => JSON.parse(r.job));
  return { relay, env, monitor, jobs };
}
const repository = { name: "GT5", owner: { login: "GTNewHorizons" }, default_branch: "master" };
const user = { id: 1, login: "alice" };
const base = { repository, sender: user };
const pr = { user, merged: true, merged_by: user, number: 3, merge_commit_sha: "abc", base: { ref: "master" },
  labels: [{ name: "Wait for Merge" }, { name: "Bug" }], title: "A fix" };
const push = { ...base, ref: "refs/heads/master", before: "def", after: "abc" };

test("one private self-bypass card, combined mentions, labels captured before processing, replay-safe", async () => {
  const { relay, monitor, jobs, env } = setup();
  relay.save("admin", { rules: { pings: { private_merge: ["10000000000000000"], bypass_merge: ["20000000000000000"] } } });
  const p = { ...base, repository: { ...repository, private: true }, pull_request: structuredClone(pr), action: "closed" };
  await capture(env, "pull_request", p, "merge");
  p.pull_request.labels = [];
  await capture(env, "pull_request", p, "merge");
  await capture(env, "push", push, "push");
  monitor.list = async () => [{ id: 5, result: "bypass", ref: push.ref, after_sha: "abc" }];
  monitor.get = async () => ({ rule_evaluations: [{ enforcement: "active", result: "fail", details: "Required review" }] });
  monitor.write("orgScan", Date.now());
  monitor.sql.exec("UPDATE signals SET due=0");
  await monitor.tick();
  assert.equal(jobs().length, 1);
  const msg = jobs()[0].message;
  assert.match(msg.embeds[0].title, /Self-merge with bypass/);
  assert.match(msg.embeds[0].description, /Wait for Merge, Bug/);
  assert.match(msg.embeds[0].description, /Required review/);
  assert.equal(msg.allowed_mentions.users.length, 2);
  const preview = decider({ events: { private_merge: { off: true } } }, "admin");
  assert.equal(preview(relay.state("admin").deliveries[0]).to, "admin");
  assert.equal(relay.state("public").deliveries.length, 0);
  assert.equal(monitor.sql.exec("SELECT * FROM signals").toArray().length, 0);
});

test("self-merges do not imply bypass, unrelated suites ignored, private and self switches independent", async () => {
  const { relay, monitor, env, jobs } = setup();
  relay.save("admin", { rules: { events: { private_merge: { off: true } } } });
  monitor.list = async () => [{ result: "bypass", after_sha: "different", ref: push.ref }];
  const s = signalOf("pull_request", { ...base, action: "closed", pull_request: { ...pr, labels: [] } }, env);
  await monitor.process({ ...s, private: true, id: "s" });
  await monitor.process({ ...s, self: false, id: "s2" });
  assert.equal(jobs().length, 1);
  assert.match(jobs()[0].message.embeds[0].description, /Labels — None/);
  assert.equal(jobs()[0].event, "self_merge");
});

test("direct pushes exclude tags, creation, deletion, ordinary branches and merged commits", async () => {
  const { monitor, env, jobs } = setup();
  const signal = extra => signalOf("push", { ...push, ...extra }, env);
  for (const extra of [{ ref: "refs/tags/v1" }, { created: true }, { deleted: true }, { forced: true }]) assert.equal(signal(extra), null);
  monitor.list = async () => [{ base: { ref: "master" }, merged_at: "now", merge_commit_sha: "abc" }];
  await monitor.process(signal({}));
  monitor.list = async () => [];
  await monitor.process(signal({}));
  let protectedBranch = false;
  monitor.get = async () => ({ protected: protectedBranch, name: "dev" });
  for (const forced of [false, true]) await monitor.process(signal({ ref: "refs/heads/dev", forced }));
  protectedBranch = true;
  for (const forced of [false, true]) await monitor.process(signal({ ref: "refs/heads/dev", forced }));
  assert.deepEqual(jobs().map(j => j.event), ["direct_push", "direct_push", "protected_force_push"]);
});

test("only push failures on protected branches, then one recovery, with run attempts ordered", async () => {
  const { monitor, env, jobs } = setup();
  const run = extra => signalOf("workflow_run", { ...base, action: "completed", workflow_run: {
    event: "push", run_number: 7, workflow_id: 33, head_branch: "dev", head_sha: "abc", conclusion: "failure", name: "Build & Test", ...extra,
  } }, env);
  for (const event of ["pull_request", "pull_request_target", "workflow_dispatch", "schedule"]) assert.equal(run({ event }), null);
  assert.equal(run({ conclusion: "cancelled" }), null);
  monitor.get = async () => ({ protected: false, name: "dev" });
  await monitor.process(run());
  monitor.get = async () => ({ protected: true, name: "dev" });
  monitor.list = async () => [{ conclusion: "failure", name: "Compile" }];
  await monitor.process(run());
  await monitor.process(run());
  await monitor.process(run({ conclusion: "success", run_attempt: 2 }));
  await monitor.process(run({ conclusion: "success", run_number: 8 }));
  await monitor.process(run());
  assert.deepEqual(jobs().map(j => j.event), ["push_build_failed", "push_build_recovered"]);
  assert.match(jobs()[0].message.embeds[0].description, /Compile/);
});

test("admin reviews and Dev-Requests membership forms only", async () => {
  const { monitor, env, jobs } = setup();
  const review = slug => signalOf("pull_request", { ...base, pull_request: pr, action: "review_requested", requested_team: { slug } }, env);
  assert.equal(review("developers"), null);
  await monitor.process(review("admin"));
  const issue = { ...base, action: "opened", issue: { title: "Change Review Teams", body: "### Review teams I want to be a part of:\n\nNEI Review" } };
  assert.equal(signalOf("issues", issue, env), null);
  await monitor.process(signalOf("issues", { ...issue, repository: { ...repository, name: "Dev-Requests" } }, env));
  assert.deepEqual(jobs().map(j => j.event), ["admin_review", "team_request"]);
  assert.match(jobs()[1].message.embeds[0].description, /NEI Review/);
});

test("repository baseline, metadata-only updates, independent failed reads and monitoring alerts", async () => {
  const { monitor, jobs } = setup();
  let version = 1;
  monitor.list = async path => {
    if (path.endsWith("/environments")) return [{ name: "prod" }];
    if (path.includes("/branches")) return version === 1 ? [{ name: "master" }] : [];
    if (path.endsWith("/hooks")) return [{ id: 1, events: ["pull_request"], config: { url: "https://example.org/credential" + version } }];
    if (path.endsWith("/secrets") && version === 2) throw Object.assign(new Error("credential"), { status: 403 });
    return [{ name: "TOKEN", value: "credential", updated_at: version }];
  };
  await scanRepo(monitor, repository);
  assert.deepEqual(jobs(), []);
  version++;
  await scanRepo(monitor, repository);
  await scanRepo(monitor, repository);
  const names = jobs().map(j => j.event);
  assert.equal(names.filter(n => n === "actions_variable").length, 2);
  assert.equal(names.filter(n => n === "monitor_failure").length, 2);
  assert.ok(names.includes("hook_change") && names.includes("protection_lost"));
  assert.ok(!names.includes("actions_secret"));
  assert.ok(!JSON.stringify(monitor.sql.exec("SELECT * FROM snapshots").toArray()).includes("credential"));
  assert.ok(!JSON.stringify(jobs()).includes("credential"));
});

test("org changes, app permissions, resource access and invitation classification", async () => {
  const { monitor, jobs } = setup();
  let value = false;
  monitor.get = async () => ({ members_can_create_teams: value });
  monitor.list = async path => path.endsWith("/installations") ? [{ id: 5, app_slug: "app", permissions: { contents: value ? "write" : "read" } }] : [];
  await scanOrg(monitor);
  assert.deepEqual(jobs(), []);
  value = true;
  await scanOrg(monitor);
  const names = jobs().map(j => j.event);
  assert.ok(names.includes("org_policy") && names.includes("app_change"));
  const pending = [{ id: 1, login: "accepted" }, { id: 2 }, { id: 3 }, { id: 4 }];
  const next = { pending: [], members: ["accepted"], failed: [{ id: 2, reason: "expired" }, { id: 3, reason: "cancelled" }] };
  assert.deepEqual(inviteChanges({ pending }, next, Date.now()).map(a => a.action), ["expired", "cancelled", "ended"]);
  const before = resourceMetadata([{ name: "A", value: "secret" }]);
  const after = resourceMetadata([{ name: "B", value: "secret" }]);
  assert.deepEqual(changes("actions_secret", before, after, {}).map(a => a.action), ["removed", "added"]);
  assert.deepEqual(appMetadata([]), []);
  assert.deepEqual(await hookMetadata([]), []);
});

test("access and settings changes use the admin rules, repo overrides and pings", async () => {
  const { relay, env, jobs } = setup();
  relay.save("admin", { rules: { repoEvents: { GT5: { events: { repo_settings: { off: true } } } } } });
  await sendChanges(env, [{ id: 1, event: "repo_settings", repo: "GT5" }, { id: 2, action: "owner_added", text: "made owner" }]);
  assert.deepEqual(jobs().map(j => j.event), ["access_settings"]);
  assert.equal(relay.state("admin").deliveries.length, 2);
  assert.ok(DETECTED.every(([name]) => /^[a-z_]+$/.test(name)));
});

test("durable queue retries rate limits, reports exhaustion once and never recurses", async t => {
  const { relay, jobs } = setup();
  relay.alert({ id: "failure", event: "direct_push", headline: "push" });
  let status = 429;
  t.mock.method(globalThis, "fetch", async () => Response.json({ retry_after: 12 }, { status }));
  await relay.alarm();
  assert.equal(jobs()[0].attempts, 1);
  assert.ok(relay.ctx.storage.at > Date.now() + 10000);
  status = 503;
  for (let i = 0; i < 4; i++) {
    relay.nextSend = 0;
    relay.sql.exec("UPDATE outbox SET due=0");
    await relay.alarm();
  }
  assert.deepEqual(jobs().map(j => j.event), ["delivery_failure"]);
  relay.nextSend = 0;
  status = 400;
  await relay.alarm();
  assert.deepEqual(jobs(), []);
  assert.equal(relay.state("admin").deliveries.length, 2);
});

test("a missing monitor heartbeat produces one alert until the next successful tick", async t => {
  const { relay, monitor } = setup();
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  monitor.write("orgScan", Date.now());
  const tick = () => monitor.fetch(new Request("https://monitor/tick", { method: "POST", body: "{}" }));
  await tick();
  relay.sql.exec("UPDATE heartbeat SET at=1");
  await relay.alarm();
  await relay.alarm();
  assert.equal(relay.state("admin").monitor.stale, 1);
  assert.equal(relay.state("admin").deliveries.length, 1);
  assert.equal(relay.state("admin").deliveries[0].discord, 204);
  assert.equal(relay.state("public").monitor, null);
  await tick();
  assert.equal(relay.state("admin").monitor.stale, 0);
});

test("native admin cards are queued before Discord delivery and retain configured mentions", async t => {
  const { relay, jobs } = setup();
  relay.save("admin", { rules: { pings: { label: ["10000000000000000"] } } });
  const response = await relay.fetch(new Request("https://relay/decide?hook=admin", { method: "POST",
    body: JSON.stringify({ id: "abc", facts: { event: "label" }, message: { content: "x" } }) }));
  assert.equal((await response.json()).queued, true);
  assert.equal(jobs()[0].message.content, "<@10000000000000000>");
  const sent = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 204 }));
  await relay.alarm();
  assert.equal(sent.mock.calls[0].arguments[0], "https://discord.example/admin");
  assert.equal(jobs().length, 0);
  assert.equal(relay.state("admin").deliveries[0].ping.discord, 204);
});
