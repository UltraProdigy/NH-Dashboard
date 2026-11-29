/**
 * The search pickers and the Labels page's usage counts, folded from rows
 * already in memory.
 *
 * Produces exactly what `facetRows` in `search.js` produces from SQL, byte for
 * byte; `test/read-once.parity.test.js` holds it to that on the production
 * export. Where the SQL ordered rows itself (the picker lists, and the order
 * repos and labels first appear in `labelUsage`), this orders by UTF-8 bytes
 * as SQLite does; the JS sorts are copied as they are.
 */

import { issueRecords } from "./derive.js";

// UTF-16 code units, reordered so the comparison matches code points, which is
// the order of the UTF-8 bytes.
const unit = (c) => (c >= 0xd800 ? (c >= 0xe000 ? c - 0x800 : c + 0x2000) : c);
export function byBytes(a, b) {
  if (a === b) return 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const x = a.charCodeAt(i);
    const y = b.charCodeAt(i);
    if (x !== y) return unit(x) - unit(y);
  }
  return a.length - b.length;
}

const bump = (map, k) => map.set(k, (map.get(k) ?? 0) + 1);

const counted = (map) =>
  [...map]
    .sort((a, b) => b[1] - a[1] || byBytes(a[0], b[0]))
    .map(([name, n]) => ({ name, n }));

export function facetsFold(rows) {
  const repos = new Map();
  const authors = new Map();
  const count = (r) => {
    if (r.repo != null && r.repo !== "") bump(repos, r.repo);
    if (r.author != null && r.author !== "") bump(authors, r.author);
  };

  // repo -> label -> [open, total], one map per kind.
  const tally = (byRepo, repo, label, open) => {
    let labels = byRepo.get(repo);
    if (!labels) byRepo.set(repo, (labels = new Map()));
    let c = labels.get(label);
    if (!c) labels.set(label, (c = [0, 0]));
    c[1]++;
    if (open) c[0]++;
  };

  const issueLabels = new Map();
  const recs = issueRecords(rows);
  rows.issues.forEach((r, k) => {
    count(r);
    for (const label of recs[k].labels) tally(issueLabels, r.repo, label, r.state === "OPEN");
  });

  const prLabels = new Map();
  for (const r of rows.pull_requests) {
    count(r);
    if (!r.labels || r.labels === "[]") continue;
    const open = r.state === "OPEN" && r.merged_at == null;
    for (const label of JSON.parse(r.labels)) tally(prLabels, r.repo, label, open);
  }

  const totals = new Map();
  const labelUsage = {};
  for (const [kind, byRepo] of [["issues", issueLabels], ["prs", prLabels]]) {
    for (const repo of [...byRepo.keys()].sort(byBytes)) {
      const labels = byRepo.get(repo);
      for (const label of [...labels.keys()].sort(byBytes)) {
        if (label == null || label === "") continue;
        const [open, n] = labels.get(label);
        totals.set(label, (totals.get(label) ?? 0) + n);
        const c = ((labelUsage[repo] ??= {})[label] ??= { issues: [0, 0], prs: [0, 0] })[kind];
        c[1] += n;
        c[0] += open;
      }
    }
  }
  const binary = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

  return {
    facets: {
      repos: counted(repos),
      authors: counted(authors),
      labels: [...totals]
        .map(([name, n]) => ({ name, n }))
        .sort((a, b) => b.n - a.n || binary(a.name, b.name)),
    },
    labelUsage,
  };
}
