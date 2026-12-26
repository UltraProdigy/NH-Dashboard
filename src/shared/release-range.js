// The org's publishing workflow uses -pre even when GitHub's flag is false.
export const isPre = (r) => r.isPrerelease || /-pre$/i.test(r.tagName);

export const releaseFields = `
  pageInfo { hasNextPage endCursor }
  nodes { tagName publishedAt createdAt url isDraft isPrerelease tagCommit { oid } }
`;

// tagCommit is what pushes an org-wide sweep past GitHub's 10s GraphQL limit.
export const releaseListFields = `
  pageInfo { hasNextPage endCursor }
  nodes { tagName publishedAt createdAt url isDraft isPrerelease }
`;

export function published(releases) {
  return releases.filter((r) => !r.isDraft && r.publishedAt)
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
}

// A run of prereleases or maintenance releases can fill the whole first page.
export async function moreReleases(api, repo, cursor) {
  const data = await api.graphql(`query($org: String!, $repo: String!, $cursor: String!) {
    repository(owner: $org, name: $repo) {
      releases(first: 100, after: $cursor, orderBy: { field: CREATED_AT, direction: DESC }) { ${releaseFields} }
    }
  }`, { org: api.org, repo, cursor });
  return data.repository.releases;
}

async function compare(api, repo, base, head) {
  if (!base) return null;
  if (base === head) return { shas: [], complete: true };
  const path = `/repos/${api.org}/${repo}/compare/${base}...${head}`;
  const shas = new Set();
  let ahead;
  try {
    for (let page = 1; ; page++) {
      const cmp = await api.rest(`${path}?per_page=100&page=${page}`);
      if (page === 1 && ["behind", "diverged"].includes(cmp.status)) return { offBranch: true };
      if (cmp.status !== "ahead" || !Number.isInteger(cmp.ahead_by) || cmp.ahead_by < 1) break;
      ahead ??= cmp.ahead_by;
      if (cmp.ahead_by !== ahead || !cmp.commits?.length) break;
      const before = shas.size;
      for (const c of cmp.commits) if (c?.sha && c.sha !== base) shas.add(c.sha);
      if (shas.size !== before + cmp.commits.length || shas.size > ahead) break;
      if (shas.size === ahead && shas.has(head)) return { shas: [...shas], complete: true };
      if (shas.size === ahead) break;
    }
  } catch (err) {
    console.warn(`Compare failed for ${repo}: ${err.message.split("\n")[0]}`);
  }
  // ahead_by includes unexamined commits, which could all be excluded.
  return shas.size ? { shas: [...shas], complete: false } : null;
}

export async function stableRange(api, repo, eligible = () => true) {
  const head = repo.defaultBranchRef.target.oid;
  let page = repo.releases;
  for (;;) {
    for (const release of published(page.nodes)) {
      if (isPre(release) || !eligible(release)) continue;
      // A published release can outlive its tag. Only an explicit null
      // confirms this. An omitted field still needs a retry.
      if (release.tagCommit === null) continue;
      const tagSha = release.tagCommit?.oid;
      const range = await compare(api, repo.name, tagSha, head);
      if (range?.offBranch) continue;
      const base = {
        tagName: release.tagName, tagSha, headSha: head, releasedAt: release.publishedAt,
        releaseUrl: release.url, isPrerelease: false,
      };
      if (!range) return { ...base, commitsAhead: null, unverified: true };
      const commits = await releaseCommits(api, repo.name, range.shas);
      return { ...base, ...commits, commitsAhead: range.shas.length, commitsAheadApprox: !range.complete || commits.unmatchedPr, unverified: commits.unmatchedPr };
    }
    if (!page.pageInfo?.hasNextPage) return null;
    page = await moreReleases(api, repo.name, page.pageInfo.endCursor);
  }
}

// One entry per commit so a rule can remove its contribution to the count.
const PR_PROBE_CHUNK = 25;

async function releaseCommits(api, repo, shas) {
  const prs = [];
  let directCommits = 0;
  let unmatchedPr = false;
  for (let i = 0; i < shas.length; i += PR_PROBE_CHUNK) {
    const chunk = shas.slice(i, i + PR_PROBE_CHUNK);
    const fields = chunk
      .map(
        (sha, j) =>
          `c${j}: object(oid: "${sha}") { ... on Commit { associatedPullRequests(first: 1) { totalCount nodes { number title author { login } } } } }`
      )
      .join("\n");

    const data = await api.graphql(
      `query($org: String!, $repo: String!) {
         repository(owner: $org, name: $repo) { ${fields} }
       }`,
      { org: api.org, repo }
    ).catch(() => null);

    const found = data?.repository ?? {};
    for (let j = 0; j < chunk.length; j++) {
      const links = found[`c${j}`]?.associatedPullRequests;
      const pr = links?.nodes?.[0];
      if (links?.totalCount === 0) directCommits++;
      else if (pr) prs.push({ number: pr.number, title: pr.title, author: pr.author?.login ?? null });
      else unmatchedPr = true;
    }
  }
  return { prs, directCommits, unmatchedPr };
}
