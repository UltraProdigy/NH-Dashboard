import { DRILL, blankFind, state } from "./state.js";
import { searchNow, searchSoon } from "./find-data.js";
import { closeFindPop, findOptions, updateFindPop } from "./modules/find.js";
import { SEG_KEY } from "./module-helpers.js";
import {
  addLabelColumn,
  addRule,
  clearExclusions,
  removeLabelColumn,
  removeRule,
  resetLabelCard,
  setLabelColumn,
  setRuleDraft,
  toggleExclusion,
  updateExclList,
} from "./dream.js";
import {
  closeCombo,
  comboOptions,
  render,
  updateComboPop,
} from "./render.js";
import { drillFromHere, drillTo, go, goBack, goPage, readRoute, restoreViewport, syncUrl } from "./router.js";
import { defaultSortOf } from "./table.js";
import { setChartGrouping } from "./charts.js";
import { routeOf } from "./paths.js";
import { pageBySlug } from "./pages.js";
import { tabTwin } from "./modules/index.js";
import { API, checkNow } from "./live.js";
import { openDaily } from "./daily.js";
import { openReleaseAll } from "./release-all.js";
import {
  addOpponent,
  clearOpponents,
  closeVs,
  removeOpponent,
  updateVsPop,
  vsOptions,
} from "./versus-data.js";

/* ==========================================================================
   Events
   ========================================================================== */

/**
 * The card-level segmented toggles, which have two homes.
 *
 * A `tabControls` entry sits in the page toolbar when its module has a tab to
 * itself and in the card's own header when it's one of several stacked into a
 * group, so the click can arrive at either listener. One handler for both, and
 * one that reads the state key off the button rather than being told which
 * toggle it is — otherwise every new toggle costs an identical `if` in two
 * places. Returns whether it handled the click.
 */
function segClick(e) {
  const b = e.target.closest("button[data-seg]");
  const key = b && SEG_KEY[b.dataset.seg];
  if (!key) return false;
  state[key] = b.dataset.val;
  return true;
}

/**
 * The period control, which likewise has two homes.
 *
 * One control, several homes for its *value*: the drilldowns keep their own
 * period so looking at a person doesn't reset what Analytics was showing, and
 * New Faces keeps its own so it can default to a shorter span than its page.
 * The button carries the slot it writes rather than the handler working it out,
 * because New Faces' control sits in its card header and arrives at a different
 * listener from the toolbar's.
 */
function windowClick(e) {
  const b = e.target.closest("button[data-window]");
  if (!b) return false;
  state[b.dataset.windowkey] = b.dataset.window;
  return true;
}

/* ---- the sidebar as a drawer -------------------------------------------
   Below 760px the sidebar is fixed over the page instead of beside it. The
   open/shut state is a class on <body> and nothing else — the CSS decides
   whether that class means anything, so there's no width to test in here and
   nothing to keep in step with the breakpoint. */

const scrim = document.getElementById("scrim");
const navToggle = document.getElementById("navToggle");

function setNav(open) {
  document.body.classList.toggle("nav-open", open);
  scrim.hidden = !open;
  navToggle.setAttribute("aria-expanded", String(open));
  navToggle.setAttribute("aria-label", open ? "Close menu" : "Open menu");
}

navToggle.addEventListener("click", () =>
  setNav(!document.body.classList.contains("nav-open")));
scrim.addEventListener("click", () => setNav(false));
addEventListener("keydown", e => {
  if (e.key === "Escape" && document.body.classList.contains("nav-open")) setNav(false);
});

document.getElementById("pages").addEventListener("click", e => {
  const b = e.target.closest("button[data-page]");
  if (!b) return;
  // Picking a page is the whole reason the drawer was opened, so it closes
  // itself rather than sitting over the page you just asked for.
  setNav(false);
  goPage(b.dataset.page);
});

document.getElementById("tabs").addEventListener("click", e => {
  const b = e.target.closest("button[data-module]");
  if (b) go(state.page, b.dataset.module || null);
});

document.getElementById("view").addEventListener("click", e => {
  const group = e.target.closest("button[data-chart-gran][data-gran]");
  if (group) {
    const { chartGran, gran } = group.dataset;
    if (!setChartGrouping(chartGran, gran)) return;
    render();
    document.querySelector(`button[data-chart-gran="${CSS.escape(chartGran)}"][data-gran="${CSS.escape(gran)}"]`)?.focus({ preventScroll: true });
    return;
  }

  /* ---- card filters ----
     Stopped here rather than left to bubble: the document-level
     close-on-outside-click handler would otherwise see this same click *after*
     render() has torn the button out of the DOM, and decide it landed outside
     the modal it just opened. */
  const lf = e.target.closest("button[data-labelsfor]");
  if (lf) {
    state.labelRepo = lf.dataset.labelsfor;
    return go("labels", "lbRepo");
  }

  const eb = e.target.closest("button[data-exclbtn]");
  if (eb) {
    e.stopPropagation();
    state.exclOpen = eb.dataset.exclbtn;
    return render();
  }

  /* ---- By label's columns ----
     Add, remove and reset all sit in that card's header, so their clicks
     arrive here rather than with the popup's. */
  if (e.target.closest("button[data-labeladd]")) { addLabelColumn(); return render(); }
  const ldel = e.target.closest("button[data-labeldel]");
  if (ldel) { removeLabelColumn(Number(ldel.dataset.labeldel)); return render(); }
  if (e.target.closest("button[data-labelreset]")) { resetLabelCard(); return render(); }

  /* ---- Label mix repo chips ----
     Toggles rather than a single choice: the empty chip is "all repos", and
     ticking several sums them. Changing the selection clears the sort, since
     the columns themselves change between one repo and several. */
  const lr = e.target.closest("button[data-labelrepo]");
  if (lr) {
    const name = lr.dataset.labelrepo;
    const cur = state.issueLabelRepos;
    if (!name) state.issueLabelRepos = [];
    else if (cur.includes(name)) state.issueLabelRepos = cur.filter((r) => r !== name);
    else state.issueLabelRepos = [...cur, name];
    state.sort = {};
    return render();
  }

  /* ---- head to head ----
     Its picker lives inside the card rather than the toolbar, so its events
     arrive here alongside the drilldown links. */
  const add = e.target.closest(".combo-opt[data-vsadd]");
  if (add) {
    addOpponent(add.dataset.vsadd);
    closeVs();
    return render();
  }
  const del = e.target.closest("button[data-vsdel]");
  if (del) { removeOpponent(del.dataset.vsdel); return render(); }
  const clear = e.target.closest("button[data-vsclear]");
  if (clear) { clearOpponents(); return render(); }

  const pageLink = e.target.closest("a[data-pagelink]");
  if (pageLink && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.button === 0) {
    const [seg, tab] = (routeOf(pageLink.getAttribute("href")) ?? "").split("/");
    const page = pageBySlug(seg);
    if (page) {
      e.preventDefault();
      return go(page.id, tab ?? null);
    }
  }

  // Contributor names are real anchors to /contributor/<login>, so the browser
  // handles middle-click and cmd-click natively. Plain clicks are intercepted
  // only so they route through go(), which clears the sort and filter the way
  // every other navigation does — letting the browser follow the link would
  // reload the whole app to carry a stale filter onto the new subject.
  const link = e.target.closest("a[data-drilllink]");
  if (link && !e.metaKey && !e.ctrlKey && !e.shiftKey && e.button === 0) {
    const route = routeOf(link.getAttribute("href"));
    if (route) {
      e.preventDefault();
      const [seg, subj] = route.split("/");
      const page = pageBySlug(seg);
      if (page) return drillFromHere(page.id, decodeURIComponent(subj));
    }
  }

  // A subject whose fetch failed. Clearing the state is what makes the next
  // render treat it as never asked for, so the retry goes through the same path
  // the first attempt did rather than a second copy of it.
  const retry = e.target.closest("button[data-retry-subject]");
  if (retry) {
    delete state.subjectState[`${DRILL[state.page]}/${state.subject}`];
    return render();
  }

  const pick = e.target.closest("[data-pick]");
  if (pick) return drillTo(state.page, pick.dataset.pick);

  const open = e.target.closest("button[data-open]");
  if (open) return go(state.page, open.dataset.open);

  // A grouped tab renders its members' tabControls in their own card headers
  // rather than the toolbar, and New Faces keeps its period there in both
  // views, so those clicks arrive here instead of there.
  if (segClick(e) || windowClick(e)) return render();

  const th = e.target.closest("th[data-sort]");
  if (th) {
    const id = th.closest("[data-sortowner]")?.dataset.sortowner;
    if (!id) return;
    const key = th.dataset.sort;
    // Falls through to the card's default so the first click on the column it
    // already opens on reverses that column, rather than re-applying it.
    const cur = state.sort[id] ?? defaultSortOf(id);
    state.sort[id] = { key, dir: cur?.key === key ? -cur.dir : -1 };
    render();
  }
});

function selectFindOption(key, value) {
  state.find[key] = value;
  closeFindPop();
  const box = document.getElementById(`find-${key}`);
  if (box) box.value = value;
  updateFindPop();
  syncUrl();
  searchNow();
  render();
}

const findInputs = document.getElementById("findInputs");
findInputs.addEventListener("mousedown", e => {
  if (e.target.closest("[data-findpick]")) e.preventDefault();
});
findInputs.addEventListener("click", e => {
  const option = e.target.closest("[data-findpick]");
  if (option && state.findPop.key) return selectFindOption(state.findPop.key, option.dataset.findpick);
  const field = e.target.closest("input[data-findbox]:not([data-findbox=q])");
  if (field && state.findPop.key !== field.dataset.findbox) openFindPicker(field);
});

function openFindPicker(field) {
  const previous = state.findPop.key;
  if (previous && previous !== field.dataset.findbox) {
    const box = document.getElementById(`find-${previous}`);
    if (box) box.value = state.find[previous];
  }
  state.findPop.key = field.dataset.findbox;
  state.findPop.q = "";
  state.findPop.active = 0;
  field.value = "";
  updateFindPop();
}

document.getElementById("findInputs").addEventListener("input", e => {
  const key = e.target.closest("input[data-findbox]")?.dataset.findbox;
  if (key) {
    // The three filter boxes are comboboxes: typing narrows the list and picks
    // nothing, so the filter itself does not change and no search is run until
    // an option is chosen. The query box has no list behind it, so typing in it
    // *is* the search.
    if (state.findPop.key === key) {
      state.findPop.q = e.target.value;
      state.findPop.active = 0;
      return updateFindPop();
    }
    state.find[key] = e.target.value.trim();
    syncUrl();
    return searchSoon();
  }
});

findInputs.addEventListener("focusin", e => {
  const field = e.target.closest("input[data-findbox]:not([data-findbox=q])");
  if (field) openFindPicker(field);
});

findInputs.addEventListener("focusout", e => {
  const key = e.target.dataset.findbox;
  if (key && key === state.findPop.key) {
    closeFindPop();
    e.target.value = state.find[key];
    updateFindPop();
  }
});

document.getElementById("findInputs").addEventListener("keydown", e => {
  const fk = e.target.closest("input[data-findbox]")?.dataset.findbox;
  if (fk && fk !== "q") {
    if (e.key === "Escape" || e.key === "Tab") {
      if (e.key === "Escape") e.preventDefault();
      closeFindPop();
      e.target.value = state.find[fk];
      return updateFindPop();
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const n = findOptions(fk).length;
      if (!n) return;
      state.findPop.active =
        (state.findPop.active + (e.key === "ArrowDown" ? 1 : -1) + n) % n;
      return updateFindPop();
    }
    if (e.key === "Enter") {
      e.preventDefault();
      const pick = state.findPop.key === fk ? findOptions(fk)[state.findPop.active] : null;
      if (pick) selectFindOption(fk, pick.id);
    }
    return;
  }
});

/* Typing in the head-to-head picker repaints only its popup, for the same
   reason the toolbar's combobox does: render() would redraw every chart on the
   page and drop the caret on each keystroke. */
/* Typing in the search form updates the state, the address bar and the pending
   request — and deliberately does not render. render() replaces the view and
   would take the caret out of the box being typed into; the results repaint
   themselves through `paint()` when the fetch lands, which touches only the
   table. */
document.getElementById("view").addEventListener("input", e => {
  if (e.target.id !== "vsInput") return;
  state.vs.q = e.target.value;
  state.vs.open = true;
  state.vs.active = 0;
  updateVsPop();
});

document.getElementById("view").addEventListener("focusin", e => {
  if (e.target.id !== "vsInput") return;
  state.vs.open = true;
  state.vs.q = "";
  e.target.value = "";
  updateVsPop();
});

document.getElementById("view").addEventListener("keydown", e => {
  if (e.target.id !== "vsInput") return;

  if (e.key === "Escape") {
    closeVs();
    updateVsPop();
    e.target.value = "";
    return;
  }

  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (!state.vs.open) {
      state.vs.open = true;
      state.vs.active = 0;
      return updateVsPop();
    }
    const n = vsOptions().length;
    if (!n) return;
    state.vs.active =
      (state.vs.active + (e.key === "ArrowDown" ? 1 : -1) + n) % n;
    return updateVsPop();
  }

  if (e.key === "Enter") {
    e.preventDefault();
    const pick = state.vs.open ? vsOptions()[state.vs.active] : null;
    if (!pick) return;
    addOpponent(pick.id);
    closeVs();
    render();
  }
});

/* The By-label pickers live in that card's own headers rather than the
   toolbar, so their events arrive here. */
document.getElementById("view").addEventListener("change", e => {
  const col = e.target.closest("select[data-labelcol]");
  if (col) {
    setLabelColumn(Number(col.dataset.labelcol), col.value);
    return render();
  }
  if (e.target.id === "issueLabelPick") {
    state.issueLabel = e.target.value;
    return render();
  }
  if (e.target.id === "labelRepoPick") {
    state.labelRepo = e.target.value;
    return render();
  }
  if (e.target.matches("input[data-labeldrift]")) {
    state.labelDriftOnly = e.target.checked;
    return render();
  }
});

const subjectToolbar = document.getElementById("subjectToolbar");
subjectToolbar.addEventListener("input", e => {
  if (e.target.id !== "comboInput") return;
  state.combo.q = e.target.value;
  state.combo.open = true;
  state.combo.active = 0;
  updateComboPop();
});
subjectToolbar.addEventListener("mousedown", e => {
  if (e.target.closest(".combo-opt[data-pick]")) e.preventDefault();
});
subjectToolbar.addEventListener("click", e => {
  const option = e.target.closest(".combo-opt[data-pick]");
  if (option) return drillTo(state.page, option.dataset.pick);
  if (e.target.id === "comboInput" && !state.combo.open) openSubjectPicker(e.target);
});
document.getElementById("backSlot").addEventListener("click", e => {
  if (e.target.closest("#backBtn")) goBack();
});

document.getElementById("toolbar").addEventListener("input", e => {
  const t = e.target;
  if (t.id === "filter") state.filter = t.value.trim();
  else if (t.id === "minActivity") {
    const v = Number(t.value);
    state.minActivity = Number.isFinite(v) && v >= 0 ? v : 0;
  } else return;
  render();
  // Re-focus the text box: render() replaces the toolbar wholesale, which
  // would otherwise drop the caret after every keystroke.
  if (t.id === "filter") {
    const f = document.getElementById("filter");
    if (f) { f.focus(); f.setSelectionRange(f.value.length, f.value.length); }
  }
});

function verifyNote(r) {
  if (r.skipped) return `Not run: ${r.skipped}`;
  if (!r.rebuilt?.includes("needsRelease")) return "GitHub checked, but Needs a release did not rebuild";
  const pending = r.checked?.ranges?.pending;
  if (pending) return `Needs a release refreshed. ${pending} comparisons incomplete. The next check will retry them.`;
  const prs = r.fixed?.prs?.length ?? 0;
  const releases = r.fixed?.releases?.length ?? 0;
  if (!prs && !releases) return `All ${r.checked?.prs ?? 0} PRs and every repo's latest release match GitHub`;
  const parts = [];
  if (prs) parts.push(`${prs} PR${prs === 1 ? "" : "s"}`);
  if (releases) parts.push(`${releases} release${releases === 1 ? "" : "s"}`);
  return `Fixed ${parts.join(" and ")} the dashboard had wrong`;
}

async function runVerify() {
  if (state.verify.busy) return;
  state.verify = { busy: true, note: "" };
  render();
  try {
    const res = await fetch(`${API}/api/verify`, { method: "POST", cache: "no-store" });
    const body = await res.json().catch(() => ({}));
    state.verify.note = res.ok ? verifyNote(body) : `Verify failed: ${body.error ?? res.status}`;
    if (res.ok) await checkNow();
  } catch {
    state.verify.note = "Verify failed: the dashboard couldn't be reached";
  }
  state.verify.busy = false;
  render();
}

document.getElementById("toolbar").addEventListener("click", e => {
  const find = e.target.closest("button[data-find]");
  const reset = e.target.closest("button[data-findreset]");
  if (find || reset) {
    if (reset) {
      state.find = blankFind();
      state.sort = {};
      closeFindPop();
      for (const box of findInputs.querySelectorAll("[data-findbox]")) box.value = "";
      updateFindPop();
    } else state.find[find.dataset.find] = find.dataset.val;
    syncUrl();
    searchNow();
    render();
    if (reset) document.getElementById("find-q")?.focus({ preventScroll: true });
    else document.querySelector(`button[data-find="${CSS.escape(find.dataset.find)}"][data-val="${CSS.escape(find.dataset.val)}"]`)?.focus({ preventScroll: true });
    return;
  }
  if (e.target.closest("#verifyBtn")) return runVerify();
  if (e.target.closest("#dailyBtn")) return openDaily();
  if (e.target.closest("#releaseAllBtn")) return openReleaseAll();

  const mode = e.target.closest("button[data-mode]");
  if (mode && mode.dataset.mode !== state.page) {
    // Resume the other mode where you left it. Only if you've never been
    // there does it fall back to the equivalent tab, so flipping between a
    // repo and a person doesn't bounce you to Overview either way.
    return goPage(mode.dataset.mode, tabTwin(state.page, state.tab));
  }

  if (windowClick(e)) return render();

  if (segClick(e)) return render();

});

/* ==========================================================================
   The exclusions modal
   --------------------------------------------------------------------------
   It lives in its own layer at the end of <body> rather than inside the card
   that opened it, so its events arrive here rather than with the card's.
   ========================================================================== */

const popLayer = document.getElementById("popLayer");

const closeExcl = () => {
  const id = state.exclOpen;
  state.exclOpen = null;
  render();
  if (id) document.querySelector(`button[data-exclbtn="${CSS.escape(id)}"]`)?.focus();
};

// Typing in a search repaints only its list, for the same reason the combobox
// does: render() would rebuild the modal mid-keystroke.
popLayer.addEventListener("input", e => {
  const key = e.target.dataset?.exclq;
  if (key) {
    state.exclQ[key] = e.target.value;
    return updateExclList(key);
  }
  const field = e.target.dataset?.exclrule;
  if (field) setRuleDraft(field, e.target.value);
});

/* Each stops its click so the document handler doesn't read it as landing
   outside a modal render() has already replaced. Clear is scoped to its own
   list: clearing repos never touches labels or rules. */
popLayer.addEventListener("click", e => {
  if (e.target.matches("[data-exclbackdrop]") || e.target.closest("button[data-exclclose]")) {
    e.stopPropagation();
    return closeExcl();
  }
  const ec = e.target.closest("button[data-exclclear]");
  if (ec) {
    e.stopPropagation();
    clearExclusions(ec.dataset.exclclear);
    return render();
  }
  const rd = e.target.closest("button[data-exclruledel]");
  if (rd) {
    e.stopPropagation();
    removeRule(state.exclOpen, Number(rd.dataset.exclruledel));
    return render();
  }
});

popLayer.addEventListener("submit", e => {
  const form = e.target.closest("form[data-exclruleform]");
  if (!form) return;
  e.preventDefault();
  addRule(form.dataset.exclruleform);
  render();
  document.querySelector('#popLayer [data-focuskey="rule:author"]')?.focus();
});

/* Ticking a box repaints the page — the card, its tab badge and the By-label
   picker all read the exclusions — but the modal stays open, since the point
   of a multi-select is picking several without reopening it each time. */
popLayer.addEventListener("change", e => {
  const box = e.target.closest("input[data-excl]");
  if (!box) return;
  toggleExclusion(box.dataset.excl, box.value, box.checked);
  render();
});

addEventListener("keydown", e => {
  if (e.key === "Escape" && state.exclOpen) {
    e.preventDefault();
    closeExcl();
  }
});

/* Combobox keyboard handling. Kept on the toolbar rather than the input
   because render() replaces the input element wholesale. */
subjectToolbar.addEventListener("keydown", e => {
  if (e.target.id !== "comboInput") return;

  if (e.key === "Escape" || e.key === "Tab") {
    if (e.key === "Escape") e.preventDefault();
    closeCombo();
    updateComboPop();
    e.target.value = state.subject ?? "";
    return;
  }

  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    if (!state.combo.open) {
      state.combo.open = true;
      state.combo.active = 0;
      return updateComboPop();
    }
    const n = comboOptions().length;
    if (!n) return;
    state.combo.active =
      (state.combo.active + (e.key === "ArrowDown" ? 1 : -1) + n) % n;
    return updateComboPop();
  }

  if (e.key === "Enter") {
    e.preventDefault();
    const pick = state.combo.open ? comboOptions()[state.combo.active] : null;
    if (pick) drillTo(state.page, pick.id);
  }
});

function openSubjectPicker(input) {
  state.combo.open = true;
  state.combo.q = "";
  state.combo.active = 0;
  input.value = "";
  updateComboPop();
}

subjectToolbar.addEventListener("focusin", e => {
  if (e.target.id === "comboInput") openSubjectPicker(e.target);
});
subjectToolbar.addEventListener("focusout", e => {
  if (e.target.id !== "comboInput") return;
  closeCombo();
  e.target.value = state.subject ?? "";
  updateComboPop();
});

/* Close on an outside click rather than on blur: blur fires before click, so a
   blur handler would tear the popup down before the option got selected. */
document.addEventListener("click", e => {
  // Closes when the click lands outside the popup. The buttons stop their own
  // clicks before they get here, so opening one while another is open still
  // reads as a toggle rather than a close followed by an open.
  if (state.exclOpen && !e.target.closest("#popLayer")) {
    state.exclOpen = null;
    render();
  }
  // Same deal for the head-to-head picker, which is a second combobox on the
  // page and has to close when you click away from it without taking the first
  // one's handling with it.
  if (state.vs.open && !e.target.closest("#vsCombo")) {
    closeVs();
    updateVsPop();
    const v = document.getElementById("vsInput");
    if (v) v.value = "";
  }

  // Same deal again for the three filter pickers on Org Search. Restores the
  // value the box was showing before it was emptied on focus, so clicking away
  // from one is a cancel rather than a clear.
  if (state.findPop.key && !e.target.closest("[data-findcombo]")) {
    const key = state.findPop.key;
    closeFindPop();
    const box = document.querySelector(`input[data-findbox="${key}"]`);
    if (box) box.value = state.find[key];
    updateFindPop();
  }

  if (!state.combo.open || e.target.closest("#combo")) return;
  closeCombo();
  updateComboPop();
  // Put the current subject back — the box was cleared on focus.
  const c = document.getElementById("comboInput");
  if (c) c.value = state.subject ?? "";
});

const collapseBtn = document.getElementById("collapse");
collapseBtn.addEventListener("click", () => {
  // As a drawer this is the close button. Collapsing to a rail means nothing
  // when the rail would be a strip of icons floating over the page.
  if (document.body.classList.contains("nav-open")) return setNav(false);
  const c = document.body.classList.toggle("collapsed");
  if (c) for (const group of document.querySelectorAll("#pages details")) group.open = true;
  localStorage.setItem("nh:collapsed", c ? "1" : "0");
  collapseBtn.title = c ? "Expand sidebar" : "Collapse sidebar";
});

/* Back and Forward. pushState fires no event of its own, so this only ever
   hears the browser's own navigation — go() has already rendered its own. */
addEventListener("popstate", () => { readRoute(); render(); restoreViewport(); });

export { collapseBtn };
