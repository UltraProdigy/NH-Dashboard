/**
 * Access sets from the Permissions snapshot, and the filtered panel versions.
 *
 *   node --experimental-sqlite worker/test/access-sets.test.js
 *
 * The first half carries its own snapshot. The second runs the recompute on
 * worker/prod.sql or seed.sql with a snapshot made from its `repos` table, and
 * skips without one.
 */

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { accessSets, PUBLIC, readSnapshot, storeAccess } from "../src/access-sets.js";
import { recompute } from "../src/recompute.js";
import { loadRows } from "../src/rows.js";
import { filterRows } from "../src/versions.js";
import { analyticsFold } from "../src/folds/analytics.js";
import { reposFold } from "../src/folds/repos.js";
import { drilldownFold } from "../src/folds/drilldown.js";
import { d1, dataFile, dataName, exportSnapshot, loadData, permissionsStub as stub } from "./fixture.js";

let pass = 0;
let fail = 0;

function check(name, ok, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${!ok && detail ? ` — ${detail}` : ""}`);
}

function schemaDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  return db;
}

const repo = (id, name, visibility, extra = {}) => ({ id, name, visibility, archived: false, collaborators: {}, ...extra });

function smallSnapshot() {
  return {
    org: { login: "GTNewHorizons", base: "none", members: { boss: "owner", ann: "member", bob: "member", cid: "member", dee: "member" }, roles: {} },
    teams: {
      10: { id: 10, slug: "developers", name: "Developers", parent: null, members: { ann: "member", bob: "maintainer" }, repos: { 1: "write", 2: "write" } },
      11: { id: 11, slug: "scala", name: "Scala", parent: 10, members: { dee: "member" }, repos: { 1: "write", 2: "write", 4: "read" } },
    },
    repos: {
      1: repo(1, "pub-a", "public"),
      2: repo(2, "priv-x", "private"),
      3: repo(3, "priv-y", "private", { collaborators: { bob: "write", eve: "read" } }),
      4: repo(4, "priv-z", "private", { archived: true }),
      5: repo(5, "int-w", "internal"),
    },
  };
}

async function unit() {
  console.log("\naccess sets from a snapshot\n");
  const snap = smallSnapshot();
  const access = await accessSets(snap);
  const setOf = (login) => access.sets.get(access.members.get(login));
  check("an owner sees every repo that isn't public", setOf("boss").join() === "int-w,priv-x,priv-y,priv-z", setOf("boss"));
  check("a team member sees the team's private repos", setOf("ann").join() === "priv-x");
  check("a direct grant adds to the team's", setOf("bob").join() === "priv-x,priv-y");
  check("a child team's own repos count, archived ones included", setOf("dee").join() === "priv-x,priv-z");
  check("a member with no grants is public", access.members.get("cid") === PUBLIC && setOf("cid").length === 0);
  check("an outside collaborator isn't a member, whatever they can see", !access.members.has("eve"));
  check("the public repos are exactly the public ones", access.publicRepos.join() === "pub-a");
  check("people with the same repos share a set", (await accessSets({ ...snap, org: { ...snap.org, members: { ...snap.org.members, fay: "member" } }, teams: { ...snap.teams, 10: { ...snap.teams[10], members: { ...snap.teams[10].members, fay: "member" } } } })).members.get("fay") === access.members.get("ann"));
  check("keys are stable", (await accessSets(smallSnapshot())).members.get("bob") === access.members.get("bob"));
  check("keys are short and not the public one", [...access.sets.keys()].every((k) => k === PUBLIC || /^[0-9a-f]{12}$/.test(k)));

  console.log("\nreading the snapshot\n");
  check("no binding is a reason, not a throw", (await readSnapshot({})).problem === "PERMISSIONS not bound");
  check("a failed read is a reason", /503/.test((await readSnapshot({ PERMISSIONS: stub(() => new Response("down", { status: 503 })) })).problem));
  check("an incomplete snapshot is a reason",
    /no members/.test((await readSnapshot({ PERMISSIONS: stub({ org: { members: {} }, teams: {}, repos: { 1: repo(1, "a", "public") } }) })).problem));
  check("a whole one comes back", (await readSnapshot({ PERMISSIONS: stub(snap) })).snap?.org.login === "GTNewHorizons");

  console.log("\nstoring them\n");
  const db = schemaDb();
  let reads = 0;
  const DB = {
    prepare(sql) {
      if (/FROM (access_sets|member_access)/.test(sql) && sql.trim().startsWith("SELECT")) reads++;
      return d1(db).prepare(sql);
    },
  };
  const first = await storeAccess(DB, access, null);
  const all = (t) => db.prepare(`SELECT * FROM ${t} ORDER BY 1`).all().map((r) => Object.values(r).join("="));
  check("the first store writes every set and member", first.changed && first.writes === access.sets.size + access.members.size, JSON.stringify(first));
  check("members point at their set", all("member_access").includes(`ann=${access.members.get("ann")}==developer`), all("member_access").join(" "));
  check("the public set is stored too", all("access_sets").includes(`${PUBLIC}=[]`));
  const publicList = () => db.prepare("SELECT value FROM meta WHERE key = 'public_repos'").get()?.value;
  check("the public repo list is stored", publicList() === JSON.stringify(access.publicRepos) && access.publicRepos.length > 0, publicList());
  reads = 0;
  const again = await storeAccess(DB, access, first.hash);
  check("an unchanged answer reads and writes nothing", !again.changed && reads === 0);

  const moved = smallSnapshot();
  delete moved.repos[3].collaborators.bob;
  delete moved.org.members.dee;
  delete moved.teams[11].members.dee;
  const next = await accessSets(moved);
  const stored = await storeAccess(DB, next, first.hash);
  check("a change writes only what moved", stored.changed && stored.writes === 4, JSON.stringify(stored));
  check("and the public list follows the snapshot", publicList() === JSON.stringify(next.publicRepos));
  const opened = structuredClone(moved);
  const flipped = Object.values(opened.repos).find((r) => r.visibility !== "public");
  flipped.visibility = "public";
  const openedAccess = await accessSets(opened);
  const openedStore = await storeAccess(DB, openedAccess, stored.hash);
  check("a repo made public joins the stored list", openedStore.changed && JSON.parse(publicList()).includes(flipped.name));
  await storeAccess(DB, next, openedStore.hash);
  check("bob moved to ann's set", all("member_access").includes(`bob=${next.members.get("ann")}==developer`));
  check("dee is gone, and so are the sets nobody has", !all("member_access").some((r) => r.startsWith("dee=")) && all("access_sets").length === next.sets.size, all("access_sets").join(" "));

  const caseOf = (m) => new Map([...m].map(([l, v]) => [l === "ann" ? "Ann" : l, v]));
  const renamed = { ...next, members: caseOf(next.members), people: caseOf(next.people) };
  const afterRename = await storeAccess(DB, renamed, stored.hash);
  check("a login that changes case is updated, not deleted", all("member_access").filter((r) => /^ann=/i.test(r)).join() === `Ann=${next.members.get("ann")}==developer`, all("member_access").join(" "));

  console.log("\ntiers and user ids\n");
  const tiered = smallSnapshot();
  tiered.org.members = { ...tiered.org.members, hal: "member", ivy: "member" };
  tiered.org.ids = { boss: 1, ann: 2, bob: 3, cid: 4, dee: 5, hal: 8 };
  tiered.teams[20] = { id: 20, slug: "Admin", name: "Admin", parent: null, members: { boss: "maintainer" }, repos: {} };
  tiered.teams[30] = { id: 30, slug: "developers-on-hiatus", name: "Developers on Hiatus", parent: null, members: { cid: "member", hal: "member" }, repos: {} };
  tiered.teams[11].members.hal = "member";
  const t = await accessSets(tiered);
  const tierOf = (l) => t.people.get(l)?.tier;
  check("the admin team makes an admin, whatever the slug's case", tierOf("boss") === "admin");
  check("Developers makes a developer", tierOf("ann") === "developer" && tierOf("bob") === "developer");
  check("so does a team under Developers", tierOf("dee") === "developer");
  check("Developers on Hiatus gets the member tier", tierOf("cid") === "member");
  check("hiatus wins over a team under Developers", tierOf("hal") === "member");
  check("a member on no team is a member", tierOf("ivy") === "member");
  check("outside collaborators get no tier at all", !t.people.has("eve"));
  check("user ids come from the snapshot, null where it has none", t.people.get("ann").id === 2 && t.people.get("ivy").id === null);
  check("tiers don't change the access sets", t.members.get("ann") === access.members.get("ann"));
  const renamedTeams = await accessSets(tiered, { admin: "nope", developers: "nope", hiatus: "nope" });
  check("teams missing from the snapshot grant nothing", [...renamedTeams.people.values()].every((p) => p.tier === "member"));
  check("an old snapshot without ids signs nobody in by id", [...(await accessSets(smallSnapshot())).people.values()].every((p) => p.id === null));

  const tdb = schemaDb();
  const T = { prepare: (sql) => d1(tdb).prepare(sql) };
  const row = (login) => tdb.prepare("SELECT user_id, tier FROM member_access WHERE login = ?").get(login);
  const s1 = await storeAccess(T, t, null);
  check("the store keeps each member's user id and tier", row("ann").user_id === 2 && row("ann").tier === "developer" && row("boss").tier === "admin" && row("ivy").user_id === null);
  tiered.teams[30].members.bob = "member";
  const dropped = await accessSets(tiered);
  const s2 = await storeAccess(T, dropped, s1.hash);
  check("a tier drop alone is a change, and rewrites only that member", s2.changed && s2.writes === 1 && row("bob").tier === "member" && dropped.members.get("bob") === t.members.get("bob"), JSON.stringify(s2));
  check("afterRename stays one write", afterRename.writes === 1, JSON.stringify(afterRename));

  console.log("\nwhen GitHub was read\n");
  const rdb = schemaDb();
  const readAt = () => rdb.prepare("SELECT value FROM meta WHERE key = 'access_read_at'").get()?.value;
  await recompute({ DB: d1(rdb), PERMISSIONS: stub({ ...tiered, readAt: "2026-12-04T05:00:00.000Z" }) });
  check("the recompute stamps when the snapshot behind the tables was read", readAt() === "2026-12-04T05:00:00.000Z", readAt());
  await recompute({ DB: d1(rdb), PERMISSIONS: stub(() => new Response("down", { status: 503 })) });
  check("a failed read leaves the stamp alone", readAt() === "2026-12-04T05:00:00.000Z");
  await recompute({ DB: d1(rdb), PERMISSIONS: stub({ ...tiered, readAt: "2026-12-04T05:10:00.000Z" }) });
  check("a newer read moves it", readAt() === "2026-12-04T05:10:00.000Z");
}

// A private repo's name as it can appear in a panel: a whole value or key, an
// `owner/name`, or the front of `name#number` and of a URL path.
const mentions = (json, name) =>
  [`"${name}"`, `/${name}"`, `"${name}#`, `/${name}#`, `/${name}/`].some((p) => json.includes(p));

async function onData() {
  if (!dataFile()) {
    console.log("\nskipped the versions: needs worker/prod.sql or worker/seed.sql, neither committed\n");
    return;
  }
  console.log(`\nversions on ${dataName()}\n`);
  const db = new DatabaseSync(":memory:");
  loadData(db, { fresh: true });
  const checked = db.prepare("SELECT value FROM meta WHERE key = 'checked_at'").get()?.value;
  const T1 = checked ? Date.parse(checked) : Date.parse("2026-11-29T00:00:00Z");
  const realNow = Date.now;
  let clock = T1;
  Date.now = () => clock;

  try {
    const cacheRows = () => new Map(db.prepare("SELECT name, json, computed_at FROM panel_cache").all().map((r) => [r.name, r]));
    const tables = () => JSON.stringify([db.prepare("SELECT * FROM access_sets ORDER BY key").all(), db.prepare("SELECT * FROM member_access ORDER BY login").all()]);

    const plain = await recompute({ DB: d1(db) });
    check("without a snapshot no version is built, and it says why", plain.versions?.skipped === "PERMISSIONS not bound", JSON.stringify(plain.versions));
    const before = cacheRows();

    const { snap, privateNames } = exportSnapshot(db);
    const env = { DB: d1(db), PERMISSIONS: stub(snap) };
    const run = await recompute(env, { force: true });
    check("nothing failed", Object.keys(run.failed).length === 0, JSON.stringify(run.failed));
    console.log(`        access: ${JSON.stringify(run.access)}`);
    for (const g of run.versions.groups) console.log(`        ${g.keys.join(", ")}: ${g.full ? "full" : `${g.repos} repos`}, ${g.ms}ms`);
    const after = cacheRows();
    const fullNames = [...before.keys()];
    check("the full version is byte-identical to the cache rows without versions",
      fullNames.every((n) => after.get(n).json === before.get(n).json), fullNames.filter((n) => after.get(n).json !== before.get(n).json).join());

    const access = await accessSets(snap);
    const key = (login) => access.members.get(login);
    check("the outsider has no set", !db.prepare("SELECT 1 FROM member_access WHERE login = 'zz-outside'").get());
    check("every member's set is stored", ["zz-owner", "zz-dev", "zz-collab", "zz-nodata", "zz-none"].every((l) =>
      db.prepare("SELECT set_key FROM member_access WHERE login = ?").get(l)?.set_key === key(l)));

    const VERSIONED = ["analytics", "issues", "repos", "contributors", "drilldown", "facets"];
    const versionOf = (row, k) => after.get(`${row}@${k}`)?.json;
    check("every set has every versioned row", [...access.sets.keys()].every((k) => VERSIONED.every((r) => versionOf(r, k))));
    check("admin-only rows get no versions", ![...after.keys()].some((n) => n.startsWith("labelUsage@")));

    const fullText = VERSIONED.map((r) => after.get(r).json).join("");
    const inFull = privateNames.filter((n) => mentions(fullText, n));
    check("the full panels do name private repos, so the next check means something", inFull.length >= 3, inFull.length);
    const publicText = VERSIONED.map((r) => versionOf(r, PUBLIC)).join("");
    const leaked = privateNames.filter((n) => mentions(publicText, n));
    check("no private repo name in any @public row", leaked.length === 0, `${leaked.length} named`);

    const wrong = [];
    for (const [k, repos] of access.sets) {
      const text = VERSIONED.map((r) => versionOf(r, k)).join("");
      const named = privateNames.filter((n) => mentions(text, n)).sort().join();
      const want = inFull.filter((n) => repos.includes(n)).sort().join();
      if (named !== want) wrong.push(`${k}: ${named} vs ${want}`);
    }
    check("each set's version names exactly its own private repos", wrong.length === 0, wrong.length ? `${wrong.length} sets differ` : "");

    const loaded = await loadRows(d1(db), ["pull_requests", "reviews", "issues"]);
    const visible = new Set([...access.publicRepos, ...access.sets.get(key("zz-dev"))]);
    const view = filterRows(loaded, visible);
    check("a set's version is the folds over its filtered rows",
      [["analytics", analyticsFold], ["repos", reposFold], ["drilldown", drilldownFold]].every(([r, fold]) => versionOf(r, key("zz-dev")) === JSON.stringify(fold(view, T1))));
    check("a set that sees every repo with rows reuses the full panels", VERSIONED.every((r) => versionOf(r, key("zz-owner")) === after.get(r).json));
    check("a set whose private repos have no rows shares the public fold",
      run.versions.groups.some((g) => g.keys.includes(PUBLIC) && g.keys.includes(key("zz-nodata"))));

    console.log("\na snapshot that fails keeps what's there");
    const tablesBefore = tables();
    clock = T1 + 3_600_000;
    for (const [label, bad] of [["a failed read", () => new Response("down", { status: 503 })], ["an incomplete snapshot", { org: { members: {} }, teams: {}, repos: snap.repos }]]) {
      const res = await recompute({ DB: d1(db), PERMISSIONS: stub(bad) }, { force: true });
      const now = cacheRows();
      check(`${label}: the access tables are kept`, tables() === tablesBefore);
      check(`${label}: no version is rebuilt`, res.versions?.skipped && [...now.keys()].filter((n) => n.includes("@")).every((n) => now.get(n).computed_at === after.get(n).computed_at), JSON.stringify(res.versions));
      check(`${label}: the full panels still are`, now.get("analytics").computed_at !== after.get("analytics").computed_at);
    }

    console.log("\na set that goes away takes its versions with it");
    const oldKey = key("zz-dev");
    const moved = exportSnapshot(db, { drop: Number(Object.values(snap.repos).find((r) => r.name === access.sets.get(oldKey)[0]).id) });
    clock = T1 + 7_200_000;
    const res = await recompute({ DB: d1(db), PERMISSIONS: stub(moved.snap) });
    const now = cacheRows();
    check("the change is stored and stale rows pruned", res.access.changed && res.access.pruned > 0, JSON.stringify(res.access));
    check("no row is left for the old set", ![...now.keys()].some((n) => n.endsWith(`@${oldKey}`)));
    check("the public and other sets' rows stay", VERSIONED.every((r) => now.has(`${r}@${PUBLIC}`) && now.has(`${r}@${key("zz-owner")}`)));

    let reads = 0;
    const counting = { prepare: (sql) => (/FROM (access_sets|member_access)/.test(sql) && reads++, d1(db).prepare(sql)) };
    const quiet = await recompute({ DB: counting, PERMISSIONS: stub(moved.snap) });
    check("an unchanged snapshot reads neither table", reads === 0 && quiet.access?.changed === false, JSON.stringify(quiet.access));
  } finally {
    Date.now = realNow;
  }
}

await unit();
await onData();
console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
