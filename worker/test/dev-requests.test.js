import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { d1 } from "./fixture.js";
import worker from "../src/index.js";
import { DevRequests } from "../src/app.js";
import { buildTeamProposal, getTeamCatalog, parseTeamProposal, planMembership, readMembership } from "../src/dev-requests/worker/dev-request-teams.mjs";

const SECRET = "test-secret";
const opener = { id: 123, login: "tester", type: "User" };
const repository = { id: 1, name: "Dev-Requests", full_name: "GTNewHorizons/Dev-Requests", owner: { login: "GTNewHorizons" } };
const issue = { id: 456, number: 1, title: "Change Review Teams", body: "", state: "open", user: opener,
  labels: [], created_at: "2026-11-30T00:00:00Z", updated_at: "2026-11-30T00:00:00Z" };

const raw = new DatabaseSync(":memory:");
raw.exec(readFileSync("worker/schema.sql", "utf8"));
const DB = d1(raw);

async function deliver(event, payload, env) {
  const body = JSON.stringify(payload);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body))).toString("hex");
  const response = await worker.fetch(
    new Request("https://worker.test/webhook", { method: "POST", body, headers: { "x-github-event": event, "x-hub-signature-256": `sha256=${sig}` } }),
    { DB, GITHUB_WEBHOOK_SECRET: SECRET, ...env },
    { waitUntil() {} },
  );
  return response.status;
}

function queue(status = 202) {
  const sent = [];
  return { sent, getByName: (name) => ({ fetch: async (url, init) => {
    sent.push({ name, body: JSON.parse(init.body) });
    return new Response(null, { status });
  } }) };
}

test("Dev-Requests issue deliveries reach the queue in the app Worker", async () => {
  const binding = queue();
  assert.equal(await deliver("issues", { action: "opened", repository, issue, sender: opener }, { DEV_REQUESTS: binding }), 200);
  assert.equal(await deliver("issues", { action: "opened", repository, issue, sender: opener }, {}), 200);
  assert.deepEqual(binding.sent, [{ name: "gtnewhorizons/dev-requests:123", body: { number: 1, issueId: 456, authorId: 123, kind: "review" } }]);
});

test("a refused enqueue fails the delivery so it is redelivered", async () => {
  assert.equal(await deliver("issues", { action: "opened", repository, issue, sender: opener }, { DEV_REQUESTS: queue(500) }), 503);
});

test("the DevRequests object needs Org-Manager's key and schedules what it records", async () => {
  const data = new Map();
  const storage = {
    alarm: null,
    get: async (key) => structuredClone(data.get(key)),
    put: async (key, value) => { data.set(key, structuredClone(value)); },
    delete: async (key) => { data.delete(key); },
    list: async ({ prefix }) => new Map([...data].filter(([key]) => key.startsWith(prefix))),
    async setAlarm(time) { this.alarm = time; },
    async deleteAlarm() { this.alarm = null; },
  };
  assert.throws(() => new DevRequests({ storage }, {}), /key is missing/);
  const object = new DevRequests({ storage }, { ORG_MANAGER_PRIVATE_KEY: "fixture" });
  const signal = { number: 1, issueId: 456, authorId: 123, kind: "review" };
  const response = await object.fetch(new Request("https://dev-requests.internal/event", { method: "POST", body: JSON.stringify(signal) }));
  assert.equal(response.status, 202);
  assert.equal((await storage.get("request:1")).kind, "review");
  assert.ok(storage.alarm);
});

test("the review catalog follows live GitHub teams, independent of the issue form", async () => {
  const config = { owner: "GTNewHorizons", developers: "1927065", hiatus: "20917922", modReviewTeamId: 20924150 };
  const developers = { id: 1927065, name: "Developers", slug: "developers", privacy: "closed" };
  const hiatus = { id: 20917922, name: "Developers on Hiatus", slug: "developers-on-hiatus", privacy: "closed" };
  const group = { id: 20924150, name: "Mod Specific Review", slug: "mod-specific-review", privacy: "closed", parent: developers };
  const cubic = { id: 21331125, name: "Cubic Chunks Review", slug: "cubic-chunks-review", privacy: "closed", parent: group };
  const future = { id: 123, name: "Future Review", slug: "future-review", privacy: "closed", parent: developers };
  const leads = { id: 124, name: "Game Balance Leads", slug: "game-balance-leads", privacy: "closed", parent: developers };
  const unrelated = { id: 126, name: "Outside Review", slug: "outside-review", privacy: "closed" };
  const list = [developers, hiatus, group, cubic, future, leads, unrelated];
  const member = { id: opener.id, inherited: false };
  const read = async (method, path) => {
    assert.equal(method, "GET");
    if (path.startsWith("/orgs/GTNewHorizons/teams?")) return list;
    assert.match(path, /^\/orgs\/GTNewHorizons\/teams\/[^/]+\/members\?/);
    return [developers.slug, future.slug, leads.slug].includes(path.split("/")[4]) ? [member] : [];
  };
  const catalog = await getTeamCatalog(read, config);
  assert.deepEqual([...catalog.review.keys()], ["Cubic Chunks Review", "Future Review"]);
  const current = await readMembership(read, config, catalog, opener);
  assert.deepEqual(current.review, ["Future Review"]);
  const proposal = buildTeamProposal(current.review, ["Cubic Chunks Review"]);
  assert.match(proposal, /Current: Future Review\nProposed: Cubic Chunks Review/);
  assert.match(proposal, /omitted current review teams will be removed/);
  const selection = parseTeamProposal(proposal.replace("Proposed: Cubic Chunks Review", "Proposed: Cubic Chunks Review, Future Review"), catalog);
  const plan = planMembership(catalog, "review", selection, current);
  assert.deepEqual(plan.steps, [{ label: "Cubic Chunks Review", teamId: cubic.id, direct: true }]);
  assert.throws(() => parseTeamProposal("Proposed: Outside Review", catalog));
  assert.throws(() => parseTeamProposal("Proposed: Game Balance Leads", catalog));
});
