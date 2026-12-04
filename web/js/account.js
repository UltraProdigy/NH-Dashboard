/**
 * Sign in and sign out on the main dashboard. The admin Worker keeps Access's
 * own Sign out link. The page's CSP forbids form posts, so signing out is a
 * same-origin fetch.
 */

import { API } from "./live.js";

const NOTES = {
  "not-member": "That GitHub account isn't in GTNewHorizons, so this is the public dashboard.",
  unavailable: "Signing in isn't available right now. Try again later.",
  failed: "Signing in didn't work. Try again.",
  cancelled: "Signing in was cancelled.",
};

/** The reason a sign-in came back, from `?signin=`, taken out of the address. */
export function takeSigninNote() {
  const url = new URL(location.href);
  const why = url.searchParams.get("signin");
  if (why == null) return null;
  url.searchParams.delete("signin");
  history.replaceState(history.state, "", url.pathname + url.search + url.hash);
  return NOTES[why] ?? null;
}

const span = (text) => Object.assign(document.createElement("span"), { textContent: text });

export function showAccount(who, note) {
  const foot = document.querySelector(".side-foot");
  const link = document.getElementById("logout");
  if (!foot || !link) return;
  if (who.signedIn) {
    const button = document.createElement("button");
    button.type = "button";
    button.id = "logout";
    button.title = `Signed in as ${who.login}. Sign out of the dashboard`;
    button.append(link.querySelector("svg"), span("Sign out"));
    button.addEventListener("click", async () => {
      button.disabled = true;
      try {
        await fetch(`${API}/auth/logout`, { method: "POST", redirect: "manual", cache: "no-store" });
      } finally {
        location.assign("/");
      }
    });
    link.replaceWith(button);
  } else {
    link.href = `${API}/auth/login`;
    link.title = "Sign in with GitHub";
    link.querySelector("span").textContent = "Sign in";
  }
  if (typeof who.adminUrl === "string" && who.adminUrl.startsWith("https://")) {
    const admin = document.createElement("a");
    admin.href = who.adminUrl;
    admin.className = "wide";
    admin.title = "Open the admin dashboard";
    admin.append(span("Admin dashboard"));
    foot.append(admin);
  }
  const text = note ?? NOTES[who.note] ?? null;
  if (text) {
    const p = document.createElement("p");
    p.className = "side-note";
    p.textContent = text;
    foot.append(p);
  }
}
