import { state } from "./state.js";
import { loadExclusions, loadLabels, onFiltersChange } from "./dream.js";
import { render, renderMeta } from "./render.js";
import { PAGES, restrictTo } from "./pages.js";
import { isAdmin, LIVE_PANELS, panelsFor } from "./roles.js";
import { MODULES } from "./modules/index.js";
import { readRoute } from "./router.js";
import { bindPhotoCredits } from "./artwork.js";
import { bindNestedWheel } from "./scroll.js";
import { applyTheme } from "./theme.js";
import { collapseBtn } from "./events.js";
import { API, primeLive, setRole, startPolling } from "./live.js";
import { onUpdatesChange } from "./updates.js";
import { showAccount, takeSigninNote } from "./account.js";
import { showViewAs } from "./view-as.js";

if (localStorage.getItem("nh:collapsed") === "1") {
  document.body.classList.add("collapsed");
  collapseBtn.title = "Expand sidebar";
}

const prefersLight =
  typeof window.matchMedia === "function" &&
  window.matchMedia("(prefers-color-scheme: light)").matches;
applyTheme(localStorage.getItem("nh:theme") ?? (prefersLight ? "light" : "dark"));
bindPhotoCredits();
bindNestedWheel(document.getElementById("view"));
history.scrollRestoration = "manual";
document.querySelector(".skip-link").addEventListener("click", event => {
  event.preventDefault();
  document.getElementById("pageTitle").focus();
});

document.addEventListener("error", (e) => {
  if (e.target instanceof HTMLImageElement && e.target.parentElement?.classList.contains("pfp"))
    e.target.remove();
}, true);

async function getJson(path) {
  const res = await fetch(`${API}/api/${path}`, { cache: "no-store" });
  if (!res.ok) throw Object.assign(new Error(`${path} → ${res.status}`), { status: res.status });
  return res.json();
}

const signinNote = takeSigninNote();

try {
  const who = await getJson("whoami");
  state.role = who.role;
  state.viewer = who.login;
  state.viewerGroups = Array.isArray(who.groups) ? who.groups : [];
  if (who.viewingAs) showViewAs(who.viewingAs);
  if (!isAdmin(who.role) || who.scoped) {
    const opts = { scoped: Boolean(who.scoped) };
    const panels = panelsFor(who.role, opts);
    restrictTo(who.role, (id) => {
      const reads = MODULES[id]?.reads;
      return !LIVE_PANELS.includes(reads) || panels.includes(reads);
    }, opts);
    setRole(who.role, opts);
    if (who.scoped && !who.viewingAs) showAccount(who, signinNote);
    if (!PAGES.some((p) => p.id === state.page))
      state.page = (PAGES.find((p) => p.modules.length) ?? PAGES[0]).id;
  }

  state.data = await getJson("dashboard");
  await primeLive();

  if (isAdmin(who.role)) await loadExclusions();
  loadLabels();
  readRoute();
  onUpdatesChange(render);
  onFiltersChange(render);
  render();

  startPolling(render, renderMeta);
} catch (err) {
  document.getElementById("meta").textContent = "no data";
  const message = err.status === 401 || err.status === 403
    ? "You're not signed in, or this GitHub account isn't in GTNewHorizons. Reload the page to sign in again."
    : "The dashboard couldn't load its data. Try reloading in a minute.";
  document.getElementById("view").innerHTML = `<div class="error">${message}</div>`;
}
