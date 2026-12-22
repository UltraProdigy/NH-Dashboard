import { isDrill, state } from "./state.js";
import { bindChartInspection } from "./charts.js";
import { controlHtml } from "./module-helpers.js";
import { age, agoText, avatar, daysSince, esc, fmt, safeUrl } from "./format.js";
import {
  A,
  I,
  activeWindow,
  freshness,
  issuePeople,
  labelRows,
  panel,
  windowKey,
  windowList,
} from "./data.js";
import {
  backlogOf,
  drillKey,
  queueCounts,
  subject,
  subjectEntry,
  subjectList,
  subjectStale,
  subjectUrl,
} from "./drilldown-data.js";
import { hasIssues, issuesOf } from "./issue-data.js";
import { opponents, vsList } from "./versus-data.js";
import { API, lazyPanel } from "./live.js";
import { byLabelCount, exclModalHtml, panelRows } from "./dream.js";
import { contributorRows } from "./contributor-data.js";
import { href } from "./paths.js";
import { renderArtwork } from "./artwork.js";
import { findFiltersHtml, findInputsHtml } from "./modules/find.js";
import { renderAdminDiagnostics } from "./admin-diagnostics.js";
import { PAGES } from "./pages.js";
import { MODULES, tabCountId, tabMembers, tabsFor } from "./modules/index.js";
import { withOwner } from "./table.js";
import { backFrom } from "./router.js";
import { teamsOf } from "./teams.js";
import { isAdmin } from "./roles.js";
import { logsBody, logsTally, syncLogs } from "./logs.js";
import { permissionsBody, syncPermissions } from "./permissions.js";
import { syncTeams } from "./team-management.js";
import { propertiesBody, syncProperties } from "./properties.js";
import { releasesBody, syncReleases } from "./releases.js";
import { syncWebhook, webhookBody } from "./webhook.js";
import { overviewLead } from "./modules/overview.js";
import { labelCount, labelModules } from "./modules/labels.js";
import { keepScroll } from "./scroll.js";
import { updatesCount } from "./updates.js";

/* ==========================================================================
   Counts on tabs
   ========================================================================== */

function moduleCount(id) {
  const m = MODULES[id];
  if (m.panelId) {
    const p = panel(m.panelId);
    if (!p?.ok) return "!";
    // Counts follow the exclusions — a tab badge that disagrees with the list
    // underneath it is worse than no badge.
    return m.panelId === "byLabel" ? byLabelCount() : panelRows(m.panelId).length;
  }
  if (id in labelModules) return labelCount(id);
  if (id === "updates") return updatesCount();
  if (id === "leaderboard") return contributorRows().length;
  if (id === "backlog") return A()?.backlog?.total ?? null;
  if (id === "iTriage") return I()?.triage?.open ?? null;
  // Whatever the card is actually summing, which is every labelled repo until
  // the chips narrow it. Reading one repo's list here — as this did — put a
  // badge on the tab that disagreed with the table underneath it the moment
  // the selection changed.
  if (id === "iLabels") return labelRows().filter(l => l.open).length || null;
  if (id === "iRepos") return I()?.repos?.filter(r => r.open).length ?? null;
  if (id === "iPeople") return issuePeople().length || null;
  // Null until a subject is picked, which is also when the tabs mean anything.
  // Only the four the drilldown groups borrow a badge from are here — Closed,
  // Biggest, Filed and Triage no longer name a tab, and a count nothing
  // displays is just a query someone will later wonder about.
  if (id === "cPRs" || id === "rBacklog") return subject() ? backlogOf().total : null;
  // The queue, not the assignment log: this badge is meant to read as "things
  // waiting on you", and half the assigned list is PRs that closed years ago.
  if (id === "cReviews") return subject() ? queueCounts().waiting || null : null;
  if (id === "cIssues" || id === "rIssues")
    return subject() && hasIssues() ? issuesOf().totals.filed : null;
  // The lineup, not counting the subject — "1" on a card comparing nothing is
  // worse than no badge.
  if (id === "cVersus" || id === "rVersus") return opponents().length || null;
  return null;
}

/* ==========================================================================
   Rendering
   ========================================================================== */

const currentPage = () => PAGES.find(p => p.id === state.page) ?? PAGES[0];

/**
 * Headings come out of `PAGES` in order rather than a separate list of
 * memberships — the same reasoning the tab bar is built on. There is one
 * ordering, and it is the array.
 */
function renderSidebar() {
  const nav = document.getElementById("pages");
  const open = new Map([...nav.querySelectorAll("details[data-group]")].map(d => [d.dataset.group, d.open]));
  const link = p => `<button data-page="${p.id}" aria-current="${p.id === state.page}"
      aria-label="${esc(p.label)}" title="${esc(p.label)}">
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="currentColor">${p.icon}</svg>
      <span class="plabel">${esc(p.label)}</span>
    </button>`;
  nav.innerHTML = ["Org Analytics", "Admin Resources", "Queries"].map((section, index) => {
    const links = PAGES.filter(p => p.section === section);
    if (!links.length) return "";
    const heading = `<span class="plabel">${section}</span>`;
    if (index === 0) return `<div class="timber-nav-group"><h3 class="pgroup">${heading}</h3>${links.map(link).join("")}</div>`;
    return `<details class="timber-nav-group" data-group="${index}"${open.get(String(index)) !== false || links.some(p => p.id === state.page) ? " open" : ""}>
      <summary class="pgroup">${heading}<span class="nav-disclosure" aria-hidden="true">⌄</span></summary>
      ${links.map(link).join("")}
    </details>`;
  }).join("");
}

/**
 * A group's badge is one member's count, named by the group. Summing them
 * would double-count — Biggest PRs overlaps both Open and Closed — and a badge
 * that disagrees with the lists underneath it is worse than no badge.
 */
function tabCount(pageId, tab) {
  const id = tabCountId(pageId, tab);
  return id ? moduleCount(id) : null;
}

/* ==========================================================================
   Cards with nothing behind them
   --------------------------------------------------------------------------
   Most repos in this org have no issue tracker, and most people in it have
   never opened a pull request — 237 of 299 and 5,632 of 6,818 at the time of
   writing. Their drilldowns were rendering the cards anyway, four or five of
   them in a row each saying some version of "nothing here", which buries the
   two or three cards that do have something to say and makes a page about a
   prolific bug reporter look like a page about nobody.

   A module declares `empty()` and returns the sentence explaining why it has
   nothing. The card doesn't render, the tab says so, and opening the tab gives
   you the sentence once rather than four times.
   ========================================================================== */

function emptyReason(id) {
  const m = MODULES[id];
  if (!m.empty) return null;
  // These all read the selected subject. Before one is picked — or before the
  // payload has arrived — there is no question yet for the answer to be empty.
  if (isDrill(state.page) && (state.drillState !== "ready" || !subject())) return null;
  return m.empty() || null;
}

/** The members of a tab that have something to show. */
const liveMembers = (pageId, tab) =>
  tabMembers(pageId, tab).filter(id => !emptyReason(id));

/**
 * Why a whole tab is empty, or null if any of its cards has something.
 *
 * The first member's reason stands for the tab: a group's cards share a data
 * source, so when they're all empty they're all empty for the same reason.
 */
function tabEmpty(pageId, tab) {
  const ids = tabMembers(pageId, tab);
  return ids.length && !liveMembers(pageId, tab).length ? emptyReason(ids[0]) : null;
}

function renderTabs() {
  const page = currentPage();
  document.getElementById("pageTitle").textContent = page.id === "overview" ? "GTNH GitHub Overview" : page.label;
  document.body.dataset.dashboardPage = page.id;
  renderArtwork(page);

  // A page whose only module declines a tab has nothing to put in the bar but
  // the word "Overview", which is a control offering to take you where you
  // already are. Hidden rather than rendered lonely.
  const bar = document.getElementById("tabs");
  const tabs = isDrill(page.id) && !state.subject ? [] : tabsFor(page.id);
  bar.style.display = tabs.length ? "" : "none";
  if (!tabs.length) return void (bar.innerHTML = "");

  bar.innerHTML =
    `<button data-module="" aria-selected="${state.tab === null}">Overview</button>` +
    tabs.map(t => {
      // Still clickable, and still says what it's for. The tab is how you find
      // out this repo has no tracker, so removing it would hide the answer
      // along with the absence.
      const why = tabEmpty(page.id, t.id);
      if (why)
        return `<button data-module="${esc(t.id)}" aria-selected="${state.tab === t.id}"
          title="${esc(why)}"><span>${esc(t.label)}</span><span class="count none">none</span></button>`;
      const c = tabCount(page.id, t.id);
      return `<button data-module="${esc(t.id)}" aria-selected="${state.tab === t.id}"><span>${esc(t.label)}</span>${
        c == null ? "" : `<span class="count">${typeof c === "number" ? fmt(c) : c}</span>`}</button>`;
    }).join("");
}

/* ---- the search-and-select popup ---------------------------------------- */

/**
 * Filtered subjects for the popup. The index is pre-sorted by activity, and
 * `sort` is stable, so promoting prefix matches keeps the busiest first within
 * each group — typing "gt" puts GT5-Unofficial above a fork with "gt" buried
 * in the middle of its name.
 */
function comboOptions() {
  const q = state.combo.q.trim().toLowerCase();
  const list = subjectList();
  if (!q) return list.slice(0, 60);

  const hits = [];
  for (const r of list) {
    const i = r.id.toLowerCase().indexOf(q);
    if (i !== -1) hits.push({ ...r, i });
  }
  return hits.sort((a, b) => (a.i === 0 ? 0 : 1) - (b.i === 0 ? 0 : 1)).slice(0, 60);
}

function comboPopHtml() {
  const opts = comboOptions();
  const what = state.page === "contributor" ? "contributor" : "repo";
  if (!opts.length)
    return `<div class="combo-none">No ${what} matching “${esc(state.combo.q)}”.</div>`;

  const q = state.combo.q.trim().toLowerCase();
  return opts.map((o, i) => {
    const at = q ? o.id.toLowerCase().indexOf(q) : -1;
    const name = at === -1 ? esc(o.id)
      : esc(o.id.slice(0, at)) + `<mark>${esc(o.id.slice(at, at + q.length))}</mark>` +
        esc(o.id.slice(at + q.length));
    // Last active, not volume. The totals were already visible on the profile
    // you're about to open; recency is the thing that tells you whether this
    // is the person you meant before you commit to the click.
    //
    // The list is still ranked by total activity — when you type "dre" you
    // want Dream-Master first, not whoever pushed most recently.
    const meta = `Active: ${esc(agoText(daysSince(o.last)))}`;
    // Lazy, and only on the contributor list: this popup holds 60 rows and
    // repaints on every keystroke, so the images have to stay off the wire
    // until they scroll into view.
    const face = state.page === "contributor" ? avatar(o.id, 18) : "";
    return `<div class="combo-opt" id="subject-option-${i}" role="option" data-pick="${esc(o.id)}"
      aria-selected="${i === state.combo.active}">${face}<span class="n">${name}</span><span class="c">${meta}</span></div>`;
  }).join("");
}

/**
 * Repaint just the popup. Typing must not go through render() — that would
 * redraw every chart on the page on each keystroke.
 */
function updateComboPop() {
  const pop = document.getElementById("comboPop");
  if (!pop) return;
  pop.hidden = !state.combo.open;
  pop.innerHTML = state.combo.open ? comboPopHtml() : "";
  const input = document.getElementById("comboInput");
  input?.setAttribute("aria-expanded", String(state.combo.open));
  const selected = state.combo.open ? pop.querySelector('.combo-opt[aria-selected="true"]') : null;
  if (selected) {
    input?.setAttribute("aria-activedescendant", selected.id);
    selected.scrollIntoView({ block: "nearest" });
  } else input?.removeAttribute("aria-activedescendant");
}

function closeCombo() {
  state.combo.open = false;
  state.combo.q = "";
  state.combo.active = 0;
}

/* ---- back to wherever the link was clicked ------------------------------ */

/** "Repo Drilldown · GT5-Unofficial · Activity" — the place, as a person reads it. */
function placeLabel(p) {
  const bits = [PAGES.find(x => x.id === p.page)?.label ?? p.page];
  if (p.subject) bits.push(p.subject);
  const tab = p.tab ? tabsFor(p.page).find(t => t.id === p.tab)?.label : null;
  if (tab) bits.push(tab);
  return bits.join(" · ");
}

/** An enabled Back control names the dashboard page it will restore. */
function backButtonHtml() {
  const from = backFrom();
  const tip = from ? `Back to ${placeLabel(from)}` : "No previous dashboard page";
  return `<button type="button" class="backbtn" id="backBtn" aria-label="${from ? esc(tip) : "Back"}"
    title="${esc(tip)}"${from ? "" : " disabled"}>
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M14 8H2m5-5L2 8l5 5"/>
    </svg><span>Back</span></button>`;
}

/**
 * What the search box claims it matches.
 *
 * It said "repo, title, or author" everywhere, which is true of the PR and
 * issue tables, false of Label mix — whose filter only ever looked at the label
 * name — and incomplete everywhere once labels became matchable. A box that
 * names three fields and matches one reads as broken data rather than a wrong
 * caption, and you go looking for the bug in the wrong place.
 *
 * A module lists the fields it matches in `filterHint`; the default covers the
 * tables that take the usual three. Several modules on screen contribute the
 * union of theirs, because the one box really does search all of them — the
 * repo drilldown's Issues tab holds a table matching titles and a label card
 * matching labels, and "Filter by repo, title, author, or label" is the honest
 * description of what one keystroke does to that page.
 */
const DEFAULT_FILTER_FIELDS = ["repo", "title", "author"];

function filterPlaceholder(ids) {
  const fields = new Set();
  for (const id of ids ?? currentPage().modules) {
    const m = MODULES[id];
    const declared = [...(m.controls ?? []), ...(m.tabControls ?? [])];
    if (declared.includes("filter"))
      for (const f of m.filterHint ?? DEFAULT_FILTER_FIELDS) fields.add(f);
  }
  const list = [...fields];
  if (!list.length) return "Filter…";
  const last = list.pop();
  return `Filter by ${list.length ? `${list.join(", ")}, or ${last}` : last}…`;
}

/**
 * Toolbar is per-view: the overview shows whatever its page needs globally,
 * a module tab shows only the controls that module declares.
 */
function renderToolbar() {
  const page = currentPage();
  // The live members, not every declared one: a card that isn't drawn shouldn't
  // put a control in the toolbar, and `alone` below has to agree with what
  // pageBody actually rendered or a grouped card's toggle lands in neither home.
  const ids = state.tab ? liveMembers(page.id, state.tab) : null;
  // Alone in its tab a module gets everything it asks for. On the overview only
  // `controls` are gathered — `tabControls` are ones that would be clutter
  // floating above a grid of cards they only affect one of.
  //
  // A group is the overview's problem again at a smaller scale: a three-way
  // filter in the toolbar that does nothing to two of the three tables under it
  // reads as page-wide and isn't. So `tabControls` only reach the toolbar when
  // there's one card in the tab; grouped, they render in that card's own
  // header instead. See cardControls.
  // `overviewControls` is the mirror of `tabControls`: a control the card needs
  // on the grid and not in its own tab. Pulse is the case it exists for — the
  // card reads one period, its tab is every period side by side, and a period
  // control above that table is a button that changes nothing.
  // Filter is the exception to the grouping rule. The rest of the toggles are
  // one card's opinion and belong in that card's header when it's sharing a
  // tab — but `state.filter` is a single value every table on the page reads,
  // so a box in the toolbar is exactly as page-wide as it looks. Left with the
  // card headers it rendered as nothing at all: the header slot goes through
  // `controlHtml`, which has never known how to draw a search box.
  const alone = ids?.length === 1;
  const wanted = new Set(
    ids
      ? ids.flatMap(id => [
          ...(MODULES[id].controls ?? []),
          ...(MODULES[id].tabControls ?? []).filter(c => alone || c === "filter"),
        ])
      : page.modules.flatMap(id => [
          ...(MODULES[id].controls ?? []),
          ...(MODULES[id].overviewControls ?? []),
        ])
  );
  // Window used to be added here for every org page, on the reasoning that
  // nearly everything reads it. Nearly isn't every: Open backlog, Label mix,
  // Triage state and Needs attention are all "right now" questions with no time
  // axis at all, and Actions load is projected from a fixed sample — five tabs
  // where the control sat there taking clicks and changing nothing.
  // It's a `controls` entry now, declared by the modules that read it, the same
  // as filter and the same as the drilldowns have always done it.
  // The subject picker is the whole point of a drilldown page, so it's always
  // there — including before anything is selected, which is when it's needed.
  if (isDrill(page.id)) wanted.add("subject");

  const bits = [];

  const subjectTools = document.getElementById("subjectToolbar");
  const hasSubjectPicker = wanted.has("subject");
  subjectTools.hidden = !hasSubjectPicker;
  if (hasSubjectPicker) {
    const what = state.page === "contributor" ? "contributors" : "repositories";
    if (!state.combo.open || !subjectTools.querySelector("#comboInput")) {
      subjectTools.innerHTML = `<label class="subject-search" for="comboInput">
        <span>${state.page === "contributor" ? "Contributor" : "Repository"}</span>
        <span class="combo" id="combo">
          <input type="search" id="comboInput" role="combobox" aria-expanded="${state.combo.open}"
            aria-autocomplete="list" aria-controls="comboPop" autocomplete="off"
            placeholder="Search ${what}…" value="${esc(state.combo.open ? state.combo.q : (state.subject ?? ""))}">
          <span class="combo-pop" id="comboPop" role="listbox" aria-label="Matching ${what}" ${state.combo.open ? "" : "hidden"}>${
            state.combo.open ? comboPopHtml() : ""}</span>
        </span></label>`;
    }
    bits.push(`<span class="seg" id="modeSeg">${["contributor", "repo"].map(m =>
      `<button data-mode="${m}" aria-pressed="${state.page === m}">${m === "contributor" ? "Contributor" : "Repo"}</button>`).join("")}</span>`);
  } else subjectTools.innerHTML = "";

  const findInputs = document.getElementById("findInputs");
  findInputs.hidden = page.id !== "find";
  if (page.id === "find") {
    // The results can refresh while a maintainer is typing in the header.
    // Leave that input alone until selection or a route change replaces it.
    if (!findInputs.contains?.(document.activeElement)) findInputs.innerHTML = findInputsHtml();
    bits.push(findFiltersHtml());
  } else findInputs.innerHTML = "";
  if (hasSubjectPicker && !state.subject) {
    const toolbar = document.getElementById("toolbar");
    toolbar.innerHTML = "";
    toolbar.hidden = true;
    return;
  }
  if (page.id === "overview")
    bits.push('<div class="activity-intro"><h2>Organization activity</h2><p>Date range applies to windowed metrics. CI uses its own sample.</p></div>');

  if (wanted.has("filter"))
    bits.push(`<input type="search" id="filter" placeholder="${
      esc(filterPlaceholder(ids))}" value="${esc(state.filter)}">`);

  if (wanted.has("window")) {
    const ws = windowList();
    const cur = activeWindow();
    // The same segmented control on every page. It used to be a dropdown here
    // and a segmented control on the drilldowns, with a *second* range picker
    // beside it driving the charts — two time controls on one toolbar,
    // answering subtly different questions about the same page. One control,
    // one shape, scoping the numbers and the charts together.
    // Labelled for the same reason the x-axis control is: "3m" and "by month"
    // are both short strings of time next to each other, and which one is the
    // range and which one is the bucket size isn't guessable from the buttons.
    bits.push(`<span class="minlabel toolbar-period">Date range
      <span class="seg" id="windowSeg">${ws.map(w =>
        `<button data-window="${w.id}" data-windowkey="${esc(windowKey())}" aria-pressed="${
          w.id === cur}" title="${esc(w.label)}">${esc(w.short ?? w.label)}</button>`).join("")}</span></span>`);
  }

  // Any declared control that CONTROL_HTML knows how to draw. Generic rather
  // than a list of names, because these toggles move between homes — a module
  // can decide its filter belongs in its own header instead, and that decision
  // shouldn't also require deleting a line here. `controlHtml` returns "" for
  // the ones handled above, so they can't render twice.
  for (const name of wanted) {
    const html = controlHtml(name);
    if (html) bits.push(html);
  }

  if (state.page === "dream" && isAdmin(state.role)) {
    bits.push(`<button class="ghost" id="verifyBtn"${state.verify.busy ? " disabled" : ""}
      title="Look up every PR and release on these cards on GitHub and fix any the dashboard has wrong">${
      state.verify.busy ? "Checking GitHub…" : "Verify against GitHub"}</button>`);
    if (state.verify.note) bits.push(`<span class="minlabel" id="verifyNote">${esc(state.verify.note)}</span>`);
    bits.push(`<button class="ghost" id="dailyBtn"${state.daily.busy ? " disabled" : ""}
      title="Run DreamAssemblerXXL's Daily modpack build now, after asking first">${
      state.daily.busy === "checking" ? "Checking builds…" : state.daily.busy === "releasing" ? "Releasing…" : "Release new daily"}</button>`);
    if (state.daily.note) bits.push(`<span class="minlabel" id="dailyNote">${esc(state.daily.note)}${
      state.daily.link ? ` <a href="${safeUrl(state.daily.link)}" target="_blank" rel="noopener">View on GitHub</a>` : ""}</span>`);
    bits.push(`<button class="ghost" id="releaseAllBtn"${state.releaseAll.busy ? " disabled" : ""}
      title="Make a new release on every repo in Needs a release, after checking each tag">${
      state.releaseAll.busy === "checking" ? "Predicting tags…" : state.releaseAll.busy === "releasing" ? "Releasing…" : "Release all"}</button>`);
    if (state.releaseAll.note) bits.push(`<span class="minlabel" id="releaseAllNote">${esc(state.releaseAll.note)}</span>`);
  }

  if (wanted.has("minActivity"))
    bits.push(`<label class="minlabel">min activity <input type="number" id="minActivity" min="0" step="1" value="${state.minActivity}"></label>`);

  const tb = document.getElementById("toolbar");
  tb.innerHTML = bits.join("");
  tb.hidden = !bits.length;

}

/**
 * The line beside a card's title. Usually descriptive text; a module can hand
 * back markup instead when the thing that describes the card *is* a control —
 * By label, whose picker is the only sensible caption for it.
 *
 * Told whether it's captioning the card or the tab, because the two can be
 * showing different things: Pulse's card is one period against the one before
 * it, and its tab is every period at once.
 */
const cardSub = (m, expanded) =>
  m.subHtml ? m.subHtml(expanded) : `<span class="sub">${esc(m.sub ? m.sub(expanded) : "")}</span>`;

/**
 * Controls that belong to one card rather than the page — the Dream filters,
 * and any `tabControls` of a module sharing its tab with others.
 */
const cardControls = (m, grouped = false) =>
  (m.controlsHtml ? m.controlsHtml() : "") +
  (grouped ? (m.tabControls ?? []).map(controlHtml).join("") : "");

/** Renders a module, telling table.js whose sort state to read. */
function bodyOf(m, id, expanded) {
  try { return withOwner(id, () => m.render(expanded)); }
  catch (err) { return `<div class="error">${esc(err.message)}</div>`; }
}

const moduleIcons = {
  gPRs: "analytics", gIssues: "issues", gRepos: "repos", gPeople: "people", gCI: "ci",
  backlog: "issues", actions: "ci", iTriage: "issues", iRepos: "repos",
  iReporters: "people", iPeople: "people", oStale: "analytics",
};
const analyticsPages = new Set(["overview", "analytics", "issues", "people", "repos"]);

function cardHeader(m, id, expanded, controls) {
  const label = `<h2>${esc(m.label)}</h2>`;
  const sub = cardSub(m, expanded);
  const fresh = cardFreshness(m, id);
  if (!analyticsPages.has(m.page)) return `<header>${label}${sub}${fresh}${controls}</header>`;

  const category = moduleIcons[id] ?? m.page;
  const icon = PAGES.find(page => page.id === category)?.icon ?? "";
  return `<header class="analytics-card-header">
    <div class="card-ident" data-icon="${category}">
      <span class="card-icon" aria-hidden="true"><svg viewBox="0 0 16 16" fill="currentColor">${icon}</svg></span>
      <div>${label}${sub}</div>
    </div>
    ${fresh}${controls}
  </header>`;
}

function card(id) {
  const m = MODULES[id];
  const body = bodyOf(m, id, false);
  // `fill` only on the overview: here the card is stretched by its row and the
  // list should take up the slack. In the expanded view the card stands alone,
  // so an unbounded list would just make the page metres long — there the
  // module's own max-height applies.
  //
  // No See all button on a `tab: false` card: there is nowhere for it to go.
  //
  // "See all →" rather than an up-and-right arrow: this opens the card's own
  // tab on the same page, and ↗ is the mark this dashboard uses for links that
  // leave it — "View on GitHub ↗" sits three lines above it on the drilldowns.
  return `<section class="card${freshClass(m, id)}" data-timber-module="${id}" style="--span:${m.span}">
    ${cardHeader(m, id, false, m.page === "overview" ? "" : cardControls(m))}
    <div class="body${m.flush ? " flush" : ""}${m.fill ? " fill" : ""}${
      m.fillList ? " fill-list" : ""}">${body}</div>
    ${m.page === "overview" ? `<footer class="module-footer">${cardControls(m)}</footer>` :
      m.tab === false ? "" : `<footer class="module-footer"><button class="expand" data-open="${id}" aria-label="Expand ${esc(m.label)}">Expand →</button></footer>`}
  </section>`;
}

/**
 * The freshness tint, as a class on the card.
 *
 * Three tiers, and they are a real property of the pipeline rather than a
 * decoration: `instant` is rebuilt on the webhook delivery, `cron` on the
 * ten-minute recompute, `build` is the static file the page loads first.
 *
 * `build` is not only "not yet ported". A card the Worker would have served in
 * one second shows it whenever the overlay could not reach the API, because
 * `overlay()` falls back silently and keeps the built data. That is precisely
 * when a reader most needs telling — a dashboard quietly showing day-old
 * numbers during an outage looks exactly like one that is up to date.
 *
 * Nothing is drawn for a card with no panel behind it.
 */
function freshClass(m, id) {
  const f = freshness(m, id);
  return f ? ` fresh-${f.tier}` : "";
}

/** One card of an opened tab, full width. */
function expandedCard(id, grouped) {
  const m = MODULES[id];
  const body = bodyOf(m, id, true);
  return `<section class="card${freshClass(m, id)}" data-timber-module="${id}" style="--span:12">
    ${cardHeader(m, id, true, cardControls(m, grouped))}
    <div class="body${m.flush ? " flush" : ""}">${body}</div>
  </section>`;
}

/**
 * A page that is in the sidebar and in the router but has no cards yet.
 *
 * It says so on the page rather than being left out of the nav until it works.
 * The sidebar is the map of what this dashboard is going to be, and a reader
 * who can see that Labels is coming stops wondering whether they missed it.
 */
function stubBody(page) {
  if (page.locked) return lockedBody();
  return `<section class="card stub" style="--span:12"><div class="body">
    <h2>Under construction</h2>
    <p>${esc(page.label)} hasn't been built yet — come back later.</p>
  </div></section>`;
}

function lockedBody() {
  return `<section class="card stub locked" style="--span:12"><div class="body">
    <svg class="lock" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4 4a4 4 0 0 1 8 0v2h.25c.966 0 1.75.784 1.75 1.75v5.5A1.75 1.75 0 0 1 12.25 15h-8.5A1.75 1.75 0 0 1 2 13.25v-5.5C2 6.784 2.784 6 3.75 6H4Zm8.25 3.5h-8.5a.25.25 0 0 0-.25.25v5.5c0 .138.112.25.25.25h8.5a.25.25 0 0 0 .25-.25v-5.5a.25.25 0 0 0-.25-.25ZM10.5 6V4a2.5 2.5 0 1 0-5 0v2Z"/></svg>
    <h2>Access denied</h2>
    <p>You aren't authorized to access this resource.</p>
  </div></section>`;
}

/** Overview grid, or the selected tab's cards stacked full-width. */
function pageBody() {
  const page = currentPage();
  if (isAdmin(state.role) && (page.id === "ci" || page.id === "rulesets"))
    return renderAdminDiagnostics(page.id);
  if (!page.modules.length) return stubBody(page);

  if (state.tab === null) {
    const ids = page.modules.filter(id => !emptyReason(id));
    return `<div class="grid">${ids.map(card).join("")}</div>`;
  }

  const ids = liveMembers(page.id, state.tab);
  // Said once, in one card, rather than four times in four. The tab is
  // reachable on purpose — see renderTabs — so this is the page it lands on.
  if (!ids.length)
    return `<section class="card" style="--span:12"><div class="body"><div class="empty">${
      esc(tabEmpty(page.id, state.tab) ?? "Nothing here.")}</div></div></section>`;

  const grouped = ids.length > 1;
  const cards = ids.map(id => expandedCard(id, grouped)).join("");
  return grouped ? `<div class="stack">${cards}</div>` : cards;
}

/* ---- the exclusions modal -----------------------------------------------
   Drawn into the layer at the end of <body>, outside every card: a card clips
   its overflow and is a query container, and neither suits an overlay.

   Every render() rebuilds it, so whatever had focus — a search box, a rule
   field — and each list's scroll position are carried across the rebuild. */

function renderExclPop() {
  const layer = document.getElementById("popLayer");
  const id = state.exclOpen;
  const btn = id ? document.querySelector(`button[data-exclbtn="${CSS.escape(id)}"]`) : null;

  // Open, but its card isn't on screen any more — a tab changed underneath it.
  if (!id || !btn) {
    if (layer.firstElementChild?.matches(".excl-modal")) layer.innerHTML = "";
    document.documentElement.classList.remove("perm-modal-open");
    state.exclOpen = null;
    return;
  }

  const focused = document.activeElement?.closest?.("#popLayer [data-focuskey]");
  const focusKey = focused?.dataset.focuskey;
  const caret = focused && "selectionStart" in focused ? [focused.selectionStart, focused.selectionEnd] : null;
  const scrolls = [...layer.querySelectorAll("[data-excllist]")].map(el => [el.dataset.excllist, el.scrollTop]);
  const bodyTop = layer.querySelector(".excl-body")?.scrollTop ?? 0;

  layer.innerHTML = exclModalHtml(id, MODULES[id]?.label ?? "This card");
  document.documentElement.classList.add("perm-modal-open");

  for (const [key, top] of scrolls) {
    const el = layer.querySelector(`[data-excllist="${CSS.escape(key)}"]`);
    if (el) el.scrollTop = top;
  }
  const body = layer.querySelector(".excl-body");
  if (body) body.scrollTop = bodyTop;
  if (focusKey) {
    const el = layer.querySelector(`[data-focuskey="${CSS.escape(focusKey)}"]`);
    el?.focus();
    if (el && caret) try { el.setSelectionRange(...caret); } catch { /* not a text field */ }
  }
}

function viewerSubject() {
  const login = state.viewer?.toLowerCase();
  if (!login) return null;
  return state.drill?.index?.contributors?.find(row => row.id.toLowerCase() === login)?.id ?? null;
}

function personalizedPicks(person, viewer) {
  const index = subjectList();
  if (person) return (viewer ?
    [{ id: viewer, self: true, personal: true }, ...index.filter(row => row.id !== viewer)] : index).slice(0, 24);

  const entry = viewer ? subjectEntry("contributors", viewer)?.s : null;
  const contributions = new Map();
  for (const { repo, count } of [...(entry?.topRepos?.all ?? []), ...(entry?.reviewRepos?.all ?? [])])
    contributions.set(repo, (contributions.get(repo) ?? 0) + count);
  const personal = index.filter(row => contributions.has(row.id))
    .map(row => ({ ...row, personal: true, count: contributions.get(row.id) }))
    .sort((a, b) => b.count - a.count);
  return [...personal, ...index.filter(row => !contributions.has(row.id))].slice(0, 24);
}

let requestedViewer;
let requestedViewerVersion;
function loadViewerPicks() {
  const viewer = viewerSubject();
  if (!viewer || subjectEntry("contributors", viewer) ||
      (viewer === requestedViewer && state.version === requestedViewerVersion)) return;
  requestedViewer = viewer;
  requestedViewerVersion = state.version;
  fetchSubject("contributors", viewer).then(entry => {
    state.subjects.contributors[viewer] ??= entry;
    if (state.page === "repo" && !state.subject) render();
  }).catch(() => {
    // The organization activity index remains available without personal history.
  });
}

/** Nothing selected yet — offer the busiest subjects as a starting point. */
function pickerHtml() {
  const person = state.page === "contributor";
  const viewer = viewerSubject();
  const picks = personalizedPicks(person, viewer);
  // Only a 404, or a name the index has never heard of. It used to be
  // `state.subject && !subject()`, which was the same thing when the whole file
  // was in hand and there was nothing between asking and having; now a subject
  // in flight also has no payload, and telling somebody their colleague does
  // not exist while fetching them would be the worst reading of that.
  const missing =
    !!state.subject &&
    !subject() &&
    state.subjectState[`${drillKey()}/${state.subject}`] === "missing";
  return `<div class="picker">
    ${missing ? `<div class="error" style="padding:0 0 22px">Nothing named “${esc(state.subject)}” in the ingested data. It may be a bot, or a repo with no pull requests.</div>` : ""}
    <h2>Quick Select</h2>
    <div class="chips">${picks.map(o =>
      `<button type="button" class="${o.personal ? "personal-pick" : ""}" data-pick="${esc(o.id)}"${o.count ? ` title="${fmt(o.count)} PRs opened or reviewed by you"` : ""}">
        ${person ? avatar(o.id, 18) : ""}<span>${esc(o.id)}</span>${o.self ? '<small class="you-badge">You</small>' : ""}</button>`).join("")}</div>
  </div>`;
}

function renderDrill(view) {
  // Kicked off lazily on first visit; ensureDrilldown re-renders as it goes.
  if (state.drillState === "idle") return void ensureDrilldown();

  if (state.drillState === "loading") {
    view.innerHTML = `<div class="loading">Loading drilldown data…</div>`;
    return;
  }
  if (state.drillState === "error") {
    view.innerHTML = `<div class="error">Drilldown data unavailable — ${esc(state.drillError)}.<br><br>
      It's built from the local PR store: run <code>npm run ingest</code> then <code>npm run build</code> to generate <code>data/drilldown.json</code>.</div>`;
    return;
  }
  if (!state.subject) {
    if (state.page === "repo") loadViewerPicks();
    view.innerHTML = pickerHtml();
    return;
  }

  // The head is in hand; this subject may not be. Asked for here rather than
  // in `render`, because this is the only view that needs one and the ask has
  // to happen after the head has landed — a subject fetch is keyed on the
  // index's own ids.
  ensureSubjects();

  const st = state.subjectState[`${drillKey()}/${state.subject}`];
  if (!subject()) {
    // `missing` falls through to the picker, which says "nothing named that" —
    // a stale bookmark or a typed URL, not an outage.
    if (st === "loading") {
      view.innerHTML = `<div class="loading">Loading ${esc(state.subject)}…</div>`;
      return;
    }
    if (st === "error") {
      view.innerHTML = `<div class="error">Couldn't load ${esc(state.subject)} — ${esc(state.drillError)}.<br><br>
        The rest of the dashboard is unaffected. <button data-retry-subject="1" class="ghost">Try again</button></div>`;
      return;
    }
    view.innerHTML = pickerHtml();
    return;
  }

  const s = subject();
  // Built from what the subject actually has rather than a fixed sentence: with
  // issue reporters and triagers among the subjects, "0 PRs authored" was the
  // first thing the page said about a good number of people.
  const iss = issuesOf(s)?.totals;
  const what = state.page === "contributor";
  const bits = [];
  if (s.totalPRs) bits.push(`${fmt(s.totalPRs)} PRs${what ? " authored" : ""}`);
  if (iss?.filed) bits.push(`${fmt(iss.filed)} issues${what ? " filed" : ""}`);
  if (what && iss?.closed) bits.push(`${fmt(iss.closed)} closed`);
  if (what && iss?.responses) bits.push(`${fmt(iss.responses)} first replies`);
  if (!bits.length) bits.push("nothing in the store");
  bits.push(`first ${s.first ? esc(s.first.slice(0, 10)) : "—"}`);
  bits.push(`last active ${age(daysSince(s.last))}`);

  // A repo has no face of its own, so it borrows the org's — one mark that
  // says "GTNewHorizons" once, at the top, instead of on every row below.
  // Squared off, the way GitHub renders org avatars against round user ones.
  const face = what
    ? avatar(state.subject, 44)
    : avatar(state.data.org, 44, "sq");

  // Org teams, riding beside the GitHub link. Only people have them — a repo
  // isn't a member of anything — and most people have none, in which case the
  // strip collapses and the button keeps the right edge to itself.
  const teams = what ? teamsOf(state.subject) : [];
  const badges = teams.length
    ? `<div class="teams">${teams.map(t =>
        `<span class="teambadge" data-tip="${esc(t.name)}"><img src="${t.img}" alt="${esc(t.name)}" loading="lazy" decoding="async"></span>`
      ).join("")}</div>`
    : "";

  const head = `<div class="subject">
    ${face}
    <div class="idcard">
      <h2>${esc(state.subject)}</h2>
      <span class="dates">${bits.join(" · ")}</span>
    </div>
    ${badges}
    ${!what && isAdmin(state.role) ? `<button class="ghost" data-labelsfor="${esc(state.subject)}">Labels →</button>` : ""}
    <a class="ghost" href="${subjectUrl(state.subject)}" target="_blank" rel="noopener">View on GitHub ↗</a>
  </div>`;

  view.innerHTML = head + pageBody();
}

/* ==========================================================================
   The freshness line
   --------------------------------------------------------------------------
   It used to read "7 panels live", counted from `state.data.panels`, and that
   number was unreconcilable against the page under it. Panels are not cards:
   `analytics` is one panel behind eleven cards and `contributors` one behind
   five, so a page tinted entirely blue reported as a single unit while the
   Dream Panel's five cards reported as five. Nobody could add the tints up to
   seven because the two were never counting the same thing.

   Counted per card, over the cards this render actually drew, so the line and
   the tints on screen are the same tally read two ways. It follows you across
   pages and tabs for that reason — a fixed dashboard-wide total would be back
   to a number with nothing on screen to check it against.
   ========================================================================== */

/** The cards `pageBody` draws, which is what the dots count. */
function visibleIds() {
  const page = currentPage();
  // A drilldown with no subject picked draws a picker, not cards.
  if (isDrill(page.id) && (state.drillState !== "ready" || !subject())) return [];
  return state.tab === null
    ? page.modules.filter(id => !emptyReason(id))
    : liveMembers(page.id, state.tab);
}

/**
 * `cron` reads as "live" and `build` as "built": the tier names are the
 * pipeline's words for how a panel is rebuilt, and "5 cron" is not a sentence
 * about freshness to anyone who hasn't read the Worker.
 */
const TIERS = [
  // `direct` is not `instant` renamed. Instant means a panel was rebuilt the
  // moment the delivery landed; direct is never rebuilt at all, because there
  // is nothing cached to rebuild — the query reads the same rows the delivery
  // wrote. Same currency, different mechanism, and only the tooltip can say
  // which. They share a colour because the colour answers the reader's
  // question, which is whether what they are looking at is current.
  ["direct", "direct", "Read from the database on every request — nothing cached in between"],
  ["instant", "instant", "Rebuilt the moment GitHub delivers the webhook"],
  ["cron", "live", "Recomputed by the Worker every 10 minutes"],
  ["hourly", "hourly", "Recomputed by the Worker at most once an hour"],
  ["build", "built", "From the last Actions build — no live source yet"],
  ["manual", "every 6 h", "Read from GitHub every 6 hours, or when an admin presses Refresh"],
  ["down", "down", "Should be live; the API did not answer, so these are build-old"],
];

/**
 * How many of these cards sit in each tier.
 *
 * Per card, not per panel: eleven Analytics cards reading one `analytics`
 * panel are eleven blue cards, and eleven is the number the reader can check.
 * Cards with no panel behind them — the ones that draw no tint — are counted
 * nowhere, so the tally and the rings on screen always agree.
 */
function tierCounts(ids) {
  const counts = {};
  for (const id of ids) {
    const f = freshness(MODULES[id], id);
    if (f) counts[f.tier] = (counts[f.tier] ?? 0) + 1;
  }
  return counts;
}

/** The oldest refresh time among these cards, per tier. */
function tierRefreshed(ids) {
  const oldest = {};
  for (const id of ids) {
    const f = freshness(MODULES[id], id);
    if (!f?.refreshedAt) continue;
    if (!oldest[f.tier] || f.refreshedAt < oldest[f.tier]) oldest[f.tier] = f.refreshedAt;
  }
  return oldest;
}

const minsAgo = (iso) => {
  const mins = Math.round((Date.now() - new Date(iso)) / 60000);
  return mins < 1 ? "just now" : mins < 90 ? `${mins} min ago` : `${Math.round(mins / 60)} hr ago`;
};

const clockTime = (iso) =>
  new Date(iso).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" });

function cardFreshness(m, id) {
  const f = freshness(m, id);
  const tier = f && TIERS.find(([key]) => key === f.tier);
  if (!tier) return "";
  const [key, label, description] = tier;
  const when = f.refreshedAt ?? f.computedAt;
  const title = when ? `${description}. Last refresh ${clockTime(when)}.` : description;
  return `<span class="tier card-freshness tier-${key}" tabindex="0"
    title="${esc(title)}" aria-label="${esc(title)}"><i></i>${esc(label)}</span>`;
}

function renderMeta() {
  const el = document.getElementById("meta");
  if (!el || !state.data) return;

  const mins = Math.round((Date.now() - new Date(state.data.generatedAt)) / 60000);
  const ageText = minsAgo(state.data.generatedAt);

  const ids = visibleIds();
  const { counts, refreshed } = state.page === "logs"
    ? logsTally()
    : { counts: tierCounts(ids), refreshed: tierRefreshed(ids) };

  const dots = TIERS.filter(([tier]) => counts[tier]).map(([tier, label, title]) => {
    const at = refreshed[tier];
    const tip = at ? `${title}. Last refreshed ${clockTime(at)}` : title;
    const when = at ? ` (${minsAgo(at)})` : "";
    return `<span class="tier tier-${tier}" tabindex="0" title="${esc(tip)}" aria-label="${esc(counts[tier] + " " + label + ". " + tip)}"><i></i>${counts[tier]} ${label}${when}</span>`;
  });

  el.innerHTML = [`<span class="freshness-caption" title="${esc("Snapshot built " + clockTime(state.data.generatedAt))}">Data freshness</span>`,
    ...dots.length ? dots : [`built ${ageText}`]].join(" · ");
  // Older than a couple of cron cycles usually means a workflow run failed
  // rather than just ran late.
  el.classList.toggle("stale", mins > 90);
}

let shown = null;

function render() {
  renderSidebar();
  renderTabs();
  renderToolbar();
  document.getElementById("backSlot").innerHTML = backButtonHtml();
  const helpful = document.getElementById("overviewLinks");
  helpful.hidden = state.page !== "overview";
  if (!helpful.hidden && !helpful.innerHTML) helpful.innerHTML = overviewLead();
  renderMeta();

  const view = document.getElementById("view");
  if (!state.data) return;

  const where = `${state.page}|${state.tab}|${state.subject}`;
  const paint = () => {
    if (isDrill(state.page)) renderDrill(view);
    else if (state.page === "logs") view.innerHTML = logsBody();
    else if (state.page === "permissions" || state.page === "teams") view.innerHTML = permissionsBody(state.page);
    else if (state.page === "properties") view.innerHTML = propertiesBody();
    else if (state.page === "releases") view.innerHTML = releasesBody();
    else if (state.page === "webhook") view.innerHTML = webhookBody();
    else view.innerHTML = pageBody();
  };
  if (where === shown) keepScroll(view, paint);
  else paint();
  shown = where;
  bindChartInspection(view);
  syncLogs(state.page === "logs", renderMeta);
  syncPermissions(state.page === "permissions" || state.page === "teams");
  syncTeams(state.page === "teams");
  syncProperties(state.page === "properties");
  syncReleases(state.page === "releases");
  syncWebhook(state.page === "webhook");

  // After the view, never before: the modal closes itself if its card's
  // button didn't make it into the new view.
  renderExclPop();
}

/* ==========================================================================
   Drilldown data — two fetches on two different clocks

   The head (the picker indexes, the column orders, the coverage counts) is one
   fetch per session. A subject is one fetch per subject you navigate to, and
   there are 7,047 of them, so materialising all of them is not something the
   Worker can do in one pass — see the header of
   `worker/src/panels/drilldown.js`.

   This used to be a single fetch of `data/drilldown.json`, 23 MB, read to get
   whichever one subject you had asked for. That file is still the floor the way
   every other panel keeps `dashboard.json` as one, but it cannot be kept the
   same way: fetching it eagerly to have a fallback ready would keep the entire
   cost the change exists to remove. So the fallback is *lazy* — the file is
   fetched only once the API has actually failed, and never at all on the normal
   path. That is a real behaviour change rather than a port, and it is why an
   API outage on these two pages reads red rather than amber: the drilldown is
   in LIVE_PANELS now, so build-old data here is a fault and not a design.
   ========================================================================== */

/**
 * The build file, fetched at most once and only after an API failure.
 *
 * Held as a promise rather than a result so that two subjects failing at once
 * cost one download rather than two.
 */
let buildFile = null;

function fetchBuildFile() {
  if (buildFile) return buildFile;
  // The build names the file in dashboard.json rather than the page
  // hardcoding it, so renaming it later can't leave the two out of sync.
  const file = state.data?.panels?.drilldown?.file ?? "drilldown.json";
  // Absolute from the app root, not relative: pushState has moved the
  // document URL to wherever you navigated, and "data/…" resolved against
  // /contributor/Dream-Master is not a file anybody has.
  buildFile = fetch(href(`data/${file}`), { cache: "no-store" })
    .then((res) => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    })
    .catch((err) => {
      // Cleared so a later attempt can retry rather than being handed this
      // rejection forever, and rethrown so the caller this time still fails.
      buildFile = null;
      throw err;
    });
  return buildFile;
}

/**
 * One subject out of the build file, as a cache entry.
 *
 * `version` is the version the *page* is on rather than one the file carries,
 * because the file has none — see `subjectStale` for why that number is the
 * useful one anyway. `from` is what turns the card red.
 */
const fromFile = (file, kind, id) => ({
  s: file[kind]?.[id],
  labelNames: file.labelNames,
  version: state.version,
  from: "build",
});

/**
 * The index landed. Called on the first fetch and on every poll after it.
 *
 * Coming back from the fallback is the case worth the function. A session that
 * started with the Worker down is serving 7,047 subjects out of the file, and
 * when the head recovers those payloads would otherwise sit there indefinitely
 * — red, correctly, but never asking again, because `subjectStale` has no
 * version to compare when the page never reached `/api/version` either.
 * Dropping them is what makes the recovery reach the subjects and not just the
 * picker.
 *
 * Only the file's own entries go, and that guard is a cost saving rather than a
 * correctness rule — dropping an API-sourced payload too would refetch an
 * answer that has not changed, on up to five subjects at once, and no output
 * would differ. Said plainly here rather than left looking load-bearing. It has
 * a case in the suite all the same, because the only way to get an API-sourced
 * entry in a fallback session is a subject the file does not carry, and nothing
 * else would have exercised that.
 */
function indexArrived(data) {
  state.drill = data;
  if (state.drillSource === "build") {
    for (const kind of ["contributors", "repos"]) {
      for (const [id, e] of Object.entries(state.subjects[kind])) {
        if (e.from !== "build") continue;
        delete state.subjects[kind][id];
        delete state.subjectState[`${kind}/${id}`];
      }
    }
  }
  state.drillSource = "api";
}

/**
 * The head, from the API, falling back to the build file.
 *
 * Registered with `lazyPanel` rather than fetched directly, so the poll
 * re-points `state.drill` at a fresh index on every version bump and the card
 * tint comes from the Worker's own `x-refresh` header like every other panel's.
 */
async function ensureDrilldown() {
  if (state.drillState !== "idle") return;
  state.drillState = "loading";
  render();

  if (await lazyPanel("drilldown", indexArrived)) {
    state.drillState = "ready";
    return void render();
  }

  try {
    const file = await fetchBuildFile();
    state.drill = file;
    state.drillSource = "build";
    state.drillState = "ready";
    // Every subject the file carries, at once. There is no per-subject fetch to
    // make against a file, and holding these costs nothing beyond the parse
    // that already happened — they are the same objects, not copies.
    for (const kind of ["contributors", "repos"]) {
      const have = file[kind] ?? {};
      const into = state.subjects[kind];
      for (const id of Object.keys(have)) into[id] ??= fromFile(file, kind, id);
    }
  } catch (err) {
    state.drillState = "error";
    // A build-time failure explains the problem far better than "HTTP 404"
    // does, so prefer it when the panel recorded one.
    state.drillError = state.data?.panels?.drilldown?.error ?? err.message;
  }
  render();
}

/**
 * One subject, from the API, falling back to the build file.
 *
 * Called for the selected subject and for each head-to-head opponent, so it
 * takes its kind and id rather than reading them off state — an opponent is a
 * subject on the same page that is not `state.subject`.
 *
 * A 404 is recorded as `missing` rather than as a failure. The picker only
 * offers subjects the index carries, so a request for one that is not there is
 * a stale bookmark or a typed URL, and telling somebody the API is down when
 * the answer is "no such person" sends them looking in the wrong place.
 */
async function ensureSubject(kind, id) {
  const key = `${kind}/${id}`;
  if (state.subjectState[key] === "loading") return;

  // A stale entry is refetched without being torn down, so the page keeps
  // rendering the copy it has while the fresher one is on its way. Blanking it
  // would mean a drilldown left open flickering back to a spinner every time
  // the recompute ticks.
  const had = subjectEntry(kind, id);
  state.subjectState[key] = "loading";
  if (!had) render();

  try {
    const res = await fetchSubject(kind, id);
    state.subjects[kind][id] = res;
    state.subjectState[key] = "ready";
  } catch (err) {
    if (err.missing) {
      state.subjectState[key] = "missing";
    } else if (had) {
      // The refresh of something already on screen failed. Keep what is there,
      // mark it ready again so nothing retries in a loop, and let the panel's
      // own `down` flag turn the cards red — which `lazyPanel` has already set,
      // because the same Worker is not answering either request.
      state.subjectState[key] = "ready";
    } else {
      state.subjectState[key] = "error";
      state.drillError = err.message;
    }
  }
  render();
}

/**
 * Ask the Worker for one subject, then the build file if it will not answer.
 *
 * The id is percent-encoded, because some repo names are fine and some logins
 * are not, and the route decodes with `decodeURIComponent`.
 */
async function fetchSubject(kind, id) {
  const route = kind === "repos" ? "repo" : "contributor";
  try {
    const res = await fetch(`${API}/api/${route}/${encodeURIComponent(id)}`, {
      cache: "no-store",
      signal: AbortSignal.timeout ? AbortSignal.timeout(15_000) : undefined,
    });
    if (res.status === 404) {
      const gone = new Error("no such subject");
      gone.missing = true;
      throw gone;
    }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);

    const { labelNames, ...s } = await res.json();
    const stamped = res.headers.get("x-version");
    return {
      s,
      // Its own table, never the index's. See `labelTable`.
      labelNames: labelNames ?? [],
      // The Worker's version, so this expires exactly when its cached row does.
      // Falling back to the version the page last polled keeps a payload from a
      // Worker that stopped sending the header from being refetched forever.
      version: stamped == null ? state.version : Number(stamped),
      from: "api",
      refresh: res.headers.get("x-refresh") ?? "cron",
    };
  } catch (err) {
    if (err.missing) throw err;
    const file = await fetchBuildFile();
    if (!file[kind]?.[id]) {
      const gone = new Error("no such subject");
      gone.missing = true;
      throw gone;
    }
    return fromFile(file, kind, id);
  }
}

/**
 * Fetch whatever the current view needs and does not have.
 *
 * One place rather than a call beside each reader, because the opponents are
 * as much a part of what this render needs as the subject is, and a card that
 * fetched its own would fetch it again on every keystroke in the filter box.
 */
function ensureSubjects() {
  const kind = drillKey();
  for (const id of [state.subject, ...vsList()]) {
    if (!id) continue;
    const key = `${kind}/${id}`;
    const st = state.subjectState[key];
    if (st === "missing" || st === "loading" || st === "error") continue;
    if (!subjectEntry(kind, id) || subjectStale(kind, id)) ensureSubject(kind, id);
  }
}

export {
  closeCombo,
  comboOptions,
  ensureSubjects,
  // Exported for `test/drilldown-live.test.js`, which asserts on the words: the
  // "nothing named that" line used to appear for any subject without a payload,
  // and a subject in flight is now exactly that.
  pickerHtml,
  render,
  renderMeta,
  tierCounts,
  tierRefreshed,
  updateComboPop,
  visibleIds,
};
