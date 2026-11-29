/**
 * Every row the folded panels need, read once per recompute.
 *
 * A fold reads its tables from here instead of querying D1 itself, so a full
 * build costs one scan of each table rather than one per figure, and a second
 * view of the same numbers costs no reads at all.
 *
 * Read through the scoped handle, so excluded repos are gone before any fold
 * sees them.
 */

const COLUMNS = {
  pull_requests: `repo, number, title, author, created_at, updated_at, merged_at,
    closed_at, state, additions, deletions, commits, comments, thumbs_up, thumbs_down,
    reviews_truncated, labels, assignees, review_requests`,
  reviews: "repo, pr_number, author, state, submitted_at",
  issues: `repo, number, title, author, created_at, updated_at, closed_at, state,
    state_reason, labels, assignees, comments, first_response_at, first_responder,
    response_unknown, closed_by, closer_known, closed_via_kind, closed_via_repo,
    closed_via_number, closed_via_author`,
};

export const LOADABLE = Object.keys(COLUMNS);

// One table at a time, so only one response is in flight on top of the rows
// already parsed.
export async function loadRows(db, tables) {
  const out = {};
  for (const t of tables) out[t] = (await db.prepare(`SELECT ${COLUMNS[t]} FROM ${t}`).all()).results;
  return out;
}
