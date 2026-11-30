/**
 * The filtered versions of the folded panels: `<row>@public` holds no private
 * repo, and `<row>@<key>` adds the private repos of one access set. Each is
 * folded from the same rows the full panels used, filtered by repo, so it costs
 * no reads. The filtered tables are new arrays over the same row objects.
 */

/**
 * One group per distinct result. Sets that differ only in repos with no rows
 * fold to the same answer, so they share one fold; a group that can see every
 * repo with rows has `visible: null` and reuses the full panels.
 */
export function versionGroups(rows, access) {
  const present = new Set();
  for (const table of Object.values(rows)) for (const r of table) present.add(r.repo);
  const groups = new Map();
  for (const [key, repos] of access.sets) {
    const visible = [...access.publicRepos, ...repos].filter((name) => present.has(name)).sort();
    const id = visible.length === present.size ? "*" : visible.join("\n");
    let group = groups.get(id);
    if (!group) groups.set(id, (group = { keys: [], visible: id === "*" ? null : new Set(visible) }));
    group.keys.push(key);
  }
  return [...groups.values()];
}

export function filterRows(rows, visible) {
  const out = {};
  for (const [table, list] of Object.entries(rows)) out[table] = list.filter((r) => visible.has(r.repo));
  return out;
}
