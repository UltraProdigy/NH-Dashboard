import { releaseFields, stableRange } from "../shared/release-range.js";
import { graphql, rest } from "../github/client.js";
import {
  ORG,
  RELEASE_COMMIT_THRESHOLD,
  STALE_REPO_CUTOFF_DAYS,
  isReleaseExcluded,
} from "../config.js";

const DAY = 86_400_000;

const SWEEP = `
  query($org: String!, $cursor: String) {
    organization(login: $org) {
      repositories(
        first: 50
        after: $cursor
        isArchived: false
        orderBy: { field: PUSHED_AT, direction: DESC }
      ) {
        pageInfo { hasNextPage endCursor }
        nodes {
          name
          url
          pushedAt
          isFork
          # Default branch varies across this org — master vs main — so read
          # it rather than assuming.
          defaultBranchRef {
            name
            target { ... on Commit { oid committedDate } }
          }
          releases(first: 20, orderBy: { field: CREATED_AT, direction: DESC }) {
            ${releaseFields}
          }
        }
      }
    }
  }
`;

export async function needsRelease() {
  const api = { org: ORG, graphql, rest };
  const cutoff = STALE_REPO_CUTOFF_DAYS === null ? null : Date.now() - STALE_REPO_CUTOFF_DAYS * DAY;
  const results = [];
  let cursor = null;

  // The sweep is ordered by push time so we can stop at the first stale repo.
  sweep: for (;;) {
    const data = await graphql(SWEEP, { org: ORG, cursor });
    const page = data.organization?.repositories;
    if (!page) break;
    for (const repo of page.nodes) {
      if (cutoff && Date.parse(repo.pushedAt) < cutoff) break sweep;
      const head = repo.defaultBranchRef?.target;
      if (!head || isReleaseExcluded(repo.name)) continue;
      const range = await stableRange(api, repo);
      if (!range || (range.commitsAhead !== null && range.commitsAhead < RELEASE_COMMIT_THRESHOLD)) continue;
      results.push({
        repo: repo.name,
        repoUrl: repo.url,
        isFork: repo.isFork,
        defaultBranch: repo.defaultBranchRef.name,
        lastCommitAt: head.committedDate,
        ...range,
        threshold: RELEASE_COMMIT_THRESHOLD,
        daysSinceRelease: Math.floor((Date.now() - Date.parse(range.releasedAt)) / DAY),
      });
    }
    if (!page.pageInfo.hasNextPage) break;
    cursor = page.pageInfo.endCursor;
  }
  return results.sort((a, b) => (b.commitsAhead ?? 0) - (a.commitsAhead ?? 0));
}
