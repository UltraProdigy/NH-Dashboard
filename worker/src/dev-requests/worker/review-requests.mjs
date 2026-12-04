import { parseJsonc } from "../scripts/lib/jsonc.mjs";
import { isIgnoredAuthor, reviewTeamsFor, validateReviewsConfig } from "../scripts/lib/reviews-config.mjs";
import { createWorkerGithubRequest } from "./github.mjs";

export const REVIEWS_CONFIG_PATH = "config/reviews.jsonc";

export function wantsReviewRequest(event, payload) {
  if (event !== "pull_request" || !payload.pull_request || !payload.repository) {
    return false;
  }
  return payload.action === "ready_for_review" || (payload.action === "opened" && !payload.pull_request.draft);
}

export async function readReviewsConfig(request, orgManagerRepo) {
  let file;
  try {
    file = await request("GET", `/repos/${orgManagerRepo}/contents/${REVIEWS_CONFIG_PATH}`);
  } catch (error) {
    if (error.status === 404) {
      return null;
    }
    throw error;
  }
  const bytes = Uint8Array.from(atob(file.content.replace(/\s/g, "")), (char) => char.charCodeAt(0));
  return validateReviewsConfig(parseJsonc(new TextDecoder().decode(bytes)));
}

export async function requestReviews({ payload, config, request }) {
  const repository = payload.repository.full_name;
  const { number } = payload.pull_request;
  if (isIgnoredAuthor(config, payload.pull_request.user?.login)) {
    return [];
  }
  const requested = new Set((payload.pull_request.requested_teams ?? []).map((team) => team.slug?.toLowerCase()));
  const teams = reviewTeamsFor(config, payload.repository.name).filter((team) => !requested.has(team));

  const results = await Promise.allSettled(
    teams.map((team) => request("POST", `/repos/${repository}/pulls/${number}/requested_reviewers`, { team_reviewers: [team] })),
  );
  const failed = teams.filter((_, index) => results[index].status === "rejected");
  if (failed.length) {
    const reasons = results.filter((result) => result.status === "rejected").map((result) => result.reason.message);
    throw new Error(`Could not request ${failed.join(", ")} on ${repository}#${number}: ${reasons.join(" ")}`);
  }
  return teams;
}

export async function handleReviewRequest(env, payload) {
  const config = await readReviewsConfig(createWorkerGithubRequest(env, env.ORG_MANAGER_REPO, { contents: "read" }), env.ORG_MANAGER_REPO);
  if (!config) {
    return [];
  }
  const request = createWorkerGithubRequest(env, payload.repository.full_name, { pull_requests: "write", members: "read" });
  return requestReviews({ payload, config, request });
}
