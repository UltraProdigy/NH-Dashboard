import { handleReviewRequest, wantsReviewRequest } from "./review-requests.mjs";

const settings = {
  ORG_MANAGER_APP_ID: "5299242",
  ORG_MANAGER_REPO: "GTNewHorizons/NH-Org-Manager",
};

// The dashboard's webhook Worker calls this after verifying the signature. The request runs in nh-dashboard-app.
export async function forwardReviewRequest(event, payload, env) {
  if (!env.REVIEW_REQUESTS || !wantsReviewRequest(event, payload)) return false;

  const { repository, pull_request: pullRequest } = payload;
  const body = {
    repository: { full_name: repository.full_name, name: repository.name },
    pull_request: { number: pullRequest.number, user: { login: pullRequest.user?.login }, requested_teams: (pullRequest.requested_teams ?? []).map(({ slug }) => ({ slug })) },
  };
  const object = env.REVIEW_REQUESTS.getByName(repository.full_name.toLowerCase());
  const response = await object.fetch("https://review-requests.internal/request", { method: "POST", body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`Review requests failed with HTTP ${response.status}: ${await response.text()}`);
  return true;
}

export class ReviewRequests {
  constructor(ctx, env) {
    if (!env.ORG_MANAGER_PRIVATE_KEY) throw new Error("Org Manager key is missing on nh-dashboard-app.");
    this.env = { ...settings, ORG_MANAGER_PRIVATE_KEY: env.ORG_MANAGER_PRIVATE_KEY };
  }

  async fetch(request) {
    try {
      const teams = await handleReviewRequest(this.env, await request.json());
      return new Response(teams.join(", "));
    } catch (error) {
      console.error(error.message);
      return new Response(error.message, { status: 502 });
    }
  }
}
