/**
 * Which private repos each org member can see, worked out from the Permissions
 * snapshot with the Permissions page's own calculation, so the public
 * dashboard can't disagree with GitHub or with that page.
 *
 * Members are grouped by the set of private repos they can see. The panels get
 * one filtered version per set rather than per person.
 */

import { indexSnapshot, personAccess } from "../../web/js/permissions-calc.js";
import { completeSnapshot, permissionsStub } from "./permissions.js";

export const PUBLIC = "public";

async function hashOf(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest).slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function readSnapshot(env) {
  if (!env.PERMISSIONS) return { problem: "PERMISSIONS not bound" };
  try {
    const res = await permissionsStub(env).fetch("https://permissions/entities");
    if (!res.ok) return { problem: `permissions ${res.status}` };
    const snap = await res.json();
    const problem = completeSnapshot(snap);
    return problem ? { problem: `incomplete snapshot: ${problem}` } : { snap };
  } catch (err) {
    return { problem: String(err) };
  }
}

const isPublic = (repo) => repo.visibility === "public";

/**
 * `publicRepos`: every repo anyone may see. `sets`: key → sorted private repo
 * names. `members`: login → key. Outside collaborators aren't members, so they
 * get the public tier whatever they can see. Archived repos count, since their
 * data is still in the panels.
 */
export async function accessSets(snap) {
  const idx = indexSnapshot(snap);
  const publicRepos = Object.values(snap.repos).filter(isPublic).map((r) => r.name).sort();
  const sets = new Map([[PUBLIC, []]]);
  const keyOf = new Map([["[]", PUBLIC]]);
  const members = new Map();
  for (const login of Object.keys(snap.org.members).sort()) {
    const repos = personAccess(snap, idx, login, { archived: true })
      .map((a) => snap.repos[a.repo])
      .filter((r) => r && !isPublic(r))
      .map((r) => r.name)
      .sort();
    const text = JSON.stringify(repos);
    let key = keyOf.get(text);
    if (!key) {
      key = await hashOf(text);
      if (sets.has(key)) throw new Error(`access set key ${key} names two sets`);
      keyOf.set(text, key);
      sets.set(key, repos);
    }
    members.set(login, key);
  }
  return { publicRepos, sets, members };
}

/**
 * Bring `access_sets` and `member_access` in line with `access`, touching only
 * the rows that moved. A hash of the whole answer is kept in `meta`, so an
 * unchanged tick costs no reads.
 */
export async function storeAccess(DB, access, storedHash) {
  const hash = await hashOf(JSON.stringify([[...access.sets], [...access.members]]));
  if (hash === storedHash) return { changed: false, hash };

  const sets = new Map(
    (await DB.prepare("SELECT key, repos FROM access_sets").all()).results.map((r) => [r.key, r.repos]),
  );
  // Logins are matched without case, as GitHub and the table do.
  const members = new Map(
    (await DB.prepare("SELECT login, set_key FROM member_access").all()).results.map((r) => [r.login.toLowerCase(), r]),
  );
  const current = new Set([...access.members.keys()].map((l) => l.toLowerCase()));
  let writes = 0;
  const run = async (sql, ...args) => {
    await DB.prepare(sql).bind(...args).run();
    writes++;
  };

  // Sets before the members that point at them, and stale sets last, so a run
  // that dies part way never leaves a member on a set that isn't there.
  for (const [key, repos] of access.sets) {
    const json = JSON.stringify(repos);
    if (sets.get(key) !== json) {
      await run(
        "INSERT INTO access_sets (key, repos) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET repos = excluded.repos",
        key,
        json,
      );
    }
  }
  for (const [login, key] of access.members) {
    const row = members.get(login.toLowerCase());
    if (row?.login !== login || row.set_key !== key) {
      await run(
        "INSERT INTO member_access (login, set_key) VALUES (?, ?) ON CONFLICT (login) DO UPDATE SET login = excluded.login, set_key = excluded.set_key",
        login,
        key,
      );
    }
  }
  for (const [lower, row] of members) {
    if (!current.has(lower)) await run("DELETE FROM member_access WHERE login = ?", row.login);
  }
  for (const key of sets.keys()) {
    if (!access.sets.has(key)) await run("DELETE FROM access_sets WHERE key = ?", key);
  }
  await DB.prepare(
    "INSERT INTO meta (key, value) VALUES ('access_hash', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  )
    .bind(hash)
    .run();
  return { changed: true, hash, writes };
}

/** Version rows whose set is gone. */
export async function pruneVersions(DB) {
  const res = await DB.prepare(
    `DELETE FROM panel_cache
      WHERE name LIKE '%@%'
        AND substr(name, instr(name, '@') + 1) NOT IN (SELECT key FROM access_sets)`,
  ).run();
  return res?.meta?.changes ?? res?.changes ?? 0;
}
