/**
 * Which panels the page loads, and which of them only the admin team may read.
 * Shared with both Workers, which refuse what a tier may not read, so the lists
 * can't drift.
 */

export const LIVE_PANELS = [
  "contributors",
  "analytics",
  "approvedUnmerged",
  "changesRequested",
  "needsRelease",
  "byLabel",
  "ciHealth",
  "issues",
  "repos",
  "labelSync",
  "labelUsage",
];

export const ADMIN_PANELS = ["approvedUnmerged", "changesRequested", "labelSync", "labelUsage"];

// The live panels the recompute also writes as <row>@public and <row>@<set>.
// Every other panel holds every repo, so a scoped site never serves it.
export const VERSIONED_PANELS = ["contributors", "analytics", "issues", "repos"];

export const isAdmin = (role) => role === "admin";

/**
 * `scoped` is the main Worker, whose rows follow GitHub access. The public tier
 * is always scoped; `member` without it is a member on the admin Worker.
 */
export function panelsFor(tier, { scoped = false } = {}) {
  if (isAdmin(tier) && !scoped) return LIVE_PANELS;
  const open = LIVE_PANELS.filter((p) => !ADMIN_PANELS.includes(p));
  return scoped || !["member", "admin"].includes(tier) ? open.filter((p) => VERSIONED_PANELS.includes(p)) : open;
}
