# Calculations

How every figure on the dashboard is measured. Search for the label you see on
screen (the **On screen** lines) or the payload field name.

Each entry names its source file. Entries use this shape where it applies:

| Field | Meaning |
|---|---|
| **Shows** | What the number claims to be |
| **Numerator** | What is counted, and which timestamp dates it |
| **Denominator** | What it is divided by; "none" means it is a count |
| **Excluded** | Left out of both halves |
| **Empty case** | What renders on an empty sample |

**Contents** — [Global conventions](#global-conventions) ·
[Shared primitives](#shared-primitives) ·
[What the stores contain](#what-the-stores-contain) ·
[Pull request metrics](#pull-request-metrics) ·
[Contributor metrics](#contributor-metrics) ·
[Issue metrics](#issue-metrics) ·
[Repo activity metrics](#repo-activity-metrics) ·
[Drilldown metrics](#drilldown-metrics) ·
[CI health metrics](#ci-health-metrics) ·
[Repository state panels](#repository-state-panels) ·
[Label metrics](#label-metrics) ·
[Browser-side calculations](#browser-side-calculations) ·
[Org Search](#org-search) ·
[Custom Properties](#custom-properties) ·
[Known biases and blind spots](#known-biases-and-blind-spots) ·
[Change log](#change-log)

---

## Global conventions

These hold everywhere unless an entry says otherwise.

### Bots

`BOT_PATTERN` in `src/shared/contributor-rules.js` (re-exported from
`src/config.js`): a login is a bot if it ends in `[bot]`, starts with
`dependabot`, `github-actions`, `renovate`, `codecov`, `mergify` or `stale`, or
is null/empty (deleted accounts). `isBotSql` is the SQL twin, generated from
the same prefix list; the analytics parity test runs both over every login in
the seed.

| Bots excluded from | Bots included in |
|---|---|
| Every author, reviewer, reporter, responder, closer, fixer and assignee count | Raw PR and issue totals |
| Distinct-people sets (active authors, reporters, reviewers) | Merge and close timings |
| First review timestamp (a bot comment is not a review) | Comment and reaction counts (GitHub totals) |
| First response timestamp (a bot reply is not an answer) | Repo activity `opened` and concentration |
| PR-creation heatmap | Org Search |

"How many PRs were opened" counts bots; "how many people opened PRs" does not.

### Time windows

`WINDOWS` in `src/panels/contributors.js`, imported by every panel.

| id | Label | Days |
|---|---|---|
| 2026-10-24 | Predicted release tag | A standalone `1.7.10` is treated as the Minecraft version and never bumped, so `2.3.92-1.7.10` predicts `2.3.93-1.7.10` rather than `2.3.92-1.7.11`. |
| `all` | All time | — |
| `m1` | 1 month | 30 |
| `m3` | 3 months | 90 |
| `m6` | 6 months | 180 |
| `y1` | 1 year | 365 |
| `y2` | 2 years | 730 |
| `y5` | 5 years | 1825 |

```
window    = [now − days × 86,400,000, ∞)        all time = (−∞, ∞)
```

Month = 30 days, year = 365, so "3 months" is 90 days, not a calendar quarter.
Only monthly *buckets* use calendar months.

### Every event is dated by its own timestamp

The most important rule here. An event lands in the window containing the time
*it* happened, not when its parent was created.

| Event | Dated by |
|---|---|
| PR opened | `createdAt` |
| PR merged | `mergedAt` |
| PR closed unmerged | `closedAt`, falling back to `updatedAt` where not backfilled (drilldown uses `updatedAt` only — see Repo activity) |
| Issue opened | `createdAt` |
| Issue closed | `closedAt` |
| First response | `firstResponseAt` |
| Approval | reviewer's `submittedAt` |

So clearing a five-year-old backlog shows entirely in this period's `closed` and
not at all in its `opened`.

### Previous-period deltas

Each fixed window also accumulates the equal-length period before it,
`[now − 2×days, now − days)`; "vs. previous" compares against that. All time has
no previous period, so its deltas are absent, not zero. `periodsFor()` in
`src/panels/issueMetrics.js`, inline in `src/panels/analytics.js`.

### Null versus zero

- **0** — looked, and the answer is none
- **null**, rendered `—` — nothing to compute from: an empty sample or a field
  not yet backfilled

Medians, percentiles and shares are null on an empty sample. `medianPRLines` is
null (not 0) when no PR in the window has diff data.

### Rounding

Applied at the end of a calculation, never partway.

- `round1` — 1 dp; hours and minutes
- `round3` — 3 dp; shares (rendered as whole percentages)
- Org-wide CI projections — whole numbers

### Timezone

UTC throughout: GitHub's ISO-8601 UTC timestamps, day keys are their first ten
characters, and the browser renders in UTC. No local timezone is consulted.

---

## Shared primitives

### Percentile — nearest rank, no interpolation

`src/shared/analytics-rules.js`; used by `analytics`, `issueMetrics`,
`drilldown` and the Worker.

```
pct(sorted, p):
  if empty -> null
  i = min(floor(p/100 × n), n − 1)
  return sorted[i]
```

Input sorted ascending. `p = 50` is the median, `p = 90` is p90. On an even
sample the median is the **upper** middle value, not the mean of the two.

**SQL.** `pctRankSql` ranks with `ROW_NUMBER() OVER (ORDER BY value)` against
`COUNT(*) OVER ()` and takes the row with

```
rank = 1 + min(n − 1, CAST(n × p/100 AS INTEGER))
```

`CAST` truncates, which equals `floor` for non-negative values, and the fraction
is the same double JS computes, so the two agree exactly.

**Several overlapping periods at once** (the thirteen Analytics slices): build
the set once, keep a running count per period, and take the first row where it
reaches the rank:

```
k_i          = SUM(row in period i) OVER (ORDER BY value ROWS UNBOUNDED PRECEDING)
percentile_i = MIN(value) WHERE k_i = rank_i          # period i non-empty
```

The frame must be `ROWS`: the default `RANGE` lumps tied values together, so the
count jumps past a rank inside a tie and nothing matches.

### Median

```
median(values) = round1(pct(sort_ascending(values), 50))
```

The mean is never used for PR size, merge time, response time or close time;
one regenerated file drags a mean past every real value. The only deliberate
mean is `meanRunMinutes` (CI).

### Week key

Monday-start ISO week, matching GitHub. `src/shared/analytics-rules.js`.

```
t        = date at UTC midnight
dow      = (UTC weekday of t + 6) mod 7        # Monday = 0
t        = t + (3 − dow) days                  # that week's Thursday
firstThu = 4 January of t's year
week     = 1 + round((t − firstThu) / 7 days)
key      = "<year of t>-W<week, 2 digits>"
```

The Thursday shift fixes weeks straddling New Year. Keys sort chronologically.
`weekKeySql` spells out the same steps with `date()`/`julianday()`;
`strftime('%Y-%W')` is **not** equivalent (counts from the first Sunday and
disagrees at about every other year boundary). The parity test checks every day
2005–2035.

### Month and day keys

```
monthKey = "<UTC year>-<UTC month, 2 digits>"
dayKey   = first 10 chars of the ISO string       # "2026-08-24"
```

Both sort chronologically. Monthly buckets are the one place calendar months
are used.

### Duration in hours

```
hours(from, to) = (epoch_seconds(to) − epoch_seconds(from)) / 3600
```

Whole seconds, not `julianday` differences, whose float error can reorder
near-equal rows and so move a percentile. GitHub timestamps are whole seconds
(asserted by the parity test), so this is exact.

### Timestamp vs. period boundary (SQL)

Stored timestamps are fixed-width `YYYY-MM-DDTHH:MM:SSZ`, so a window test is a
string comparison against a bound ceiled to the second:

```
isoBound(ms) = ISO of ceil(ms / 1000) s
t×1000 ≥ bound  ⟺  t ≥ ceil(bound/1000)
t×1000 < bound  ⟺  t < ceil(bound/1000)
```

Both hold whether or not the bound is on a whole second, so one value serves
both ends. Without the ceiling the boundary second compares backwards (`Z` sorts
after `.`). Parity tests assert the equivalence at ±1 ms and that no compared
column has a fraction or varies in width.

Not `CAST(strftime('%s', col) AS INTEGER)`: correct, but 43 ms per query vs 7 ms.
If `strftime` is ever used for comparison the `CAST` is mandatory — SQLite sorts
all TEXT above all numbers, so an uncast comparison is constant (always true or
always false) and looks like a working query.

### Age and staleness

```
ageDays   = floor((now − createdAt) / 86,400,000)
staleDays = floor((now − updatedAt) / 86,400,000)     # null without updatedAt
```

`now` is the build start, not the reader's clock.

### Backlog age buckets

`src/shared/analytics-rules.js`, re-exported from `src/panels/analytics.js`,
shared by every panel that buckets by age so org totals equal the sum of repos.

| Bucket | Days |
|---|---|
| `< 1 week` | < 7 |
| `1–4 weeks` | 7–29 |
| `1–3 months` | 30–89 |
| `3–12 months` | 90–364 |
| `> 1 year` | ≥ 365 |

First bucket whose `max` the value is strictly below; overflow goes to the last.
Also used for staleness (days since update) on cards that offer both.

### Top-N lists (people and repos)

`topRepos`, `topAuthors`, `topReviewers` (Analytics), the six `top*` lists per
Issue window, the by-contributor table, and every "top N by count" list.

```
sort by count desc, then key (login or repo) asc; take first n
```

The key tiebreak makes the order deterministic and reproducible in SQL; without
it ties come out in store order. It matters: in the 1-month by-contributor
window 256 people tie at involvement 1 for 74 slots (the tiebreak changed 53 of
200 rows there, 79 across all windows), and on the Issue lists 8 of 42 lists
changed, 6 in membership. Strings compare with `<`, not `localeCompare`, so
locale cannot change the result.

### Top-N lists of issues

`oldest`, `quietest`, `ignored` (triage snapshot) and `mostDiscussed`.

```
sort by metric desc, then repo asc, then number asc; take first n
```

`(repo, number)` is the primary key, so the order is total. It bites here
because the first three rank on whole days (e.g. nine open issues share the
boundary age of `oldest` for six slots), and 723 issue pairs share
`(comments, number)`. Per-repo issue rows: `open` desc, `total` desc, repo name
(seven repo pairs tie on both counts).

### First of two same-second events

Used by `newReporters` and `newContributors` to decide "first ever".

```
earliest createdAt, then smallest "repo#number" as a string
```

A **string** comparison (`t#9` > `t#10`), deliberately; GitHub stamps to the
second and some authors filed two items in one second, which once made
first-time reporters exceed reporters. The parity test constructs a digit-count
case since none exists in the store.

---

## What the stores contain

Decided at ingest and only counted later.

### Traffic views and clones

`src/ingest/traffic.js`. `GET /repos/{repo}/traffic/views` and `/clones` (each
returns the full retained window). One row per `repo + UTC date` with `views`,
`viewUniques`, `clones`, `cloneUniques`.

- **Keyed, not appended** — a later reading of a day replaces the earlier one,
  so overlapping runs are idempotent.
- **Today is discarded** — partial. Only closed days are stored.
- **Yesterday may be low** — GitHub lags hours; the next run overwrites it.
- **No traffic, no row** — absent = zero, so rows < repos × days.
- **Uniques do not sum** — daily uniques summed over a week is an upper bound on
  reach. Only `views` and `clones` add across days.
- **Clones are not people** — CI can produce huge clones against few uniques;
  `cloneUniques` is the useful signal.
- **Excluded repos** (`NH_INGEST_EXCLUDE`) are never requested, so their traffic
  can never be backfilled.

### First response on an issue

`src/ingest/issues.js` (GraphQL) and `src/ingest/issuesBulk.js` (REST bulk).

```
firstResponseAt, firstResponder = first comment (creation order) whose author is
                                  not null, not the issue author, not a bot
```

- GraphQL reads `COMMENT_SAMPLE = 10` comments. No qualifying reply in those and
  more than 10 comments → `responseUnknown: true`, a third state dropped from
  **both** sides of every answered/unanswered figure.
- REST bulk streams every comment, so it never sets `responseUnknown`; it keeps
  up to `CANDIDATES = 3` early commenters and filters the reporter at merge.
- Response medians cover issues with a known response only; never-answered
  issues go to `neverAnswered`.

### Who closed an issue

`closure()` in `src/ingest/issues.js`; read by `closerOf`/`fixerOf`/`closingPR`
in `src/panels/issueMetrics.js`. Both are counted, separately:

- **`closedBy`, the closer** — actor on the last `CLOSED_EVENT` (`last: 1`, so
  only the close that stuck).
- **`closedVia`, the fixer** — author of the closing PR, if the event names one.

`closerKnown` is `true` from GraphQL and `false` from REST bulk (REST only
returns `closed_by` per issue). Any closed record without `closerKnown === true`
counts as `unknownCloser`, which every close-count card shows alongside.

### Close reason

GitHub's `stateReason`. `UNRESOLVED = {NOT_PLANNED, DUPLICATE}`; everything
else, including null, is completed. Null is also counted as `unknownReason`
(currently never fires; GitHub backfilled `COMPLETED`). New reasons GitHub adds
will count as completed until the set is updated.

### Approvals

One per reviewer per PR, dated by that reviewer's **earliest** approval.
Exception: the contributor drilldown's review queue uses each reviewer's
**latest** verdict (current state of the review).

- `reviews(first: 50)` per PR; more sets `reviewsTruncated`, counted by the
  contributors panel and warned at build. Approvals on those PRs are floors.
- Reviews by deleted accounts (null author) count toward no one and are
  excluded from totals (2 approvals, 31 reviews today).

### Labels

GraphQL issue walk: `LABEL_SAMPLE = 15` per issue, sets `labelsTruncated` if
more. REST bulk: all labels. PRs: `labels(first: 10)`.

### Reactions

PR reactions are ingested; issue reactions are not (GitHub's abuse limit refused
the query on the largest tracker). So PR 👍/👎 lists exist, and issue engagement
is comment count only.

### Search API cap

`searchIssues()` in `src/github/client.js` stops at 1,000 results (GitHub's
limit) and warns at build. Past that, counts are floors.

---

## Pull request metrics

Served from `worker/src/folds/analytics.js`, which computes every figure in JS
from the `pull_requests` and `reviews` rows the recompute reads once (see
`worker/src/rows.js`), taking the first-review, approver, changes-requested and
first-PR maps from `worker/src/folds/derive.js`. `worker/src/panels/analytics.js` is the same panel in
SQL, kept as the reference: `worker/test/read-once.parity.test.js` requires the
two to produce byte-identical JSON on the production export.
`src/panels/analytics.js` is the old Node build over the PR store; where it
differs it is noted below.

Where the SQL and the fold have to agree on a detail, the fold follows the SQL:
approvals and active reviewers count reviews whose PR row is missing, and
*Needed changes first* has no self-exclusion.

### Totals (all time)

| Figure | Rule |
|---|---|
| `prs` | Records with `createdAt` |
| `merged` | `mergedAt` set |
| `open` | no `mergedAt`, `state = OPEN` |
| `closed` | the rest |
| `approvals` | Σ over PRs of distinct non-bot approvers |
| `contributors` | distinct non-bot authors |
| `repos` | distinct repos with ≥ 1 PR |
| `firstPR` | earliest first-PR timestamp across authors |

`merged + open + closed = prs` by construction.

### Time to merge

On screen: *Median time to merge*, *Median to merge*, *To merge (median)*,
*To merge (p90)*, *p90 to merge*

```
mergeHours       = (mergedAt − createdAt) / 3,600,000     # merged PRs
medianMergeHours = pct(mergeHours, 50)
p90MergeHours    = pct(mergeHours, 90)
```

Dated by `mergedAt`. Bots included. Null when empty; `mergeN` is the sample
size.

> **Tiles and charts disagree by design.** The window figure dates each sample by
> `mergedAt` ("PRs merged this period took N hours"). The time series puts the
> same sample in the bucket containing `createdAt` ("PRs opened this week took N
> hours"). A chart point and a tile differing is almost always this.

### Time to first review

On screen: *Median first review*, *To first review (median)*

```
firstReviewAt   = earliest submittedAt of a review by neither a bot nor the PR author
firstReviewHours = (firstReviewAt − createdAt) / 3,600,000
```

Any verdict counts. Null when empty; `reviewN` is the sample size. **Dated by
`createdAt`**, the one deliberate exception to the event-timestamp rule: it is a
property of the PR's opening.

### Merge rate

On screen: *Merge rate*, *Merged share*

```
mergeRate = merged / (merged + closed)          # null if both 0
```

Denominator is PRs that reached an outcome in the period, each dated by its own
event. Still-open PRs are in neither half.

### Approved share and unapproved merges

On screen: *Approved before merge*, *Merged with an approval*, *Merged without
approval*, *Merged unapproved*

```
approvedShare    = mergedWithApproval / merged   # null if merged = 0
unapprovedMerges = merged − mergedWithApproval
```

`mergedWithApproval` = merged PRs with ≥ 1 non-bot approval **at any time**,
including after the merge (rare). Dated by `mergedAt`.

### Review concentration

On screen: *Top-5 reviewer share* (tinted red above 60%, amber above 40%)

```
reviewConcentration = Σ approvals of top 5 reviewers / Σ approvals of all reviewers
```

Bots excluded. Null when nobody approved. Ties at fifth place follow the Top-N
tiebreak.

### PR size

On screen: *Median PR size*, *Lines added*, *Lines removed*, *Lines changed*

```
lines(pr)     = additions + deletions
medianPRLines = pct(lines, 50)
p90PRLines    = pct(lines, 90)
linesChanged  = Σ additions + Σ deletions
```

PRs without numeric `additions` (ingested before diff fields) are **skipped**,
not zero; `sizedPRs` is the sample size. Diff size and commits are dated by
`createdAt`, so lines per PR divides two figures over the same PRs.
`changedFiles` is carried only as a sanity check, not aggregated.

### Changes-requested share

On screen: *Needed changes first*

```
changesRequestedShare = mergedAfterChanges / merged    # null if merged = 0
```

`mergedAfterChanges` = merged PRs with ≥ 1 non-bot `CHANGES_REQUESTED` review at
any time, dated by `mergedAt`. Same denominator as `approvedShare` so they read
together. GitHub forbids self changes-requested, so no self-exclusion is needed.
Whether a PR was sent back, not how often (94% never are).

### Time to abandon

On screen: *Median to abandon*

```
abandonHours       = closedAt − createdAt     # state CLOSED, no mergedAt
medianAbandonHours = pct(abandonHours, 50)
```

Dated by `closedAt`. Only records carrying `closedAt` count, so an
un-backfilled store gives null; `abandonedWithTime` is the sample size. Counts
(`closed`, closed side of the volume series) fall back to `updatedAt`; this
median does not, since `updatedAt` overstates by any post-close comments.

### PR size buckets

On screen: *PR size* card

```
XS < 10 · S 10–49 · M 50–249 · L 250–999 · XL 1000+     (lines)

per bucket:  prs, merged, mergeRate = merged / prs
             medianMergeH, p90MergeH over merged PRs only
```

All PRs with diff data go in the counts; only merged ones in the percentiles,
so `mergeRate` can fall while medians stay flat. No diff data → skipped. Empty
bucket → null medians. All time, not windowed. Buckets not means (mean ≈ 990
lines vs median 26; largest PR 1.9M lines).

### Active authors, reviewers, repos, new contributors

On screen: *Active authors*, *Active reviewers*, *Reviewers active*,
*First-time contributors*, *First-time authors*, *First-time*

| Figure | Rule |
|---|---|
| `activeAuthors` | distinct non-bot logins that opened a PR in the period |
| `activeReviewers` | distinct non-bot logins that gave a first approval in the period |
| `activeRepos` | distinct repos with a PR opened in the period |
| `newContributors` | PRs opened in the period that were the author's first ever |

First ever: per non-bot author, earliest `createdAt`, ties by `repo#number`
string (see *First of two same-second events*).

### Open backlog

On screen: *Open backlog*, *Open PRs*

Over PRs with `state = OPEN` and no `mergedAt`; not windowed.

| Figure | Rule |
|---|---|
| `total` | open PRs |
| `unreviewed` | no `firstReviewAt` |
| `buckets` | by `ageDays`, shared buckets |
| `oldest` | 25 highest `ageDays` |

Whole-day ages tie often, so the list is ordered by `createdAt`, then repo,
then PR number. The old Node build leaves ties in store order.

### Time series buckets

On screen: *PR volume*, *Review latency*, *Contributor growth*

Day, week and month granularity, same fields. Each PR contributes to two
buckets:

1. Bucket of `createdAt`: `opened`, author into the author set, `newAuthors` if
   first ever, and its merge and first-review hours into the samples.
2. Bucket of its end (`mergedAt`, or close time if unmerged): `merged` or
   `closed`.

So `merged` is not a subset of `opened` within a bucket.

| Field | Rule |
|---|---|
| `opened`, `merged`, `closed` | as above |
| `authors` | distinct non-bot authors |
| `newAuthors` | first-ever PRs opened |
| `mergeMedianH`, `mergeP90H` | percentiles of the bucket's merge hours |
| `reviewMedianH` | median of its first-review hours |
| `mergeN`, `reviewN` | sample sizes |
| `t` | earliest timestamp in the bucket, for sorting |

Daily buckets go back `DAY_SERIES_DAYS = 730` only (all time would be ~4,300
buckets); `series.dayFrom` carries the
limit and the frontend states it.

### Activity heatmap

On screen: *When PRs open*

```
heat[weekday][hour] = PRs created     weekday = (UTC weekday + 6) mod 7  (Mon = 0)
shade = count / max(cells)            # in the browser
```

Bots excluded; last 365 days only; ignores the window control.

### Most grossing

On screen: *Most grossing*

`src/panels/grossing.js`. Three all-time lists: most commented, most 👍, most 👎.

```
keep entries with field > 0; sort by field desc, then PR number desc; take n
```

n = 5 on a repo drilldown, 10 on the org card (a top 5 across ~1,400 repos is
mostly one repo). Never windowed (a windowed
version would be ~9 MB and mostly empty). Zero-count entries are dropped, not
padded.

---

## Contributor metrics

`src/panels/contributors.js`; active days in `src/panels/activeDays.js`.

Served from `worker/src/folds/contributors.js`, which computes every figure in
JS from the `pull_requests`, `reviews` and `issues` rows the recompute reads
once, taking approvals from the shared approver lists in
`worker/src/folds/derive.js`. `worker/src/panels/contributors.js` is the same
panel in SQL, kept as the reference: `worker/test/read-once.parity.test.js`
requires byte-identical JSON on the production export. The fold follows the
SQL: window bounds keep their milliseconds, and an approval without a
`submitted_at` still counts towards the all-time total.

### Per-window counts

| Field | Counted when | Dated by |
|---|---|---|
| `prs` | they opened a PR | `createdAt` |
| `merged` | a PR of theirs merged | `mergedAt` |
| `approvals` | they approved a PR | their earliest approval |

An event is added to every window with `days == null or ageDays ≤ days`, where
`ageDays = (now − t) / 86,400,000`. This is `≤`, while analytics uses `≥ from`:
the boundary differs by one tick between the panels.

`firstSeen`/`lastSeen` (On screen: *First PR*, *Last active*) = min/max over PRs,
merges and approvals, **not** issues. A drilldown's `first`/`last` (*Active
since*) include issues, so they can differ for a triager.

### Leaderboard ordering

On screen: *Leaderboard*

```
w = selected window (1m, 6m, all, …)
rank by w.prs + w.approvals desc, then login asc
show if w.prs + w.approvals ≥ min activity slider
```

An unweighted sum of acts, over the window the toolbar is on. The panel still
arrives in all-time order (`byActivityThenLogin`; the local build also drops
anyone under `CONTRIBUTOR_MIN_ACTIVITY` all-time, default 0); `contributorRows()` in
`web/js/contributor-data.js` re-ranks it for the selected window. Clicking a
column in the expanded table overrides this order.

### Active days

On screen: the active-days share on Leaderboard and drilldown

A UTC calendar day on which the person did at least one of: opened a PR,
submitted a review (any verdict), filed an issue, was first responder on an
issue, closed an issue, or authored the PR that closed an issue. Their own PR
being merged by someone else does **not** count. Days are deduplicated.

```
fixed window:  days  = active days ≥ today − N
               denom = N
all time:      days  = all active days
               denom = (today − first active day) + 1
activeShare = days / denom                  # ≤ 100% by construction
```

The period always runs to **today**, never to the last active day, so time
away counts against the share (dividing by `last − first` gave a one-afternoon
contributor 100%). The denominator ships in the payload: `activeSpan` on a
drilldown record, `activeDenom` on a leaderboard row, read by `activeShare()` in
`web/js/format.js`.

### Gone quiet

On screen: *Gone quiet*

`web/js/modules/people.js`: `all.prs + all.approvals ≥ 20` and
`now − lastSeen > 180 days`. Both hardcoded.

### New faces

On screen: *New faces*

Contributors whose `firstSeen` falls in the card's own period, which is
separate from the page's.

---

## Issue metrics

Definitions live once in `src/panels/issueMetrics.js`, shared by the org panel,
the repo drilldown and the person drilldown.

The org panel is served from `worker/src/folds/issues.js`, which computes every
figure in JS from the `issues` rows the recompute reads once (see
`worker/src/rows.js`), using the parsed issue records and each reporter's first
issue from `worker/src/folds/derive.js`. `worker/src/panels/issues.js` is the
same panel in SQL, kept as the reference: `worker/test/read-once.parity.test.js`
requires the two to produce byte-identical JSON on the production export.

Where the SQL and the fold have to agree on a detail, the fold follows the SQL:
"no labels" and "no assignees" on the repo table and the window figures test
the stored text for exactly `[]`, and a series bucket whose closes all lack a
close reason reports `unresolved` as null, not 0.

### Tracker rollup (org or repo)

| Metric | On screen | Formula |
|---|---|---|
| `opened` | Opened, Issues filed | issues created in the period |
| `closed` | Closed, Issues closed | issues closed in the period (`closedAt`) |
| `completed` | Closed as completed | closed, `stateReason ∉ {NOT_PLANNED, DUPLICATE}` (null counts) |
| `notPlanned` | Closed as not planned | `stateReason = NOT_PLANNED` |
| `duplicate` | Closed as duplicate | `stateReason = DUPLICATE` |
| `unresolved` | Closed unresolved | `notPlanned + duplicate` |
| `net` | Net, Net backlog, Backlog moved | `opened − closed`; positive = backlog grew |
| `completedShare` | Completed share, Resolved share, Resolved rather than declined | `completed / closed`; null if `closed = 0` |
| `medianCloseHours` | Median time to close, To close (median), Median close | `pct(closeHours, 50)`, `closeHours = (closedAt − createdAt) / 3.6e6` |
| `p90CloseHours` | To close (p90) | `pct(closeHours, 90)` |
| `medianFirstResponseHours` | Median first response, To first response (median) | `pct(responseHours, 50)`, `responseHours = (firstResponseAt − createdAt) / 3.6e6` |
| `p90FirstResponseHours` | | `pct(responseHours, 90)` |
| `labeledShare` | Labeled on arrival | `labeled / opened`, over issues opened in the period |
| `unlabeled` | Unlabeled | `opened − labeled` |
| `answeredShare` | Answered share, Answered at all | `answered / (answered + unanswered)` |
| `neverAnswered` | Never answered | `unanswered` |
| `reporters` | Reporters, Distinct reporters | distinct non-bot authors of issues opened |
| `newReporters` | First-time reporters | issues opened that were the author's first ever |
| `responders` | People answering | distinct non-bot first responders |
| `responses` | First replies | first replies given |
| `closers` | People closing, Closers | distinct people who pressed close |
| `closedByPR` | Closed by a PR, Closes from a PR | closes done by a PR |
| `closedByHand` | Closed by hand | closes with a known actor and no PR |
| `unknownCloser` | Closer not recorded | closes the store cannot attribute |
| `assignees` | People assigned | distinct non-bot assignees on issues opened |
| `comments` | Comments | Σ comments on issues opened |
| `closedN`, `respondedN` | | sample sizes behind the medians |

`answeredShare` excludes `responseUnknown` records from both halves, so
`answered + unanswered` can be less than `opened`.

`closedByPR + closedByHand + unknownCloser = closed` by construction.

### Person rollup

Filing, answering, closing and fixing are kept separate.

| Metric | On screen | Formula |
|---|---|---|
| `filed` | Filed, Issues filed | issues they opened |
| `filedOpen` / `filedClosed` | Open filed | of those, open / closed |
| `filedCompleted` / `filedUnresolved` | | of the closed, by close reason |
| `acceptedShare` | Accepted, Accepted share | `filedCompleted / filedClosed` — a property of the reports, not the person |
| `filedLabeledShare` | | `filedLabeled / filed` |
| `filedAnswered` / `filedUnanswered` | | their reports that got a reply / never did |
| `answeredShare` | Their reports answered | `filedAnswered / (filedAnswered + filedUnanswered)` |
| `commentsReceived` | Comments received | Σ comments on issues they filed |
| `medianWaitHours`, `p90WaitHours` | Median wait for a reply, They waited | percentiles of how long **their** reports waited for a reply |
| `responses` | First replies given | first replies they gave on others' issues, dated by the reply |
| `medianResponseLagHours`, `p90ResponseLagHours` | Median reply lag, They answered in | issue age when they replied |
| `closed` | Closed by them | closes where they pressed the button (`closedAt`) |
| `closedCompleted` / `closedUnresolved` | | of those, by reason |
| `closedOwn` | | …of their own issues (not triage) |
| `closedForOthers` | …for others | `closed − closedOwn` |
| `closedByTheirPR` | Closed by their PR | they pressed close **and** their PR was the closer |
| `closedByHand` | | they pressed close, no PR |
| `medianCloseLagHours`, `p90CloseLagHours` | Median age at close | issue age when they closed it |
| `fixed` | | closed by a PR they authored, whoever pressed close |
| `assigned` / `assignedOpen` | Assigned, Assigned to them, Assigned, open | issues assigned to them / still open |
| `triage` | Triage acts | `responses + (closed − closedOwn)` |
| `involvement` | | `filed + responses + closed + fixed` |
| `repos` | Repos touched | distinct repos they touched an issue in |
| `filedRepos` | | distinct repos they filed in |
| `helped` | People helped | distinct other reporters they answered or closed for |

`triage` and `involvement` are unweighted sums of acts, for ranking.

One person can hold several roles on one issue (reporter and closer is common)
and is credited in each. The `_iclosed` log emits **one row per close**, noting
whether they pressed close, wrote the PR, or both.

Assignment has no date of its own, so it is dated by the issue's `createdAt`.

### Label groups

Labels follow `Prefix: Value`, split by `^([A-Za-z0-9][A-Za-z0-9 ]*):\s*(.+)$`;
non-matching labels go to `Other` with the full name.

Groups sort by `GROUP_ORDER = [Status, Bug, Type, Platform, Mod, Other]`, then
unlisted groups alphabetically, then open desc, then total desc. Label stats are
keyed by **repo and name**, never name alone, since each tracker has its own
taxonomy.

### Label table ordering

On screen: *Label mix* (Issues)

Per repo: group rank, group name, `open` desc, `total` desc, label name. The
name tiebreak decides 86 of 314 rows (tied on open and total within their
group). All comparisons use `<`, not `localeCompare`.

### Triage snapshot

On screen: *Triage state*, *Needs attention*, *Oldest open*, *Quietest*,
*Quiet for 3 months or more*

Not windowed; over all open issues.

| Figure | Rule |
|---|---|
| `open` | open issues |
| `unlabeled` | open, no labels |
| `unanswered` | open and `isUnanswered`: no `firstResponseAt` and not `responseUnknown` |
| `unassigned` | open, no assignees |
| `stale` | open, `staleDays ≥ ISSUE_STALE_DAYS` (90) |
| `ageBuckets` / `staleBuckets` | open by `ageDays` / `staleDays` |
| `oldest` | 40 highest `ageDays` |
| `quietest` | 40 highest `staleDays` |
| `ignored` | unanswered open, 40 highest `ageDays` |

Ties on `(repo, number)`. 90 days rather than 30 because a quiet month on this
modpack usually means waiting on a release.

### Per-repo issue stats

On screen: *Where the issues are*

| Figure | Rule |
|---|---|
| `total`, `open`, `closed` | all time |
| `unanswered`, `unlabeled`, `unassigned`, `stale` | **open issues only** |
| `closedByPR` | all-time closes by a PR |
| `prShare` | `round3(closedByPR / closed)`; null if `closed = 0` |
| `reporters`, `closers` | distinct non-bot logins, all time |
| `medianCloseHours`, `medianFirstResponseHours` | over the repo's full history |
| `last` | max `updatedAt` |

### Issue time series buckets

On screen: *Issue volume*, *Response and resolution*

Same granularities and 730-day daily limit as PRs. `opened` goes to the
`createdAt` bucket, `closed` to the `closedAt` bucket.

| Field | Rule |
|---|---|
| `opened`, `closed` | as above |
| `unresolved` | closes in the bucket with reason NOT_PLANNED or DUPLICATE |
| `net` | `opened − closed`; the only chart figure that can go negative |
| `reporters` | distinct non-bot authors of issues opened |
| `newReporters` | first-ever issues opened |
| `closeMedianH`, `closeP90H` | close-hour percentiles |
| `responseMedianH` | median first-response hours |
| `closeN`, `responseN` | sample sizes |

Latency samples go in the `createdAt` bucket, with the same tile-vs-chart caveat
as PRs.

### Most discussed

On screen: *Most discussed*

25 issues with the most comments, all time; zero-comment issues excluded; ties
by `(repo, number)`. Comments are the only issue engagement signal (see
Reactions).

### Per-label monthly series

Only for `ISSUE_LABEL_REPO` (the modpack), labels with `total ≥ SERIES_MIN` (20),
over the last `SERIES_MONTHS` (60) months:

```
cutoff = YYYY-MM of (now − 60 × 30.4 days)
cell   = [opened, closed]   # by month opened / month closed; empty months absent
```

Other repos' label counts are still available behind the picker.

### By-contributor table

On screen: *By contributor*, *Who files, answers and closes*

`PEOPLE_CAP = 200` rows per window, ranked by `involvement` desc, then login.
~6,400 participants total; at the cap the card says `top 200 of N`. Everyone
keeps a full drilldown.

---

## Repo activity metrics

`src/panels/repos.js`; one row per repo. Its per-window `opened`, `merged`,
`closed`, `mergeRate`, `approvals`, `people`, `reviewers` and
`medianMergeHours` use the analytics arithmetic, and agree with it exactly on
opened, merged, closed, approvals and the open PR total.

Served from `worker/src/folds/repos.js`, computed in JS from the rows the
recompute reads once, with approvals from the shared approver lists in
`worker/src/folds/derive.js`. `worker/src/panels/repos.js` is the same panel in
SQL, kept as the reference and held byte-identical by
`worker/test/read-once.parity.test.js`. *Unreviewed open PRs* follows the SQL:
any review with a `submitted_at` counts, a bot's or the author's included.

### Last activity and lifecycle

On screen: *Last activity*, *Lifecycle*, *Rung*

```
last     = max(PR createdAt, mergedAt, closedAt, issue createdAt, closedAt)
idleDays = floor((now − last) / 1 day)
```

A count of days; no denominator. `updatedAt` is excluded (a comment on an old PR
is not work on the repo); including it would shift the split from
124/74/64/37 to 133/70/60/36. No activity at all → `silent` (both
implementations, via the SQL LEFT JOIN null).

| Rung | Idle days | Repos |
|---|---|---|
| Active | < 30 | 124 |
| Slowing | 30–89 | 74 |
| Dormant | 90–364 | 64 |
| Silent | ≥ 365 | 37 |

Rungs reuse the `m1`/`m3`/`y1` spans.

### Closed PRs are dated by `closedAt` here

Falls back to `updatedAt` only where unbackfilled, matching analytics.
**`src/shared/drilldown-fold.js` still uses `updatedAt` alone**, so a repo's row
here and its drilldown can disagree on `closed`. Known divergence; the
drilldown should follow.

### Stale open PRs

On screen: *Stale PRs*, *Older than 6mo*, *Stale backlog*

```
staleOpenPRs = open PRs with now − createdAt ≥ 180 days
```

Count per repo, summable org-wide (66 across 35 repos today). Drafts count.

### Activity concentration

On screen: *Pulse* (Repo Activity)

```
activity      = opened + issuesOpened                         # per repo, per window
concentration = Σ activity of top 5 repos / Σ activity of all repos
```

Bots included. Null when the window has no activity. Top 5 to match *Review
concentration*. 59.9% over 3 months.

### Distinct people per repo

On screen: *Authors*, *Reviewers*

`people` = PR authors excluding bots; `reviewers` = approvers excluding bots but
**including** self-approval — the same rules as `drilldown-fold.js`. Since
`opened` counts bots and `people` does not, a Dependabot-heavy repo shows high
`opened` against low `people`.

---

## Drilldown metrics

`src/panels/drilldown.js`; one record per contributor and per repo. The PR
window summary uses the analytics arithmetic, so repos roll up into the org.

The picker index, coverage counts and schema keys are served from
`worker/src/folds/drilldown.js`, computed in JS from the rows the recompute
reads once (the shared approver lists, PR index and issue records in
`worker/src/folds/derive.js`). `worker/src/panels/drilldown.js` is the same
index in SQL, kept as the reference and held byte-identical by
`worker/test/read-once.parity.test.js`, which also adds a synthetic PR to prove
a login that is only a review requestee or only an assignee still gets a row.
The per-subject payloads are unchanged.

### `people` and `reviewers` depend on the subject

| Field | On a repo | On a contributor |
|---|---|---|
| `people` | distinct non-bot PR authors (*Contributors*) | distinct repos they opened PRs in (*Repos touched*) |
| `reviewers` | distinct approvers | distinct PR authors they approved for |

### Empty windows

A window with `opened = merged = closed = approvals = 0` is omitted from the
payload; the frontend fills in a blank. Issue side: empty means `involvement`
and `assigned` are 0 (person) or `opened`, `closed`, `responses` are 0 (repo).
An absent window means nothing happened, never missing data.

### Slim records

Full record if `substantial()`: ≥ 1 PR opened, or ≥ 1 all-time approval, or an
open PR, or ≥ 1 first response, or ≥ 1 issue closed, or ≥ 1 issue fixed, or
ever assigned, or **≥ 3 issues filed**, or anything currently in their review
queue or assignment log.

Otherwise slim: name, dates, active days and filed-issue log; no monthly
series, ranked-repo maps or partner lists. Slim people still count in every
aggregate and still get a page.

### Search index ranking

```
contributor = totalPRs + all-time approvals + (filed + responses + closed + fixed)
repo        = totalPRs + total issues filed
```

Issue involvement is included so triagers without PRs are not buried.

### Monthly series

PR series are **padded**: every month from the subject's first bucket to now,
quiet months `null` (→ zeroes). Issue series are **sparse** (only non-empty
months; the frontend fills gaps). `SERIES_MONTHS = 240` is a ceiling.

### Partner lists

On screen: *They approve*, *Approves their PRs*, *They help*, *Helped by*

All time only.

- `reviewsFor` — PR authors this person approved, excluding self and bot PRs
- `reviewedBy` — the mirror
- `helped` — reporters they answered, closed for or fixed for, excluding their
  own and bot-filed issues
- `helpedBy` — the mirror

### Backlogs

On screen: *Backlog*

Null when nothing is open. Beyond the org backlog fields:

| Field | Rule |
|---|---|
| `drafts` | open PRs with `draft === true` |
| `draftsKnown` | true only if every open PR has a non-null draft flag |

`draftsKnown` separates "no drafts" from "not yet ingested". The oldest-first
list is emitted in full so the Backlog filter searches everything.

### Field coverage

`prFieldCoverage` counts PR records carrying later-added fields, each over the
population where it is meaningful, only when that population is non-empty:

| Field | Counted over |
|---|---|
| `reviewRequests` | open PRs (GitHub deletes requests once the review lands) |
| `assignees` | all PRs |
| `labels` | all PRs |

`closerCoverage` = `{closed, unknown}` over the issue store.

**Live (D1) index:** `closerCoverage` and `issueData` match the build exactly
(`closer_known <> 1` over closed issues; `{closed: 23675, unknown: 0}`).
`prFieldCoverage` cannot. The Node store distinguishes `undefined` (never
asked) from `[]` on the three arrays; D1 declares the three arrays `NOT NULL DEFAULT '[]'`
and the handler writes them from every payload, so it reports `labels` and
`assignees` as `total` and `reviewRequests` as `openPRs`. Consequence: a row
written without labels reads as "no labels", not "never asked". Fixing it needs
a per-field `known` flag like `closer_known`/`response_unknown`; not done since
every payload carries these fields.

---

## CI health metrics

`src/panels/ciHealth.js` (API) and `worker/src/panels/ci-health.js` (D1), both
using the rules in `src/shared/ci-rules.js`.

**Sample:** the last `CI_RUN_SAMPLE = 20` **completed** runs per repo on the
**default branch**. That leaves out PR-triggered runs (the majority), so every
figure is a floor. The `branch=<default>` filter is what excludes them;
`exclude_pull_requests` does not (it only empties each run's `pull_requests`
array — identical 89,979-run sets on GT5-Unofficial either way, including all
57 `pull_request` runs). With the branch filter the sample is `push` and
`workflow_run` events only, and the SQL port filters on branch alone. Runs
triggered by other workflows *are* included (42 of 100 on GT5-Unofficial).

### Pass rate

On screen: *Pass rate*

```
decisive = conclusion ∈ {success, failure, timed_out, startup_failure}
passRate = success / decisive             # null if decisive = 0
failures = decisive − success
```

`cancelled`, `skipped`, `action_required` are in neither half (they reflect
people, not code). Null, not 0, when nothing was decisive.

### Run duration

On screen: *Median run*

```
duration = (updated_at − (run_started_at ?? created_at)) / 60,000   min
keep if finite, ≥ 0 and ≤ CI_MAX_RUN_MINUTES (360)
medianMinutes = s[floor(n/2)]         # upper middle, same as pct(·,50)
totalMinutes  = Σ kept durations;  timedRuns = count kept
```

**Why the ceiling.** Runs have no end timestamp: `/actions/runs` returns
`run_started_at` and `updated_at`, and only `/actions/runs/{id}/timing` has a
real duration, at one request per run. `updated_at` is last-touched
and GitHub bumps it long after (log expiry, artifact cleanup, re-runs). Three
EnderStorage runs of ~5 min read as ~580,000 min each, 99.99% of that repo's
time, inflating org `sampledMinutes` to 22.6M and `hoursPerMonth` to ~33,654.
360 is GitHub's per-job limit and sits in an empty band: across 201 sampled
runs the longest believable was 44.5 min and the shortest unbelievable exactly
1,440 (GitHub's 24-hour queued-job kill).

**Discarded, not clamped.** Dropped runs stay in `runs` and leave `timedRuns`.
Org-wide: 53 of 3,156 runs (1.7%) across 29 of 252 repos, holding 99.95% of the
old minutes; no repo loses all its durations.

**Wall-clock, not billable minutes.** Billing is per job (a matrix of 8 bills
~8×; macOS 10×, Windows 2×). The real figure costs one request per run,
~4,000 per build.

### Sample span

```
sampleSpanDays = (newest run start − oldest run start) / 86,400,000
```

Null with fewer than two runs or a non-positive span. Twenty runs can span two
days or two years; the span is what turns the sample into a rate.

### Org-wide projection

On screen: *Runs per month*, *Est. runs/month*, *Est. minutes/month*,
*Wall-clock hours per month*, *Average run*, *Actions load*

Per repo, skipping repos without `sampleSpanDays` or `timedRuns`:

```
perDay      = runs / sampleSpanDays
meanMinutes = totalMinutes / timedRuns          # deliberate mean: projecting a total

runsPerMonth    = round(Σ perDay × 30)
minutesPerMonth = round(Σ perDay × 30 × meanMinutes)
hoursPerMonth   = round1(minutesPerMonth / 60)
projectedFrom   = repos that contributed

sampledRuns    = Σ runs
sampledMinutes = Σ totalMinutes
meanRunMinutes = sampledMinutes / sampledRuns   # null if 0
passRate       = Σ success / Σ decisive
```

Month = 30 days. Not a bill, a total, or a job count (the endpoint returns runs,
not jobs).

`meanRunMinutes` divides by `sampledRuns`, not `timedRuns`, so discarded runs
bias the org mean **down** relative to per-repo means. Left as is to avoid
moving a number for an unrelated reason.

The "where the time goes" table in `web/js/modules/analytics.js` recomputes
`perDay` and `meanMinutes` itself; if it disagrees with the tiles, one copy has
drifted.

### The D1 version

Reads the `workflow_runs` table. Selection in SQL, arithmetic from `shared/ci-rules.js`, `summarizeOrg` reused
directly. Three things the SQL must reproduce explicitly:

```
median position   rank floor(n/2) + 1 over timed runs only   # discarded ≠ 0 minutes
sample span       null on one run                            # MAX − MIN = 0 would divide
sample cap        ORDER BY run_started_at DESC, run_id DESC  # same-second starts
```

Durations use `strftime` (arithmetic, which a string compare cannot do), with
the mandatory `CAST` to INTEGER. `worker/test/ci-health.parity.test.js` runs
both implementations over the same fixture — the only parity test comparing two
readings of one input rather than of one store.

---

## Repository state panels

Both have a SQL twin in `worker/src/panels/releases.js`. Shared rules are in
`src/shared/commit-rules.js` (paired with its SQL twin, as `issue-rules.js` is); `worker/test/releases.parity.test.js` checks
agreement. Where the SQL differs, it is because a webhook carries less than
GraphQL.

### Needs a release

On screen: *Needs a release*, *Last release*, *Released*

The live Worker and static build use `src/shared/release-range.js`.

1. Start with a published, non-draft stable release. Ignore both GitHub
   prereleases and tags ending in `-pre`, even after dev merges into master.
   Skip repos without a stable baseline. The static sweep still applies the
   stale-repo cutoff and `RELEASE_EXCLUDED_REPOS` before comparing.
2. In publication order, skip stable tags GitHub shows are off the default
   branch. Compare the stable tag SHA to the default HEAD SHA. Equal SHAs
   have no changes. A fix merged before publication can still be unreleased.
3. Page through the comparison. An exact count requires all `ahead_by` unique
   commits, including HEAD. Read PR associations in groups of 25. Apply the
   shared exclusions before testing `RELEASE_COMMIT_THRESHOLD` (1) again.
4. Sort by remaining commits descending. Release age is still measured from
   publication.

A partial comparison counts only inspected commits and shows a lower bound
(`≥`). An unknown range shows `?`. Missing PR data or a D1-only estimate
shows `≈`. D1 has no parent graph, so its fallback uses the tagged commit's
time when known and publication time otherwise. The live Worker stores the
classified comparison in `meta` per repo. A default push, stable release or
change to the base tag invalidates it. Verification retries incomplete ranges.

**Direct commits need two checks.** GitHub can say a commit has no PR for a
moment after its merge. So a commit with no PR only counts as direct for good
once a check at least 5 minutes after the first one agrees:

```
confirmed  =  directCommits > 0  and  now − first seen ≥ 5 min
```

Until then the range shows as `≈` and is checked again on the next tick. The
count uses the D1 estimate meanwhile when it has one, which knows the PR from
the merge webhook. A range saved without a first-seen time is checked once more.

**Snapshot lines.** A release on a snapshot's line (a 2.9.x patch made after
master moved to 2.10) isn't master's latest release, so it's left out before
picking the newest:

```
skip release r  if  ∃ snapshot row s for r.repo with
  s.series IS NOT NULL  and  r.tag_name GLOB s.series
  and  r.tag_name ≠ s.base_tag  and  r.published_at > s.since
```

The base tag stays in, so before master's first release past it nothing moves.
See **Snapshot lines**.

**Off the default branch.** A release whose tag is on a commit the default
branch doesn't have isn't master's latest either, snapshot or not. This catches
a 2.9.x patch released by hand. The tag's commit comes from the tag push
(`tag_commits`), and a missing commit only counts where the store can see:

```
skip release r  if  ∃ tag_commits t for r with
  t.committed_at ≥ repos.commits_since
  and  t.sha ∉ commits for r.repo
```

A tag with no recorded commit, a repo with no `commits_since`, or a tag older
than it counts as before.

**Shared exclusions.** The page removes excluded repos, then subtracts each
commit linked to a matching PR and, when **Exclude direct commits** is checked,
each direct commit. These sets do not overlap. An author must match exactly
and a title must contain the given text, both case-insensitively. Empty fields
are ignored. Unidentified PR commits still count.

The card sorts by the remaining count. Release all and the Needs a release
preset use the same rows. A later eligible commit only adds itself to the count.
Exclusions affect selection and counts. A release still tags the full commit.

### Predicted release tag

On screen: *Release all* dialog, *Releases & Tags*, *New tag*, *Bump*, *learned*, *Predictions kept as-is*

`web/js/release-tags.js`, used by `worker/src/release-manager.js` and by the
page itself (`web/js/releases.js`), so the browser and the Worker can't
disagree. The Release all dialog shows the Worker's prediction as it comes.

**Last tag** is the newest non-draft release by `publishedAt` (including prereleases) whose tag has a
number in it. If no release qualifies, it is the newest tag by commit date.
Releases come first because every tag here becomes a release, and a release's
publication time also covers a draft published later.
Tags with no digits at all, such as `latest`, are skipped.

**Default branch.** Stable tags on other branches and snapshot patches
are skipped. Once a stable tag establishes the version series, a more recently
published prerelease in that series may supply the version even on dev.
For stable `1.2.4` followed by dev `1.2.7-pre`, the prediction is `1.2.8`.
Preview and preflight use the same selection. The target remains the default
HEAD. The preview reads up to 100 recent releases and flags failed comparisons.

**On a branch other than the default** (a branch typed on Releases & Tags), the
last tag is instead the newest tag on that branch's history: the first commit,
walking back from the branch's HEAD, that a version tag points to. An
annotated tag counts at the commit it points to. Up to 300 tags (newest by
commit date) and the newest 500 commits of the branch are read. If two tags
share the commit, the one with a release wins. If none of those commits has a
tag, it falls back to the repo-wide last tag above and the row says so. The
default branch typed in by name keeps the repo-wide last tag.

**For a repo in a snapshot**, a row loaded from that snapshot counts from the
snapshot's tag, and the repo-wide last tag skips the snapshot's line. See
**Snapshot lines**.

**Prediction.** A trailing `-pre` is dropped, then the tag is split into
numbers and the text between them. The last number goes up by one and
everything else is kept: zero padding, prefixes and suffixes. `1.7.10` on its
own (not part of a longer number) is the Minecraft version, not the mod's, so
it counts as text and is never bumped.

```
2.7.5         → 2.7.6
2.7.5-pre     → 2.7.6
5.09.54.243   → 5.09.54.244
1.1.71-GTNH   → 1.1.72-GTNH
rv3-beta-1091-GTNH → rv3-beta-1092-GTNH
2.3.92-1.7.10 → 2.3.93-1.7.10
```

A tag and its `-pre` variant both reserve the number for a stable suggestion.
For example, if `2.7.6-pre` is already tagged, the suggestion after `2.7.5`
is `2.7.7`. The dialog lists skipped tags. An explicit tag can still be entered.

**Dated repos.** GT-New-Horizons-Modpack and Questbook-Releases are tagged by
date, not by counting up, and are hardcoded as `DATED_REPOS`. The last tag is
the newest release whose tag ends in a date (so `2.9.0-RC-2` is skipped), and
everything before that date is kept:

```
2.9.0-nightly-2026-10-21  → 2.9.0-nightly-<today>
today's already tagged    → 2.9.0-nightly-<today>-02, then -03, …
```

"Today" is the UTC date when the dialog opens. The same-day number is one past
the highest already tagged for that date, padded to two digits, as the
existing tags are. Nothing is learned for these repos.

**Learning.** Every release Release All makes is a row in `release_tag_feedback`.
Only rows where the admin ticked *prediction was wrong* are learned from. An
edit left unticked is taken as an intentional bump. For each repo, the newest
ticked correction that can be learned from becomes a rule:

```
rule.fromEnd = which number went up, counted from the end (0 = last)
learnable only if: same text between numbers, same count of numbers,
  that number went up by exactly 1, every number after it became 0,
  and the corrected tag isn't a -pre
```

So `1.4.47 → 1.5.0` teaches "bump the second-to-last number", and the next
prediction from `1.5.0` is `1.6.0`. `1.4.47 → 1.4.49` or `→ 1.5.3` teach
nothing (one-off jumps), and are kept for the record. A later ticked correction
back to the default replaces the rule. Repos with a rule show **learned**.

**Predictions kept as-is** = rows where `tag = predicted_tag`, over rows where
`bump = 'predicted'`. *marked wrong* = rows with `wrong = 1`, which only a
predicted row can have. Rows from before the `bump` column count as predicted,
since Release All only ever predicted.

### Chosen bumps

On screen: *Releases & Tags*, *Bump*: Patch, Minor, Major, Super

`bumpTag` in `web/js/release-tags.js`. *Predicted* is everything above. The
others bump one number of the version, counted from the end:

| Bump | Number bumped |
|---|---|
| Patch | last |
| Minor | second-to-last |
| Major | third-to-last |
| Super | fourth-to-last |

Every number after the bumped one becomes 0. Zero padding is kept where the
number has it (`09` → `10`, `09` → `00`), the same as the predictor. An explicit
*Patch* always bumps the last number, even on a repo that has learned another
rule.

**The version** is the first run of dot-joined numbers in the tag, after a
trailing `-pre` is dropped. Two kinds of number are text and are never part of
it:
- `1.7.10` on its own, which is the Minecraft version, as in the predictor.
- A number glued to a letter, as in `rv3`. The one exception is a lone `v` at
  the start of the tag or after `-`, `_` or `/`, so `v2.3` is a version.

Text before and after the version is kept. A pre-release marker right after the
version (`-RC-2`, `-beta35`, `-alpha-1`, `-pre3`, `-b4`) is dropped, because it
belongs to the old version, and the row says so.

**Fallback.** If the version has fewer numbers than the bump needs, the
leftmost number is bumped instead, and the row says which bump that was.

```
                  Patch            Minor            Major            Super
5.09.54.243       5.09.54.244      5.09.55.0        5.10.0.0         6.00.0.0
1.1.71-GTNH       1.1.72-GTNH      1.2.0-GTNH       2.0.0-GTNH       2.0.0-GTNH*
2.3.92-1.7.10     2.3.93-1.7.10    2.4.0-1.7.10     3.0.0-1.7.10     3.0.0-1.7.10*
rv3-beta-1091     rv3-beta-1092    rv3-beta-1092*   rv3-beta-1092*   rv3-beta-1092*
v2.3              v2.4             v3.0             v3.0*            v3.0*
2.9.0-RC-2        2.9.1            2.10.0           3.0.0            3.0.0*
1.0.0-beta35      1.0.1            1.1.0            2.0.0            2.0.0*
```
`*` = the version is too short, so the leftmost number was bumped.

A tag with no version number at all falls back to the predictor's
last-number bump. Dated repos ignore the bump. As with the predictor, a bumped
tag that's already taken (in the newest 100 tags and 10 releases) is stepped
past by bumping the same number again, up to 20 times.

**Pre-release** adds `-pre` to whatever tag comes out, unless it already ends in
`-pre`, and the taken check is on the tag with `-pre` added.

### Needs a release on a branch

On screen: *Releases & Tags*, the row notes on another branch, and which rows
start ticked

`checkBranches` in `worker/src/release-manager.js`. Only for a row on a
non-default branch whose last tag was found on that branch's history (see
**Predicted release tag**). For a snapshot row, that means the branch's newest
tag is the snapshot's tag.

```
since   = commits on the branch above the tagged commit
          (its position walking back from the branch HEAD)
checked = min(since, 100) newest of them, read with their pull requests
viaPr   = commits among those with at least one associated pull request

needs a release  =  since ≥ RELEASE_COMMIT_THRESHOLD (1)
                    and (viaPr ≥ 1  or  since > checked)
```

This is the same rule as **Needs a release**, applied to the branch the row
releases from. Being ahead isn't enough: direct pushes like buildscript bumps
don't count. A commit counts as through a pull request if GitHub associates any
pull request with it, merged into that branch or not. A cherry-pick pushed
straight to the branch has no pull request of its own, so it counts as a direct
push. Past 100 commits with none through a pull request, the range is long
enough that it counts as needing a release. A failed read decides nothing and
leaves the row ticked. Rows that don't need a release start unticked. The
default branch isn't checked here.

### Release rebuild status

On screen: *Releases & Tags*, the line after **Released** on each released row,
and the *Release workflow* count under the table

`rebuildStatus` in `worker/src/release-manager.js`, from the newest
`release_tag_feedback` row for the repo and tag that has a `release_id`. The
first rule that matches wins:

```
failed      build_conclusion ∈ {failure, cancelled, timed_out, startup_failure, action_required}
rebuilt     rebuilt_at set     (a non-draft release under the tag with another id)
rebuilding  removed_at set     (the dashboard's release id was deleted)
built       any other build_conclusion, with the release untouched
quiet       none of these, 30 minutes or more after released_at
waiting     none of these yet
unknown     no row, so not a release this page made
```

A failure comes first, because a failed build is the one that needs a person,
whatever happened to the release. The row then says whether the release is gone
(`removed_at` without `rebuilt_at`), already recreated, or still the
dashboard's. `rebuilt_at` and `removed_at` keep their first time. The build
conclusion is the latest completed run pushed for the tag, so a re-run replaces
it. `failed`, `rebuilt`, `built` and `unknown` are final, and the page stops
asking about those rows.

### Snapshot lines

On screen: *Releases & Tags*, *Snapshots*, *Counts from*, *Saved with*

A snapshot keeps three things per repo: the **tag** the next release counts
from, the **base tag** it was saved with, and its **series**.

**Series** (`seriesOf` in `web/js/release-tags.js`) is the version with its
last number replaced by `*`, as a glob. The text before the version is kept, and
anything after the cut is `*` too:

```
5.09.54.233       5.09.54.*
1.1.71-GTNH       1.1.*
v2.3              v2.*
rv3-beta-1091     —
```

A snapshot doesn't choose a bump, so the series is always cut at the last
number: a line is the tags that differ only in their patch.

`—` is no series. That happens when the version has only one number, and for
dated repos. With no series
a repo's line can't be told apart from master's, so nothing below is skipped
for it, and the page says so.

**A row loaded from a snapshot** counts from the snapshot's tag, not from the
branch. The branch's newest tag (as in **Predicted release tag**) is still read
and compared:
- If it's the snapshot's tag, its commit drives "No commits since".
- If it's in the series and a higher version, the row offers to count from it.
- Anything else is named in the row and changes nothing.

Versions compare number by number over the version core, with a missing number
lower than any number.

**After a release from a snapshot**, that repo's tag becomes the new tag, but
only if the snapshot still held the tag the preview counted from. The base tag
never moves with a release.

**Master skips the line.** For any repo in a snapshot, the repo-wide last tag
(default branch, or a branch with no tag of its own) ignores tags that are in a
snapshot's series and aren't its base tag:

```
last = newest release (then tag) t with  ∄ s: t ∈ s.series ∧ t ≠ s.base
```

If that skipped something and landed on the base tag itself, master hasn't moved
past the line yet, and the row says a Minor bump keeps the two apart. The recheck
before a release uses the same rule.

**Patterns.** A tag pattern is filled in per repo:

| Token | Value |
|---|---|
| `{next}` | the row's bump, after stepping past taken tags |
| `{last}` | the last tag |
| `{date}` | today, UTC, `YYYY-MM-DD` |
| `{repo}` | the repo name |

A filled pattern that's already taken, or isn't a valid tag name, makes the row
invalid instead of counting up.

**What's recorded.** `release_tag_feedback.bump` is `predicted`, `patch`,
`minor`, `major`, `super`, or `pattern` for a pattern-made tag. Only predicted
rows can be ticked *prediction was wrong*, so chosen bumps and patterns never
teach a rule.

**Baseline**, measured 2026-10-24 over the 200 most recently pushed repos' last
12 releases each: the default rule predicted 1,537 of 1,722 release-to-release
steps (89.3%), not counting steps into a `-pre`, which are intentional. Most
misses are repos that bump the minor number every time (Horizon-QA, TaskNH,
neiaddons), which is what a single ticked correction fixes. A rule taken from
the repo's own release history instead gained nothing on the same data, so
nothing is inferred without a correction.

### Build updates

On screen: *Updates* (Dream Panel)

`web/js/updates-calc.js`, run in the browser on what `worker/src/build-updates.js`
read. Nothing comes from D1 but the cached scan.

**What is read**, from each repo's default branch (`HEAD`):

| Thing | File | Value |
|---|---|---|
| Buildscript | `settings.gradle` or `settings.gradle.kts` | the version on `com.gtnewhorizons.gtnhsettingsconvention` |
| Buildscript, legacy | `build.gradle` or `build.gradle.kts`, first line | the `//version: <epoch>` header, read only when there is no settings plugin |
| Gradle | `gradle/wrapper/gradle-wrapper.properties` | the version in `distributionUrl` (`gradle-<v>-bin.zip` or `-all.zip`) |
| Dependencies | `dependencies.gradle` and `dependencies.gradle.kts` | every `com.github.GTNewHorizons:<name>:<version>` string, comments stripped, each pair once |

A repo with none of these files is skipped and counted as *without*. Archived
repos and repos matched by `NH_INGEST_EXCLUDE` are skipped too.

**The buildscript target is GTNHGradle's newest release, and the Gradle target is
the highest version in the org.** GTNHGradle is where the buildscript comes from,
so a release counts as soon as it's tagged, before any repo has moved to it.
Gradle stays with what the org already uses, since the newest Gradle isn't
necessarily one the buildscript supports. ExampleMod is no guide for either: it
lags. Versions are compared with
`compareVersions` from `release-tags.js`, number by number. Anything ending in
`pre`, `rc`, `alpha`, `beta`, `snapshot`, `milestone` or `dev` (with or
without a trailing number) can't be the target, so one repo trying a
pre-release doesn't put the whole org behind.

- Buildscript target: GTNHGradle's latest tag, picked the way a dependency's is
  (below). If the scan has no tag for it, the highest settings-plugin version in
  the org, and only if no repo has the plugin, the highest legacy header.
- Gradle target: the highest wrapper version.

**Per repo:**

```
buildscript = none    no plugin and no header
            = legacy  header only, while the target is a plugin version → out of sync
            = behind  plugin version < target                       → out of sync
            = ok      otherwise (including ahead, or a pre-release)
gradle      = none | behind (< target, out of sync) | ok
```

**Dependencies** are compared against the dependency's own repo, matched by
name ignoring case. Its latest tag is the highest stable tag among the 15 newest
by commit date, counting only tags shaped like the newest one (digits replaced
by `#`). That stops an old naming scheme (`r1.8-321`) outranking the current
one (`1.13.10-GTNH`).

```
dep = unknown  no repo by that name, no stable tag, or the version holds $ or + or no digit
    = pinned   behind, but an admin pinned it for this repo
    = behind   version < latest tag
    = ok       otherwise
```

Deps only make a repo out of sync when *count dependencies* is ticked. It is
off by default, because nearly every repo is behind on something and the deps
would drown out the buildscript and Gradle gaps.

**Update PRs** (`planUpdates`, then the job re-checks the files):

```
buildscript bump  only when status = behind and the target is a plugin version
gradle bump       only when status = behind
dependency bump   only deps whose status = behind (not pinned, not unknown) → that dep's latest tag
every edit        only when the file's current version < the target, so nothing is downgraded
```

**Counts:** the tab badge and the card's caption count out-of-sync repos after
the card's repo exclusions and the toolbar filter. The *of N* in the caption is
every repo with Gradle files in the scan.

**Empty case:** before the first scan the card says nothing has been scanned.
With every repo in sync it says so.

### Pull-request association

`needsRelease` asks whether a commit came through a PR, and wants ≥ 1 that did.

| Source | Method | Exact? |
|---|---|---|
| GraphQL (build, backfill) | `associatedPullRequests.totalCount` | yes |
| `push` webhook | not available in the payload | — |
| D1 read | `commits.sha = pull_requests.merge_commit_sha` | mostly |

So `commits.via_pr` is nullable: 0/1 = resolved by the build, NULL = written by
a delivery, read through the join. The join is exact for squash and merge
commits but misses **rebase merges** (new SHAs). The error is one-directional:
`needsRelease` can add a repo wrongly, never drop one. The next backfill overwrites `via_pr` with
GitHub's answer.

### Timestamp normalisation

D1 stores Z-normalised whole seconds and compares as strings. Push payloads carry
the committer's offset (`2026-08-30T12:34:56+02:00`), which sorts below `Z` and would break
`MAX(committed_at)`; `utcSeconds` in `src/shared/commit-rules.js` normalises on
the way in (asserted by handler and parity tests).

### Search-backed PR panels

On screen: *Approved, not merged*, *Changes requested*, *By label*

`src/panels/pullRequests.js`. The query is the definition:

| Panel | Query |
|---|---|
| Approved, not merged | `org:X is:pr is:open review:approved -is:draft` |
| Changes requested | `org:X is:pr is:open review:changes_requested -is:draft` |
| By label | `org:X is:pr is:open label:"L"` per managed label |

`review:` reflects **current** review state, so the first two are mutually
exclusive by GitHub's definition. `is:open` implies unmerged. Labels come from
`Label-Sync-GTNH` each build, capped at `MAX_TRACKED_LABELS` (40), one search
each.

---

## Label metrics

On screen: *Managed labels*, *Sync status*, *Repo labels*, *Unmanaged labels*
(the Labels page)

`src/shared/label-sync/plan.js` (the planner), `worker/src/panels/label-sync.js`
(`labelSync`), and `worker/src/folds/facets.js` (`labelUsage`, with the search
pickers), computed in JS from the rows the recompute reads once. `facetRows` in
`worker/src/search.js` is the same pass in SQL, kept as the reference and as the
fallback when the cache row is missing; `worker/test/read-once.parity.test.js`
holds the two byte-identical. Where SQL did the ordering (picker ties, the order
repos and labels first appear in `labelUsage`) the fold orders by UTF-8 bytes,
as SQLite does.

### What the nightly run does to a repo

GTNH's `automaticSync` runs with `deleteMissing: false` and
`deleteGithubDefaultLabels: true`. In Label-Sync's `syncRepository`:

| Label in the repo | Nightly run |
|---|---|
| A custom label (not managed, not deleted, not an exact GitHub default) | Never touched |
| A managed label missing | Created |
| A managed label with a different colour or description | Changed back to the config |
| A label named in `deleted-labels.jsonc` | Deleted. There's no flag for this; it always runs |
| An exact GitHub default (name, colour and description all match) | Deleted, because `deleteGithubDefaultLabels` is on |

### Drift

| Field | Meaning |
|---|---|
| **Shows** | What Org-Label-Sync would change in a repo if it ran now |
| **Numerator** | The actions `planRepository` returns for the repo's `repo_labels` rows, planned against the whole managed set in `labels` |
| **Denominator** | none; "N of M repos would change tonight" puts the repos with at least one action over the repos that have been read and aren't skipped |
| **Excluded** | Archived repos and Label-Sync-GTNH itself, which the sync skips. Repos with no `repo_labels` rows, shown as "not read yet" rather than as missing everything. Repos in `NH_INGEST_EXCLUDE` |
| **Empty case** | No managed labels in D1 means nothing is planned, and the page says to run the backfill |

Matching follows Label-Sync exactly: names are compared after trimming and
lowercasing, colours after stripping `#` and lowercasing, and a missing
description is `""`.

| Column | Counted when |
|---|---|
| Missing | A managed label has no label of the same name in the repo |
| Wrong colour, description or case | A label of that name exists but its colour, its description or the exact case of its name differs. A case-only difference is an update, because the sync PATCHes it |

Custom labels are never drift. The dashboard always plans with
`deleteMissing: false`, as GTNH runs.

**Not counted yet.** Deleted labels still present, exact GitHub defaults,
`labelReplacements` and the repository-filter blacklist all need config that
isn't in D1, so the planner is given empty lists for them and the card says
"managed labels only". The planner handles all of them, and the columns appear
once `checks` in the panel says the inputs are there.

### Label usage

| Field | Meaning |
|---|---|
| **Shows** | How many pull requests and issues carry a label, open and in total |
| **Numerator** | Every (row, label) pair in `pull_requests.labels` and `issues.labels`, grouped by repo, exact label name, PR or issue, and open or not |
| **Denominator** | none; counts |
| **Excluded** | Repos in `NH_INGEST_EXCLUDE`. Bots are not excluded: a label isn't a person |
| **Empty case** | 0 |

- **Open** is `state = 'OPEN'` for an issue, and `state = 'OPEN' AND merged_at
  IS NULL` for a pull request, the same predicate as *By label*. Drafts count.
- **Total** is every state, including merged and closed.
- **Org-wide** figures on *Managed labels* are the sum over every repo.
- The page joins a repo's label to its usage by trimmed, lowercased name, so a
  label whose case differs from the rows that carry it still finds them.
- Built by the hourly `facets` pass, so it can lag by up to an hour.
- A stored pull request carries at most 10 labels (`labels(first: 10)`), and the
  GraphQL issue walk samples 15. A row with more labels than that can be missing
  from a label's count.

### Unused

A label in a repo is **unused** when no pull request or issue in that repo, open
or closed, carries it, using the counts above.

On *Unmanaged labels*, **PRs and issues** is the sum over the repos that have
the name, the **unused** pill shows when that sum is 0, and **Unused in** is how
many of those repos have it unused.

### Unmanaged inventory

- Every label in a repo that doesn't match a managed name.
- Names are grouped by trimmed, lowercased name, and each repo counts once.
- The spelling shown is the most common one across repos, with ties going
  alphabetical.
- **Variants** are the distinct (colour, description) pairs. **Colours** counts
  distinct colours only.
- Archived repos are left out, since nothing can be changed in them.
- Sorted by how many repos use the name, then by name.

---

## Browser-side calculations

Derived in the browser, so these can drift from the payload.

### Which drilldown payload a card shows

`web/js/drilldown-data.js`. Cached per subject at `state.subjects[kind][id]` as
`{ s, labelNames, version, from }`:

```
subject()       → cached payload, any version
subjectStale()  → version != null && version != state.version
drillOnBuild()  → from == "build", or the index came from the file
```

- A stale payload still renders (up to ~10 min old, which the `cron` ring
  indicates); `subjectStale` only triggers a refetch.
- The version is the Worker's `x-version` header, so the cache expires with the
  Worker's row.
- A payload from the build file records the page's current version, so a
  version bump prompts a refetch; bumps are at most every 10 minutes, so no loop.

### Label names on a drilldown row

`labelText(l, names)` in `web/js/drilldown-data.js`. Rows hold indexes into
the **subject's own** `labelNames`:

```
names = subjects[kind][id].labelNames  ??  drill.labelNames  ??  []
```

The build file is one snapshot with one global table; a cached payload is not,
because the recompute renumbers the global table. A wrong table gives a
plausible wrong name; a missing one gives `""`, which `labelsOf` filters out,
so the label filter silently matches nothing.

### Delta arrows

`delta()` in `web/js/data.js`.

```
ordinary: diff = (current − previous) / previous
share:    diff = current − previous                 # percentage points (pp: true)
flat (•) if |diff| < 0.02 (ordinary) or < 0.005 (share)
```

Colour follows the metric's `invert` flag (latency and unapproved merges: down
is good). Fallback when either side is null or `previous = 0` on an ordinary
metric.

### Series slicing

```
seriesSlice: last ceil(windowDays / bucketDays) buckets
sliceMonths: last max(1, ceil(windowDays / 30.4)) buckets
```

Counts buckets from the end rather than comparing dates, so a gap in the series
shifts what the slice covers. 1-month window on monthly buckets = one bar.

### Chart scaling

- `niceMax(v)` — axis max rounded up to 1, 2, 2.5, 5 or 10 × 10ⁿ
- Bar width = `value / max(values)`
- Bar row `share` = `round(value / Σ rendered values × 100)` — over rendered rows
  only, so a truncated list's shares don't reflect the full population
- Heatmap shade = `round(cell / max(cells) × 100)`
- Head-to-head bars = `value / rows[0].value`

### Combining label rows across repos

`labelRows()` in `web/js/data.js`, Label mix with several repos selected:
`open`, `closed`, `total`, `unanswered` are summed and `repos` counts trackers
using the label; medians become null and the columns are hidden. One repo
selected shows its own medians.

### Head-to-head leaders

On screen: *Head to head*

`leaders()` in `web/js/modules/versus.js` returns a **set** of column indexes, so
ties highlight all. No leader when the row has `dir: null`, fewer than two
non-null values, or everyone is zero. Null never leads.

### Windowing drilldown logs

Filed/closed issue logs and the resolved-PR list are filtered by
`at ≥ now − windowDays × 86,400,000`: open PRs and issues by open date
(`ageDays ≤ windowDays`), resolved PRs by end date, closed issues by close date.

### Latency chart sample floor

*Review latency* drops buckets with `mergeN ≤ 3`; the hint under the chart says
so.

### Volume KPIs

On screen: *Opened in range*, *Merged in range*, *…% of opened*, *Peak*
(PR volume); *Opened in range*, *Closed in range* (Issue volume)

Over the visible (sliced) buckets, not the window rollup:

```
Opened in range = Σ opened
Merged in range = Σ merged                 # PRs
% of opened     = Σ merged / Σ opened      # PRs
Peak <gran>     = max opened, and its bucket
Closed in range = Σ closed                 # issues; subtitle Σ unresolved
```

Merged can exceed opened (and the share can pass 100%) because they are dated by
different events.

### Triage concentration

On screen: *Done by the top five*, *Triage acts*, *People involved* (By
contributor card, Issues)

`web/js/modules/issues.js`, over the rows of the by-contributor table for the
window:

```
Triage acts          = Σ triage                         # subtitle: Σ closed closes
Done by the top five = Σ triage of top 5 rows by triage / Σ triage   # null if 0
People involved      = row count (capped at PEOPLE_CAP)
```

Tinted red above 80%. Rows are capped at 200, so both sums cover the top 200 by
involvement only.

---

## Org Search

On screen: *Org Search*

`/api/search` returns records, not figures.

### Matching

```
title match:  instr(lower(title), lower(query)) > 0     # lowered in JS
number:       query ~ /^#?\d+$/ → match on number only (4821 = #4821)
```

Substring, anywhere, ASCII case-insensitive. `instr` rather than `LIKE`, so `%`
and `_` are literal and case folding matches a card's `applyFilter`. A number
lookup uses the `(repo, number)` key and can return several rows (numbers are
per repo).

Not searched: bodies, comments, review text, commit messages, branch names (not
stored). Excluded repos are filtered by `scopedDb`.

Empty form → the 50 most recently updated records. A query with no match → empty
table with a note that only titles are searched.

### Order

| Sort | Expression |
|---|---|
| Recently updated (default) | `updated_at DESC, repo, number` |
| Newest | `created_at DESC, repo, number` |
| Oldest | `created_at ASC, repo, number` |
| Most discussed | `comments DESC, repo, number` |

Always total (723 pairs share `(comments, number)`), so repeated searches under a
`LIMIT` return the same rows. `(repo, number)` is unique across issues and PRs
together, since GitHub numbers both from one sequence per repo.

### Page

50 rows; the query fetches 51 and the extra row means "there is more". No total
count. Sorting a results column reorders those 50 rows only.

### States

| Filter | Matches |
|---|---|
| open | `state = 'OPEN'` |
| closed | `state = 'CLOSED'` — **not** "not open", so merged PRs are excluded |
| merged | `state = 'MERGED'`; for issues the predicate is `1 = 0` |

### Bots

Included; the one place bots are not excluded from anything.

---

## Permissions

On screen: every box and panel on the Permissions page.

`web/js/permissions-calc.js`, shared by the page and both Workers. The inputs are
the snapshot `worker/src/permissions-read.js` reads every 10 minutes, kept current
between reads by webhooks.

### Levels

From lowest to highest: **read**, **triage**, **moderate**, **write**,
**maintain**, **admin**. Moderate is GitHub's issue-moderation role, between triage
and write. GraphQL's `READ`…`ADMIN`, REST's `pull`/`push` and a REST `permissions`
object (the highest flag that's true) all map onto it. A custom role name that
isn't one of the six falls back to the base permission GitHub reports beside it.

A team on a repo shows the higher of its listed grant and any org role it holds,
with its own grant beside it, since that's the part that can be changed here.

A level can be **unknown** for a few minutes: a webhook that adds someone to a
team or a repo without saying the role or level stores it as unknown, and the
next read fills it in. Unknown counts as having access, ranks below read, and
shows as `?`.

### Direct grants

| Grant | Where it comes from |
|---|---|
| A person's direct grant on a repo | The highest `roleName` among the Repository entries of the collaborator edge's `permissionSources` (`affiliation: DIRECT`). Not the edge's own `permission`, which is their overall level, and not the sources' `permission`, which only has read, write and admin and reports maintain as write |
| A team's level on a repo | As GitHub lists it on the team, which already includes what the team inherits from its parent |
| A team's **own** grant | A listed repo counts as inherited, not the team's own, when the parent team lists the same repo at the same level or higher. A child team given exactly its parent's level directly can't be told apart from inheriting it, and either way removing it wouldn't change anything |

### Effective access

A person's level on a repo is the highest of these sources, and every source is
kept so the page can show where it comes from:

| Source | Applies when |
|---|---|
| Org owner | They're an owner. Admin on every repo, and can't be lowered from a repo |
| Base permission | They're an org member and the org's base permission isn't `none`. Outside collaborators don't get it |
| Org role | They hold an organization role with a repo level (All-repository read through admin, or a custom role's `base_role`), on every repo. Held directly, or through a team the role is assigned to: GitHub's own list of the role's users is used first, and anyone on a team that holds the role counts too. Through a team, the source names the team |
| Team | They're a direct member of a team that lists the repo, at the team's listed level. If the team inherits it, the source names the team it comes from |
| Direct | They have a direct grant on the repo |

A person with no source has no access, whatever the repo's visibility. Everyone
can read a public repo, but the page doesn't count that as access.

Checked against GitHub on 2026-11-02: on 14 repos, public and private and with
and without direct grants, the overall level GitHub reports for every
collaborator (`affiliation: ALL`) matched this calculation for all 2,239 pairs.

### Access sets

Which private repos each org member's view of the public dashboard includes.
Source: `worker/src/access-sets.js`, run by the recompute every tick.

- **Who:** org members only (`org.members`). Outside collaborators aren't
  listed, so they get the public tier whatever they can see.
- **Which repos:** every repo where **Effective access** above gives them any
  level and the repo's visibility isn't `public`. That covers private and
  internal repos, archived ones included, since their rows are still in the
  panels.
- **Grouping:** members with the same list share a set. Its key is the first
  12 hex digits of the SHA-256 of the sorted JSON list of names. The empty set
  is `public`.
- **Public repos:** every repo in the snapshot whose visibility is `public`,
  archived ones included, stored as `meta.public_repos`. A member's queries see
  these plus their set's own repos.
- **Empty case:** with no whole snapshot, the stored sets aren't changed.

### Dashboard tiers

Which tier a signed-in member gets on the main dashboard. Source: `tiersOf` in
`worker/src/access-sets.js`, stored with the access set in `member_access`.

- **On a team** means on it or on any team under it, as GitHub counts it.
  Teams are found by slug (`ADMIN_TEAM`, `DEVELOPERS_TEAM`, `HIATUS_TEAM` on
  the webhook Worker), without case.
- **Order:** on the admin team → `admin`; else on Developers on Hiatus →
  `member`, even if still under Developers; else under Developers →
  `developer`; else `member`. The main Worker serves `admin` as `developer`
  plus a link to the admin Worker.
- **Matched by GitHub user id** (`org.ids` in the snapshot), not login. A
  member with no id in the snapshot can't sign in until it has one.
- **Empty case:** a team missing from the snapshot grants nothing. If GitHub
  wasn't read in the last 24 hours (`meta.access_read_at`), every signed-in
  viewer gets the public tier.

### Panel versions

`<row>@public` and `<row>@<key>` are the hourly fold panels over a subset of
the rows. Source: `worker/src/versions.js` and `buildVersions` in
`worker/src/recompute.js`.

- **Rows kept:** PRs, reviews and issues whose repo is public in the snapshot,
  plus, for `@<key>`, the set's own repos. Every figure is computed as if the
  other repos didn't exist. A person whose first PR was in a hidden repo
  counts as new on their first visible one. A public issue closed by a PR in a
  hidden repo still credits that PR's author as fixer, but the repo isn't named.
- **Excluded:** repos with rows that the snapshot doesn't list (none on the
  2026-11-29 export), as well as the hidden private ones.
- **Shared answers:** sets whose visible repos with rows are the same get the
  same JSON. A set that sees every repo with rows gets the full panels' JSON.
- **Not versioned:** `labelUsage` (admin-only), and the non-fold panels.

### Boxes

| Box | Rows |
|---|---|
| Repo admins & maintainers | A row per team per level (admin, maintain) with the repos it lists at that level; a team holding an admin or maintain org role gets one row over every repo at the role's level instead. A row per person per level for the repos where a direct grant, the base permission or an org role held directly gives them that level. Owners are left out, and so is anyone who only gets admin or maintain through a team, including a team's org role, since the team's row covers them |
| Direct grants & outside collaborators | Everyone with at least one direct grant, outside collaborators first. **Outside** means not an org member |
| Teams overview | Every team, each child under its parent, with its org roles. Repos are counted at the team's listed level, so a child team counts what it inherits. A team holding a repo-level org role counts every repo, at the higher of the role and its listed level |
| Problems & pending | Pending org invites. Pending repo invites, from the per-repo read, each repo about once a day. Teams with no members. Teams with no repos. Repos where no team lists admin or maintain and nobody has it directly, so only owners can administer them (none when the base permission is maintain or admin, or while anyone holds an admin or maintain org role) |
| Recent changes | The newest 200 changes, from webhooks and the 10-minute diff, newest first |

**Archived repos** are left out of every box and panel unless *Show archived
repos* is ticked. Recent changes is a log of what happened and isn't filtered.

### The 10-minute diff

Each read is compared with the one before it. The first read is a silent
baseline. A change is logged when:

| Change | Logged when |
|---|---|
| Base permission | It differs and neither side is unknown |
| Owner or member | Someone's role, or whether they're in the org, differs |
| Team | Created, deleted, renamed or moved to another parent. A new team is one line, not one per member and repo |
| Team member | Added, removed, or their role changed with neither side unknown |
| Team repo | The team's **own** grant was added, removed or changed. A child team following its parent logs nothing |
| Repo | Visibility or archived changed. A repo that's new to the read logs nothing |
| Collaborator | Added, removed, or their level changed with neither side unknown |
| Org role | A team or a person (held directly) gained or lost a role. Skipped when either read couldn't see roles |

A row a webhook patched after the read started is kept as patched and not
diffed, so a change landing mid-read isn't logged as being undone. A change made
from the page patches its rows the same way, as soon as Org-Manager has made it.

### Bulk change

`bulkRows`. For one subject and one new level (or remove), a row per repo the
change would actually move:

| Subject | What's compared |
|---|---|
| A team | The team's **own** grant, as under Direct grants. A repo it only inherits counts as none, and the row says what it inherits. A team with a repo-level org role says what the role gives it anyway |
| A person | Their direct grant. Their overall level is shown beside it when a team, owner or base permission gives them more |

| Result | When | Ticked to start with |
|---|---|---|
| Raise | There's no grant, or the new level ranks higher | Yes |
| Lower | The new level ranks lower, or it's a remove and there's a grant | No |
| Not known yet | The grant's level is unknown | No |
| Left out | Same level, or a remove with nothing to remove | — |

A new grant for someone who isn't an org member is an **invite**. Archived repos
are left out unless *Show archived repos* is ticked. The name, visibility,
current-level and custom-property filters only narrow the list; they never change
a row's result.

### Applying

Right before a change is made, the job reads that one thing from GitHub again
and compares it with the change's starting value:

| GitHub now shows | Result |
|---|---|
| The new value already | Skipped, already like that |
| The starting value (or any level, when it was unknown) | Made |
| Anything else | Skipped, changed since it was staged |

A team's grant is re-read from `GET /repos/{owner}/{repo}/teams`, which lists
only direct grants, for the reason under Direct grants. A direct collaborator's
level comes from `permissionSources` the same way the snapshot's does.

## Team Management

On screen: the mover panels, the Teams table and the team panel's member columns
on the Team Management page.

### Last active

The newest timestamp among:

| Source | Timestamp | Credited to |
|---|---|---|
| Opened a pull request | `pull_requests.created_at` | `author` |
| Submitted a review, any verdict | `reviews.submitted_at` | `author` |
| Filed an issue | `issues.created_at` | `author` |
| First reply on an issue | `issues.first_response_at` | `first_responder` |
| Closed an issue | `issues.closed_at` | `closed_by` |
| Pushed a commit to a default branch | `commits.committed_at` | `author` |
| Any webhook delivery they triggered | the delivery's time | its sender, from GitHub Logs' `last_seen` |

Logins match exactly in D1 (both sides come from GitHub) and case-insensitively
in `last_seen`. Bots, the 10-minute check and "via dashboard" lines are never
anyone being seen. Excluded repos count; only their names are hidden. Nothing in
either source shows as **nothing recorded**, which counts as inactive.

Without migration 014 the reply, close and commit rows are skipped, so last
active can read older than it is. The page says when.

### Inactive and back

- **Inactive**: on Developers or any team under it, and last active
  `INACTIVE_DAYS` (365) or more days ago, or never. Days are whole days since,
  as `daysSince` counts them.
- **Back**: on Developers on Hiatus and last active fewer than `RETURN_DAYS`
  (30) days ago.

Excluded people are left out of both lists and their counts.

### Member since

The newest time the person was added to that team in `team_history`: a
`team_member_added` line from the 10-minute check, a `membership` `added`
delivery, or an add applied from the dashboard (an invite doesn't count until
it's accepted). Anyone without one has been on the team since before the history
starts, and reads as *before* that date. The Teams table's **newest member** is
the member with the latest of these.

### Review requests

Open pull requests only (`state = 'OPEN'`), excluded repos left out. A team's
review requests are the pull requests whose `team_review_requests` holds its id.
A request to one of its members by name doesn't count. A pull request asked of
two teams counts for both.

### Cross reference

Membership is immediate, as the snapshot reads it: a member of a child team isn't
counted as a member of its parent. The grid's cell for teams A and B is how many
logins are on both; the diagonal is the team's size.

## GitHub Webhook

On screen: the Relay card and the Result column on the GitHub Webhook page.

### Relay counts

`statusCard()` in `web/js/webhook.js`, over the deliveries the relay's Durable
Object keeps (the newest 500).

| Field | Meaning |
|---|---|
| **Last 24 hours** | Logged deliveries whose `at` is within 24 hours of now. Pings aren't logged |
| **Sent to Discord** | Messages accepted by Discord with a 2xx response for the selected channel |
| **Dropped** | Deliveries without a destination after applying the rules |
| **Discord errors** | Routed messages with a final non-2xx result. A delivery still `pending` doesn't count |
| **Empty case** | Zeros, and "none" for the last delivery |

Past 500 deliveries a day the 24-hour figures undercount, because the oldest
have been trimmed.

### Delivery decision

`decider` in `worker/src/relay-rules.js`, run by the relay on every delivery and
by the app Worker for the unsaved-changes preview. The first rule that matches
is the reason; anything no rule matches is sent:

```
repo unticked → event off → action off → sender excluded → bot
  → not the default branch → sent
```

- The event and action checks use the repo's own list when it has one, and the
  default list otherwise; never both. Their reasons get "for repo" added when it
  was the repo's own list.
- Repo names are compared exactly, ignoring case.
- A PR `closed` with `merged` set is action `merged`.
- **bot** is `sender.type === "Bot"` or `BOT_PATTERN` on the login. Unlike
  `isBot`, a missing login is not a bot here.
- **not the default branch** only applies to `push` to a `refs/heads/` ref, so a
  tag push never matches it.

## Custom Properties

On screen: every count on the Custom Properties page.

`web/js/properties-calc.js`, shared by the page and the app Worker. The inputs
are the schema and values `GET /api/properties` reads from GitHub.

**Excluded everywhere:** archived repos. They're left out of the read, so they're
in neither half of any figure. Excluded repos (`NH_INGEST_EXCLUDE`) are
included, as on Permissions: managing them is the point.

### Set on

`distribution()`.

| Field | Meaning |
|---|---|
| **Shows** | `set / total` beside each property on Overview, and "set on N of M repos" in its panel |
| **Numerator** | Repos whose value isn't empty. An empty string and an empty list count as unset |
| **Denominator** | Active repos |
| **Empty case** | `0/0` and an empty bar |

### Value counts

`distribution()`. One count per value: how many repos have it. A multi-select
repo counts once under each of its values, so the counts can add up to more
than **Set on**. A value that isn't in the allowed list any more is counted and
shown dashed in red. Allowed values no repo has count 0 and are hidden on
Overview, listed in the panel. Text and URL properties show how many distinct
values there are instead.

### Gaps

`gaps()`.

- **Required but not set**: repos with no value for a required property.
- **Repos with nothing set**: repos with no value for any property. The same
  figure is **With nothing set** on Overview.
- **\<property\> not set**: per non-required property, repos without a value.
- **Values that aren't allowed any more**: repos holding a value missing from
  the select's allowed list. Counted per repo per property.
- **Properties no repo uses**: Set on is 0.
- **Allowed values no repo uses**: per property, allowed values with a count of
  0, only for properties some repo uses.

### Cross-tab

`crossTab()`. Rows are one property's values, columns another's, each with
`unset` last. A cell counts repos having both. A multi-select repo is counted in
every combination of its values, so a row's cells can add up to more than its
repos. Values outside the allowed list get their own row or column. Staged
changes are counted as if applied.

### Bulk edit and CSV import

A change is only staged where the result differs from what the repo has now:

- **Bulk edit** compares against the value shown, staged changes included, and
  says how many repos already have it.
- **CSV import** compares against GitHub. An empty cell means unset. Columns and
  repos missing from the file aren't touched. Values match the allowed list
  ignoring case, and multi-select values are split on `;`. Repos match ignoring
  case and an `org/` prefix. Unknown repos, unknown columns, values that aren't
  allowed, and a repo listed twice (the first row wins) are listed and skipped.

### History echoes

A webhook delivery is the dashboard's echo when its sender is a bot and a
dashboard row from the last ten minutes has the same property and either the
same repo and new value, or no repo (a definition change to that property).
Values are compared as JSON with multi-select lists sorted.

## Known biases and blind spots

**Toward flattery**

- New `stateReason` values count as completed until `UNRESOLVED` is updated
- `approvedShare` counts approvals given after the merge
- Dep updates treats a direct non-dependency commit as a dependency update
- D1 `via_pr` misses rebase merges, making Dep updates read fresher

**Toward pessimism**

- Last active misses comments, discussions and other unstored activity from before GitHub Logs started keeping `last_seen`
- CI excludes PR-triggered runs — a floor
- `reviewsTruncated` PRs undercount approvals
- Search panels cap at 1,000
- Unattributable closes go to `unknownCloser`, so `closedByHand` reads low on a
  half-backfilled store
- `meanRunMinutes` divides by `sampledRuns`, biasing the org mean down

**Easy to misread**

- `merged` is not a subset of `opened` in a bucket or window
- A series bucket's `mergeMedianH` is dated by open date, the tile's
  `medianMergeHours` by merge date
- `net` is the only chart figure that can go negative
- `people`/`reviewers` mean different things on a repo vs a contributor
- Medians are nearest-rank: upper middle on an even sample
- All-time percentiles move slowly and hide recent regressions
- Leaderboard `firstSeen`/`lastSeen` are PR-only; drilldown `first`/`last`
  include issues
- Repo activity and the repo drilldown date closed PRs differently

**Sampling limits**

| Limit | Value | Past it |
|---|---|---|
| `COMMENT_SAMPLE` | 10 | issue records `responseUnknown` |
| `LABEL_SAMPLE` | 15 | `labelsTruncated` set |
| `reviews(first:)` | 50 | approvals undercount, flagged |
| `CI_RUN_SAMPLE` | 20 | same math, safe to raise |
| Search cap | 1,000 | counts become floors, warned |
| `MAX_TRACKED_LABELS` | 40 | no By label card past the 40th |
| `PEOPLE_CAP` | 200 | top-200 table, says so |
| `ISSUE_TOP_N` | 200 | drilldown ranked lists truncate |
| `DAY_SERIES_DAYS` | 730 | daily charts stop, say so |

---

## Change log

Add an entry when a definition changes, not when data moves. Newest first.

| Date | Metric | Change |
|---|---|---|
| 2026-12-22 | Build updates | The buildscript target is GTNHGradle's latest stable tag instead of the highest version any repo is on, so a new release counts before a repo adopts it. More repos show as behind right after a release. Gradle and dependencies don't move. See **Build updates**. |
| 2026-12-13 | Predicted release tag | On the default branch, a last tag whose commit isn't on the default branch is skipped, so hand-made 2.9.x releases no longer set master's next tag. See **Off the default branch** under **Predicted release tag**. |
| 2026-12-13 | Needs a release | Releases whose tag is on a commit the default branch doesn't have are skipped when picking the latest release, so a 2.9.x patch released by hand no longer resets master's count or hides the repo. See **Off the default branch**. |
| 2026-12-04 | Dashboard tiers | New, for the main dashboard's sign-in. Admin team, then hiatus (member), then Developers and the teams under it (developer), else member; matched on the GitHub user id. No existing figure moves. See **Dashboard tiers**. |
| 2026-11-29 | Access sets, panel versions | New, for the public dashboard; nothing serves them yet. No existing figure moves: the full panels are byte-identical with versions on. Each org member's set is the private repos **Effective access** gives them. A version is a fold panel over the public repos plus a set's own. See **Access sets** and **Panel versions**. |
| 2026-11-29 | Repo Activity, Contributor Activity, search pickers, label usage, drilldown picker index | Computed in JS from the same single read of `pull_requests`, `reviews` and `issues` the PR and Issue Analytics folds use, instead of their own ~40 SQL queries. No figure moves: each is byte-identical to its SQL panel on the production export, at two clocks and with repos excluded. See **Repo activity metrics**, **Contributor metrics**, **Drilldown metrics** and **Label metrics**. |
| 2026-11-29 | Issue Analytics (every figure) | Computed in JS from one read of `issues` instead of ~44 SQL queries, sharing the parsed issue records and first-issue map with later folds. No figure moves: the output is byte-identical to the SQL panel on the production export, at two clocks and with repos excluded. See **Issue metrics**. |
| 2026-11-29 | PR Analytics (every figure) | Computed in JS from one read of `pull_requests` and `reviews` instead of ~37 SQL queries. No figure moves: the output is byte-identical to the SQL panel on the production export, at two clocks and with repos excluded. See **Pull request metrics**. |
| 2026-11-28 | Permission levels | Moderate added between triage and write. Grants at moderate used to read as unknown (`?`) and rank below read; they now rank above triage. See **Levels**. |
| 2026-11-28 | Last active, inactive, back, member since, team review requests | New, for the Team Management page. No existing figure moves. Last active is the newest of six stored acts and the newest webhook delivery; inactive is 365 days or more, back is under 30; member since only reaches back to when team history started. See **Team Management**. |
| 2026-11-24 | Custom Properties counts | New, for the Custom Properties page. No existing figure moves. Archived repos are left out; a multi-select repo counts once under each of its values; staged changes count as applied in the cross-tab and filters. See **Custom Properties**. |
| 2026-11-14 | Relay counts, delivery decision | New, for the GitHub Webhook page. No existing figure moves. Repos are a tick list rather than patterns, a repo can have its own event list that replaces the default one, and there's no private-repo rule. See **GitHub Webhook**. |
| 2026-11-09 | Build updates | New, for the Updates card on the Dream Panel. No existing figure moves. Buildscript and Gradle are compared with the highest stable version in the org; dependencies with the dependency repo's latest tag, and only count when asked. See **Build updates**. |
| 2026-11-04 | Release rebuild status | New: each row released from Releases & Tags follows the release workflow's rebuild, from release and workflow_run webhooks. See **Release rebuild status**. |
| 2026-11-04 | Needs a release on a branch, snapshot lines | New: rows on a non-default branch say whether they need a release, by the Needs a release rule applied to that branch, and start unticked when they don't. A snapshot's series is now always cut at the last number, since snapshots no longer choose a bump; every existing snapshot was saved with Patch, so no series moves. See **Needs a release on a branch** and **Snapshot lines**. |
| 2026-11-04 | Predicted release tag, Needs a release | Release snapshots added. A row loaded from a snapshot counts from the snapshot's tag. For repos in a snapshot, master's last tag and the Needs a release card skip releases on the snapshot's line (in its series, not its base tag). Repos in no snapshot don't move. See **Snapshot lines**. |
| 2026-11-04 | Predicted release tag | On a non-default branch, the last tag is the newest tag on that branch's history (500 commits, 300 tags), falling back to the repo-wide last tag. Default-branch rows don't move. See **Predicted release tag**. |
| 2026-11-03 | Predicted release tag, chosen bumps | Patch, Minor, Major and Super bumps added, counted from the end of the version, with fallback to the leftmost number, a `-pre` option and tag patterns. *Predictions kept as-is* now counts predicted rows only (`bump = 'predicted'`); older rows all count, so today's figure doesn't move. The predictor itself is unchanged. See **Chosen bumps**. |
| 2026-11-02 | Effective access and the Permissions boxes | New, for the Permissions page. No existing figure moves. A person's level on a repo is the highest of owner, base permission, their teams (including what a team inherits from its parent) and a direct grant. Direct grants come from `permissionSources` by `roleName`. See **Permissions**. |
| 2026-10-28 | Label drift, usage and unused | New, for the Labels page. No existing figure moves. Drift is what Label-Sync's `syncRepository` would do, worked out by the shared planner, and counts managed labels only until the rest of the config is in D1. Usage counts (repo, label) pairs, open and total, from the hourly facets pass. See **Label metrics**. |
| 2026-10-24 | Predicted release tag | New, with GT-New-Horizons-Modpack and Questbook-Releases dated instead of counted. Otherwise no existing figure moves. The last number of the newest release's tag goes up by one, a trailing `-pre` is dropped, an existing tag is stepped past, and a ticked correction teaches a per-repo rule. See **Predicted release tag**. |
| 2026-09-09 | Repo activity panel | New panel, no existing figure moves. Lifecycle rungs at 30/90/365 days idle; stale open PR at 180 days; concentration over the top 5 repos. Closed PRs dated by `closedAt` here while the drilldown still uses `updatedAt` — a known divergence. See **Repo activity metrics**. |
| 2026-09-08 | Label chip colours | Chips take their colour from `repo_labels`, keyed on `(repo, name)` because one name is coloured differently in different repos; the managed `labels` set is the fallback and an unknown name stays uncoloured. No figure moves. |
| 2026-09-08 | Org Search empty form | An empty form returns the fifty most recently updated records rather than no rows. See **Org Search**. |
| 2026-09-08 | Search matching and order | New endpoint, no existing figure moves. Titles matched by `instr` on a lowered string rather than `LIKE`; order is total on `(repo, number)`; `closed` excludes merged. See **Org Search**. |
| 2026-09-03 | `prFieldCoverage` | The live index reports complete coverage, because D1 declares the three array columns `NOT NULL DEFAULT '[]'` and cannot represent the unasked state. No number moves; the "never asked" hint can no longer fire on the live panel. See **Field coverage**. |
| 2026-09-03 | Drilldown label names | Resolved against the subject's own `labelNames` rather than one global table, because cached payloads outlive recomputes that renumber it. See **Label names on a drilldown row**. |
| — | *(initial)* | Document created. |
