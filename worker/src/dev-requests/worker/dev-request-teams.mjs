import { paginate } from "../scripts/lib/github-pagination.mjs";

const HIATUS_OPTIONS = ["I'm going on Hiatus", "I'm coming back from Hiatus"];
const FORM_FIELD = { review: "Review teams I want to be a part of:", hiatus: "Hiatus status" };
const TITLES = { "Change Review Teams": "review", "Change Hiatus Status": "hiatus", "Cape Request": "cape" };

export class InvalidTeamRequest extends Error {}

export function requestKind(title) {
  const match = Object.keys(TITLES).find((name) => title === name || title?.startsWith(`${name}:`));
  return match ? TITLES[match] : null;
}

export function parseTeamForm(kind, body, catalog) {
  const lines = (body ?? "").trim().split(/\r?\n/);
  if (lines.shift()?.trim() !== `### ${FORM_FIELD[kind]}`) {
    throw new InvalidTeamRequest(`The ${FORM_FIELD[kind]} field is missing.`);
  }
  const value = lines.join("\n").trim();
  return parseSelection(kind, value === "_No response_" && kind === "review" ? "None" : value, catalog);
}

export function parseTeamProposal(body, catalog) {
  const proposals = (body ?? "").split(/\r?\n/).filter((line) => /^\s*Proposed:/i.test(line));
  if (proposals.length !== 1) throw new InvalidTeamRequest("Use one Proposed line.");
  const value = proposals[0].trim().slice("Proposed:".length).trim();
  return parseSelection("review", value, catalog);
}

function parseSelection(kind, value, catalog) {
  if (kind === "hiatus") {
    if (HIATUS_OPTIONS.includes(value)) return [value];
    throw new InvalidTeamRequest("Choose Developers or Developers on Hiatus.");
  }
  if (/^none$/i.test(value)) return [];
  const entries = value.split(",").map((entry) => entry.trim());
  const teams = new Map([...catalog.review.keys()].map((name) => [name.toLowerCase(), name]));
  return [...new Set(entries.map((entry) => {
    if (protectedTeam(entry)) throw new InvalidTeamRequest("Game Balance Leads is managed by admins.");
    if (groupingTeam(entry)) throw new InvalidTeamRequest("Mod Specific Review is a group. Choose the individual mod review teams.");
    const team = teams.get(entry.toLowerCase());
    if (!team) throw new InvalidTeamRequest("Use the available review teams in GitHub, separated by commas, or enter None.");
    return team;
  }))];
}

export function buildTeamProposal(current, proposed, valid = true) {
  return [
    `Current: ${current.join(", ") || "None"}`,
    `Proposed: ${valid ? proposed.join(", ") || "None" : "Choose a value"}`,
    "",
    "Proposed is your full review team selection; omitted current review teams will be removed.",
    "Edit the Proposed line if needed, then react with 👍 to confirm.",
    "Unconfirmed requests expire after five minutes.",
  ].join("\n");
}

export function approvedReaction(author, revision, reactions, rejectedReactionId) {
  const editor = revision.editor?.databaseId;
  if (revision.lastEditedAt && editor !== author.id) return null;
  const revisedAt = Date.parse(revision.lastEditedAt ?? revision.createdAt);
  return reactions.find((reaction) => reaction.content === "+1" && reaction.user?.id === author.id
    && reaction.id !== rejectedReactionId
    && (revision.lastEditedAt ? Date.parse(reaction.created_at) > revisedAt : Date.parse(reaction.created_at) >= revisedAt)) ?? null;
}

function protectedTeam(value) {
  return value.toLowerCase().replaceAll(/[^a-z0-9]+/g, "") === "gamebalanceleads";
}

function groupingTeam(value) {
  return value.toLowerCase().replaceAll(/[^a-z0-9]+/g, "") === "modspecificreview";
}

function findTeam(teams, name) {
  const key = name.toLowerCase();
  const matches = teams.filter((team) => String(team.id) === key || team.slug.toLowerCase() === key || team.name.toLowerCase() === key);
  if (matches.length > 1) throw new Error(`Ambiguous GitHub team: ${name}.`);
  return matches[0];
}

export async function getTeamCatalog(request, config) {
  const teams = await paginate(request, `/orgs/${config.owner}/teams`);
  const byId = new Map();
  const slugs = new Set();
  for (const team of teams) {
    if (!Number.isSafeInteger(team.id) || typeof team.name !== "string" || typeof team.slug !== "string"
        || byId.has(team.id) || slugs.has(team.slug.toLowerCase())) {
      throw new Error("GitHub returned invalid or duplicate team identities.");
    }
    byId.set(team.id, team);
    slugs.add(team.slug.toLowerCase());
  }
  const developers = findTeam(teams, config.developers);
  const hiatus = findTeam(teams, config.hiatus);
  if (!developers || !hiatus || developers.id === hiatus.id
      || [developers, hiatus].some(({ name, slug }) => protectedTeam(name) || protectedTeam(slug))) {
    throw new Error("Configure two distinct developer and hiatus teams in GitHub.");
  }

  function ancestor(team, id) {
    const seen = new Set([team.id]);
    for (let parent = team.parent; parent; parent = byId.get(parent.id).parent) {
      if (!byId.has(parent.id) || seen.has(parent.id)) throw new Error("GitHub returned an invalid team hierarchy.");
      seen.add(parent.id);
      if (parent.id === id) return true;
    }
    return false;
  }
  if (ancestor(developers, hiatus.id) || ancestor(hiatus, developers.id)) {
    throw new Error("Configure developer and hiatus teams that do not inherit access from each other.");
  }
  const modReview = config.modReviewTeamId ? byId.get(config.modReviewTeamId) : findTeam(teams, "Mod Specific Review");
  const parents = new Set([developers.id]);
  if (modReview?.parent?.id === developers.id && modReview.id !== hiatus.id && modReview.privacy === "closed") parents.add(modReview.id);

  // Self-service review teams are visible direct children of the trusted review parents.
  const review = new Map();
  const names = new Set();
  for (const team of [...teams].sort((a, b) => a.name.localeCompare(b.name))) {
    const { name, slug, id } = team;
    if (team.privacy !== "closed" || !parents.has(team.parent?.id) || parents.has(id) || id === hiatus.id
        || !/ Review$/i.test(name) || name !== name.trim() || /[,\r\n]/.test(name)
        || [name, slug].some(value => protectedTeam(value) || groupingTeam(value))) continue;
    if (names.has(name.toLowerCase())) throw new Error(`Ambiguous review team name: ${name}.`);
    names.add(name.toLowerCase());
    review.set(name, team);
  }
  const activeReview = new Set(review.keys());
  const descendants = new Map(teams.filter((team) => ancestor(team, developers.id)).map((team) => [team.slug, team]));
  return { developers, hiatus, review, activeReview, descendants };
}

export async function readMembership(request, config, catalog, author, kind = "review") {
  async function membership(team) {
    const members = await paginate(request, `/orgs/${config.owner}/teams/${team.slug}/members`);
    const matches = members.filter((member) => member.id === author.id);
    const user = matches.find(({ inherited }) => inherited === false) ?? matches[0];
    if (user && typeof user.inherited !== "boolean") {
      throw new Error("GitHub did not identify whether team membership is direct or inherited.");
    }
    return user ? user.inherited ? "inherited" : "direct" : "absent";
  }

  const [developers, hiatus] = await Promise.all([membership(catalog.developers), membership(catalog.hiatus)]);
  const review = [];
  const descendants = [];
  if (kind === "review") {
    for (const [label, team] of catalog.review) {
      if (await membership(team) === "direct") review.push(label);
    }
  } else if (kind === "hiatus") {
    for (const [slug, team] of catalog.descendants) {
      if (await membership(team) === "direct") descendants.push(slug);
    }
  }
  return { developers, hiatus, review, descendants };
}

export function validateTeamSelection(catalog, kind, selection, current) {
  if (current.developers === "absent" && current.hiatus === "absent") {
    throw new InvalidTeamRequest("You must be on Developers or Developers on Hiatus to make this request.");
  }
  if (kind === "review") {
    const missing = selection.find((label) => !catalog.review.has(label));
    if (missing) throw new InvalidTeamRequest(`${missing} is unavailable in this organization.`);
    if (current.hiatus !== "absent" && current.developers !== "direct"
        && selection.some((label) => catalog.activeReview.has(label) && !current.review.includes(label))) {
      throw new InvalidTeamRequest("Return from hiatus before joining review teams that grant Developers access.");
    }
    return;
  }
  if (selection[0] === HIATUS_OPTIONS[1]
      && (current.hiatus === "inherited" || (current.hiatus === "absent" && current.developers !== "direct"))) {
    throw new InvalidTeamRequest("You must be a direct member of Developers on Hiatus to return.");
  }
}

export function planMembership(catalog, kind, selection, current) {
  validateTeamSelection(catalog, kind, selection, current);
  const target = kind === "review" ? null : selection[0] === HIATUS_OPTIONS[0] ? "hiatus" : "developers";
  const source = target === "hiatus" ? "developers" : "hiatus";
  const add = kind === "review" ? selection.filter((label) => !current.review.includes(label))
    : current[target] === "direct" ? [] : [target];
  const remove = kind === "review" ? current.review.filter((label) => !selection.includes(label))
    : current[source] === "direct" ? [source] : [];
  const step = (label, direct) => {
    const team = kind === "review" ? catalog.review.get(label) : catalog[label];
    return { label, teamId: team.id ?? team.slug, direct };
  };
  const descendantRemovals = target === "hiatus" ? current.descendants.map((label) => ({
    label, teamId: catalog.descendants.get(label).id ?? label, direct: false, descendant: true,
  })) : [];
  return { target, source, steps: [...descendantRemovals, ...add.map((label) => step(label, true)), ...remove.map((label) => step(label, false))], next: 0 };
}

export async function reconcileMembership(request, config, catalog, author, kind, selection, current,
  plan = planMembership(catalog, kind, selection, current), checkpoint = async () => {}) {
  const pending = plan.steps.slice(plan.next);
  const resolve = ({ label, descendant }) => descendant ? catalog.descendants.get(label) : kind === "review" ? catalog.review.get(label) : catalog[label];
  for (const step of pending) {
    const team = resolve(step);
    if (!team || team.id !== step.teamId) throw new Error(`The approved team ${step.label} changed during the request.`);
  }
  for (const step of pending) {
    const { label, direct, descendant } = step;
    const team = resolve(step);
    const isDirect = descendant ? current.descendants.includes(label) : kind === "review" ? current.review.includes(label) : current[label] === "direct";
    const path = `/orgs/${config.owner}/teams/${team.slug}/memberships/${encodeURIComponent(author.login)}`;
    if (direct && !isDirect) {
      const membership = await request("PUT", path, { role: "member" });
      if (membership?.state !== "active") throw new Error(`GitHub did not activate membership in ${team.name}.`);
    } else if (!direct && isDirect) {
      try {
        await request("DELETE", path);
      } catch (error) {
        if (error.status !== 404) throw error;
      }
    }
    plan.next += 1;
    await checkpoint();
  }

  const actual = plan.steps.length ? await readMembership(request, config, catalog, author, kind) : current;
  const matches = kind === "review" ? actual.review.length === selection.length && selection.every((label) => actual.review.includes(label))
    : actual[plan.target] === "direct" && actual[plan.source] === "absent" && (plan.target !== "hiatus" || !actual.descendants.length);
  if (!matches) throw new Error("GitHub memberships do not yet match the request.");
}
