/**
 * The admin dashboard's "Viewing as" switch. The choice lives in a cookie the
 * admin Worker reads on every request; it only takes effect for admins, and
 * the Worker answers as the main dashboard would for that tier.
 */

const COOKIE = "__Host-view-as";
const OPTIONS = [
  ["admin", "Admin"],
  ["developer", "Developer"],
  ["member", "Member"],
  ["public", "Public"],
];

function choose(tier) {
  document.cookie = tier === "admin"
    ? `${COOKIE}=; Path=/; Secure; SameSite=Strict; Max-Age=0`
    : `${COOKIE}=${tier}; Path=/; Secure; SameSite=Strict`;
  location.reload();
}

function describe({ tier, people, privateRepos }) {
  if (tier === "public") return "Signed out";
  if (tier === "admin") return null;
  const repos = `${privateRepos} private repo${privateRepos === 1 ? "" : "s"}`;
  return people ? `${repos}, as ${people} of them see it` : repos;
}

export function showViewAs(view) {
  const bar = document.querySelector(".topbar");
  if (!bar || !view?.tier) return;
  const wrap = document.createElement("div");
  wrap.className = "view-as";
  const label = Object.assign(document.createElement("span"), { textContent: "Viewing as" });
  const seg = document.createElement("div");
  seg.className = "seg mini";
  seg.setAttribute("role", "group");
  seg.setAttribute("aria-label", "Viewing as");
  for (const [tier, text] of OPTIONS) {
    const button = Object.assign(document.createElement("button"), { type: "button", textContent: text });
    button.setAttribute("aria-pressed", String(tier === view.tier));
    if (tier !== view.tier) button.addEventListener("click", () => choose(tier));
    seg.append(button);
  }
  wrap.append(label, seg);
  const note = describe(view);
  if (note) wrap.append(Object.assign(document.createElement("span"), { className: "view-as-note", textContent: note }));
  if (view.tier !== "admin") document.body.classList.add("previewing");
  bar.insertBefore(wrap, document.getElementById("meta"));
}
