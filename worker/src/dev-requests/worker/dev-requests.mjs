import { paginate } from "../scripts/lib/github-pagination.mjs";
import { capeIssueBody, InvalidCapeRequest, issueRevision, readCapeForm } from "./dev-request-capes.mjs";
import {
  approvedReaction, buildTeamProposal, getTeamCatalog, InvalidTeamRequest, parseTeamForm,
  parseTeamProposal, planMembership, readMembership, reconcileMembership, requestKind, REVIEW_TEAMS, validateTeamSelection,
} from "./dev-request-teams.mjs";
import { createWorkerGithubRequest } from "./github.mjs";

const FIVE_MINUTES = 300_000;
const PROPOSAL_QUERY = `query DevRequestProposal($id: ID!) {
  node(id: $id) {
    ... on IssueComment {
      body createdAt lastEditedAt
      author { ... on Bot { databaseId } }
      editor { ... on User { databaseId } }
    }
  }
}`;

export function readDevRequestConfig(env, owner) {
  const repository = env.DEV_REQUESTS_REPO;
  if (!repository) return null;
  const capeRepo = env.DEV_REQUESTS_CAPE_REPO || null;
  for (const repo of [repository, capeRepo].filter(Boolean)) {
    if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repo) || repo.split("/")[0].toLowerCase() !== owner.toLowerCase()) {
      throw new Error("Dev Requests repositories must use owner/name within the Org-Manager organization.");
    }
  }
  if (capeRepo?.toLowerCase() === repository.toLowerCase()) throw new Error("Configure a separate repository for the cape list.");
  const reviewSlugs = JSON.parse(env.DEV_REQUESTS_REVIEW_TEAM_SLUGS || "{}");
  if (!reviewSlugs || Array.isArray(reviewSlugs) || typeof reviewSlugs !== "object"
      || Object.entries(reviewSlugs).some(([label, slug]) => !REVIEW_TEAMS.includes(label) || !/^[a-z0-9-]+$/i.test(slug))) {
    throw new Error("DEV_REQUESTS_REVIEW_TEAM_SLUGS must map form labels to GitHub team slugs.");
  }
  return {
    owner,
    repository,
    reviewSlugs,
    developers: env.DEV_REQUESTS_DEVELOPERS_TEAM || "Developers",
    hiatus: env.DEV_REQUESTS_HIATUS_TEAM || "Developers on Hiatus",
    capeRepo,
  };
}

export async function toDevRequestEvent(event, payload, config) {
  if (!config || payload.repository?.full_name?.toLowerCase() !== config.repository.toLowerCase()) return null;
  const { action, issue, sender } = payload;
  if (!issue || issue.pull_request || issue.user?.type !== "User"
      || ![issue.id, issue.number, issue.user.id].every(Number.isSafeInteger)) return null;
  const signal = { number: issue.number, issueId: issue.id, authorId: issue.user.id, kind: null };
  if (event === "issue_comment" && ["edited", "deleted"].includes(action) && payload.comment?.user?.type === "Bot") return signal;
  if (event !== "issues") return null;
  if (action === "closed") return signal;
  const kind = requestKind(issue.title);
  const editedByAuthor = action === "edited" && sender?.id === issue.user.id;
  if (kind === "hiatus" && sender?.id === issue.user.id && (action === "opened" || (editedByAuthor && payload.changes?.body))) {
    return { ...signal, kind, hiatusRevision: await issueRevision(issue), hiatusUpdatedAt: issue.updated_at };
  }
  if (kind === "cape" && config.capeRepo && (action === "opened" || editedByAuthor)) {
    return { ...signal, kind: action === "opened" ? kind : null, capeRevision: await issueRevision(issue) };
  }
  return action === "opened" && kind === "review" ? { ...signal, kind } : null;
}

function closeIssue(request, issuePath, reason) {
  return request("PATCH", issuePath, { state: "closed", state_reason: reason });
}

async function postOnce(request, issuePath, appId, body, { afterId = 0, atOrAfter } = {}) {
  const previous = (await paginate(request, `${issuePath}/comments`)).find((comment) => comment.user?.type === "Bot"
    && comment.performed_via_github_app?.id === appId && comment.body === body && comment.id > afterId
    && (!atOrAfter || Date.parse(comment.created_at) >= Date.parse(atOrAfter)));
  return previous ?? request("POST", `${issuePath}/comments`, { body });
}

async function liveProposal(request, proposal) {
  const result = await request("POST", "/graphql", { query: PROPOSAL_QUERY, variables: { id: proposal.nodeId } });
  const revision = result.data?.node;
  if (!revision && result.errors?.every(({ type }) => type === "NOT_FOUND")) return null;
  if (result.errors?.length) throw new Error("GitHub could not read the proposal revision.");
  if (!revision || revision.author?.databaseId !== proposal.botId) return null;
  return revision;
}

function revisionKey(revision) {
  return JSON.stringify([revision.lastEditedAt, revision.editor?.databaseId, revision.body]);
}

async function teamContext(request, config, issue, kind) {
  const catalog = await getTeamCatalog(request, config);
  const current = await readMembership(request, config, catalog, issue.user, kind);
  const teamIds = [catalog.developers, catalog.hiatus, ...catalog.review.values()].map(({ id, slug }) => id ?? slug);
  return { catalog, current, fingerprint: JSON.stringify([current, teamIds]) };
}

function reviewDeadline(work) {
  return work.deadline ?? work.confirmBy ?? work.openedAt + FIVE_MINUTES;
}

async function waitForReview({ work, now, request, issuePath }) {
  const deadline = reviewDeadline(work);
  if (now < deadline) return Math.min(now + 15_000, deadline);
  await closeIssue(request, issuePath, "not_planned");
  return null;
}

async function readRequestIssue(request, issuePath, work) {
  try {
    const issue = await request("GET", issuePath);
    return !issue.pull_request && issue.id === work.issueId && issue.user?.id === work.authorId ? issue : null;
  } catch (error) {
    if (error.status === 404 || error.status === 410) return null;
    throw error;
  }
}

async function issueStillOpen(request, issuePath, work) {
  const issue = await readRequestIssue(request, issuePath, work);
  return issue?.state === "open" ? issue : null;
}

async function makeProposal({ work, issue, config, request, issuePath, appId, now, save, context, selection }) {
  if (!work.draft) {
    context ??= await teamContext(request, config, issue, work.kind);
    let valid = true;
    if (!selection) {
      try {
        selection = parseTeamForm(work.kind, issue.body);
      } catch (error) {
        if (!(error instanceof InvalidTeamRequest)) throw error;
        selection = [];
        valid = false;
      }
    }
    const prior = await paginate(request, `${issuePath}/comments`);
    const afterId = prior.reduce((highest, comment) => Math.max(highest, comment.id), work.proposal?.id ?? 0);
    work.draft = {
      baseline: context.fingerprint,
      body: buildTeamProposal(context.current.review, selection, valid),
      afterId,
    };
    await save();
  }
  const { baseline, body, afterId } = work.draft;
  const comment = await postOnce(request, issuePath, appId, body, { afterId: afterId ?? work.proposal?.id });
  work.confirmBy ??= (Date.parse(comment.created_at) || now) + FIVE_MINUTES;
  work.proposal = { baseline, id: comment.id, nodeId: comment.node_id, botId: comment.user.id };
  work.draft = null;
  work.rejectedReactionId = null;
  await save();
}

async function processTeamRequest({ work, issue, config, request, issuePath, appId, now, save }) {
  const options = { work, issue, config, request, issuePath, appId, now, save };
  if (work.approved) {
    return finishTeamRequest(options);
  }
  if (work.proposal) work.confirmBy ??= work.openedAt + FIVE_MINUTES;
  if (!work.proposal || work.draft) {
    if (work.proposal && now >= reviewDeadline(work)) return waitForReview(options);
    await makeProposal(options);
    return waitForReview(options);
  }

  const deadline = reviewDeadline(work);
  const reactionsPath = `/repos/${config.repository}/issues/comments/${work.proposal.id}/reactions?content=%2B1`;
  const readReactions = async () => (await paginate(request, reactionsPath))
    .filter((reaction) => Date.parse(reaction.created_at) <= deadline);
  let reactions;
  try {
    reactions = await readReactions();
  } catch (error) {
    if (error.status !== 404) throw error;
    reactions = null;
  }
  const attempt = reactions?.find((reaction) => reaction.content === "+1" && reaction.user?.id === issue.user.id
    && reaction.id !== work.rejectedReactionId);
  if (reactions && !attempt) return waitForReview(options);
  const revision = reactions && await liveProposal(request, work.proposal);
  if (!revision) {
    if (now >= deadline) return waitForReview(options);
    await makeProposal(options);
    return waitForReview(options);
  }

  let context;
  let selection;
  let invalid;
  const key = revisionKey(revision);
  try {
    if (revision.lastEditedAt && revision.editor?.databaseId !== issue.user.id) {
      throw new InvalidTeamRequest("Only the requester can edit the proposal for approval.");
    }
    selection = parseTeamProposal(revision.body);
    context = await teamContext(request, config, issue, work.kind);
    validateTeamSelection(context.catalog, work.kind, selection, context.current);
  } catch (error) {
    if (!(error instanceof InvalidTeamRequest)) throw error;
    invalid = error.message;
  }
  if (invalid) {
    if (work.deadline && now >= deadline) return waitForReview(options);
    const retry = work.deadline ? "before the correction deadline" : "within five minutes";
    const feedback = await postOnce(request, issuePath, appId, `${invalid} Edit the proposal and react again ${retry}.`, { atOrAfter: attempt.created_at });
    work.deadline ??= (Date.parse(feedback.created_at) || now) + FIVE_MINUTES;
    work.rejectedReactionId = attempt.id;
    return waitForReview(options);
  }

  const approval = approvedReaction(issue.user, revision, reactions, work.rejectedReactionId);
  if (!approval) {
    if (now < deadline) {
      await postOnce(request, issuePath, appId, "The proposal changed. Remove your 👍 and add it again to confirm.", { atOrAfter: attempt.created_at });
      work.rejectedReactionId = attempt.id;
    }
    return waitForReview(options);
  }
  if (context.fingerprint !== work.proposal.baseline) {
    if (now >= deadline) return waitForReview(options);
    await makeProposal({ ...options, context, selection });
    return waitForReview(options);
  }

  const latest = await liveProposal(request, work.proposal);
  if (!latest || revisionKey(latest) !== key || !approvedReaction(issue.user, latest, await readReactions(), work.rejectedReactionId)) {
    return waitForReview(options);
  }
  const liveIssue = await issueStillOpen(request, issuePath, work);
  if (!liveIssue) return null;
  work.approved = { selection, plan: planMembership(context.catalog, work.kind, selection, context.current) };
  await save();
  return finishTeamRequest({ ...options, issue: liveIssue }, context);
}

async function processHiatusRequest(options) {
  const { work, issue, config, request, issuePath, appId, save } = options;
  if (work.approved) return finishTeamRequest(options);
  const revision = await issueRevision(issue);
  if (!work.hiatusRevisions?.includes(revision)) return 0;

  let context;
  let selection;
  let plan;
  try {
    selection = parseTeamForm("hiatus", issue.body);
    context = await teamContext(request, config, issue, "hiatus");
    plan = planMembership(context.catalog, "hiatus", selection, context.current);
  } catch (error) {
    if (!(error instanceof InvalidTeamRequest)) throw error;
    await postOnce(request, issuePath, appId, error.message);
    return 0;
  }

  const liveIssue = await issueStillOpen(request, issuePath, work);
  if (!liveIssue) return null;
  if (await issueRevision(liveIssue) !== revision) return 0;
  work.approved = { selection, plan };
  await save();
  return finishTeamRequest({ ...options, issue: liveIssue }, context);
}

async function finishTeamRequest({ work, issue, config, request, issuePath, save }, context) {
  if (!work.applied) {
    context ??= await teamContext(request, config, issue, work.kind);
    const { selection, plan } = work.approved;
    await reconcileMembership(request, config, context.catalog, issue.user, work.kind, selection, context.current, plan, save);
    work.applied = true;
    await save();
  }
  if (issue.state === "open") {
    if (work.kind === "hiatus") await request("POST", `${issuePath}/reactions`, { content: "+1" });
    await closeIssue(request, issuePath, "completed");
  }
  return null;
}

async function canRequestCape(request, config, issue) {
  const catalog = await getTeamCatalog(request, config);
  const current = await readMembership(request, config, catalog, issue.user, "access");
  return current.developers !== "absent" || current.hiatus !== "absent";
}

async function processCapeRequest({ work, issue, config, request, capeRequest, issuePath, appId, save }) {
  if (!capeRequest) return 0;
  if (!work.capeIssue) {
    const revision = await issueRevision(issue);
    if (!work.capeRevisions?.includes(revision) || work.capeRejected === revision) return 0;
    let body;
    try {
      if (!await canRequestCape(request, config, issue)) {
        throw new InvalidCapeRequest("You must be on Developers or Developers on Hiatus to request a cape.");
      }
      body = capeIssueBody(readCapeForm(issue.body), issue.user.login);
    } catch (error) {
      if (!(error instanceof InvalidCapeRequest)) throw error;
      await postOnce(request, issuePath, appId, error.message);
      work.capeRejected = revision;
      return 0;
    }
    const query = new URLSearchParams({ state: "all", since: new Date(work.openedAt).toISOString() });
    const existing = (await paginate(capeRequest, `/repos/${config.capeRepo}/issues?${query}`))
      .find((item) => !item.pull_request && item.performed_via_github_app?.id === appId && item.body === body);
    const opened = existing ?? await capeRequest("POST", `/repos/${config.capeRepo}/issues`, { title: "Cape Request", body });
    work.capeIssue = opened.html_url;
    await save();
  }
  await postOnce(request, issuePath, appId, `Cape request opened: ${work.capeIssue}. The pull request will be linked there.`);
  await closeIssue(request, issuePath, "completed");
  return null;
}

export async function processDevRequest({ work, config, request, capeRequest, appId, now, save }) {
  const issuePath = `/repos/${config.repository}/issues/${work.number}`;
  let issue = await readRequestIssue(request, issuePath, work);
  if (!issue && work.approved && !work.applied) {
    const user = await request("GET", `/user/${work.authorId}`);
    if (user.id !== work.authorId) throw new Error("GitHub returned a different issue author.");
    issue = { state: "closed", user };
  }
  if (!issue || (issue.state !== "open" && !work.approved)) return null;
  const options = { work, issue, config, request, capeRequest, issuePath, appId, now, save };
  if (work.kind === "cape") return processCapeRequest(options);
  if (work.kind === "hiatus") return processHiatusRequest(options);
  return processTeamRequest(options);
}

export class DevRequestQueue {
  #tail = Promise.resolve();

  constructor(storage, env) {
    this.storage = storage;
    this.env = env;
  }

  #serialize(task) {
    const pending = this.#tail.then(task);
    this.#tail = pending.catch(() => {});
    return pending;
  }

  async fetch(request) {
    const signal = await request.json();
    return this.#serialize(async () => {
      const key = `request:${signal.number}`;
      const now = Date.now();
      let work = await this.storage.get(key);
      if (!work && signal.kind) work = {
        number: signal.number, issueId: signal.issueId, authorId: signal.authorId, kind: signal.kind, openedAt: now,
      };
      if (!work || work.issueId !== signal.issueId || work.authorId !== signal.authorId) return new Response(null, { status: 204 });
      if (signal.capeRevision && work.kind === "cape") {
        work.capeRevisions = [...new Set([...(work.capeRevisions ?? []), signal.capeRevision])].slice(-5);
      }
      if (signal.hiatusRevision && work.kind === "hiatus") {
        const received = Date.parse(signal.hiatusUpdatedAt) || 0;
        const latest = Date.parse(work.hiatusUpdatedAt) || 0;
        if (received >= latest) {
          const revisions = received === latest ? work.hiatusRevisions ?? [] : [];
          work.hiatusRevisions = [...new Set([...revisions, signal.hiatusRevision])].slice(-5);
          work.hiatusUpdatedAt = signal.hiatusUpdatedAt;
        }
      }
      work.nextAt = now;
      await this.storage.put(key, work);
      await this.#schedule();
      return new Response(null, { status: 202 });
    });
  }

  async alarm() {
    return this.#serialize(async () => {
      const [owner] = this.env.ORG_MANAGER_REPO.split("/");
      const config = readDevRequestConfig(this.env, owner);
      if (!config) return;
      const request = createWorkerGithubRequest(this.env, config.repository, { issues: "write", members: "write" });
      const capeRequest = config.capeRepo && createWorkerGithubRequest(this.env, config.capeRepo, { issues: "write" });
      const now = Date.now();
      const entries = await this.storage.list({ prefix: "request:" });
      const due = scheduledRequests(entries).filter(([, work]) => work.nextAt <= now);
      due.sort(([, first], [, second]) => first.number - second.number);
      const [entry] = due;
      if (entry) {
        const [key, work] = entry;
        const save = () => this.storage.put(key, work);
        try {
          work.nextAt = await processDevRequest({ work, config, request, capeRequest, appId: Number(this.env.ORG_MANAGER_APP_ID), now, save });
          work.failures = 0;
        } catch (error) {
          console.error(`Dev Requests #${work.number}: ${error.message}`);
          work.failures = (work.failures ?? 0) + 1;
          work.nextAt = now + Math.min(FIVE_MINUTES, 5_000 * 2 ** Math.min(work.failures, 6));
        }
        if (work.nextAt === null) await this.storage.delete(key);
        else await save();
      }
      await this.#schedule();
    });
  }

  async #schedule() {
    const entries = await this.storage.list({ prefix: "request:" });
    const due = scheduledRequests(entries).map(([, work]) => work.nextAt);
    if (due.length) await this.storage.setAlarm(Math.max(Date.now() + 1_000, Math.min(...due)));
    else await this.storage.deleteAlarm();
  }
}

function scheduledRequests(entries) {
  const pending = [...entries].filter(([, work]) => work.nextAt);
  const inFlight = pending.find(([, work]) => work.approved && !work.applied);
  return inFlight ? [inFlight] : pending;
}
