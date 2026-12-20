/**
 *   node --experimental-sqlite worker/test/dream-filters.test.js
 */

import { DatabaseSync } from "node:sqlite";
import { exclControlsHtml, exclModalHtml, panelRows } from "../../web/js/dream.js";
import { state } from "../../web/js/state.js";
import { changeDreamFilter, dreamFilters } from "../src/dream-filters.js";
import { applyFilterOp, checkFilterOp, matchesRule, normaliseFilters } from "../../web/js/dream-filter-rules.js";

let pass = 0, fail = 0;
const check = (n, ok, d = "") => {
  ok ? (pass++, console.log("  ok    " + n))
     : (fail++, console.log("  FAIL  " + n + (d ? " — " + d : "")));
};

const db = new DatabaseSync(":memory:");
db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
let racer = null;
const d1 = {
  prepare(sql) {
    let params = [];
    const api = {
      bind(...p) { params = p; return api; },
      async first() { return db.prepare(sql).get(...params) ?? null; },
      async run() {
        if (racer && /^UPDATE meta/.test(sql)) { const r = racer; racer = null; r(); }
        return { meta: { changes: Number(db.prepare(sql).run(...params).changes) } };
      },
    };
    return api;
  },
};
const env = { DB: d1 };

console.log("\nthe rules\n");
check("unknown panels and kinds are dropped", JSON.stringify(normaliseFilters({ x: { repos: ["a"] }, updates: { labels: ["l"], repos: ["r", "r", 5] } }).updates) === '{"repos":["r"],"labels":[],"custom":[]}');
check("a bad op is refused", checkFilterOp({ panel: "updates", kind: "labels", name: "x", on: true }) && checkFilterOp({ panel: "updates", kind: "repos", name: "", on: true }) && !checkFilterOp({ panel: "updates", kind: "repos", clear: true }));
check("adding twice keeps one", applyFilterOp(applyFilterOp({}, { panel: "updates", kind: "repos", name: "A", on: true }), { panel: "updates", kind: "repos", name: "A", on: true }).updates.repos.length === 1);

console.log("\ncustom rules\n");
const rule = (author, title) => ({ panel: "needsRelease", kind: "custom", rule: { author, title }, on: true });
check("a rule needs an author, a word, or both", checkFilterOp(rule("", "  ")) && !checkFilterOp(rule("UltraProdigy", "")) && !checkFilterOp(rule("", "workflow")) && !checkFilterOp(rule("a", "b")));
check("custom rules only go on cards that list PRs", Boolean(checkFilterOp({ ...rule("a", ""), panel: "updates" })));
let f = applyFilterOp({}, rule(" @UltraProdigy ", " workflow "));
check("a rule is trimmed and loses a leading @", JSON.stringify(f.needsRelease.custom) === '[{"author":"UltraProdigy","title":"workflow"}]', JSON.stringify(f.needsRelease.custom));
f = applyFilterOp(f, rule("ultraprodigy", "WORKFLOW"));
check("the same rule in another case isn't added twice", f.needsRelease.custom.length === 1);
f = applyFilterOp(f, { ...rule("ULTRAPRODIGY", "Workflow"), on: false });
check("and removing matches case-insensitively too", f.needsRelease.custom.length === 0);
check("rules from another card are separate", applyFilterOp({}, rule("a", "")).approvedUnmerged.custom.length === 0);
const both = { author: "UltraProdigy", title: "workflow" };
check("both parts must match", matchesRule(both, { author: "ultraprodigy", title: "Update Workflows" }) && !matchesRule(both, { author: "Dream", title: "update workflow" }) && !matchesRule(both, { author: "UltraProdigy", title: "Fix crash" }));
check("an author-only rule takes every PR of theirs", matchesRule({ author: "UltraProdigy", title: "" }, { author: "UltraProdigy", title: "anything" }));
check("a word-only rule takes anyone's", matchesRule({ author: "", title: "workflow" }, { author: "Dream", title: "Bump WORKFLOW versions" }));
check("a missing author never matches an author rule", !matchesRule({ author: "UltraProdigy", title: "" }, { title: "x" }));

console.log("\nshared writes\n");
await changeDreamFilter(env, { panel: "needsRelease", kind: "repos", name: "A", on: true });
racer = () => db.prepare("UPDATE meta SET value = ? WHERE key = 'dream_filters'").run(JSON.stringify(applyFilterOp(JSON.parse(db.prepare("SELECT value FROM meta WHERE key = 'dream_filters'").get().value), { panel: "needsRelease", kind: "repos", name: "B", on: true })));
const res = await changeDreamFilter(env, { panel: "needsRelease", kind: "repos", name: "C", on: true });
check("an edit that lands mid-write isn't lost, and neither is this one", res.status === 200 && res.body.filters.needsRelease.repos.join() === "A,B,C", JSON.stringify(res.body));
check("reads agree", (await dreamFilters(env)).body.filters.needsRelease.repos.join() === "A,B,C");
const added = await changeDreamFilter(env, { panel: "needsRelease", kind: "custom", rule: { author: "UltraProdigy", title: "workflow" }, on: true });
check("a custom rule saves alongside the lists", added.status === 200 && added.body.filters.needsRelease.custom[0]?.title === "workflow" && added.body.filters.needsRelease.repos.join() === "A,B,C", JSON.stringify(added.body));
check("an empty rule is refused", (await changeDreamFilter(env, { panel: "needsRelease", kind: "custom", rule: { author: " ", title: "" }, on: true })).status === 400);
console.log("\nrelease exclusions\n");
const direct = { panel: "needsRelease", kind: "directCommits", on: false };
check("only Needs a release accepts direct commits", !checkFilterOp(direct) && checkFilterOp({ ...direct, panel: "updates" }));
check("existing settings exclude direct commits by default", normaliseFilters({ needsRelease: { repos: ["A"] } }).needsRelease.directCommits);
check("a non-boolean toggle is refused", Boolean(checkFilterOp({ ...direct, on: "false" })));
const panel = { ok: true, data: [] };
state.data = { panels: { needsRelease: panel } };
state.dreamExcl = (await dreamFilters(env)).body.filters;
const modal = () => exclModalHtml("needsRelease", "Needs a release");
check("only the release modal shows the checkbox", /data-excl="needsRelease:directCommits"[^>]*checked/.test(modal()) && !exclModalHtml("byLabel", "By label").includes("Exclude direct commits"));
const housekeeping = { number: 11, author: "UltraProdigy", title: "Update workflows" };
const fix = { number: 12, author: "Dream", title: "Fix crash" };
const row = { repo: "Example", commitsAhead: 2, directCommits: 1, prs: [housekeeping] };
panel.data.push(row);
const visible = () => panelRows("needsRelease");
check("a direct push and excluded PR stay hidden", visible().length === 0);
row.commitsAhead++;
row.prs.push(fix);
panel.data.push({ ...row, repo: "A" });
check("a later PR brings back only its own count", visible().length === 1 && visible()[0].commitsAhead === 1 && visible()[0].prs[0].number === 12);
row.commitsAhead++;
row.directCommits++;
check("a later direct commit cannot revive the excluded PR", visible()[0].commitsAhead === 1 && visible()[0].directCommits === 0 && visible()[0].prs.length === 1);
check("the original row stays intact", row.commitsAhead === 4 && row.prs.length === 2);
await changeDreamFilter(env, direct);
await changeDreamFilter(env, { panel: "updates", kind: "repos", name: "Other", on: true });
state.dreamExcl = (await dreamFilters(env)).body.filters;
check("the shared toggle survives other edits and reloads", !state.dreamExcl.needsRelease.directCommits && visible()[0].commitsAhead === 3);
check("the badge counts three repos and one custom rule", exclControlsHtml("needsRelease").includes('class="count">4<'));
panel.data.push({ repo: "Direct", commitsAhead: 1, directCommits: 1, prs: [] });
check("direct-only repos appear when unchecked", visible().some(r => r.repo === "Direct"));
state.dreamExcl = applyFilterOp(state.dreamExcl, { ...direct, on: true });
check("rechecking removes direct-only repos and updates the badge", visible().length === 1 && exclControlsHtml("needsRelease").includes('class="count">5<'));
panel.data = [{ ...row, prs: [housekeeping], unmatchedPr: true }];
check("an unidentified PR still counts", visible()[0]?.commitsAhead === 1);
panel.data = [{ ...row, threshold: 2 }];
check("the threshold ignores excluded commits", !visible().length);
panel.data = [{ repo: "Unknown", commitsAhead: null }];
check("a failed compare stays visible", visible()[0]?.commitsAhead === null);

db.prepare("UPDATE meta SET value = 'not json' WHERE key = 'dream_filters'").run();
check("a corrupt value reads as empty rather than breaking the page", (await dreamFilters(env)).body.filters.needsRelease.repos.length === 0);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
