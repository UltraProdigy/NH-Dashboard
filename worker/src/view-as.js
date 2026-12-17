/**
 * "Viewing as" on the admin Worker: an admin with the `__Host-view-as` cookie
 * gets every /api/ answer the main dashboard would give that tier, from the
 * main Worker's own routes, so the preview can't drift from the real thing.
 * Read-only by construction: the main Worker has no write routes. Anyone who
 * isn't an admin has the cookie ignored.
 */

import { answerAs } from "./dashboard.js";
import { json } from "./reads.js";

export const VIEW_AS = "__Host-view-as";
export const PREVIEW_TIERS = ["developer", "member", "public"];

export function previewTier(request) {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [name, value] = part.trim().split("=");
    if (name === VIEW_AS) return PREVIEW_TIERS.includes(value) ? value : null;
  }
  return null;
}

// The access set most people on the tier have, so the preview shows what most
// of them see.
async function typicalSet(env, tier) {
  if (tier === "public") return { setKey: "public", people: null, privateRepos: 0 };
  const row = await env.DB.prepare(
    `SELECT m.set_key, COUNT(*) AS people, a.repos
       FROM member_access m LEFT JOIN access_sets a ON a.key = m.set_key
      WHERE m.tier = ?
      GROUP BY m.set_key
      ORDER BY people DESC, m.set_key
      LIMIT 1`,
  )
    .bind(tier)
    .first();
  if (!row) return { setKey: "public", people: 0, privateRepos: 0 };
  let privateRepos = 0;
  try {
    privateRepos = JSON.parse(row.repos ?? "[]").length;
  } catch {}
  return { setKey: row.set_key, people: row.people, privateRepos };
}

export async function answerPreview(request, env, ctx, url, who, tier) {
  const { setKey, people, privateRepos } = await typicalSet(env, tier);
  const signedIn = tier !== "public";
  if (url.pathname === "/api/whoami") {
    return json({
      role: tier,
      scoped: true,
      login: who.login ?? null,
      signedIn,
      email: null,
      groups: [],
      viewingAs: { tier, people, privateRepos },
    });
  }
  return answerAs(request, env, ctx, { tier, setKey, signedIn, login: who.login ?? null });
}
