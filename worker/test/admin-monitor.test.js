import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { AdminMonitor, capture } from "../src/admin-monitor.js";
import { appMetadata, changes, hookMetadata, inviteChanges, resourceMetadata, scanRepo, scanOrg } from "../src/admin-settings.js";
import { signalOf, sendChanges } from "../src/admin-signals.js";
import { decider } from "../src/relay-rules.js";
import { DiscordRelay } from "../src/discord-relay.js";
import { DETECTED } from "../../web/js/webhook-catalog.js";
import { bypassed, checksAt, currentApprovals, labelReasons } from "../src/merge-checks.js";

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
const pr = { user, merged: true, merged_by: user, number: 3, merge_commit_sha: "abc", merged_at: "2026-12-30T18:42:06Z", head: { sha: "fed" }, base: { ref: "master" },
  labels: [{ name: "Wait for Merge" }, { name: "Bug" }], title: "A fix" };
const push = { ...base, ref: "refs/heads/master", before: "def", after: "abc" };

test("one private self-merge card, combined mentions, labels captured before processing, replay-safe", async () => {
  const { relay, monitor, jobs, env } = setup();
  relay.save("admin", { rules: { pings: { private_merge: ["10000000000000000"], self_merge: ["20000000000000000"] } } });
  const p = { ...base, repository: { ...repository, private: true }, pull_request: structuredClone(pr), action: "closed" };
  await capture(env, "pull_request", p, "merge");
  p.pull_request.labels = [];
  await capture(env, "pull_request", p, "merge");
  await capture(env, "push", push, "push");
  answer(monitor, { runs: [run("lint", "failure")] });
  monitor.write("orgScan", Date.now());
  monitor.sql.exec("UPDATE signals SET due=0");
  await monitor.tick();
  assert.equal(jobs().length, 1);
  const msg = jobs()[0].message;
  assert.match(msg.embeds[0].title, /Self-merge without approval/);
  assert.match(msg.embeds[0].description, /Wait for Merge, Bug/);
  assert.match(msg.embeds[0].description, /Other checks not passing — lint \\\(failed\\\)/);
  assert.equal(msg.allowed_mentions.users.length, 2);
  const preview = decider({ events: { private_merge: { off: true } } }, "admin");
  assert.equal(preview(relay.state("admin").deliveries[0]).to, "admin");
  assert.equal(relay.state("public").deliveries.length, 0);
  assert.equal(monitor.sql.exec("SELECT * FROM signals").toArray().length, 0);
});

const at = "2026-12-30T18:42:06Z";
const run = (name, conclusion, extra) => ({ id: 1, name, app: { slug: "github-actions" }, status: conclusion ? "completed" : "in_progress",
  conclusion, started_at: "2026-12-30T18:40:00Z", completed_at: conclusion ? "2026-12-30T18:41:00Z" : null, ...extra });
const approval = { user: { login: "bob" }, state: "APPROVED", submitted_at: "2026-12-30T18:41:29Z" };
const labelRule = (state, details) => ({ rule_type: "required_status_checks", enforcement: "active", result: "fail",
  details: `Required status check "label-test / label-test" is ${details}.`,
  metadata: { checks: state ? [{ id: 1, context: "label-test / label-test", state, type: "check_run" }] : [] } });
const label = "label-test / label-test";

function answer(monitor, { suite, runs = [], statuses = [], reviews = [], contexts = [], permission = "write", rules = [{}], log = "" }) {
  monitor.list = async path => path.includes("/rule-suites") ? (suite ? [{ id: 5, result: suite.result, ref: push.ref, after_sha: "abc" }] : [])
    : path.includes("/check-runs") ? runs : path.endsWith("/statuses") ? statuses : path.endsWith("/reviews") ? reviews : [];
  monitor.get = async path => path.includes("/rule-suites/") ? suite : path.includes("/rules/branches/") ? rules
    : path.endsWith("/permission") ? { permission } : { protection: { required_status_checks: { contexts } } };
  monitor.jobLog = async () => log;
}

async function merged(options, extra = {}, last = true) {
  const { monitor, env, jobs } = setup();
  answer(monitor, options);
  const s = signalOf("pull_request", { ...base, action: "closed", pull_request: { ...pr, labels: [] } }, env);
  await monitor.process({ ...s, id: "s", ...extra }, last);
  return jobs().map(j => ({ event: j.event, title: j.message.embeds[0].title, text: j.message.embeds[0].description.replaceAll("\\", "") }));
}

test("approved self-merges stay quiet, unapproved ones do not", async () => {
  const pass = { result: "pass" };
  assert.deepEqual(await merged({ suite: pass, reviews: [approval] }), []);
  assert.deepEqual(await merged({ suite: pass }, { self: false }), []);
  assert.deepEqual(await merged({ suite: pass }, { bot: true }), []);
  assert.equal((await merged({ suite: pass }))[0].event, "self_merge");
  assert.equal((await merged({ suite: pass, reviews: [approval], permission: "read" }))[0].event, "self_merge");
  const other = { result: "bypass", rule_evaluations: [{ rule_type: "merge_queue", enforcement: "active", result: "fail" }] };
  assert.deepEqual(await merged({ suite: other, reviews: [approval] }), []);
  const review = { result: "bypass", rule_evaluations: [{ rule_type: "pull_request", enforcement: "active", result: "fail", details: "Waiting on code owner review" }] };
  assert.equal((await merged({ suite: review, reviews: [approval] }))[0].event, "self_merge");
  assert.equal((await merged({ suite: review }, { self: false }))[0].event, "review_bypass");
});

test("an approved PR merged past the label test names the condition and the other checks", async () => {
  const log = "2026-12-30T18:40:42.1Z Label Test failed:\r\n2026-12-30T18:40:42.2Z - Label \"Requires Admin\" needs approval from teams/Admin.\r\n2026-12-30T18:40:42.3Z ##[error]exit 1";
  const [card] = await merged({ suite: { result: "bypass", rule_evaluations: [labelRule("failure", "failing")] }, reviews: [approval], log,
    runs: [run(label, "failure"), run(label, "success", { id: 2, started_at: "2026-12-30T18:43:00Z" }), run("build", null, { id: 3 })] });
  assert.equal(card.event, "bypass_merge");
  assert.match(card.title, /Merged past the label test/);
  assert.match(card.text, /Label test — failed: Label "Requires Admin" needs approval from teams\/Admin\./);
  assert.match(card.text, /Other checks not passing — build \(in progress\)/);
  assert.match(card.text, /Approved by — bob/);
});

test("an unfinished label test is retried for its result, then reported either way", async () => {
  const suite = { result: "bypass", rule_evaluations: [labelRule(null, "expected")] };
  await assert.rejects(merged({ suite, reviews: [approval] }, {}, false), /still running/);
  assert.match((await merged({ suite, reviews: [approval] }))[0].text, /still has no result/);
  const statuses = [{ id: 1, context: label, state: "success", created_at: "2026-12-30T18:42:34Z" }];
  assert.match((await merged({ suite, statuses, reviews: [approval] }))[0].text, /passed afterwards[^]*not reported/);
});

test("classic branch protection and late rule results", async () => {
  const contexts = ["build"];
  assert.deepEqual(await merged({ contexts, runs: [run("build", "success")], reviews: [approval] }), []);
  assert.match((await merged({ contexts, runs: [run("build", "failure")], reviews: [approval] }))[0].text, /Required checks bypassed — build \(failed\)/);
  assert.match((await merged({ contexts, reviews: [approval] }))[0].text, /build \(not reported\)/);
  await assert.rejects(merged({ reviews: [approval] }, {}, false), /No rule result yet/);
  assert.deepEqual(await merged({ reviews: [approval], rules: [] }, {}, false), []);
});

test("a bypass recorded under the PR's temporary merge commit is still found", async () => {
  const { monitor, env, jobs } = setup();
  const suite = { id: 5, result: "bypass", rule_evaluations: [labelRule("queued", "queued")] };
  const near = { result: "bypass", ref: push.ref, actor_name: "alice", pushed_at: "2026-12-30T13:42:04-05:00" };
  answer(monitor, { suite, reviews: [approval] });
  const { list, get } = monitor;
  monitor.list = async path => path.includes("/rule-suites") ? [{ ...near, id: 4, after_sha: "other" }, { ...near, id: 5, after_sha: "temp" },
    { ...near, id: 6, after_sha: "late", pushed_at: "2026-12-30T14:42:04-05:00" }] : list(path);
  monitor.get = async path => path.includes("/git/commits/") ? { parents: [{ sha: "def" }, { sha: path.endsWith("/temp") ? "fed" : "zzz" }] }
    : path.includes("/rule-suites/") ? (assert.match(path, /\/5\?/), suite) : get(path);
  await monitor.process({ ...signalOf("pull_request", { ...base, action: "closed", pull_request: pr }, env), id: "s" }, true);
  assert.deepEqual(jobs().map(j => j.event), ["bypass_merge"]);
});

test("checks and approvals are read as they stood at the merge", () => {
  const runs = [run("a", "failure"), run("a", "success", { id: 2, started_at: "2026-12-30T18:43:00Z" }),
    run("b", "success", { completed_at: "2026-12-30T18:43:00Z" }), run("c", "skipped"), run("d", "neutral")];
  const checks = checksAt(runs, [{ id: 9, context: "s", state: "pending", created_at: "2026-12-30T18:41:00Z" }], at);
  assert.deepEqual(checks.map(c => c.state), ["failure", "in_progress", "skipped", "neutral", "pending"]);
  assert.deepEqual(bypassed(null, [], checks).optional.map(c => c.name), ["a", "b", "s"]);
  assert.deepEqual(currentApprovals([approval], "alice", at), ["bob"]);
  assert.deepEqual(currentApprovals([approval, { ...approval, state: "CHANGES_REQUESTED" }], "alice", at), []);
  assert.deepEqual(currentApprovals([{ ...approval, submitted_at: "2026-12-30T18:50:00Z" }], "alice", at), []);
  assert.deepEqual(currentApprovals([approval], "bob", at), []);
  assert.deepEqual(labelReasons("nothing here"), []);
});

test("the direct commit check asks for the API version that still returns merge commits", async t => {
  const { monitor, env, jobs } = setup();
  const request = monitor.request.bind(monitor);
  monitor.request = (path, options) => request(path, { ...options, token: "x" });
  t.mock.method(globalThis, "fetch", async (url, { headers }) => Response.json([{ base: { ref: "master" }, merged_at: "now",
    ...(headers["X-GitHub-Api-Version"] === "2022-11-28" && { merge_commit_sha: "abc" }) }]));
  await monitor.process(signalOf("push", push, env));
  assert.deepEqual(jobs(), []);
});

test("the job log follows GitHub's redirect without the token", async t => {
  const { monitor } = setup();
  monitor.request = async () => new Response(null, { status: 302, headers: { location: "https://logs.example/x" } });
  const sent = t.mock.method(globalThis, "fetch", async () => new Response("log"));
  assert.equal(await monitor.jobLog("/repos/a/b", 1), "log");
  assert.equal(sent.mock.calls[0].arguments[1], undefined);
});

test("direct pushes exclude tags, creation, deletion, ordinary branches and merged commits", async () => {
  const { monitor, env, jobs } = setup();
  const signal = extra => signalOf("push", { ...push, ...extra }, env);
  for (const extra of [{ ref: "refs/tags/v1" }, { created: true }, { deleted: true }, { forced: true },
    { ref: "refs/heads/dev" }, { sender: { login: "x[bot]", type: "Bot" } }]) assert.equal(signal(extra), null);
  monitor.list = async () => [{ base: { ref: "master" }, merged_at: "now", merge_commit_sha: "abc" }];
  await monitor.process(signal({}));
  monitor.list = async () => [];
  await monitor.process(signal({}));
  let protectedBranch = false;
  monitor.get = async () => ({ protected: protectedBranch, name: "dev" });
  await monitor.process(signal({ ref: "refs/heads/dev", forced: true }));
  protectedBranch = true;
  await monitor.process(signal({ ref: "refs/heads/dev", forced: true }));
  assert.deepEqual(jobs().map(j => j.event), ["direct_push", "protected_force_push"]);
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

test("webhook reads don't use up the request reserve, and a real shortage says so", async t => {
  const { monitor, jobs } = setup();
  const send = monitor.request;
  monitor.request = (path, options) => send.call(monitor, path, { ...options, token: "test" });
  const left = { core: 5000, webhook_deliveries: 500 };
  const read = [];
  t.mock.method(globalThis, "fetch", async url => {
    const path = new URL(url).pathname;
    read.push(path);
    const resource = path.endsWith("/hooks") ? "webhook_deliveries" : "core";
    const headers = { "x-ratelimit-resource": resource, "x-ratelimit-remaining": String(--left[resource]) };
    const name = path.split("/").pop();
    const body = ["secrets", "variables", "environments", "installations"].includes(name) ? { [name]: [] }
      : path.includes("/actions/permissions") ? {} : path === "/orgs/GTNewHorizons" ? { members_can_create_teams: false } : [];
    return Response.json(body, { headers });
  });
  await scanOrg(monitor);
  await scanRepo(monitor, repository);
  assert.deepEqual(jobs(), []);
  for (const path of ["/orgs/GTNewHorizons/actions/secrets", "/orgs/GTNewHorizons/actions/variables",
    "/repos/GTNewHorizons/GT5/actions/secrets", "/repos/GTNewHorizons/GT5/actions/variables", "/repos/GTNewHorizons/GT5/environments"]) {
    assert.ok(read.includes(path), path);
  }
  assert.equal(monitor.remaining, left.core);
  left.core = 500;
  await scanRepo(monitor, repository);
  const cards = jobs().map(j => j.message.embeds[0].description);
  assert.equal(cards.length, 4);
  assert.ok(cards.every(c => c.includes("Fewer than 500 GitHub API requests left")));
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
