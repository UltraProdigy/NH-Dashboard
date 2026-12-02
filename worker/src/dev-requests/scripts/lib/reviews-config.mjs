const teamPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const repositoryPattern = /^[A-Za-z0-9._-]+$/;

function check(condition, message) {
  if (!condition) {
    throw new Error(`config/reviews.jsonc ${message}`);
  }
}

export function validateReviewsConfig(value) {
  check(value !== null && typeof value === "object" && !Array.isArray(value), "must contain an object of team slugs.");

  const teams = {};
  for (const [team, repositories] of Object.entries(value)) {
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
  return teams;
}

export function reviewTeamsFor(config, repositoryName) {
  const name = repositoryName.toLowerCase();
  return Object.keys(config).filter((team) => config[team].includes(name));
}
