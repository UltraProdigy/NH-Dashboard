/**
 * Access sets from the Permissions snapshot, and the filtered panel versions.
 *
 *   node --experimental-sqlite worker/test/access-sets.test.js
 *
 * Carries its own snapshot.
 */

import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { accessSets, PUBLIC, readSnapshot, storeAccess } from "../src/access-sets.js";
import { d1 } from "./fixture.js";

let pass = 0;
let fail = 0;

function check(name, ok, detail = "") {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${!ok && detail ? ` — ${detail}` : ""}`);
}

const stub = (answer) => ({
  idFromName: () => "permissions",
  get: () => ({ fetch: async () => (typeof answer === "function" ? answer() : Response.json(answer)) }),
});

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
  check("members point at their set", all("member_access").includes(`ann=${access.members.get("ann")}`));
  check("the public set is stored too", all("access_sets").includes(`${PUBLIC}=[]`));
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
  check("bob moved to ann's set", all("member_access").includes(`bob=${next.members.get("ann")}`));
  check("dee is gone, and so are the sets nobody has", !all("member_access").some((r) => r.startsWith("dee=")) && all("access_sets").length === next.sets.size, all("access_sets").join(" "));

  const renamed = { ...next, members: new Map([...next.members].map(([l, k]) => [l === "ann" ? "Ann" : l, k])) };
  await storeAccess(DB, renamed, stored.hash);
  check("a login that changes case is updated, not deleted", all("member_access").filter((r) => /^ann=/i.test(r)).join() === `Ann=${next.members.get("ann")}`, all("member_access").join(" "));
}

await unit();
console.log(`\n${pass} passed, ${fail} failed\n`);
process.exit(fail ? 1 : 0);
