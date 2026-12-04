import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { d1 } from "./fixture.js";
import worker from "../src/index.js";
import { ReviewRequests } from "../src/app.js";

const SECRET = "test-secret";
const repository = { id: 2, name: "Angelica", full_name: "GTNewHorizons/Angelica", owner: { login: "GTNewHorizons" }, private: false };
const pullRequest = { id: 77, number: 9, title: "Fix", state: "open", draft: false, user: { login: "tester", type: "User" },
  labels: [], requested_teams: [], created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z" };

const raw = new DatabaseSync(":memory:");
raw.exec(readFileSync("worker/schema.sql", "utf8"));
const DB = d1(raw);

async function deliver(payload, env) {
  const body = JSON.stringify(payload);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = Buffer.from(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body))).toString("hex");
  const response = await worker.fetch(
    new Request("https://worker.test/webhook", { method: "POST", body, headers: { "x-github-event": "pull_request", "x-hub-signature-256": `sha256=${sig}` } }),
    { DB, GITHUB_WEBHOOK_SECRET: SECRET, ...env },
    { waitUntil() {} },
  );
  return response.status;
}

function binding(status = 200) {
  const sent = [];
  return { sent, getByName: (name) => ({ fetch: async (url, init) => {
    sent.push({ name, body: JSON.parse(init.body) });
    return new Response("", { status });
  } }) };
}

test("ready pull requests reach the review requests object in the app Worker", async () => {
  const reviews = binding();
  assert.equal(await deliver({ action: "opened", repository, pull_request: pullRequest }, { REVIEW_REQUESTS: reviews }), 200);
  assert.equal(await deliver({ action: "opened", repository, pull_request: { ...pullRequest, draft: true } }, { REVIEW_REQUESTS: reviews }), 200);
  assert.equal(await deliver({ action: "opened", repository, pull_request: pullRequest }, {}), 200);
  assert.deepEqual(reviews.sent, [{ name: "gtnewhorizons/angelica", body: { repository: { full_name: "GTNewHorizons/Angelica", name: "Angelica" }, pull_request: { number: 9, user: { login: "tester" }, requested_teams: [] } } }]);
});

test("a failed review request fails the delivery so it is redelivered", async () => {
  assert.equal(await deliver({ action: "ready_for_review", repository, pull_request: pullRequest }, { REVIEW_REQUESTS: binding(502) }), 503);
});

test("the ReviewRequests object needs Org-Manager's key", () => {
  assert.throws(() => new ReviewRequests({}, {}), /key is missing/);
  assert.doesNotThrow(() => new ReviewRequests({}, { ORG_MANAGER_PRIVATE_KEY: "fixture" }));
});
