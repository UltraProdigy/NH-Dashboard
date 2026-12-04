const teamPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const repositoryPattern = /^[A-Za-z0-9._-]+$/;
const loginPattern = /^[A-Za-z0-9-]+(\[bot\])?$/;

function check(condition, message) {
  if (!condition) {
    throw new Error(`config/reviews.jsonc ${message}`);
  }
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

export function validateReviewsConfig(value) {
  check(isObject(value), "must contain an object.");
  const unknown = Object.keys(value).filter((key) => key !== "teams" && key !== "ignoredAuthors");
  check(!unknown.length, `has unknown key "${unknown[0]}".`);
  const { teams: teamConfig = {}, ignoredAuthors: authorConfig = [] } = value;
  check(isObject(teamConfig), "teams must be an object of team slugs.");
  check(Array.isArray(authorConfig), "ignoredAuthors must be a list of usernames.");

  const ignoredAuthors = [];
  for (const author of authorConfig) {
    check(typeof author === "string" && loginPattern.test(author), `ignoredAuthors has "${author}", which is not a username.`);
    const login = author.toLowerCase();
    check(!ignoredAuthors.includes(login), `ignoredAuthors lists "${author}" twice.`);
    ignoredAuthors.push(login);
  }

  const teams = {};
  for (const [team, repositories] of Object.entries(teamConfig)) {
    check(teamPattern.test(team), `"${team}" is not a team slug.`);
    const slug = team.toLowerCase();
    check(!(slug in teams), `lists the team "${team}" twice.`);
    check(Array.isArray(repositories) && repositories.length > 0, `"${team}" must list at least one repository.`);

    const names = [];
    for (const repository of repositories) {
      check(typeof repository === "string" && repositoryPattern.test(repository), `"${team}" has "${repository}", which is not a repository name.`);
      const name = repository.toLowerCase();
      check(!names.includes(name), `"${team}" lists "${repository}" twice.`);
      names.push(name);
    }
    teams[slug] = names;
  }
  return { teams, ignoredAuthors };
}

export function reviewTeamsFor(config, repositoryName) {
  const name = repositoryName.toLowerCase();
  return Object.keys(config.teams).filter((team) => config.teams[team].includes(name));
}

export function isIgnoredAuthor(config, login) {
  return typeof login === "string" && config.ignoredAuthors.includes(login.toLowerCase());
}
