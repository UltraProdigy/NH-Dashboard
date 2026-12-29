import { DevRequestQueue, readDevRequestConfig, toDevRequestEvent } from "./dev-requests.mjs";

const organization = "GTNewHorizons";
const settings = {
  ORG_MANAGER_APP_ID: "5299242",
  ORG_MANAGER_REPO: `${organization}/NH-Org-Manager`,
  DEV_REQUESTS_DEVELOPERS_TEAM: "1927065",
  DEV_REQUESTS_HIATUS_TEAM: "20917922",
  DEV_REQUESTS_MOD_REVIEW_TEAM_ID: "20924150",
  DEV_REQUESTS_REPO: `${organization}/Dev-Requests`,
  DEV_REQUESTS_CAPE_REPO: `${organization}/CustomGTCapeHook-Cape-List`,
};

// The dashboard's webhook Worker calls this after verifying the signature. The queue runs in nh-dashboard-app.
export async function enqueueDevRequest(event, payload, env) {
  if (!env.DEV_REQUESTS) return false;

  const config = readDevRequestConfig(settings, organization);
  const signal = await toDevRequestEvent(event, payload, config);
  if (!signal) return false;

  const queue = env.DEV_REQUESTS.getByName(`${config.repository.toLowerCase()}:${signal.authorId}`);
  const response = await queue.fetch("https://dev-requests.internal/event", {
    method: "POST",
    body: JSON.stringify(signal),
  });
  if (!response.ok) throw new Error(`Dev Requests queue rejected the event with HTTP ${response.status}.`);
  return true;
}

export function createDevRequestQueue(storage, env) {
  return new DevRequestQueue(storage, { ...settings, ORG_MANAGER_PRIVATE_KEY: env.ORG_MANAGER_PRIVATE_KEY });
}
