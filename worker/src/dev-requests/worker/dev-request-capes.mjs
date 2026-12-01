const IGN = /^[a-z0-9_]{1,16}$/i;

export class InvalidCapeRequest extends Error {}

export function readCapeForm(body) {
  const fields = new Map();
  for (const section of (body ?? "").split(/^### /m).slice(1)) {
    const newline = section.indexOf("\n");
    const heading = section.slice(0, newline).trim();
    if (fields.has(heading)) throw new InvalidCapeRequest("Keep each cape request form field once.");
    const value = section.slice(newline + 1).trim();
    fields.set(heading, value === "_No response_" ? "" : value);
  }
  const headings = ["Discord Username", "Minecraft IGN", "GTNH Roles"];
  if (fields.size !== headings.length || headings.some((heading) => !fields.has(heading))) {
    throw new InvalidCapeRequest("Use the cape request form and keep its three field headings.");
  }
  const ign = fields.get("Minecraft IGN");
  const discord = fields.get("Discord Username");
  if (!IGN.test(ign)) throw new InvalidCapeRequest("Minecraft IGN must contain 1–16 letters, numbers, or underscores.");
  if (discord.length > 100 || /[\x00-\x1f\x7f`]/.test(discord)) {
    throw new InvalidCapeRequest("Enter a single-line Discord username of up to 100 characters without backticks.");
  }
  if (fields.get("GTNH Roles") !== "GTNH Developer") throw new InvalidCapeRequest("Select GTNH Developer.");
  return { ign, discord };
}

export function capeIssueBody({ ign, discord }, login) {
  return [
    "### Discord Username", "", discord || "_No response_", "",
    "### Minecraft IGN", "", ign, "",
    "### GTNH Roles", "", "GTNH Developer", "",
    "### GitHub Username", "", login,
  ].join("\n");
}

export async function issueRevision(issue) {
  const text = JSON.stringify([issue.id, issue.title, issue.body]);
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
