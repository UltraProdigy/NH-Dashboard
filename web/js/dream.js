import {
  DREAM_LABELS_DEFAULT,
  DREAM_LABELS_MAX,
  DREAM_LABELS_OVERVIEW,
  state,
} from "./state.js";
import { age, bareRepo, esc, fmt, repoHref, safeUrl } from "./format.js";
import { panel } from "./data.js";
import { applyFilter } from "./table.js";
import { API, onFiltersStamp } from "./live.js";
import { applyFilterOp, DREAM_EXCL_KINDS, matchesRule, normaliseFilters } from "./dream-filter-rules.js";

/* ==========================================================================
   Dream Panel filtering
   --------------------------------------------------------------------------
   The page's job is a short list of things somebody should act on. Anything
   that's permanently somebody else's problem — a label that says "the author
   merges this", a repo you don't own — is noise, so it can be switched off
   once rather than skipped over every morning.

   The lists are shared by every admin and live in D1, so hiding a repo hides
   it for everyone. Each card keeps its own list. The cards ask different questions and the
   same repo can be noise in one and the point of another: nobody here cuts
   DreamAssemblerXXL's releases, but a PR sitting approved in it still wants
   looking at. One page-wide list forced those two answers to be the same.
   ========================================================================== */

/* `bareRepo` lives up with the formatters — the exclusion list and the repo
   drilldown links both need it, and it has to be defined before the module-scope
   consts that close over it. */

const DREAM_PANELS = Object.keys(DREAM_EXCL_KINDS);

const KIND_LABEL = { repos: "Repos", labels: "Labels" };
const LIST_KINDS = ["repos", "labels"];

/** "<panelId>:<kind>" — the id a list, its search box and its Clear button share. */
const exclKey = (panelId, kind) => `${panelId}:${kind}`;
const splitKey = (key) => {
  const i = key.indexOf(":");
  return [key.slice(0, i), key.slice(i + 1)];
};

/** The list one card hides, created on demand so a new card can't read undefined. */
function exclOf(panelId) {
  const cur = state.dreamExcl[panelId];
  if (cur) return cur;
  return (state.dreamExcl[panelId] = normaliseFilters(null)[panelId] ?? { repos: [], labels: [], custom: [] });
}

/* ---- what a card offers -------------------------------------------------
   Two groups, in this order: what's on this card, then everything else the
   build knows about. The second group is what makes a filter usable before
   the fact — half the repos worth hiding from Approved have no PR open in it
   today, and a list that only offers what's currently on screen can't be told
   about them until the morning they show up. */

const cardRepoSources = {};

function cardReposFrom(panelId, fn) {
  cardRepoSources[panelId] = fn;
}

/** Bare repo names appearing on one card, unfiltered. */
function panelRepos(panelId) {
  if (cardRepoSources[panelId]) return cardRepoSources[panelId]();
  const p = panel(panelId);
  if (!p?.ok) return [];
  const lists = panelId === "byLabel" ? Object.values(p.data) : [p.data];
  const out = new Set();
  for (const list of lists) for (const r of list) out.add(bareRepo(r.repo));
  return [...out];
}

/** Every repo the build touched — the CI panel walks the whole org. */
function orgRepos() {
  const p = panel("ciHealth");
  return p?.ok ? Object.keys(p.data.repos ?? {}) : [];
}

/** Label names on one card. By label is keyed by label; the PR cards carry them per row. */
function panelLabels(panelId) {
  const p = panel(panelId);
  if (!p?.ok) return [];
  if (panelId === "byLabel") return Object.keys(p.data);
  const out = new Set();
  for (const r of p.data) for (const l of r.labels ?? []) out.add(l.name);
  return [...out];
}

/** Every label the Dream Panel has seen, plus the tracked ones it queries for. */
function allLabels() {
  const out = new Set(state.data?.trackedLabels ?? []);
  for (const id of DREAM_PANELS) for (const l of panelLabels(id)) out.add(l);
  return [...out];
}

const byName = (a, b) => a.localeCompare(b);

/** `{ here, rest }` for one list, both sorted and disjoint. */
function exclOptions(panelId, kind) {
  const here = kind === "repos" ? panelRepos(panelId) : panelLabels(panelId);
  const all = kind === "repos" ? orgRepos() : allLabels();
  const seen = new Set(here);
  return {
    here: [...here].sort(byName),
    rest: all.filter(o => !seen.has(o)).sort(byName),
  };
}

/* ---- filtering ---------------------------------------------------------- */

const ruledOut = (rules, pr) => rules.some(rule => matchesRule(rule, pr));

// Keep the original panel intact so clearing a rule restores its commits.
function releaseRows(rows, ex) {
  const visible = [];
  for (const row of rows) {
    if (ex.repos.includes(bareRepo(row.repo))) continue;
    if (!Array.isArray(row.prs) || row.commitsAhead == null) {
      visible.push(row);
      continue;
    }
    const prs = row.prs.filter(pr => !ruledOut(ex.custom ?? [], pr));
    // Older live rows only distinguish named PRs from unknown PRs.
    const direct = row.directCommits ?? (row.unmatchedPr ? 0 : row.commitsAhead - row.prs.length);
    const excluded = row.prs.length - prs.length + (ex.directCommits !== false ? direct : 0);
    const commitsAhead = row.commitsAhead - excluded;
    if (commitsAhead >= (row.threshold ?? 1)) {
      visible.push({ ...row, prs, commitsAhead, directCommits: ex.directCommits === false ? direct : 0 });
    }
  }
  return visible.sort((a, b) => b.commitsAhead - a.commitsAhead);
}

const isExcludedRow = (panelId, r) => {
  const ex = exclOf(panelId);
  return ex.repos.includes(bareRepo(r.repo)) ||
    (r.labels ?? []).some(l => ex.labels.includes(l.name)) ||
    (r.number != null && ruledOut(ex.custom ?? [], r));
};

const isExcludedRepo = (panelId, repo) => exclOf(panelId).repos.includes(bareRepo(repo));

/** Tracked labels the By-label columns can be set to — excluded ones drop out. */
const visibleLabels = () => {
  const p = panel("byLabel");
  if (!p?.ok) return [];
  return Object.keys(p.data).filter(k => !exclOf("byLabel").labels.includes(k));
};

function panelRows(id) {
  const p = panel(id);
  if (!p?.ok) return [];
  if (id === "needsRelease") return releaseRows(p.data, exclOf(id));
  return p.data.filter(r => !isExcludedRow(id, r));
}

/* ==========================================================================
   By label: several labels at once
   --------------------------------------------------------------------------
   One label at a time behind a dropdown made the card answer a question nobody
   was asking — "what's tagged X" — when the actual question is which of the
   handful of labels that gate a merge has something sitting under it this
   morning. So the card is the width of the page and every label it's watching
   gets a column, each one swappable and removable on its own.
   ========================================================================== */

/**
 * The columns actually drawn: what's saved, minus anything now excluded.
 *
 * Each carries its index in `state.dreamLabels` rather than its position on
 * screen, because the two come apart the moment a label is excluded — and the
 * remove button has to reach the right entry, not the one two along.
 */
const selectedColumns = () => {
  const vis = new Set(visibleLabels());
  return state.dreamLabels
    .map((label, i) => ({ label, i }))
    .filter(c => vis.has(c.label));
};

const selectedLabels = () => selectedColumns().map(c => c.label);

/** One column's rows, after this card's repo exclusions and the toolbar filter. */
function labelRows(label) {
  const p = panel("byLabel");
  if (!p?.ok) return [];
  return applyFilter((p.data[label] ?? []).filter(r => !isExcludedRow("byLabel", r)));
}

/**
 * Distinct PRs across the selected columns, for the tab badge.
 *
 * Distinct rather than summed: a PR tagged both Affects Balance and Requires
 * Admin is one thing to deal with, and a badge that counts it twice disagrees
 * with the card underneath it.
 */
function byLabelCount() {
  const seen = new Set();
  for (const l of selectedLabels()) for (const r of labelRows(l)) seen.add(r.url);
  return seen.size;
}

/* ---- the column controls ------------------------------------------------ */

/** Labels a given column may switch to: everything visible, minus the other columns'. */
function labelOptions(cur) {
  const taken = new Set(selectedLabels().filter(l => l !== cur));
  return visibleLabels().filter(l => !taken.has(l));
}

/** The first label nothing is showing yet, or null when they're all up. */
const nextFreeLabel = () => {
  const taken = new Set(selectedLabels());
  return visibleLabels().find(l => !taken.has(l)) ?? null;
};

/**
 * How many columns this view will draw, read off the tab rather than threaded
 * through as an argument: the card is only ever rendered on the overview or in
 * its own tab, and `state.tab` already says which. One reading of it keeps the
 * button, the grid and the held-back count from disagreeing.
 */
const labelMax = () =>
  (state.tab === "byLabel" ? DREAM_LABELS_MAX : DREAM_LABELS_OVERVIEW);

function setLabelColumn(i, name) {
  if (i < 0 || i >= state.dreamLabels.length) return;
  state.dreamLabels[i] = name;
  saveLabels();
}

function addLabelColumn() {
  const next = nextFreeLabel();
  if (!next || state.dreamLabels.length >= labelMax()) return;
  state.dreamLabels.push(next);
  saveLabels();
}

function removeLabelColumn(i) {
  state.dreamLabels.splice(i, 1);
  saveLabels();
}

/** Whether the columns are the ones the card ships with, which greys Reset out. */
function labelCardIsDefault() {
  const cur = state.dreamLabels;
  return cur.length === DREAM_LABELS_DEFAULT.length &&
    cur.every((l, i) => l === DREAM_LABELS_DEFAULT[i]);
}

function resetLabelCard() {
  state.dreamLabels = [...DREAM_LABELS_DEFAULT];
  saveLabels();
}

/** Add and Reset, which sit beside this card's Exclusions button. */
function labelCardControlsHtml() {
  const max = labelMax();
  const atMax = state.dreamLabels.length >= max;
  const noneLeft = !nextFreeLabel();
  // Two different reasons to be greyed out, and they want different answers:
  // one is "there's nothing left to add", the other is "not here — open the
  // tab", which is only useful if the button says so.
  const why = noneLeft ? "Every tracked label is already up"
    : atMax ? `The overview draws ${max}. Open the tab to go up to ${DREAM_LABELS_MAX}.`
    : "Watch another label";
  return `<button class="ghost excl-btn" data-labeladd
      ${atMax || noneLeft ? "disabled" : ""} title="${esc(why)}">+ Label</button>
    <button class="ghost excl-btn" data-labelreset
      ${labelCardIsDefault() ? "disabled" : ""} title="Back to the label columns this card ships with">Reset</button>`;
}

/* ---- the card ----------------------------------------------------------- */

/**
 * One PR, as two lines rather than a table row. A column is ~260px wide and
 * six table columns don't fit in that; the title is the thing you're reading
 * and the repo and the age are what tell you whether it's yours and whether
 * it's been there a while.
 */
const labelRowHtml = (r) => `
  <div class="bl-row">
    <a class="t" href="${safeUrl(r.url)}" target="_blank" rel="noopener" title="${esc(r.title)}">${esc(r.title)}</a>
    <div class="m"><a class="repo" href="${repoHref(r.repo)}" data-drilllink
        title="${esc(r.repo)}">${esc(bareRepo(r.repo))}</a><span class="sep">·</span>${age(r.ageDays)}${
      r.draft ? `<span class="label">draft</span>` : ""}</div>
  </div>`;

function labelColumnHtml(label, i, limit) {
  const rows = labelRows(label);
  const shown = limit ? rows.slice(0, limit) : rows;
  const rest = rows.length - shown.length;
  const opts = labelOptions(label).map(l =>
    `<option value="${esc(l)}"${l === label ? " selected" : ""}>${esc(l)}</option>`).join("");

  return `<section class="bl-col">
    <header>
      <select class="inline-sel" data-labelcol="${i}">${opts}</select>
      <span class="count">${fmt(rows.length)}</span>
      <button class="ghost bl-del" data-labeldel="${i}" title="Stop watching this label" aria-label="Remove ${esc(label)}">×</button>
    </header>
    <div class="bl-list">${
      shown.length ? shown.map(labelRowHtml).join("")
        : `<div class="empty">Nothing here.</div>`}</div>
    ${rest > 0 ? `<div class="more">+ ${fmt(rest)} more</div>` : ""}
  </section>`;
}

/**
 * The card body. Collapsed it shows the first few of each column, which is
 * what fits beside three other cards; expanded it shows the lot.
 */
function byLabelHtml(expanded) {
  const p = panel("byLabel");
  if (!p) return `<div class="empty">Not in this build yet — run <code>npm run build</code>.</div>`;
  if (!p.ok) return `<div class="error">This panel failed to build:<br>${esc(p.error)}</div>`;

  const all = selectedColumns();
  if (!all.length)
    return `<div class="empty">No labels selected. Add one from this card's header.</div>`;

  // Held back rather than dropped: a column configured past the overview's
  // limit is still saved and still drawn in the tab, so the card has to say
  // it's holding some rather than quietly showing fewer than you set up.
  const cols = all.slice(0, labelMax());
  const held = all.length - cols.length;

  return `<div class="bl-cols">${
    cols.map(c => labelColumnHtml(c.label, c.i, expanded ? null : 6)).join("")}</div>` +
    (held ? `<div class="more">+ ${fmt(held)} more label${held === 1 ? "" : "s"} — open the tab to see ${
      held === 1 ? "it" : "them"}.</div>` : "");
}

/* ---- the controls in a card header --------------------------------------
   One Exclusions button per card, at the header's right edge. It opens a modal
   with everything the card hides: its repo and label lists side by side, and
   the custom author/title rules under them. */

const exclCount = (panelId) => {
  const ex = exclOf(panelId);
  return DREAM_EXCL_KINDS[panelId].reduce((n, kind) => n + (ex[kind] === true ? 1 : ex[kind]?.length ?? 0), 0);
};

function exclControlsHtml(panelId, extra = "") {
  if (!DREAM_EXCL_KINDS[panelId]) return "";
  const n = exclCount(panelId);
  return `<span class="card-filters excl-filters">${extra}<button class="ghost excl-btn" data-exclbtn="${esc(panelId)}"
      aria-haspopup="dialog" aria-expanded="${state.exclOpen === panelId}">Exclusions${
      n ? ` <span class="count">${n}</span>` : ""}</button></span>`;
}

/* ---- the exclusions modal -----------------------------------------------
   Checkbox lists rather than native <select multiple> boxes: the native control
   is a fixed-height scrolling list that can't show which of 80 repos are ticked
   without scrolling, and ctrl-clicking to deselect one item is a well-known way
   to lose the other nine.

   The row pins its checkbox with absolute positioning and leaves the name an
   ordinary block. Both a grid with a fixed first track and a flex line with a
   non-shrinking box looked equivalent and weren't — each ended up handing the
   free space to the wrong place and dropping the box in the middle of the row
   with the name squeezed against the right edge. */

/** One checkbox row. */
const exclOpt = (key, name, on) => `
  <label class="excl-opt${on ? " on" : ""}">
    <input type="checkbox" data-excl="${esc(key)}" value="${esc(name)}"${on ? " checked" : ""}>
    <span class="nm" title="${esc(name)}">${esc(name)}</span>
  </label>`;

/**
 * The rows for one list: everything currently hidden first, then what's on
 * this card, then the rest of the org. Pinned to the top, "what am I hiding"
 * is the first thing the list answers. The search box filters the two
 * unpinned groups.
 */
function exclListHtml(key) {
  const [panelId, kind] = splitKey(key);
  const chosen = exclOf(panelId)[kind];
  const q = (state.exclQ[key] ?? "").trim().toLowerCase();
  const { here, rest } = exclOptions(panelId, kind);
  const keep = (o) => !chosen.includes(o) && (!q || o.toLowerCase().includes(q));

  const pinned = [...chosen].sort(byName);
  const onCard = here.filter(keep);
  const elsewhere = rest.filter(keep);

  if (!pinned.length && !onCard.length && !elsewhere.length)
    return `<div class="combo-none">${q ? `Nothing matching “${esc(q)}”.` : "Nothing to list."}</div>`;

  const group = (title, list) =>
    list.length ? `<div class="excl-sep">${title}</div>` + list.map(o => exclOpt(key, o, false)).join("") : "";

  return pinned.map(o => exclOpt(key, o, true)).join("") +
    group("On this card", onCard) +
    group("Elsewhere in the org", elsewhere);
}

const clearBtn = (key, n) =>
  `<button class="ghost" data-exclclear="${esc(key)}"${n ? "" : " disabled"}>Clear</button>`;

function exclListSection(panelId, kind) {
  const key = exclKey(panelId, kind);
  const n = exclOf(panelId)[kind].length;
  return `<section class="excl-sec">
    <div class="excl-head"><span>${KIND_LABEL[kind]}${n ? ` <span class="count">${n}</span>` : ""}</span>${clearBtn(key, n)}</div>
    <div class="excl-search">
      <input type="search" data-exclq="${esc(key)}" data-focuskey="q:${esc(key)}" autocomplete="off"
             placeholder="Search ${esc(kind)}…" value="${esc(state.exclQ[key] ?? "")}">
    </div>
    <div class="excl-list" data-excllist="${esc(key)}">${exclListHtml(key)}</div>
  </section>`;
}

/* ---- custom rules ------------------------------------------------------- */

const ruleDraft = { author: "", title: "" };

/** Authors seen on any Dream card, offered as suggestions in the author box. */
function knownAuthors() {
  const out = new Set();
  for (const id of DREAM_PANELS) {
    const p = panel(id);
    if (!p?.ok) continue;
    const lists = id === "byLabel" ? Object.values(p.data) : [p.data];
    for (const list of lists) for (const r of list) {
      if (r.author) out.add(r.author);
      for (const pr of r.prs ?? []) if (pr.author) out.add(pr.author);
    }
  }
  return [...out].sort(byName);
}

const CUSTOM_HINT = {
  needsRelease: "Matching PRs stay out of the count even when another change brings the repo back.",
};

function ruleHtml(rule, i) {
  const parts = [
    rule.author ? `by <b>${esc(rule.author)}</b>` : "",
    rule.title ? `title contains <b>“${esc(rule.title)}”</b>` : "",
  ].filter(Boolean).join(" and ");
  return `<li class="excl-rule"><span>${parts}</span>
    <button class="ghost mini" data-exclruledel="${i}" aria-label="Remove this rule">×</button></li>`;
}

function exclCustomSection(panelId) {
  const rules = exclOf(panelId).custom ?? [];
  const key = exclKey(panelId, "custom");
  return `<section class="excl-custom">
    <div class="excl-head"><span>Custom exclusions${rules.length ? ` <span class="count">${rules.length}</span>` : ""}</span>${clearBtn(key, rules.length)}</div>
    <p class="excl-hint">${esc(CUSTOM_HINT[panelId] ?? "Hides PRs that match.")} Fill in an author, a word in the title, or both. Case doesn't matter.</p>
    ${rules.length ? `<ul class="excl-rules">${rules.map(ruleHtml).join("")}</ul>` : ""}
    <form class="excl-ruleform" data-exclruleform="${esc(panelId)}" autocomplete="off">
      <input type="text" name="author" data-exclrule="author" data-focuskey="rule:author" list="exclAuthors"
             placeholder="Author" value="${esc(ruleDraft.author)}" aria-label="Author's GitHub login">
      <input type="text" name="title" data-exclrule="title" data-focuskey="rule:title"
             placeholder="Word in the title" value="${esc(ruleDraft.title)}" aria-label="Word in the title">
      <button type="submit" class="ghost"${ruleDraft.author.trim() || ruleDraft.title.trim() ? "" : " disabled"}>Add</button>
    </form>
    <datalist id="exclAuthors">${knownAuthors().map(a => `<option value="${esc(a)}">`).join("")}</datalist>
  </section>`;
}

function exclModalHtml(panelId, label) {
  const kinds = DREAM_EXCL_KINDS[panelId];
  const lists = LIST_KINDS.filter(k => kinds.includes(k));
  return `<div class="perm-modal excl-modal" data-exclbackdrop>
    <div class="perm-panel excl-panel${lists.length > 1 ? " wide" : ""}" role="dialog" aria-modal="true" aria-label="Exclusions for ${esc(label)}">
      <header class="excl-top">
        <h3>Exclusions</h3><span class="sub">${esc(label)} · shared by every admin</span>
        <button class="ghost" data-exclclose>Close</button>
      </header>
      ${filterError ? `<div class="excl-err">${esc(filterError)}</div>` : ""}
      <div class="excl-body">
        ${kinds.includes("directCommits") ? exclOpt(exclKey(panelId, "directCommits"), "Exclude direct commits", exclOf(panelId).directCommits) : ""}
        <div class="excl-cols${lists.length > 1 ? " two" : ""}">${lists.map(k => exclListSection(panelId, k)).join("")}</div>
        ${kinds.includes("custom") ? exclCustomSection(panelId) : ""}
      </div>
    </div>
  </div>`;
}

/** Repaint one list in place — a full render() would drop the search caret. */
function updateExclList(key) {
  const el = document.querySelector(`[data-excllist="${CSS.escape(key)}"]`);
  if (el) el.innerHTML = exclListHtml(key);
}

function setRuleDraft(field, value) {
  ruleDraft[field] = value;
  const btn = document.querySelector("form[data-exclruleform] button[type=submit]");
  if (btn) btn.disabled = !(ruleDraft.author.trim() || ruleDraft.title.trim());
}

function addRule(panelId) {
  const rule = { author: ruleDraft.author, title: ruleDraft.title };
  if (!rule.author.trim() && !rule.title.trim()) return;
  ruleDraft.author = "";
  ruleDraft.title = "";
  sendFilterOp({ panel: panelId, kind: "custom", rule, on: true });
}

function removeRule(panelId, i) {
  const rule = exclOf(panelId).custom?.[i];
  if (rule) sendFilterOp({ panel: panelId, kind: "custom", rule, on: false });
}

/* ---- shared persistence ------------------------------------------------ */

let filterError = "";
let filterStamp = null;
let pending = 0;
let onFilters = () => {};

function onFiltersChange(fn) {
  onFilters = fn;
}

async function readFilters(res) {
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `The dashboard answered ${res.status}.`);
  return body;
}

async function loadExclusions() {
  try {
    const body = await readFilters(await fetch(`${API}/api/dream/filters`, { cache: "no-store" }));
    state.dreamExcl = normaliseFilters(body.filters);
    filterStamp = body.stamp ?? null;
    filterError = "";
  } catch (err) {
    if (!Object.keys(state.dreamExcl ?? {}).length) state.dreamExcl = normaliseFilters(null);
    filterError = `Couldn't load the shared filters: ${err instanceof TypeError ? "the dashboard couldn't be reached." : err.message}`;
  }
}

onFiltersStamp(async (at) => {
  if (!at || at === filterStamp || pending) return;
  await loadExclusions();
  onFilters();
});

async function sendFilterOp(op) {
  state.dreamExcl = applyFilterOp(state.dreamExcl, op);
  pending++;
  try {
    const body = await readFilters(await fetch(`${API}/api/dream/filters`, {
      method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" }, body: JSON.stringify(op),
    }));
    filterStamp = body.stamp ?? filterStamp;
    filterError = "";
    if (pending === 1) {
      const fresh = normaliseFilters(body.filters);
      const changed = JSON.stringify(fresh) !== JSON.stringify(state.dreamExcl);
      state.dreamExcl = fresh;
      if (changed) onFilters();
    }
  } catch (err) {
    filterError = `That change wasn't saved: ${err instanceof TypeError ? "the dashboard couldn't be reached." : err.message}`;
    if (pending === 1) await loadExclusions();
    onFilters();
  } finally {
    pending--;
  }
}

/** Toggle one name in one card's list, for every admin. */
function toggleExclusion(key, name, on) {
  const [panel, kind] = splitKey(key);
  sendFilterOp({ panel, kind, name, on });
}

function clearExclusions(key) {
  const [panel, kind] = splitKey(key);
  sendFilterOp({ panel, kind, clear: true });
}

/* By label's columns save under their own key for the same reason the
   exclusions do: it's a different question with a different shape, and an empty
   list is a decision — you removed every column — rather than "never set". */

const LABELS_KEY = "nh:dreamLabels:v1";

function saveLabels() {
  try { localStorage.setItem(LABELS_KEY, JSON.stringify(state.dreamLabels)); }
  catch { /* private mode, or storage full — the card still works this session */ }
}

function loadLabels() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(LABELS_KEY)); } catch { /* corrupt */ }
  state.dreamLabels = Array.isArray(saved)
    ? saved.filter(x => typeof x === "string").slice(0, DREAM_LABELS_MAX)
    : [...DREAM_LABELS_DEFAULT];
}

export {
  addLabelColumn,
  addRule,
  byLabelCount,
  byLabelHtml,
  cardReposFrom,
  clearExclusions,
  exclControlsHtml,
  exclModalHtml,
  isExcludedRepo,
  labelCardControlsHtml,
  loadExclusions,
  loadLabels,
  onFiltersChange,
  panelRows,
  removeLabelColumn,
  removeRule,
  resetLabelCard,
  setLabelColumn,
  setRuleDraft,
  toggleExclusion,
  updateExclList,
  visibleLabels,
};
