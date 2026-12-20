/**
 *   node --experimental-sqlite worker/test/release-manager.test.js
 *
 * The Releases & Tags page: the tag predictor and the bumps, what it learns,
 * the releases it makes and the ones it deletes, against a real SQLite
 * database and a stubbed GitHub.
 */

import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { deletePreview, deleteRun, rebuildStatus, releasePreview, releaseRun, releaseStatus, repoList } from "../src/release-manager.js";
import { handleEvent } from "../src/handlers.js";
import { deleteSnapshot, editSnapshot, listSnapshots, revertChange, saveSnapshot } from "../src/release-snapshots.js";
import { bumpTag, compareVersions, globToRegex, inSeries, learnRule, planTag, predictDatedTag, predictTag, ruleFrom, seriesOf } from "../../web/js/release-tags.js";
import { forgetToken } from "../src/github.js";
import { forgetOrgManagerToken } from "../src/org-manager.js";

let passed = 0;
let failed = 0;
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  ok ? passed++ : failed++;
  console.log(
    `  ${ok ? "ok  " : "FAIL"}  ${name}` +
      (ok ? "" : `\n          expected ${JSON.stringify(expected)}\n          got      ${JSON.stringify(actual)}`),
  );
}

console.log("\npredicting a tag");
check("bumps the last number", predictTag("2.7.5"), "2.7.6");
check("counts up from a -pre and drops it", predictTag("2.7.5-pre"), "2.7.6");
check("keeps leading zeros and long versions", predictTag("5.09.54.243"), "5.09.54.244");
check("keeps a v prefix", predictTag("v1.2.9"), "v1.2.10");
check("pads a zero-padded last number", predictTag("1.07"), "1.08");
check("keeps a suffix", predictTag("1.1.71-GTNH"), "1.1.72-GTNH");
check("bumps the last number when words come first", predictTag("rv3-beta-1091-GTNH"), "rv3-beta-1092-GTNH");
check("a -pre after a suffix", predictTag("1.1.71-GTNH-pre"), "1.1.72-GTNH");
check("leaves a Minecraft version alone", predictTag("2.3.92-1.7.10"), "2.3.93-1.7.10");
check("wherever it sits", predictTag("1.9.2-GTNH-1.7.10-Edition"), "1.9.3-GTNH-1.7.10-Edition");
check("but still counts a version that only looks like it", predictTag("21.7.10"), "21.7.11");
check("gives up on a tag with no number", predictTag("latest"), null);
check("follows a learned minor bump", predictTag("1.4.47", { fromEnd: 1, step: 1 }), "1.5.0");
check("falls back when a rule doesn't fit", predictTag("1.2", { fromEnd: 5, step: 1 }), "1.3");

console.log("\nthe dated modpack tags");
{
  const now = Date.parse("2026-10-24T15:00:00Z");
  const last = "2.9.0-nightly-2026-10-21";
  check("today's date after the last tag's prefix", predictDatedTag(last, new Set([last]), now), "2.9.0-nightly-2026-10-24");
  const today = new Set(["2.9.0-nightly-2026-10-24"]);
  check("a second release today is -02", predictDatedTag("2.9.0-nightly-2026-10-24", today, now), "2.9.0-nightly-2026-10-24-02");
  today.add("2.9.0-nightly-2026-10-24-02");
  check("a third is -03", predictDatedTag("2.9.0-nightly-2026-10-24-02", today, now), "2.9.0-nightly-2026-10-24-03");
  check("a dated pre reserves today's number", predictDatedTag(last + "-pre", new Set(["2.9.0-nightly-2026-10-24-pre"]), now), "2.9.0-nightly-2026-10-24-02");
  check("a tag with no date gives up", predictDatedTag("2.9.0-RC-2", today, now), null);
}

console.log("\nlearning from a correction");
check("a minor bump", learnRule("1.4.47", "1.5.0"), { fromEnd: 1, step: 1 });
check("a major bump", learnRule("1.4.47", "2.0.0"), { fromEnd: 2, step: 1 });
check("a skipped number teaches nothing", learnRule("1.4.47", "1.4.49"), null);
check("an odd jump teaches nothing", learnRule("1.4.47", "1.5.3"), null);
check("a -pre teaches nothing", learnRule("1.4.47", "1.5.0-pre"), null);
check("a format change teaches nothing", learnRule("1.4", "1.4.1"), null);
check("a suffix change teaches nothing", learnRule("1.4.47", "1.5.0-GTNH"), null);
check("a bump before a Minecraft version", learnRule("2.3.92-1.7.10", "2.4.0-1.7.10"), { fromEnd: 1, step: 1 });
check("a bump under a suffix", learnRule("1.1.71-GTNH", "1.2.0-GTNH"), { fromEnd: 1, step: 1 });
check(
  "the newest learnable correction wins",
  ruleFrom([
    { previous_tag: "1.5.0", tag: "1.5.9" },
    { previous_tag: "1.4.47", tag: "1.5.0" },
    { previous_tag: "1.3.2", tag: "2.0.0" },
  ]),
  { fromEnd: 1, step: 1 },
);

console.log("\nbumping a chosen number");
const bumps = (tag) => ["patch", "minor", "major", "super"].map((b) => {
  const out = bumpTag(tag, b);
  return out ? `${out.tag}${out.fellBack ? "*" : ""}` : null;
});
check("four numbers", bumps("5.09.54.243"), ["5.09.54.244", "5.09.55.0", "5.10.0.0", "6.00.0.0"]);
check("keeps a suffix", bumps("1.1.71-GTNH"), ["1.1.72-GTNH", "1.2.0-GTNH", "2.0.0-GTNH", "2.0.0-GTNH*"]);
check("leaves a Minecraft version alone", bumps("2.3.92-1.7.10"), ["2.3.93-1.7.10", "2.4.0-1.7.10", "3.0.0-1.7.10", "3.0.0-1.7.10*"]);
check("never touches a number glued to letters", bumps("rv3-beta-1091-GTNH"), ["rv3-beta-1092-GTNH", "rv3-beta-1092-GTNH*", "rv3-beta-1092-GTNH*", "rv3-beta-1092-GTNH*"]);
check("but counts a v prefix", bumps("v2.3"), ["v2.4", "v3.0", "v3.0*", "v3.0*"]);
check("drops a release-candidate number", bumps("2.9.0-RC-2"), ["2.9.1", "2.10.0", "3.0.0", "3.0.0*"]);
check("from a -pre", bumps("1.4.47-pre"), ["1.4.48", "1.5.0", "2.0.0", "2.0.0*"]);
check("says which number it fell back to", [bumpTag("1.4", "super").used, bumpTag("7", "minor").used], ["minor", "patch"]);
check("gives up on a tag with no number", bumpTag("latest", "minor"), null);

console.log("\nplanning a row");
{
  const row = { repo: "GTNHLib", lastTag: "0.11.54", taken: ["0.11.54", "0.12.0", "0.11.55-pre"], learned: null, dated: false };
  check("a pre tag reserves its number", [planTag(row).tag, planTag(row).skipped], ["0.11.56", ["0.11.55-pre"]]);
  check("steps past consecutive pre tags", planTag({ ...row, taken: ["0.11.55-pre", "0.11.56-PRE"] }).tag, "0.11.57");
  check("an explicit stable tag is still allowed", planTag(row, { pattern: "0.11.55" }).invalid, null);
  check("a minor bump steps past a taken tag", [planTag(row, { bump: "minor" }).tag, planTag(row, { bump: "minor" }).skipped], ["0.13.0", ["0.12.0"]]);
  check("pre-release adds -pre and steps past a taken one", planTag(row, { pre: true }).tag, "0.11.56-pre");
  check("a pattern fills its tokens", planTag(row, { pattern: "{next}-freeze-{date}", now: Date.parse("2026-11-03T01:00:00Z") }).tag, "0.11.56-freeze-2026-11-03");
  check("a literal pattern that's taken is invalid", planTag(row, { pattern: "0.12.0" }).invalid, "Already tagged in this repo");
  check("a pattern with pre-release", planTag(row, { pattern: "2.8.0", pre: true }).tag, "2.8.0-pre");
  check("a pattern can't use {last} with no tag", Boolean(planTag({ ...row, lastTag: null }, { pattern: "{last}-x" }).invalid), true);
  check("a learned rule only applies when predicted", [planTag({ ...row, learned: { fromEnd: 1, step: 1 } }).tag, planTag({ ...row, learned: { fromEnd: 1, step: 1 } }, { bump: "patch" }).tag], ["0.13.0", "0.11.56"]);
  check("a one-number tag says it fell back", planTag({ ...row, lastTag: "rv3-beta-1091" }, { bump: "major" }).notes, ["Only one number, so this is a patch bump"]);
  check("no earlier tag needs typing", planTag({ ...row, lastTag: null }).invalid, "No earlier version tag to count up from. Type the tag in");
  const dated = { repo: "GT-New-Horizons-Modpack", dated: true, lastTag: "2.9.0-nightly-2026-10-21", taken: [] };
  check("a dated repo ignores the bump", planTag(dated, { bump: "major", now: Date.parse("2026-10-24T15:00:00Z") }).tag, "2.9.0-nightly-2026-10-24");
}


console.log("\na snapshot's series");
check("drops the last number for Patch", seriesOf("5.09.54.233"), "5.09.54.*");
check("keeps text before the version", [seriesOf("v2.3"), seriesOf("1.1.71-GTNH")], ["v2.*", "1.1.*"]);
check("cuts further for a bigger bump", seriesOf("5.09.54.233", "minor"), "5.09.*");
check("can't tell lines apart with one number, or by date", [seriesOf("rv3-beta-1091"), seriesOf("2.9.0-nightly-2026-10-21")], [null, null]);
check("matches its own line only", ["5.09.54.234", "5.09.54.234-pre", "5.09.55.0", "5.09.540.1"].map((t) => inSeries("5.09.54.*", t)), [true, true, false, false]);
check("compares versions by number", [compareVersions("5.09.55.0", "5.09.54.240"), compareVersions("1.1.9", "1.1.10"), compareVersions("2.0", "2.0")], [1, -1, 0]);

console.log("\ntag patterns");
check("* and ? match", ["2.8.0-pre", "2.8.0-pre2", "2.8.1-pre", "x2.8.0-pre"].filter((t) => globToRegex("2.8.?-pre*").test(t)), ["2.8.0-pre", "2.8.0-pre2", "2.8.1-pre"]);
check("dots are literal", globToRegex("1.2").test("1x2"), false);

const raw = new DatabaseSync(":memory:");
raw.exec(readFileSync("worker/schema.sql", "utf8"));
const statement = (sql) => {
  let bound = [];
  const api = {
    bind: (...args) => ((bound = args), api),
    async run() { const r = raw.prepare(sql).run(...bound); return { success: true, meta: { changes: r.changes } }; },
    async first() { return raw.prepare(sql).get(...bound) ?? null; },
    async all() { return { results: raw.prepare(sql).all(...bound) }; },
  };
  return api;
};
const db = { prepare: statement, async batch(list) { for (const s of list) await s.run(); return []; } };
const feedback = () => raw.prepare("SELECT repo, previous_tag, predicted_tag, tag, wrong, bump, released_by FROM release_tag_feedback ORDER BY id").all().map((r) => ({ ...r }));
const lock = () => JSON.parse(raw.prepare("SELECT value FROM meta WHERE key = 'release_manager_run'").get()?.value ?? "null");

const pair = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
);
const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64");
const PEM = `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g).join("\n")}\n-----END PRIVATE KEY-----\n`;

const logged = [];
const env = {
  DB: db,
  EVENT_LOG: {
    idFromName: (name) => name,
    get: () => ({ fetch: async (_url, init) => (logged.push(JSON.parse(init.body)), new Response(null, { status: 204 })) }),
  },
  GITHUB_ORG: "GTNewHorizons",
  GH_APP_ID: "4745300",
  GH_APP_PRIVATE_KEY: PEM,
  ORG_MANAGER_APP_ID: "5299242",
  ORG_MANAGER_PRIVATE_KEY: PEM,
};

const sha = (c) => c.repeat(40);
const repo = (name, { releases = [], tags = [], head = sha("a"), branches = {}, history = {}, prs = [], archived = false } = {}) => ({
  name,
  isArchived: archived,
  defaultBranchRef: { name: "master", target: { oid: head } },
  branches,
  history,
  prs: new Set(prs),
  releases: {
    totalCount: releases.length,
    nodes: releases.map((r) => {
      const o = typeof r === "string" ? { tagName: r } : r;
      return { isDraft: false, isPrerelease: false, publishedAt: "2026-10-01T00:00:00Z", databaseId: 100 + o.tagName.length, createdAt: "2026-10-01T00:00:00Z", tagCommit: { oid: o.sha ?? sha("0") }, ...o };
    }),
  },
  refs: {
    nodes: tags.map((n) => {
      const t = typeof n === "string" ? { name: n } : n;
      return { name: t.name, annotated: Boolean(t.annotated), target: { oid: t.sha ?? sha("0"), committedDate: "2026-10-01T00:00:00Z" } };
    }),
  },
});

const pageOf = (list, after) => {
  const at = after ? Number(after) : 0;
  return { pageInfo: { hasNextPage: at + 100 < list.length, endCursor: String(at + 100) }, items: list.slice(at, at + 100) };
};

let github = {};
let calls = [];
let refStatus = {};
let propsStatus = 200;
let graphqlMax = Infinity;
const slow = new Set();
const prFail = new Set();
const compareFail = new Set();

const issuer = (auth) => {
  try { return JSON.parse(Buffer.from(auth.replace("Bearer ", "").split(".")[1], "base64url")).iss; } catch { return null; }
};

globalThis.fetch = async (url, init = {}) => {
  const path = String(url).replace("https://api.github.com", "");
  const method = init.method ?? "GET";
  const auth = init.headers?.Authorization ?? "";
  if (path === "/orgs/GTNewHorizons/installation") return Response.json({ id: issuer(auth) === "5299242" ? 2 : 1 });
  const minted = path.match(/^\/app\/installations\/(\d)\/access_tokens$/);
  if (minted) {
    return Response.json({
      token: minted[1] === "2" ? "ghs_org_manager" : "ghs_dashbot",
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });
  }
  const token = auth.replace("Bearer ", "");
  if (path.startsWith("/orgs/GTNewHorizons/repos")) {
    calls.push(`GET repos ${token}`);
    return Response.json(Object.values(github).map((r) => ({ name: r.name, archived: r.isArchived, default_branch: "master", pushed_at: null, fork: false })));
  }
  if (path === "/orgs/GTNewHorizons/properties/schema") {
    if (propsStatus !== 200) return new Response("Resource not accessible by integration", { status: propsStatus });
    return Response.json([{ property_name: "Type", value_type: "single_select", allowed_values: ["Mod", "Tool"] }]);
  }
  if (path.startsWith("/orgs/GTNewHorizons/properties/values")) {
    if (propsStatus !== 200) return new Response("Resource not accessible by integration", { status: propsStatus });
    return Response.json([{ repository_name: "GTNHLib", properties: [{ property_name: "Type", value: "Mod" }] }]);
  }
  if (path === "/graphql") {
    const { query, variables } = JSON.parse(init.body);
    calls.push(`graphql ${token}`);
    if (query.includes("associatedPullRequests")) {
      const r = github[variables.name];
      calls.push(`prs ${variables.name} ${variables.branch} ${variables.n}`);
      if (prFail.has(variables.name)) return Response.json({ errors: [{ message: "Something went wrong" }] });
      const list = r?.history[variables.branch.replace("refs/heads/", "")];
      if (!list) return Response.json({ data: { repository: { ref: null } } });
      const nodes = list.slice(0, variables.n).map((oid) => ({ oid, associatedPullRequests: { totalCount: r.prs.has(oid) ? 1 : 0 } }));
      return Response.json({ data: { repository: { ref: { target: { history: { nodes } } } } } });
    }
    if (query.includes("$branch: String!")) {
      const r = github[variables.name];
      calls.push(`branch ${variables.name} ${variables.branch}${variables.tags ? " tags" : ""}${variables.history ? " history" : ""}`);
      if (!r) return Response.json({ data: { repository: null } });
      const out = {};
      if (variables.tags) {
        const p = pageOf(r.refs.nodes, variables.tagsAfter);
        out.refs = {
          pageInfo: p.pageInfo,
          nodes: p.items.map((n) => ({ name: n.name, target: n.annotated ? { oid: sha("f"), target: { oid: n.target.oid } } : { oid: n.target.oid } })),
        };
      }
      if (variables.history) {
        const list = r.history[variables.branch.replace("refs/heads/", "")];
        const p = list && pageOf(list, variables.historyAfter);
        out.ref = list ? { target: { history: { pageInfo: p.pageInfo, nodes: p.items.map((oid) => ({ oid })) } } } : null;
      }
      return Response.json({ data: { repository: out } });
    }
    if (query.includes("$name: String!")) {
      const r = github[variables.name];
      if (!r) return Response.json({ data: { repository: null } });
      const nodes = r.refs.nodes.filter((n) => !variables.q || n.name.includes(variables.q)).slice(0, variables.n);
      return Response.json({ data: { repository: { ...r, refs: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } });
    }
    if (query.includes("compare(headRef")) {
      const data = {};
      for (const [, alias, name, body] of query.matchAll(/(r\d+): repository\(owner: \$org, name: "([^"]+)"\) \{ defaultBranchRef \{ ([^\n]*) \} \}/g)) {
        if (compareFail.has(name)) return Response.json({ errors: [{ message: "Something went wrong" }] });
        const r = github[name];
        const master = r?.history.master;
        const ref = {};
        for (const [, c, v] of body.matchAll(/(c\d+): compare\(headRef: \$(h\d+_\d+)\)/g)) {
          const tag = variables[v].replace("refs/tags/", "");
          const oid = r?.releases.nodes.find((n) => n.tagName === tag)?.tagCommit?.oid ?? r?.refs.nodes.find((n) => n.name === tag)?.target.oid;
          ref[c] = master ? { status: master.includes(oid) ? "BEHIND" : "DIVERGED" } : null;
        }
        data[alias] = r ? { defaultBranchRef: ref } : null;
      }
      return Response.json({ data });
    }
    const asked = [...query.matchAll(/(r\d+): repository\(owner: \$org, name: "([^"]+)"\)/g)];
    if (asked.length > graphqlMax || asked.some(([, , name]) => slow.has(name))) return new Response("error code: 502", { status: 502 });
    const data = {};
    for (const [, alias, name] of asked) {
      const r = github[name];
      if (!r) { data[alias] = null; continue; }
      const b = variables[`b${alias.slice(1)}`];
      data[alias] = { ...r, branch: b ? (r.branches[b.replace("refs/heads/", "")] ? { target: { oid: r.branches[b.replace("refs/heads/", "")] } } : null) : undefined };
    }
    return Response.json({ data });
  }
  const rel = path.match(/^\/repos\/GTNewHorizons\/([^/]+)\/releases$/);
  if (rel && method === "POST") {
    calls.push(`POST ${rel[1]} ${token} ${init.body}`);
    const status = refStatus[rel[1]] ?? 201;
    if (status === 422) return new Response('{"message":"Validation Failed","errors":[{"resource":"Release","code":"already_exists","field":"tag_name"}]}', { status });
    if (status !== 201) return new Response("Resource not accessible by integration", { status });
    const tag = JSON.parse(init.body).tag_name;
    github[rel[1]]?.releases.nodes.unshift({ tagName: tag, isDraft: false, publishedAt: "2026-11-01T00:00:00Z", tagCommit: { oid: JSON.parse(init.body).target_commitish } });
    return Response.json({ id: 7000 + calls.length, html_url: `https://github.com/GTNewHorizons/${rel[1]}/releases/tag/${tag}` }, { status });
  }
  const byTag = path.match(/^\/repos\/GTNewHorizons\/([^/]+)\/releases\/tags\/(.+)$/);
  if (byTag) {
    calls.push(`GET release ${byTag[1]} ${decodeURIComponent(byTag[2])}`);
    const r = github[byTag[1]]?.releases.nodes.find((n) => n.tagName === decodeURIComponent(byTag[2]) && !n.isDraft);
    return r ? Response.json({ id: r.databaseId }) : new Response('{"message":"Not Found"}', { status: 404 });
  }
  const delRel = path.match(/^\/repos\/GTNewHorizons\/([^/]+)\/releases\/(\d+)$/);
  if (delRel && method === "DELETE") {
    calls.push(`DELETE release ${delRel[1]} ${delRel[2]} ${token}`);
    return new Response(null, { status: 204 });
  }
  const delRef = path.match(/^\/repos\/GTNewHorizons\/([^/]+)\/git\/refs\/tags\/(.+)$/);
  if (delRef && method === "DELETE") {
    calls.push(`DELETE tag ${delRef[1]} ${decodeURIComponent(delRef[2])} ${token}`);
    const status = refStatus[`${delRef[1]}:tag`] ?? 204;
    if (status === 422) return new Response('{"message":"Repository rule violations found\\n\\nCannot delete this protected tag."}', { status });
    if (status === 4220) return new Response('{"message":"Reference does not exist"}', { status: 422 });
    return new Response(null, { status });
  }
  return new Response("not stubbed", { status: 404 });
};

const T0 = Date.parse("2026-10-24T12:00:00Z");

console.log("\nthe repo list");
github = {
  GTNHLib: repo("GTNHLib", { releases: ["0.11.54"], tags: ["0.11.54", "0.11.53"], branches: { dev: sha("9") } }),
  Old: repo("Old", { archived: true }),
};
{
  const out = await repoList(env);
  check("answers 200 without archived repos", [out.status, out.body.repos.map((r) => r.name), out.body.archived], [200, ["GTNHLib"], 1]);
  check("with each repo's custom properties", out.body.repos[0].properties, { Type: "Mod" });
  check("and the property schema", out.body.schema, [{ name: "Type", type: "single_select", allowed: ["Mod", "Tool"], description: null, required: false, default: null, editableBy: "org_actors", explicit: false }]);
  propsStatus = 403;
  const no = await repoList(env);
  check("says what permission is missing", [no.status, /Custom properties: Read/.test(no.body.propertiesError)], [200, true]);
  propsStatus = 200;
}

console.log("\nthe preview");
{
  github = {
    Published: repo("Published", { releases: [
      { tagName: "1.2.9", isDraft: true },
      { tagName: "1.2.3", publishedAt: "2026-10-20T10:00:00Z" },
      { tagName: "1.2.6-pre", isPrerelease: true, publishedAt: "2026-10-21T10:00:00Z" },
    ] }),
    Flagged: repo("Flagged", { releases: [{ tagName: "4.5.6", isPrerelease: true }] }),
  };
  const [p, f] = (await releasePreview(env, ["Published", "Flagged"])).body.repos;
  check("the last published pre beats an earlier stable release", [p.lastTag, p.predicted, p.lastWasPre], ["1.2.6-pre", "1.2.7", true]);
  check("GitHub's pre flag works without a suffix", [f.predicted, f.lastWasPre], ["4.5.7", true]);
}
github = {
  GTNHLib: repo("GTNHLib", { releases: [{ tagName: "0.11.54", sha: sha("a") }], tags: ["0.11.54", "0.11.53"], branches: { dev: sha("9") } }),
  StructureLib: repo("StructureLib", { releases: ["latest", "1.4.47"], tags: ["latest", "1.4.47"] }),
  Navigator: repo("Navigator", { releases: ["1.2.0-pre"], tags: ["1.2.0-pre"] }),
  Failed: repo("Failed", { releases: ["2.0.3"], tags: ["2.0.4", "2.0.3"] }),
  NoWorkflow: repo("NoWorkflow", { releases: ["1.0.0"], tags: ["1.0.0"] }),
  "GT-New-Horizons-Modpack": repo("GT-New-Horizons-Modpack", {
    releases: ["2.9.0-nightly-2026-10-24", "2.9.0-RC-2", "2.9.0-nightly-2026-10-21"],
    tags: ["2.9.0-nightly-2026-10-24", "2.9.0-RC-2", "2.9.0-nightly-2026-10-21"],
  }),
};
calls = [];
{
  const out = await releasePreview(env, ["GTNHLib", "StructureLib", "Navigator", "Failed", "NoWorkflow", "GT-New-Horizons-Modpack", "Gone", "bad name!"], { now: Date.parse("2026-10-24T15:00:00Z") });
  const by = Object.fromEntries(out.body.repos.map((r) => [r.repo, r]));
  check("answers 200", out.status, 200);
  check("reads GitHub as NH-Dashbot", calls, ["graphql ghs_dashbot", "graphql ghs_dashbot"]);
  check("drops names that aren't repo names", out.body.repos.length, 7);
  const pack = by["GT-New-Horizons-Modpack"];
  check("dates the modpack, skipping an RC", [pack.lastTag, pack.predicted, pack.dated], ["2.9.0-nightly-2026-10-24", "2.9.0-nightly-2026-10-24-02", true]);
  check("predicts from the newest release", [by.GTNHLib.lastTag, by.GTNHLib.predicted, by.GTNHLib.sha, by.GTNHLib.branch], ["0.11.54", "0.11.55", sha("a"), "master"]);
  check("says when nothing changed since the last release", [by.GTNHLib.unchanged, by.StructureLib.unchanged], [true, false]);
  check("hands over the taken tags", by.Failed.taken.sort(), ["2.0.3", "2.0.4"]);
  check("skips a release that isn't a version", [by.StructureLib.lastTag, by.StructureLib.predicted], ["1.4.47", "1.4.48"]);
  check("counts up from a -pre", [by.Navigator.predicted, by.Navigator.lastWasPre], ["1.2.1", true]);
  check("steps past a tag that already exists", by.Failed.predicted, "2.0.5");
  check("flags a repo GitHub doesn't know", Boolean(by.Gone.problem), true);
  check("no stats yet", out.body.stats, { total: 0, matched: 0, wrong: 0 });
}
{
  const out = await releasePreview(env, [{ repo: "GTNHLib", branch: "dev" }, { repo: "Navigator", branch: "dev" }]);
  const by = Object.fromEntries(out.body.repos.map((r) => [r.repo, r]));
  check("targets another branch", [by.GTNHLib.branch, by.GTNHLib.sha, by.GTNHLib.customBranch, by.GTNHLib.unchanged], ["dev", sha("9"), true, false]);
  check("and says when a repo doesn't have it", [by.Navigator.problem, by.Navigator.sha], ["No dev branch", null]);
}
{
  graphqlMax = 3;
  slow.add("Navigator");
  calls = [];
  const out = await releasePreview(env, ["GTNHLib", "StructureLib", "Navigator", "Failed", "NoWorkflow", "GT-New-Horizons-Modpack"]);
  const by = Object.fromEntries(out.body.repos.map((r) => [r.repo, r]));
  check("when GitHub times out, splits the batch and carries on", [out.status, by.GTNHLib.predicted, by.Failed.predicted, by["GT-New-Horizons-Modpack"].dated], [200, "0.11.55", "2.0.5", true]);
  check("and flags only the repo GitHub never answered for", [/didn't answer/.test(by.Navigator.problem), out.body.repos.filter((r) => r.problem).length], [true, 1]);
  graphqlMax = Infinity;
  slow.clear();
}
for (const [name, list] of [["an empty list", []], ["a bad branch", [{ repo: "GTNHLib", branch: "../x" }]]]) {
  const out = await releasePreview(env, list);
  check(`${name} is a 400`, out.status, 400);
}

console.log("\nreleasing");
calls = [];
{
  const out = await releaseRun(env, "admin@example.com", {
    run: "run-aaaaaaaa", last: false, items: [
      { repo: "GTNHLib", tag: "0.11.55", sha: sha("a"), previous: "0.11.54", predicted: "0.11.55", bump: "predicted", wrong: true },
      { repo: "StructureLib", tag: "1.5.0", sha: sha("b"), previous: "1.4.47", predicted: "1.4.48", bump: "predicted", wrong: true },
    ],
  }, { now: T0, pace: 0 });
  check("answers 200", out.status, 200);
  check(
    "rechecks, then creates each release at its pinned commit, as Org-Manager",
    calls.filter((c) => c.startsWith("POST")),
    [
      `POST GTNHLib ghs_org_manager {"tag_name":"0.11.55","target_commitish":"${sha("a")}","name":"0.11.55","generate_release_notes":true}`,
      `POST StructureLib ghs_org_manager {"tag_name":"1.5.0","target_commitish":"${sha("b")}","name":"1.5.0","generate_release_notes":true}`,
    ],
  );
  check("holds the run open between batches", [lock()?.run, lock()?.made], ["run-aaaaaaaa", 2]);
  check("posts nothing to GitHub Logs yet", logged.length, 0);
}
{
  const other = await releaseRun(env, "other@example.com", { run: "run-bbbbbbbb", last: true, items: [{ repo: "NoWorkflow", tag: "1.0.1", sha: sha("e") }] }, { now: T0 + 20_000, pace: 0 });
  check("a second run meanwhile is refused", [other.status, other.body.error], [409, "admin@example.com is releasing right now (last batch 20s ago). Wait for it to finish"]);
}
calls = [];
{
  const out = await releaseRun(env, "admin@example.com", {
    run: "run-aaaaaaaa", last: true, items: [
      { repo: "Navigator", tag: "2.0.0", sha: sha("c"), previous: "1.2.0-pre", predicted: "1.2.1", bump: "major" },
      { repo: "NoWorkflow", tag: "1.0.1-freeze", sha: sha("e"), previous: "1.0.0", predicted: "1.0.1", bump: "pattern", wrong: true, notLatest: true },
    ],
  }, { now: T0 + 30_000, pace: 0 });
  check("the same run carries on", out.status, 200);
  check(
    "only a not-latest release asks GitHub not to make it the latest",
    calls.filter((c) => c.startsWith("POST")).map((c) => JSON.parse(c.split(" ").slice(3).join(" ")).make_latest ?? null),
    [null, "false"],
  );
  check(
    "keeps every release, with how its tag was chosen, and only a predicted one as wrong",
    feedback().map((r) => [r.repo, r.tag, r.wrong, r.bump]),
    [["GTNHLib", "0.11.55", 0, "predicted"], ["StructureLib", "1.5.0", 1, "predicted"], ["Navigator", "2.0.0", 0, "major"], ["NoWorkflow", "1.0.1-freeze", 0, "pattern"]],
  );
  check("lets the run go at the end", lock(), null);
  check(
    "and posts one line for the whole run",
    [logged.length, logged.at(-1).box, logged.at(-1).actor, logged.at(-1).text, logged.at(-1).tone],
    [1, "releases", "admin@example.com", "ran Releases & Tags: GTNHLib 0.11.55, StructureLib 1.5.0, Navigator 2.0.0, NoWorkflow 1.0.1-freeze", "good"],
  );
}

console.log("\na release made since the preview");
calls = [];
{
  const out = await releaseRun(env, "other@example.com", {
    run: "run-cccccccc", last: true, items: [
      { repo: "GTNHLib", tag: "0.11.56", sha: sha("a"), previous: "0.11.54", predicted: "0.11.55" },
      { repo: "Failed", tag: "2.0.5", sha: sha("d"), previous: "2.0.3", predicted: "2.0.5" },
    ],
  }, { now: T0 + 60_000, pace: 0 });
  const by = Object.fromEntries(out.body.results.map((r) => [r.repo, r]));
  check("is refused for that repo, saying who and when", by.GTNHLib.error, "0.11.55 was released 60s ago by admin@example.com since the preview. Open the preview again");
  check("and the rest still go", [by.Failed.ok, calls.filter((c) => c.startsWith("POST")).length], [true, 1]);
}

console.log("\nwhat it learned");
github.StructureLib = repo("StructureLib", { releases: ["1.5.0"], tags: ["1.5.0", "1.4.47"] });
{
  const out = await releasePreview(env, ["StructureLib", "Navigator"]);
  const by = Object.fromEntries(out.body.repos.map((r) => [r.repo, r]));
  check("a ticked correction changes that repo's next prediction", [by.StructureLib.predicted, by.StructureLib.learned], ["1.6.0", { fromEnd: 1, step: 1 }]);
  check("a chosen bump doesn't", by.Navigator.learned, null);
  check("the stats count predicted releases only", out.body.stats, { total: 3, matched: 2, wrong: 1 });
}

console.log("\nGitHub refusing some releases");
github.Failed = repo("Failed", { releases: ["2.0.5"], tags: ["2.0.5"] });
refStatus = { Failed: 422, NoWorkflow: 403 };
{
  const out = await releaseRun(env, "admin@example.com", {
    run: "run-dddddddd", last: true, items: [
      { repo: "Failed", tag: "2.0.6", sha: sha("d"), previous: "2.0.5", predicted: "2.0.6" },
      { repo: "NoWorkflow", tag: "1.0.2", sha: sha("e"), previous: "1.0.1-freeze", predicted: "1.0.2" },
    ],
  }, { now: T0 + 10 * 60_000, pace: 0 });
  const by = Object.fromEntries(out.body.results.map((r) => [r.repo, r]));
  check("all failing is a 502", out.status, 502);
  check("explains an existing tag", by.Failed.error, "that tag or release already exists");
  check("explains a missing permission", /Contents: Read and write/.test(by.NoWorkflow.error), true);
  check("and says so in GitHub Logs", [logged.at(-1).text, logged.at(-1).tone], ["ran Releases & Tags, and all 2 failed", "warn"]);
}
refStatus = {};

console.log("\nanother branch");
const filler = (n, c) => Array.from({ length: n }, (_, i) => `${c}${String(i).padStart(39, "0")}`);
github.Branchy = repo("Branchy", {
  releases: [{ tagName: "2.1.0", sha: sha("1") }, { tagName: "1.9.3", sha: sha("3") }],
  tags: [{ name: "2.1.0", sha: sha("1") }, { name: "2.0.0", sha: sha("2") }, { name: "1.9.3", sha: sha("3"), annotated: true }, { name: "1.9.2", sha: sha("4") }],
  head: sha("1"),
  branches: { "1.9.x": sha("5"), frozen: sha("3"), bare: sha("6"), old: sha("7"), master: sha("1") },
  history: {
    "1.9.x": [sha("5"), sha("3"), sha("4")],
    frozen: [sha("3"), sha("4")],
    bare: [sha("6"), sha("8")],
    old: [...filler(150, "7"), sha("4")],
  },
});
calls = [];
{
  const out = await releasePreview(env, [{ repo: "Branchy", branch: "1.9.x" }]);
  const b = out.body.repos[0];
  check("counts from the newest tag on that branch", [b.lastTag, b.lastSha, b.predicted, b.unchanged], ["1.9.3", sha("3"), "1.9.4", false]);
  check("and says so when it isn't the repo's last release", b.lastNote, "Counting from 1.9.3, the newest tag on 1.9.x");
  check("reads the branch in one query when the tag is near the top", calls.filter((c) => c.startsWith("branch")), ["branch Branchy refs/heads/1.9.x tags history"]);
}
{
  const out = await releasePreview(env, [{ repo: "Branchy", branch: "frozen" }]);
  check("follows an annotated tag to its commit, so an untouched branch says so", [out.body.repos[0].lastTag, out.body.repos[0].unchanged], ["1.9.3", true]);
}
calls = [];
{
  const out = await releasePreview(env, [{ repo: "Branchy", branch: "old" }]);
  const b = out.body.repos[0];
  check("pages back through the branch's history", [b.lastTag, b.predicted, calls.filter((c) => c.startsWith("branch")).length], ["1.9.2", "1.9.4", 2]);
}
{
  const out = await releasePreview(env, [{ repo: "Branchy", branch: "bare" }]);
  const b = out.body.repos[0];
  check("falls back to the repo's last release when the branch has no tag", [b.lastTag, b.predicted, b.lastNote], ["2.1.0", "2.1.1", "No tag anywhere on bare, so this counts from the repo's last release"]);
}
calls = [];
{
  const out = await releasePreview(env, [{ repo: "Branchy", branch: "master" }]);
  check("doesn't walk the default branch typed in by name", [out.body.repos[0].lastTag, out.body.repos[0].lastNote, calls.filter((c) => c.startsWith("branch")).length], ["2.1.0", null, 0]);
}
calls = [];
{
  const out = await releaseRun(env, "admin@example.com", {
    run: "run-ffffffff", last: true, items: [
      { repo: "Branchy", branch: "1.9.x", tag: "1.9.4", sha: sha("5"), previous: "1.9.3", predicted: "1.9.4", bump: "predicted" },
    ],
  }, { now: T0 + 20 * 60_000, pace: 0 });
  check("rechecks against the same branch before releasing", [out.status, out.body.results[0].ok, calls.some((c) => c === "branch Branchy refs/heads/1.9.x tags history")], [200, true, true]);
}
{
  const out = await releaseRun(env, "admin@example.com", {
    run: "run-gggggggg", last: true, items: [
      { repo: "Branchy", branch: "frozen", tag: "1.9.5", sha: sha("3"), previous: "1.9.2", predicted: "1.9.3", bump: "predicted" },
    ],
  }, { now: T0 + 21 * 60_000, pace: 0 });
  check("and refuses when that branch got a newer tag since the preview", [out.status, /^1\.9\.3 was released/.test(out.body.results[0].error)], [502, true]);
}
{
  const out = await releaseRun(env, "admin@example.com", { run: "run-gggggggh", last: true, items: [{ repo: "Branchy", branch: "../x", tag: "1.9.5", sha: sha("3") }] }, { now: T0, pace: 0 });
  check("a bad branch on a release is a 400", out.status, 400);
}

console.log("\nrefusing bad input");
for (const [name, body] of [
  ["no run id", { items: [{ repo: "GTNHLib", tag: "1.0.0", sha: sha("a") }] }],
  ["no items", { run: "run-eeeeeeee", items: [] }],
  ["a bad tag", { run: "run-eeeeeeee", items: [{ repo: "GTNHLib", tag: "../../x", sha: sha("a") }] }],
  ["a short SHA", { run: "run-eeeeeeee", items: [{ repo: "GTNHLib", tag: "1.0.0", sha: "abc" }] }],
  ["the same repo twice", { run: "run-eeeeeeee", items: [{ repo: "GTNHLib", tag: "1.0.0", sha: sha("a") }, { repo: "GTNHLib", tag: "1.0.1", sha: sha("a") }] }],
]) {
  const out = await releaseRun(env, "admin@example.com", body, { now: T0 + 60 * 60_000, pace: 0 });
  check(`${name} is a 400`, out.status, 400);
}

console.log("\na dry run");
calls = [];
{
  const before = feedback().length;
  const out = await releaseRun(env, "dev@localhost", { run: "run-ffffffff", last: true, items: [{ repo: "GTNHLib", tag: "0.11.57", sha: sha("a") }] }, { now: T0 + 2 * 3_600_000, dryRun: true });
  check("answers 200 marked dry", [out.status, out.body.dryRun], [200, true]);
  check("sends nothing to GitHub", calls, []);
  check("teaches nothing and holds nothing", [feedback().length, lock()], [before, null]);
}

console.log("\nwithout Org-Manager");
{
  const out = await releaseRun({ ...env, ORG_MANAGER_PRIVATE_KEY: undefined }, "admin@example.com", { run: "run-gggggggg", items: [{ repo: "GTNHLib", tag: "0.11.58", sha: sha("a") }] }, { now: T0 + 5 * 3_600_000 });
  check("says so", [out.status, /not set/.test(out.body.error)], [503, true]);
}

console.log("\nfinding what to delete");
github = {
  GTNHLib: repo("GTNHLib", {
    releases: [{ tagName: "2.8.0-pre", databaseId: 11 }, { tagName: "2.7.9", databaseId: 10 }, { tagName: "2.8.0-pre-draft", databaseId: 12, isDraft: true }],
    tags: ["2.8.0-pre", "2.8.0-pre2", "2.7.9"],
  }),
  Navigator: repo("Navigator", { releases: [{ tagName: "1.0.0", databaseId: 21 }], tags: ["1.0.0"] }),
  Old: repo("Old", { archived: true }),
};
{
  const out = await deletePreview(env, { repos: ["GTNHLib", "Navigator", "Old", "Gone"], pattern: "2.8.0-pre*" });
  const by = Object.fromEntries(out.body.repos.map((r) => [r.repo, r]));
  check("answers 200", out.status, 200);
  check(
    "matches tags and releases by pattern, drafts too",
    by.GTNHLib.matches.map((m) => [m.tag, m.release?.id ?? null, m.release?.draft ?? null, m.tagged]).sort(),
    [["2.8.0-pre", 11, false, true], ["2.8.0-pre-draft", 12, true, false], ["2.8.0-pre2", null, null, true]],
  );
  check("a repo with no match has none", by.Navigator.matches, []);
  check("archived and unknown repos say why", [Boolean(by.Old.problem), Boolean(by.Gone.problem)], [true, true]);
  const latest = await deletePreview(env, { repos: ["Navigator"], latest: true });
  check("or takes each repo's newest release", latest.body.repos[0].matches.map((m) => [m.tag, m.release.id]), [["1.0.0", 21]]);
  for (const [name, b] of [["only wildcards", { repos: ["GTNHLib"], pattern: "**" }], ["no repos", { repos: [], pattern: "x*" }]]) {
    check(`${name} is a 400`, (await deletePreview(env, b)).status, 400);
  }
}

console.log("\ndeleting");
calls = [];
logged.length = 0;
refStatus = { "Navigator:tag": 422 };
{
  const out = await deleteRun(env, "admin@example.com", {
    run: "run-hhhhhhhh", last: true, pattern: "2.8.0-pre*", items: [
      { repo: "GTNHLib", tag: "2.8.0-pre", releaseId: 11, release: true, deleteTag: true },
      { repo: "GTNHLib", tag: "2.8.0-pre2", releaseId: null, release: true, deleteTag: true },
      { repo: "GTNHLib", tag: "2.8.0-pre-draft", releaseId: 12, release: true, deleteTag: false },
      { repo: "Navigator", tag: "1.0.0", releaseId: 21, release: false, deleteTag: true },
    ],
  }, { now: T0 + 6 * 3_600_000, pace: 0 });
  const r = out.body.results;
  check("answers 200", out.status, 200);
  check(
    "deletes the release, then the tag, as Org-Manager, looking a release up when it wasn't listed",
    calls.filter((c) => !c.startsWith("graphql")),
    [
      "DELETE release GTNHLib 11 ghs_org_manager",
      "DELETE tag GTNHLib 2.8.0-pre ghs_org_manager",
      "GET release GTNHLib 2.8.0-pre2",
      "DELETE tag GTNHLib 2.8.0-pre2 ghs_org_manager",
      "DELETE release GTNHLib 12 ghs_org_manager",
      "DELETE tag Navigator 1.0.0 ghs_org_manager",
    ],
  );
  check("says what went", r.map((x) => [x.tag, x.release, x.tagDeleted, x.ok]), [["2.8.0-pre", true, true, true], ["2.8.0-pre2", false, true, true], ["2.8.0-pre-draft", true, false, true], ["1.0.0", false, false, false]]);
  check("explains a protected tag", r[3].error, "protected by a ruleset on the repo");
  check("and posts one line", [logged.at(-1).text, logged.at(-1).tone], ["deleted 2 releases and 2 tags matching 2.8.0-pre* (1 failed)", "warn"]);
}
refStatus = { "GTNHLib:tag": 4220 };
{
  const out = await deleteRun(env, "admin@example.com", { run: "run-iiiiiiii", last: true, pattern: "x", items: [{ repo: "GTNHLib", tag: "gone", release: false, deleteTag: true }] }, { now: T0 + 7 * 3_600_000, pace: 0 });
  check("a tag that's already gone counts as done", [out.status, out.body.results[0].ok], [200, true]);
}
refStatus = {};
{
  const out = await deleteRun(env, "admin@example.com", { run: "run-jjjjjjjj", items: [{ repo: "GTNHLib", tag: "x", release: false, deleteTag: false }] }, { now: T0 + 8 * 3_600_000, pace: 0 });
  check("an item deleting nothing is a 400", out.status, 400);
}

console.log("\nsnapshots");
const snapTags = (name = "2.9.x") => raw.prepare("SELECT repo, tag, base_tag, series FROM release_snapshot_tags WHERE snapshot = ? ORDER BY repo").all(name).map((r) => ({ ...r }));
github.GT5U = repo("GT5U", {
  releases: [{ tagName: "5.09.55.0", sha: sha("b") }, { tagName: "5.09.54.233", sha: sha("1") }],
  tags: [{ name: "5.09.55.0", sha: sha("b") }, { name: "5.09.54.233", sha: sha("1") }, { name: "5.09.54.232", sha: sha("2") }],
  head: sha("c"),
  branches: { "release/2.9.x": sha("d"), master: sha("c") },
  history: { master: [sha("c"), sha("b"), sha("1")], "release/2.9.x": [sha("d"), sha("1"), sha("2")] },
});
github.Weird = repo("Weird", { releases: [{ tagName: "rv3-beta-1091", sha: sha("e") }], tags: [{ name: "rv3-beta-1091", sha: sha("e") }], branches: { "release/2.9.x": sha("e") }, history: { "release/2.9.x": [sha("e")] } });
const branch29 = "release/2.9.x";
{
  const out = await saveSnapshot(env, "admin@example.com", { name: "2.9.x", branch: branch29, repos: [{ repo: "GT5U", tag: "5.09.54.233" }, { repo: "Weird", tag: "rv3-beta-1091" }] }, { now: T0 + 10 * 3_600_000 });
  const snap = out.body.snapshots?.[0];
  check("saves a snapshot with its branch and nothing else to choose", [out.status, snap?.name, snap?.branch, Object.keys(snap ?? {}).filter((k) => ["bump", "notLatest", "pre"].includes(k))], [200, "2.9.x", "release/2.9.x", []]);
  check("with each repo's tag, base and series", snapTags(), [
    { repo: "GT5U", tag: "5.09.54.233", base_tag: "5.09.54.233", series: "5.09.54.*" },
    { repo: "Weird", tag: "rv3-beta-1091", base_tag: "rv3-beta-1091", series: null },
  ]);
  check("and records it as one change", snap.changes.map((c) => [c.kind, c.rows.length]), [["save", 2]]);
  const again = await saveSnapshot(env, "admin@example.com", { name: "2.9.x", branch: branch29, repos: [{ repo: "GT5U", tag: "5.09.54.233" }] });
  check("won't save over one by accident", again.status, 409);
  for (const [name, b] of [["a bad name", { name: "2.9 x", repos: [{ repo: "GT5U", tag: "1.0" }] }], ["a bad tag", { name: "x", repos: [{ repo: "GT5U", tag: "../x" }] }], ["no repos", { name: "x", repos: [] }], ["a bad branch", { name: "x", branch: "../x", repos: [{ repo: "GT5U", tag: "1.0" }] }]]) {
    check(`${name} is a 400`, (await saveSnapshot(env, "admin@example.com", b)).status, 400);
  }
}
{
  const out = await releasePreview(env, [{ repo: "GT5U", branch: "release/2.9.x", snapshot: "2.9.x" }]);
  const g = out.body.repos[0];
  check("a snapshot row counts from the snapshot's tag", [g.lastTag, g.lastSha, g.predicted, g.branchTag], ["5.09.54.233", sha("1"), "5.09.54.234", "5.09.54.233"]);
  check("and says which snapshot", g.snapshot, { name: "2.9.x", tag: "5.09.54.233", base: "5.09.54.233", newer: null });
  const master = await releasePreview(env, [{ repo: "GT5U" }]);
  check("master still counts from its own last release", [master.body.repos[0].lastTag, master.body.repos[0].lastNote], ["5.09.55.0", null]);
}
console.log("\nneeding a release on a branch");
calls = [];
{
  const out = await releasePreview(env, [{ repo: "GT5U", branch: "release/2.9.x", snapshot: "2.9.x" }, { repo: "Weird", branch: "release/2.9.x" }]);
  const [g, w] = out.body.repos;
  check("counts the commits on the branch since the tag", [g.since, g.branchCheck, g.needsRelease], [1, { since: 1, checked: 1, viaPr: 0 }, false]);
  check("and a branch whose top is its tag doesn't need one", [w.since, w.needsRelease, calls.filter((c) => c.startsWith("prs"))], [0, false, ["prs GT5U refs/heads/release/2.9.x 1"]]);
  github.GT5U.prs.add(sha("d"));
  const again = await releasePreview(env, [{ repo: "GT5U", branch: "release/2.9.x", snapshot: "2.9.x" }]);
  check("a commit through a pull request does", [again.body.repos[0].branchCheck.viaPr, again.body.repos[0].needsRelease], [1, true]);
  github.GT5U.prs.delete(sha("d"));
  const master = await releasePreview(env, [{ repo: "GT5U" }]);
  check("the default branch isn't checked here", [master.body.repos[0].since, master.body.repos[0].needsRelease], [null, null]);
  prFail.add("GT5U");
  const failed = await releasePreview(env, [{ repo: "GT5U", branch: "release/2.9.x", snapshot: "2.9.x" }]);
  check("a failed check leaves it undecided", [failed.status, failed.body.repos[0].needsRelease, /graphql: Something went wrong/.test(failed.body.repos[0].branchCheck.failed)], [200, null, true]);
  prFail.clear();
}
{
  github.Long = repo("Long", {
    releases: [{ tagName: "1.0.0", sha: sha("1") }], tags: [{ name: "1.0.0", sha: sha("1") }],
    branches: { "release/2.9.x": "a".repeat(40) },
    history: { "release/2.9.x": [...filler(130, "b"), sha("1")] },
  });
  const out = await releasePreview(env, [{ repo: "Long", branch: "release/2.9.x" }]);
  const l = out.body.repos[0];
  check("past 100 commits with none through a pull request, it still needs one", [l.since, l.branchCheck, l.needsRelease], [130, { since: 130, checked: 100, viaPr: 0 }, true]);
  delete github.Long;
}

calls = [];
{
  const out = await releaseRun(env, "admin@example.com", {
    run: "run-snap0001", last: true, items: [
      { repo: "GT5U", branch: "release/2.9.x", tag: "5.09.54.234", sha: sha("d"), previous: "5.09.54.233", predicted: "5.09.54.234", bump: "patch", notLatest: true, snapshot: "2.9.x", observed: "5.09.54.233" },
    ],
  }, { now: T0 + 11 * 3_600_000, pace: 0 });
  check("releases from the snapshot, not as latest", [out.status, out.body.results[0].ok, calls.some((c) => c.startsWith("POST GT5U") && c.includes('"make_latest":"false"'))], [200, true, true]);
  check("and moves the snapshot forward", [out.body.results[0].snapshot, snapTags()[0].tag, snapTags()[0].base_tag], ["2.9.x", "5.09.54.234", "5.09.54.233"]);
  const list = await listSnapshots(env);
  check("as one change named for the run", list.body.snapshots[0].changes[0], { change: "run-snap0001", kind: "release", by: "admin@example.com", at: new Date(T0 + 11 * 3_600_000).toISOString(), reverts: null, reverted: false, rows: [{ repo: "GT5U", before: "5.09.54.233", after: "5.09.54.234" }] });
}
github.GT5U.refs.nodes.unshift({ name: "5.09.54.234", target: { oid: sha("d") } });
{
  const master = await releasePreview(env, [{ repo: "GT5U" }]);
  const m = master.body.repos[0];
  check("master skips the snapshot's newer patch", [m.lastTag, m.predicted, m.lastNote], ["5.09.55.0", "5.09.55.1", null]);
  const ok = await releaseRun(env, "admin@example.com", {
    run: "run-snap0002", last: true, items: [{ repo: "GT5U", tag: "5.09.55.1", sha: sha("c"), previous: "5.09.55.0", predicted: "5.09.55.1", bump: "predicted" }],
  }, { now: T0 + 12 * 3_600_000, pace: 0 });
  check("and so does master's recheck", [ok.status, ok.body.results[0].ok], [200, true]);
  const stale = await releaseRun(env, "admin@example.com", {
    run: "run-snap0003", last: true, items: [
      { repo: "GT5U", branch: "release/2.9.x", tag: "5.09.54.235", sha: sha("d"), previous: "5.09.54.233", bump: "patch", snapshot: "2.9.x", observed: "5.09.54.233" },
    ],
  }, { now: T0 + 13 * 3_600_000, pace: 0 });
  check("refuses a snapshot row whose snapshot moved since the preview", [stale.status, stale.body.results[0].error], [502, "The 2.9.x snapshot moved to 5.09.54.234 since the preview. Open the preview again"]);
}
{
  github.Gap = repo("Gap", {
    releases: [
      { tagName: "1.2.10-pre", sha: sha("8"), publishedAt: "2026-10-18T00:00:00Z" },
      { tagName: "1.2.4", sha: sha("4"), publishedAt: "2026-10-19T00:00:00Z" },
      { tagName: "1.2.7-pre", sha: sha("7"), publishedAt: "2026-10-20T00:00:00Z" },
      { tagName: "1.1.9", sha: sha("9"), publishedAt: "2026-10-21T00:00:00Z" },
      { tagName: "1.1.10-pre", sha: sha("d"), publishedAt: "2026-10-22T00:00:00Z" },
    ],
    branches: { master: sha("a") },
    history: { master: [sha("a"), sha("4")] },
  });
  for (const row of ["Gap", { repo: "Gap", branch: "master" }]) {
    const p = (await releasePreview(env, [row])).body.repos[0];
    check("Release all and explicit master count from the last published same-line dev pre",
      [p.lastTag, p.predicted, planTag(p).tag, p.sha, p.branch],
      ["1.2.7-pre", "1.2.8", "1.2.8", sha("a"), "master"]);
  }
  github.Gap.releases.nodes.push({ tagName: "1.2.11", isPrerelease: true, publishedAt: "2026-10-25T00:00:00Z", tagCommit: { oid: sha("d") } });
  const flagged = (await releasePreview(env, ["Gap"])).body.repos[0];
  check("a flag-only dev prerelease reserves its version", [flagged.predicted, flagged.sha], ["1.2.12", sha("a")]);
  github.Gap.releases.nodes = github.Gap.releases.nodes.filter((r) => r.tagName !== "1.2.11");
  github.Gap.releases.nodes.push({ tagName: "1.2.5", publishedAt: "2026-10-26T00:00:00Z", tagCommit: { oid: sha("4") } });
  check("publication order beats a higher, older prerelease", (await releasePreview(env, ["Gap"])).body.repos[0].predicted, "1.2.6");
  github.Gap.releases.nodes = github.Gap.releases.nodes.filter((r) => r.tagName !== "1.2.5");
  github.OnlyPatch = repo("OnlyPatch", { releases: [{ tagName: "1.1.5", sha: sha("5") }], history: { master: [sha("a")] } });
  check("never fall back to a known off-branch stable patch", (await releasePreview(env, ["OnlyPatch"])).body.repos[0].predicted, null);
  delete github.OnlyPatch;
  const run = await releaseRun(env, "admin@example.com", {
    run: "run-gap00001", last: true, items: [{ repo: "Gap", tag: "1.2.8", sha: sha("a"), previous: "1.2.7-pre", predicted: "1.2.8" }],
  }, { now: T0 + 15 * 3_600_000, pace: 0 });
  check("the preflight uses the same published version and tags master", [run.status, github.Gap.releases.nodes[0].tagCommit.oid], [200, sha("a")]);
  delete github.Gap;
}

github.Unbumped = repo("Unbumped", { releases: [{ tagName: "1.1.72-GTNH", sha: sha("d") }, { tagName: "1.1.71-GTNH", sha: sha("1") }], tags: ["1.1.72-GTNH", "1.1.71-GTNH"] });
raw.prepare("INSERT INTO release_snapshot_tags VALUES ('2.9.x', 'Unbumped', '1.1.72-GTNH', '1.1.71-GTNH', '1.1.*', '2026-10-24T00:00:00Z', 'admin', '2026-10-24T00:00:00Z')").run();
{
  const out = await releasePreview(env, [{ repo: "Unbumped" }]);
  const u = out.body.repos[0];
  check("master that never moved past the base says so", [u.lastTag, /^Skipped 1\.1\.72-GTNH, which is on the 2\.9\.x snapshot's line, so this counts from 1\.1\.71-GTNH\. A Minor bump/.test(u.lastNote)], ["1.1.71-GTNH", true]);
}
raw.prepare("DELETE FROM release_snapshot_tags WHERE repo = 'Unbumped'").run();
github.Handcut = repo("Handcut", {
  releases: [{ tagName: "2.9.7", sha: sha("7") }, { tagName: "2.9.6", sha: sha("6") }, { tagName: "2.9.5", sha: sha("5") }, { tagName: "2.10.0", sha: sha("c") }],
  tags: ["2.9.7", "2.9.6", "2.9.5", "2.10.0"],
  history: { master: [sha("a"), sha("b"), sha("c")] },
});
calls = [];
{
  const out = await releasePreview(env, [{ repo: "Handcut" }]);
  const h = out.body.repos[0];
  check(
    "releases made by hand off master don't count",
    [h.lastTag, h.predicted, h.lastNote],
    ["2.10.0", "2.10.1", "Skipped 2.9.7, which isn't on master, so this counts from 2.10.0"],
  );
  check("and it keeps asking past the first few", calls.length, 3);
  const ok = await releaseRun(env, "admin@example.com", {
    run: "run-hand0001", last: true, items: [{ repo: "Handcut", tag: "2.10.1", sha: sha("a"), previous: "2.10.0", predicted: "2.10.1", bump: "predicted" }],
  }, { now: T0 + 14 * 3_600_000, pace: 0 });
  check("and the recheck agrees", [ok.status, ok.body.results[0].ok], [200, true]);
  compareFail.add("Handcut");
  github.Handcut.releases.nodes = github.Handcut.releases.nodes.filter((n) => n.tagName !== "2.10.1");
  const failed = (await releasePreview(env, [{ repo: "Handcut" }])).body.repos[0];
  check("a failed check counts as before and says so", [failed.lastTag, /^Couldn't check which releases are on master/.test(failed.lastNote)], ["2.9.7", true]);
  compareFail.delete("Handcut");
  delete github.Handcut;
}
{
  const conflict = await editSnapshot(env, "admin@example.com", { name: "2.9.x", remove: [{ repo: "Weird", was: "rv3-beta-1090" }] });
  check("an edit against a stale read is refused", [conflict.status, /Weird is rv3-beta-1091/.test(conflict.body.error)], [409, true]);
  const out = await editSnapshot(env, "admin@example.com", { name: "2.9.x", remove: [{ repo: "Weird", was: "rv3-beta-1091" }] });
  check("removes a repo", [out.status, snapTags().map((r) => r.repo)], [200, ["GT5U"]]);
  const removal = out.body.snapshots[0].changes[0];
  check("as a change of its own", [removal.kind, removal.rows], ["remove", [{ repo: "Weird", before: "rv3-beta-1091", after: null }]]);
  const back = await revertChange(env, "admin@example.com", { name: "2.9.x", change: removal.change });
  check("which a revert puts back", [back.status, back.body.reverted, snapTags().map((r) => [r.repo, r.tag, r.base_tag])], [200, 1, [["GT5U", "5.09.54.234", "5.09.54.233"], ["Weird", "rv3-beta-1091", "rv3-beta-1091"]]]);
  const run = await revertChange(env, "admin@example.com", { name: "2.9.x", change: "run-snap0001" });
  check("a release run can be reverted too", [run.status, snapTags()[0].tag], [200, "5.09.54.233"]);
  check("but only once", (await revertChange(env, "admin@example.com", { name: "2.9.x", change: "run-snap0001" })).status, 409);
  const list = await listSnapshots(env);
  check("and the history says what was reverted", list.body.snapshots[0].changes.map((c) => [c.kind, c.reverted]), [["revert", false], ["revert", false], ["remove", true], ["release", true], ["save", false]]);
}
{
  const out = await releasePreview(env, [{ repo: "GT5U", branch: "release/2.9.x", snapshot: "2.9.x" }]);
  const g = out.body.repos[0];
  check("a branch ahead of the snapshot offers its newer tag", [g.lastTag, g.snapshot.newer, g.lastNote], ["5.09.54.233", "5.09.54.234", "release/2.9.x has 5.09.54.234, newer than the snapshot's 5.09.54.233"]);
  check("and skips the taken tag", g.predicted, "5.09.54.235");
  const refresh = await editSnapshot(env, "admin@example.com", { name: "2.9.x", kind: "refresh", set: [{ repo: "GT5U", tag: "5.09.54.234", was: "5.09.54.233" }] });
  check("which can be taken as the snapshot's tag", [refresh.status, snapTags()[0].tag, refresh.body.snapshots[0].changes[0].kind], [200, "5.09.54.234", "refresh"]);
  const missing = await releasePreview(env, [{ repo: "Navigator", snapshot: "2.9.x" }]);
  check("a repo not in the snapshot counts as usual and says so", /^Not in the 2\.9\.x snapshot/.test(missing.body.repos[0].lastNote ?? ""), true);
}
{
  const out = await saveSnapshot(env, "admin@example.com", {
    name: "2.9.x", mode: "replace", kind: "import", branch: branch29,
    repos: [{ repo: "GT5U", tag: "5.09.54.234", base: "5.09.54.233" }, { repo: "Navigator", tag: "1.0.0" }],
  }, { now: T0 + 14 * 3_600_000 });
  check("an import replaces the list", [out.status, out.body.saved, snapTags().map((r) => r.repo)], [200, { name: "2.9.x", added: 1, changed: 0, removed: 1 }, ["GT5U", "Navigator"]]);
  const merged = await saveSnapshot(env, "admin@example.com", { name: "2.9.x", mode: "merge", kind: "import", branch: branch29, repos: [{ repo: "Weird", tag: "rv3-beta-1091" }] });
  check("or merges into it", [merged.body.saved, snapTags().length], [{ name: "2.9.x", added: 1, changed: 0, removed: 0 }, 3]);
  const moved = await editSnapshot(env, "admin@example.com", { name: "2.9.x", branch: "release/2.9" });
  check("the branch can be changed on its own", [moved.status, moved.body.snapshots[0].branch, snapTags()[0].series], [200, "release/2.9", "5.09.54.*"]);
}
{
  const bare = new DatabaseSync(":memory:");
  bare.exec(readFileSync("worker/schema.sql", "utf8").replace(/CREATE TABLE IF NOT EXISTS release_snapshot[\s\S]*?\);/g, "").replace(/CREATE INDEX IF NOT EXISTS idx_release_snapshot[^;]*;/g, ""));
  const bareDb = { prepare: (sql) => { let b = []; const api = { bind: (...a) => ((b = a), api), async run() { const r = bare.prepare(sql).run(...b); return { success: true, meta: { changes: r.changes } }; }, async first() { return bare.prepare(sql).get(...b) ?? null; }, async all() { return { results: bare.prepare(sql).all(...b) }; } }; return api; }, async batch(l) { for (const x of l) await x.run(); } };
  const benv = { ...env, DB: bareDb };
  const preview = await releasePreview(benv, [{ repo: "GT5U" }]);
  check("before migration 008, a preview still works and says why", [preview.status, preview.body.repos[0].lastTag, /^Snapshots couldn't be read/.test(preview.body.snapshotError)], [200, "5.09.55.1", true]);
  const run = await releaseRun(benv, "admin@example.com", { run: "run-nosnap01", last: true, items: [{ repo: "GT5U", tag: "5.09.55.2", sha: sha("c"), previous: "5.09.55.1", bump: "predicted" }] }, { now: T0 + 15 * 3_600_000, pace: 0 });
  check("and so does a release", [run.status, run.body.results?.[0]?.ok], [200, true]);
  check("and the card says to run it", (await listSnapshots(benv)).status, 503);
}
{
  check("deleting needs the name typed", (await deleteSnapshot(env, { name: "2.9.x", confirm: "2.9" })).status, 400);
  const out = await deleteSnapshot(env, { name: "2.9.x", confirm: "2.9.x" });
  check("and takes everything with it", [out.status, out.body.snapshots, snapTags(), raw.prepare("SELECT COUNT(*) AS n FROM release_snapshot_changes").get().n], [200, [], [], 0]);
}

console.log("\nfollowing the workflow's rebuild");
github.Rebuilt = repo("Rebuilt", { releases: [{ tagName: "1.0.0", sha: sha("1") }], tags: [{ name: "1.0.0", sha: sha("1") }], head: sha("2") });
github.Broken = repo("Broken", { releases: [{ tagName: "2.0.0", sha: sha("1") }], tags: [{ name: "2.0.0", sha: sha("1") }], head: sha("2") });
calls = [];
{
  const at = T0 + 20 * 3_600_000;
  const out = await releaseRun(env, "admin@example.com", {
    run: "run-rebuild1", last: true, items: [
      { repo: "Rebuilt", tag: "1.0.1", sha: sha("2"), previous: "1.0.0", predicted: "1.0.1", bump: "predicted" },
      { repo: "Broken", tag: "2.0.1", sha: sha("2"), previous: "2.0.0", predicted: "2.0.1", bump: "predicted" },
    ],
  }, { now: at, pace: 0 });
  check("releases both", out.body.results.map((r) => r.ok), [true, true]);
  const ids = raw.prepare("SELECT repo, release_id FROM release_tag_feedback WHERE repo IN ('Rebuilt', 'Broken') ORDER BY repo").all().map((r) => ({ ...r }));
  check("and remembers each release's id", ids.every((r) => Number.isInteger(r.release_id)), true);
  const id = Object.fromEntries(ids.map((r) => [r.repo, r.release_id]));
  const items = [{ repo: "Rebuilt", tag: "1.0.1" }, { repo: "Broken", tag: "2.0.1" }];
  const states = async (now) => (await releaseStatus(env, { items }, { now })).body.statuses.map((x) => x.state);
  check("both wait for the workflow at first", await states(at + 60_000), ["waiting", "waiting"]);

  const repoOf = (name) => ({ name, full_name: `GTNewHorizons/${name}`, private: false, default_branch: "master" });
  const rel = (name, tag, relId, action) => ({ action, repository: repoOf(name), release: { id: relId, tag_name: tag, draft: false, prerelease: false, published_at: "2026-10-25T08:05:00Z", created_at: "2026-10-25T08:05:00Z" } });
  const run = (name, tag, conclusion) => ({ action: "completed", repository: repoOf(name), workflow_run: { id: 990000 + conclusion.length, name: "Release tagged build", head_branch: tag, event: "push", conclusion, updated_at: "2026-10-25T08:06:00Z", html_url: `https://github.com/GTNewHorizons/${name}/actions/runs/1` } });

  await handleEvent(db, "release", rel("Rebuilt", "1.0.1", id.Rebuilt, "published"));
  check("the dashboard's own release webhook changes nothing", await states(at + 60_000), ["waiting", "waiting"]);
  await handleEvent(db, "release", rel("Rebuilt", "1.0.1", id.Rebuilt, "deleted"));
  await handleEvent(db, "release", rel("Broken", "2.0.1", id.Broken, "deleted"));
  check("the workflow deleting it reads as rebuilding", await states(at + 120_000), ["rebuilding", "rebuilding"]);
  await handleEvent(db, "release", rel("Rebuilt", "1.0.1", id.Rebuilt + 500, "published"));
  await handleEvent(db, "workflow_run", run("Rebuilt", "1.0.1", "success"));
  await handleEvent(db, "workflow_run", run("Broken", "2.0.1", "failure"));
  const done = (await releaseStatus(env, { items }, { now: at + 300_000 })).body.statuses;
  check("a release under the tag with another id is the rebuild", [done[0].state, done[0].rebuilt, done[0].conclusion], ["rebuilt", true, "success"]);
  check("a failed build after the delete leaves the release missing", [done[1].state, done[1].removed, done[1].rebuilt, done[1].buildUrl], ["failed", true, false, "https://github.com/GTNewHorizons/Broken/actions/runs/1"]);
  check("a release nobody rebuilds goes quiet after half an hour", rebuildStatus({ released_at: new Date(at).toISOString() }, at + 31 * 60_000).state, "quiet");
  check("a build that passed without replacing the release says so", rebuildStatus({ released_at: new Date(at).toISOString(), build_conclusion: "success" }, at).state, "built");
  check("a repo the dashboard didn't release is unknown", (await releaseStatus(env, { items: [{ repo: "Nobody", tag: "1.0.0" }] })).body.statuses[0].state, "unknown");
  check("bad input is a 400", (await releaseStatus(env, { items: [{ repo: "../x", tag: "1" }] })).status, 400);
}
{
  const bare = new DatabaseSync(":memory:");
  bare.exec(readFileSync("worker/schema.sql", "utf8").replaceAll("\r\n", "\n").replace(/,\n  release_id[\s\S]*?build_at          TEXT\n\);/, "\n);").replace(/CREATE INDEX IF NOT EXISTS idx_release_tag_feedback_tag[^;]*;/, ""));
  const bareDb = { prepare: (sql) => { let b = []; const api = { bind: (...a) => ((b = a), api), async run() { const r = bare.prepare(sql).run(...b); return { success: true, meta: { changes: r.changes } }; }, async first() { return bare.prepare(sql).get(...b) ?? null; }, async all() { return { results: bare.prepare(sql).all(...b) }; } }; return api; }, async batch(l) { for (const x of l) await x.run(); } };
  const benv = { ...env, DB: bareDb };
  const out = await releaseRun(benv, "admin@example.com", { run: "run-rebuild2", last: true, items: [{ repo: "Rebuilt", tag: "1.0.2", sha: sha("2"), previous: "1.0.1", bump: "patch" }] }, { now: T0 + 21 * 3_600_000, pace: 0 });
  check("before migration 010 a release still teaches", [out.body.results[0].ok, bare.prepare("SELECT COUNT(*) AS n FROM release_tag_feedback").get().n], [true, 1]);
  check("and the status says to run it", Boolean((await releaseStatus(benv, { items: [{ repo: "Rebuilt", tag: "1.0.2" }] })).body.unavailable), true);
  const ok = await handleEvent(bareDb, "release", { action: "deleted", repository: { name: "Rebuilt", full_name: "GTNewHorizons/Rebuilt", private: false }, release: { id: 1, tag_name: "1.0.2" } });
  check("and webhooks don't fail over it", ok.action, "deleted");
}

forgetToken();
forgetOrgManagerToken();
console.log(`\n${passed} passed, ${failed} failed\n`);
if (failed) process.exit(1);
