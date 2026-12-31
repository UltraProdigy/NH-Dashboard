# NH-Dashboard

A dashboard for monitoring the [GTNewHorizons](https://github.com/GTNewHorizons) GitHub organization.

Zero dependencies — Node 20.6+ and its built-in `fetch`. There is no install step.

## Viewing it

**Hosted:** <https://admin.dashboard.gtnh.app> for admins, and
<https://dashboard.gtnh.app> for everyone else (see **The main dashboard**). The admin one is behind a GitHub
login and only opens for members of the `admin` team, who also get the Admin
Resources pages (Dream Panel, Releases & Tags, Labels, CI Health, Rulesets,
GitHub Logs, Permissions). Logins last a month per browser. Every panel refreshes itself from
D1, within seconds, ten minutes or an hour depending on its tier. How the login
works, and how to set it up again, is under [Login and roles](#login-and-roles).

**Locally:** the page loads everything from the app Worker's API, so it needs
`wrangler dev` rather than a static server. Put `DEV_ROLE=admin`
in `worker/.dev.vars`, then:

```bash
cd worker
npx wrangler dev -c wrangler.app.toml
```

`DEV_ROLE` stands in for the login, and only on `localhost`. By default the
local D1 is empty, so either seed it (`worker/seed.sql`) or add `remote = true`
to the `[[d1_databases]]` binding in `wrangler.app.toml` to read the real
database while the code runs locally (untested here; check Cloudflare's
"remote bindings" docs for the current syntax).

`npm start` and `Dashboard.command` still build `data/` and start the static
server, but the page no longer reads `data/dashboard.json`, so they don't show
the dashboard any more.

The Node crawl itself still needs a token:

```bash
gh auth login     # once — no token stored on disk
npm run build
```

Without a token you get 60 requests/hour instead of 5,000, which isn't enough
for the release sweep.

### Token resolution

Tried in order:

1. `GITHUB_TOKEN` env var — how CI supplies it, and fine for one-offs:
   `GITHUB_TOKEN=$(gh auth token) npm run build`
2. The `gh` CLI's stored credential — nothing on disk, nothing to rotate
3. `.env` (gitignored) — see `.env.example`

### The GitHub App

`NH-Dashbot` (App ID `4745300`) is what reaches private repos, and what will
deliver webhooks later. A personal token cannot see either.

Only the private key is secret. The App ID is public — it appears in the App's
own URL — and the installation ID is deliberately *not* stored: `src/github/app.js`
derives it from `GET /orgs/{org}/installation` on every run, because reinstalling
the App mints a new one and anything hardcoded would break silently the day an
owner reinstalls.

GitHub issues the key as PKCS#1. Convert it once, because Cloudflare Workers'
WebCrypto will only import PKCS#8 and Node accepts either:

```
openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt \
  -in <downloaded>.pem -out nh-dashbot-pk8.pem
```

Then set `GH_APP_ID` and `GH_APP_KEY_PATH` (or `GH_APP_PRIVATE_KEY` with the
contents, for CI). `npm run verify:app` walks the whole chain — JWT, installation
lookup, token exchange, granted permissions, repo counts, and a live traffic
probe — and prints no secrets, so its output is safe to paste into an issue.

Installation tokens last an hour and are cached until five minutes before
expiry, so a long ingest never dies mid-run on a token that aged out.

Repo **Administration: Read** is the notable permission. It is the only route to
traffic data, and it also carries branch protection, collaborator lists, and
repo settings. `discussions` and `repository_projects` were requested but not
granted, and nothing reads them — they can be dropped from the request.

Organization **Custom properties: Read** is for the property filters on
Releases & Tags and on the Labels page's Sync status. Without it both pages
still work, say the permission is missing, and offer no filter.

### Org-Manager, the App that changes things

NH-Dashbot only reads. Anything the dashboard does *to* the org goes through a
second App, `Org-Manager` (App ID `5299242`), so the key that can start a
release isn't the same key that serves every page load, and either one can be
revoked without touching the other. Today that is releasing a daily, the
Releases & Tags page, changes made on the Permissions page and the Updates
card's update PRs (see **Dream Panel → Releasing a daily**, **Dream Panel →
Update PRs**, **Releases & Tags** and **Permissions**). Label-sync is
meant to move onto it later.

It lives in `worker/src/org-manager.js`, beside NH-Dashbot's code in
`github.js` and sharing the JWT signing and token exchange with it, but with
its own token cache. The installation ID is derived the same way.

Setup, once:

1. On the App's settings, give it repository **Actions: Read and write** (for
   the daily) and **Contents: Read and write** (for making and deleting releases
   and tags on Releases & Tags), then accept the change on the org's installation
   page. Releases & Tags can act on any repo, so the installation should cover
   all repositories. If any repo has a tag ruleset, Org-Manager needs to be on
   its bypass list, or releases there fail and its tags can't be deleted. The
   Permissions page also needs organization **Members: Read and write** and
   repository **Administration: Read and write**. Update PRs need repository
   **Contents: Read and write** (already there for releases) and **Pull
   requests: Read and write**.
2. Generate a private key on the App's General page and convert it to PKCS#8,
   as above: `openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt -in
   <downloaded>.pem -out org-manager-pk8.pem`.
3. Set it as the `ORG_MANAGER_PRIVATE_KEY` secret on `nh-dashboard-app`, pasted
   whole. `ORG_MANAGER_APP_ID` is public and sits in `wrangler.app.toml`.

Actions write covers more than dispatching: it can also cancel, re-run and
delete runs in every repo the App is installed on. The dashboard only ever
dispatches the one workflow. Contents write likewise covers pushing to
branches; the dashboard only ever creates releases. Members and Administration
write are the most powerful of the lot: whoever holds the key can change who has
access to anything in the org, which is why it's only ever a Cloudflare secret.

### Dev Requests

The webhook Worker passes every issue delivery to the Dev Requests queue, which
acts on review, hiatus and cape requests in `GTNewHorizons/Dev-Requests` as
Org-Manager. The queue is the `DevRequests` Durable Object in
`nh-dashboard-app`, so Org-Manager's key stays there; the webhook Worker binds it
as `DEV_REQUESTS`. If the queue refuses a delivery, the webhook answers 503 and
the cron redelivers it. Cape requests become a Cape Request issue on
`CustomGTCapeHook-Cape-List`, whose own workflow opens the PR.

The code is NH-Org-Manager's, copied as-is into `worker/src/dev-requests/` (its
`worker/` and `scripts/lib/` modules). To change it, change
NH-Org-Manager and copy it again. Org-Manager needs **Issues: Read and write** on
Dev-Requests and the cape list repo, plus the **Members: Read and write** the
Permissions page already uses. `npm run test:dev-requests` covers the hand-off.
Self-service review teams are discovered from GitHub: visible teams ending in
` Review` directly under Developers or Mod Specific Review. The issue form is
only a selection aid; the requester confirms the full proposed membership list.

### Review requests

The webhook Worker passes every `pull_request` that opens ready, or is marked
ready for review, to the `ReviewRequests` Durable Object in `nh-dashboard-app`
(bound as `REVIEW_REQUESTS`). It reads `config/reviews.jsonc` from NH-Org-Manager
and requests the teams listed for that repo as Org-Manager. A failure answers 503
and the cron redelivers it. The code comes from NH-Org-Manager the same way as Dev
Requests, which documents the config. Org-Manager needs **Pull requests: Read and
write**. `npm run test:review-requests` covers the hand-off.

### Exclusions that apply everywhere

`NH_INGEST_EXCLUDE` is a comma-separated list of repos that never enter the
store: not fetched, not built, not deployed. Wildcards (`*`, `?`) work and a
leading `!` re-includes something an earlier pattern caught — the same syntax as
the release list, sharing the same matcher.

It is env-only, with nothing listed in committed source. For most repos a name
in a config file is harmless, but where a private repo's *existence* is the
sensitive part, writing it into source publishes the very fact the exclusion
exists to hide. Set it in `.env` locally and as a repo secret in CI.

Excluding at ingest rather than at display is a deliberate choice to fail
closed. A record that was never fetched cannot be leaked by a panel that forgot
to filter; one sitting in the store depends on every present and future panel
remembering.

The Worker can't exclude at ingest, because webhooks arrive for every repo, so
D1 holds excluded repos and the exclusion is applied on the way out instead.
Every panel, search and drilldown query runs through `scopedDb` in
`worker/src/scope.js`, which rewrites each `FROM`/`JOIN` on a repo-bearing
table into a filtered subquery. That covers `repos` too, filtered on its `name`
column, since webhooks write a `repos` row for excluded repos too. A new table that names repos
needs an entry in that map, and a CTE must never be named after one of those
tables, because it would be rewritten as well.

### The crawl

`.github/workflows/build.yml` used to crawl the org daily and publish `web/` and
the built JSON to GitHub Pages. Pages is retired: a static site can't be put
behind a login, and it served `dashboard.json` and `drilldown.json` to anyone.
Every panel now comes from D1 through the app Worker.

What's left is the crawl (`npm run ingest` then `npm run build`), run by hand
with **Run workflow** when the local tooling needs a fresh ingest store, for
the parity tests or `worker/seed.js`. Its output goes into the Actions cache
only. It still needs the `GH_DASHBOARD_TOKEN` and `NH_INGEST_EXCLUDE` repo
secrets.

To finish retiring Pages: repo **Settings** → **Pages** → unpublish the site.

### Page security

The page builds its HTML from template strings, and much of what goes into them
was written by someone on GitHub: titles, label names, logins, commit messages.
Two rules keep that text from becoming markup:

- Text from data goes through `esc()`.
- URLs from data go through `safeUrl()`, which escapes them and replaces
  anything that isn't `https://` with `#`. URLs the page builds itself from
  `encodeURIComponent` parts don't need it.

Label colors go into a `style` attribute, so they are escaped too, even though
GitHub only ever sends hex.

Behind those rules sits a Content Security Policy in a `<meta>` tag. Scripts load only from the site itself, so inline
`<script>` and inline handlers like `onerror=` are refused. That means a value
that slips past `esc()` can put markup on the page but can't run anything.
Event handling belongs in a listener in JS, the way `main.js` removes broken
avatars. `connect-src` allows only the page's own origin (the Worker that served it) and
`http://localhost:8787`, so `?api=` can't point the page at any other origin. Inline `style` attributes are
still allowed, because the cards set widths and colors that way.

`404.html` keeps its inline redirect script and allows it by its SHA-256 hash.
Any edit to that script changes the hash. `npm run test:csp` recomputes it and
fails on a mismatch, and the deploy workflow runs that test before deploying. A stale
hash would otherwise break every deep link without an error anywhere but the
visitor's console. To update it, take the hash the failing test prints and put
it in the policy at the top of `404.html`.

`DEFAULT_API` in `live.js` is empty, meaning the page's own origin. If it ever
points somewhere else, that origin has to be added to `connect-src`; the test
checks it is.

### Deploying the Workers

There are three Workers on the one D1 database, and a fourth that doesn't use it:

| Worker | Config | Serves | Behind Access |
|---|---|---|---|
| `nh-dashboard` | `worker/wrangler.toml`, `src/index.js` | `/webhook`, the cron recompute, `/api/health` | No |
| `nh-dashboard-app` | `worker/wrangler.app.toml`, `src/app.js` | `web/` as static files, and the read API under `/api/` | Yes |
| `dashboard` | `worker/wrangler.dashboard.toml`, `src/dashboard.js` | The same `web/`, and the public tier's API (see **The main dashboard**) | No |
| `nh-discord-relay` | `worker/wrangler.relay.toml`, `src/relay.js` | The org webhook on its way to Discord (see **GitHub Webhook**) | No |

They're split because GitHub's webhooks can't log in, and Cloudflare's Access
for Workers covers every hostname a Worker has. So the webhook Worker serves no
dashboard data at all, only row counts on `/api/health`, and everything a person
reads comes from the app Worker.

`.github/workflows/worker.yml` deploys all four on any push to `main` touching
`worker/**`, `src/shared/**`, `web/**` or the lockfile. It runs the
self-contained suites first (handlers, app, dashboard, csp, recompute,
backfill-prs, freshness and the rest), then `wrangler deploy` for each Worker,
then three checks: `/api/health` on the webhook Worker must answer,
`/api/dashboard` on the app Worker must *not* answer without a login (a 200
fails the run), and on `dashboard` the public API must answer while an admin
panel and `/api/recompute` are 404s, and `/api/whoami` without a cookie must
say `public`.

**`src/shared/**` is in the path filter deliberately.** The panels import their
rules from there and those modules are compiled into the bundle, so a change
that skipped a deploy would leave the live cards computing by the old rule.

**The parity suites are not in the gate.** They read `data/ingest`, a 30 MB
Actions cache from the crawl. Gating a deploy on that cache would couple two
things that have nothing to do with each other.

**Secrets live on each Worker separately.** `GITHUB_WEBHOOK_SECRET` belongs to
`nh-dashboard` and `ACCESS_AUD` to `nh-dashboard-app`. `GH_APP_PRIVATE_KEY`
belongs to both: the webhook Worker's cron uses it to redeliver failed
deliveries and verify the Dream Panel, and the app Worker uses it for the
Verify button. It must be the PKCS#8 file (`nh-dashbot-pk8.pem`), pasted whole.
`GH_APP_ID` is public and lives in both `wrangler` files. `ORG_MANAGER_PRIVATE_KEY` belongs to
`nh-dashboard-app` only, for the Release new daily button and the Dev Requests queue. If `NH_INGEST_EXCLUDE` is set on `nh-dashboard`, set it on
`nh-dashboard-app` too, or search and the drilldowns will show excluded repos
that the cached panels hide. Set secrets with `wrangler secret put NAME` (add
`-c wrangler.app.toml` for the app) or in the Cloudflare dashboard; they
survive deploys.

`dashboard` has one secret, `GITHUB_OAUTH_CLIENT_SECRET`, the sign-in OAuth
App's (`wrangler secret put GITHUB_OAUTH_CLIENT_SECRET -c wrangler.dashboard.toml`).
The App's client ID is public and goes in `GITHUB_OAUTH_CLIENT_ID` in
`wrangler.dashboard.toml`; while it's empty, sign-in is off and everyone is
public. `dashboard` must never get `GH_APP_PRIVATE_KEY`,
`ORG_MANAGER_PRIVATE_KEY` or any other App key: it would put private repos or
team membership one bug away from the public. The tiers it serves come from D1
instead (see **The main dashboard**).

`nh-discord-relay` has its own: `GITHUB_WEBHOOK_SECRET` (the org webhook's,
not the App's), `DISCORD_WEBHOOK_URL`, `DISCORD_ADMIN_WEBHOOK_URL` and,
optionally, `GITHUB_ADMIN_WEBHOOK_SECRET`. It deploys between the other two
because the app binds its Durable Object.

### Login and roles

The whole dashboard is behind Cloudflare Access with GitHub as the only login
method. The setup steps are in the "Cloudflare Login Setup" project doc. In
short: a Zero Trust team (`nh-dashboard.cloudflareaccess.com`), a GitHub OAuth
App owned by the org, Access turned on for all of `nh-dashboard-app`'s traffic,
and one policy, "GitHub Login", which should allow only the `Admin` team of
GitHub organization `GTNewHorizons`.

**Admins only.** The Worker refuses everyone who isn't on the admin team, for
pages and static files as well as `/api/`, whatever the Access policy says. A
page request gets a short 403 page linking to `MAIN_URL` (`dashboard.gtnh.app`),
and an API request a 403 with `{ error, dashboard }`. If the person's teams
can't be read, it's a 503 asking them to reload. Webhooks, the cron and the
other Workers don't go through this check: they use the webhook Worker or the
Durable Objects directly.

**The Worker checks the login itself.** Access sits in front, but every
request also goes through `access.js`, which verifies the
`Cf-Access-Jwt-Assertion` token: RS256 signature against the team's published
keys, audience (`ACCESS_AUD`), issuer (`ACCESS_TEAM_DOMAIN`), expiry and
not-before, with a minute of leeway. Without `ACCESS_AUD` set, every request is
refused. No token is a 401, a bad one a 403. No `/api/` response carries a CORS
header, and all are `private, no-store`.

Static files (`web/`) go through the Worker too (`run_worker_first = true`), so
they get the same checks. Deep links get `404.html`, which hands the route
back to the app (`not_found_handling = "404-page"`).

**Roles.** Anyone who isn't an admin is a member here, and members are refused.
`roles.js` asks Access for the person's identity
(`ctx.access.getIdentity()`, or the team's `get-identity` endpoint). For a
GitHub login that identity has no `groups`. It lists `orgs` as `{ id, name }`
and `teams` as `{ name, org_id }`, using the team's display name (`Admin`)
rather than its slug:

```json
"orgs":  [{ "id": 12788076, "name": "GTNewHorizons" }],
"teams": [{ "name": "Admin", "org_id": 12788076 }, { "name": "Developers", "org_id": 12788076 }]
```

A person is admin when one of their teams belongs to the GTNewHorizons org
(matched through `org_id`) and its name is exactly `admin`, in any case. A
lookalike such as `admin_` or `Admin!` doesn't count. If the real team is ever
renamed, change `ADMIN_TEAM` too or nobody is an admin. An `Admin` team in some other org doesn't count, and a failed lookup lets
nobody in. `groups` in the `GTNewHorizons:admin` form is also accepted, in case
the identity provider ever changes. The answer is cached per person for five
minutes. `GITHUB_ORG` and `ADMIN_TEAM` in `wrangler.app.toml` name the org and
team.

Access records teams when a person signs in, so someone added to `admin`
becomes admin at their next sign-in. To make it immediate, revoke their
session in Zero Trust → **Users** and have them reload.

`/api/whoami` returns `{ email, role, groups, sessionExpires }`, with `groups`
listing teams as `GTNewHorizons:Admin`. To see the raw identity, open
`/cdn-cgi/access/get-identity` on the dashboard's address while signed in.

Changes, such as `POST /api/recompute` and `POST /api/verify`, also have to come
from the dashboard's own origin.

`ADMIN_PANELS` in `web/js/roles.js` lists the panels the main dashboard never
serves, and the page leaves them out of the poll there. They're the two only the Dream Panel uses (`approvedUnmerged`,
`changesRequested`) and the Labels page's two (`labelSync`,
`labelUsage`). Hiding a page in the sidebar is
only for display. What actually protects a panel is the Worker refusing it.

**Routes**, all `GET` except the recompute:

| Route | Returns |
|---|---|
| `/api/whoami` | Who you are and your role |
| `/api/dashboard` | Every panel this role may read, from `panel_cache`, in one response |
| `/api/version` | The version number the page polls, and when the Updates card last changed |
| `/api/panel/:name` | One cached panel |
| `/api/search`, `/api/search/facets` | Org Search |
| `/api/contributor/:id`, `/api/repo/:id` | One drilldown subject |
| `POST /api/recompute` | Admin only; `?force=1` rebuilds everything |
| `POST /api/verify` | Admin only; checks the Dream Panel against GitHub and fixes what's wrong |

`/api/dashboard` replaces the old `data/dashboard.json`. The cached JSON is
spliced in as text rather than parsed, since it runs to megabytes. A panel
with no cached row comes back `ok: false`, `down: true`, with an empty shape,
so the page renders it red rather than breaking.

**Signing out.** The sidebar's **Sign out** links to `/cdn-cgi/access/logout`,
which Access serves itself. It ends the person's session across every Access
application. To switch GitHub accounts they also have to sign out of GitHub,
or the next login quietly reuses whoever is signed in there.

**Removing someone.** Access remembers a person's teams from when they signed
in, so removal from the org or from `admin` takes effect at their next login,
up to a month later. To cut them off at once, revoke their session in Zero
Trust → **Users**.

**Who a change is credited to.** Everything the dashboard records about who did
something (scans, pins, releases, snapshots, webhook rules, permission and
property changes, update PRs and the *via dashboard* lines in the logs) stores
the admin's GitHub login, from `actorOf` in `app.js`. The Access email is used
only when Access gives no login, and for sign-in and the owner check
(`ORG_OWNER_EMAILS`), which can only go by email. Records made before this
stored the email. The page shows any email it still finds through `personName`
in `format.js`: the login for a GitHub noreply address, otherwise only the part
before the @.

### The reconcile

`.github/workflows/reconcile.yml` runs `worker/backfill-prs.js` every six hours
over a three-day window, applies the SQL to D1, and stamps the tables it wrote
so the next cron tick rebuilds the panels over them.
**Reconciling D1** below has the why; this is the shape.

The window overlaps itself eleven times over, so a failed run is corrected by
the next rather than leaving a hole the width of the outage. Use **Run
workflow** with a `since` date for anything wider — a row that went wrong and
has been quiet since is only reachable by widening it.

**It walks every repo, and does not filter on `pushedAt`.** That would cut ~300
GraphQL queries to ~30, and it would also skip exactly what this job exists to
catch: a PR closed without merging and a review submitted both change state
without pushing anything.

**The stamps are not optional.** `recompute` only rebuilds a panel when one of
the tables it reads has a `wrote:<table>` stamp newer than the panel, and a
write straight to D1 leaves none. So the SQL the job applies ends by stamping
`wrote:pull_requests` and `wrote:reviews` in the same format the webhook uses,
and the cron picks them up within ten minutes (an hour for the hourly panels).
This used to be a `POST /api/recompute?force=1` to the webhook Worker, which
no longer has that route, and the app Worker's copy needs a login. A quiet
window applies nothing and stamps nothing, which is the normal case.

Two new repo secrets, alongside `GH_DASHBOARD_TOKEN` and `NH_INGEST_EXCLUDE`:

| Secret | Used by | Needs |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | both new workflows | Edit Cloudflare Workers, plus D1 edit on the account |
| `CLOUDFLARE_ACCOUNT_ID` | both new workflows | The account ID from the Cloudflare dashboard sidebar |

### Traffic

`npm run ingest:traffic` appends to `data/ingest/traffic.ndjson`: views and
clones per repo per day, two requests per repo.

It runs ahead of the rest of the going-live work because it is the only dataset
with a deadline. GitHub keeps traffic for 14 days and offers no backfill, so a
day not captured is gone for good. PRs and issues are retained indefinitely and
can be walked whenever.

That also means **the Actions cache is the wrong home for it.** Losing a cache
entry costs the ingest nothing — watermarks reset and the next run re-walks from
the API. Losing it costs traffic everything older than the current window, which
is the exact loss this job exists to prevent. Until the store is somewhere
durable, run it locally.

## Panels

Every figure any of these produce is defined in [Calculations.md](Calculations.md)
— what is counted, what it is divided by, what is left out, and what renders when
the sample is empty. Go there first when a number looks wrong; the definition is
the answer more often than the code is.

| Panel | Cost | How it works |
|---|---|---|
| Approved, not merged | 1 search | `review:approved` is *current* state, so anything since un-approved drops out automatically |
| Changes requested | 1 search | Same — already excludes anything since approved |
| PRs by label | 1 search per label | Label list is read from Label-Sync-GTNH on every build, so it tracks the org's managed set automatically |
| Needs release | ~30 GraphQL + 1 REST and ≥1 GraphQL per candidate | Sweeps every repo's HEAD vs its last release tag; only compares where they differ, then keeps the ones whose new commits came from a PR |
| Contributors | 0 (reads local store) | Aggregated from ingested PR/review data — see below |
| Drilldowns | 0 (reads local store) | Same data pivoted onto one contributor or one repo — see below |
| Most grossing | 0 (reads local store) | Most commented / 👍 / 👎 PRs, per repo and org-wide |
| PR size buckets | 0 (reads local store) | Lines changed per PR in five buckets, against time to merge — all time, see Calculations.md |
| Issue analytics | 0 (reads local store) | Triage state, volume, labels, and who files, answers and closes — aggregated from ingested issue data, see below |
| CI health | ~30 GraphQL + 1 REST per active repo | Recent completed runs on each repo's default branch — the only panel that reaches past PR data |
| Actions load | 0 (reuses CI health's sample) | Org-wide runs and wall-clock minutes per month, projected |
| Org Search | 0 at build; ~55k rows read per query at runtime | Not a panel — `/api/search` reads the tables directly, per request. See **Org Search** below |

## Freshness

Every card is ringed in the colour of how its numbers get rebuilt, and the
topbar counts the rings on the page you're looking at.

| Ring | Tier | Meaning |
|---|---|---|
| Green | `direct` | Read from the database on every request, with nothing cached in between — Org Search, and only Org Search |
| Green | `instant` | Rebuilt the moment GitHub delivers the webhook — Approved-not-merged, Changes requested and Needs a release |
| Blue | `cron` | Recomputed by the Worker every 10 minutes — By label, Label mix and Actions load on PR Analytics, and every card on the contributor and repo drilldowns |
| Purple | `hourly` | Recomputed by the Worker at most once an hour — the rest of PR Analytics, Issue Analytics, Repo Activity and Contributor Activity |
| Amber | `build` | From the last Actions build, because nothing serves it live yet — nothing, now that all ten panels are ported |
| Grey | `manual` | Read from GitHub every 6 hours or when an admin presses Refresh, shown as "every 6 h" — the Dream Panel's Updates card |
| Red | `down` | Should have been blue or green, and the API didn't answer. Same stale data as amber, entirely different meaning |

`direct` and `instant` share the green, and that is deliberate rather than a
collision. The colour answers the reader's question — is what I am looking at
current — and for both the answer is the same: as current as the last delivery.
What differs is the mechanism, which is what the label and the tooltip are for.
A card cannot simply be called `instant` when nothing rebuilds it, because the
tooltip would then describe a rebuild that never happens.

`direct` and `manual` are the tiers a card names for itself, in a `tier()` on the
module, because there is no panel behind it to read a header from. Every other
card resolves through `PAGE_PANEL`, and `test/freshness.test.js` asserts that a
card does one or the other — a card with no ring at all is the quietest of the
failures this indicator exists to catch, so there is no third option.

Amber is deliberately kept rather than removed with its last occupant. It is the
statement "static by design", and a panel added later has to be able to make it
before it reconciles.

The tier is read from the `x-refresh` header the Worker sets, not from a list in
the frontend, so promoting a panel from the ten-minute recompute to the webhook
path retints its card with no change on this side. Which panels the page tries
to overlay is `LIVE_PANELS` in `web/js/live.js`; which of those the Worker treats
as instant is `INSTANT` in `worker/src/recompute.js`.

`INSTANT` names the events each panel answers to rather than one list for the
tier, because the three do not move together: the two review cards follow
`pull_request` and `pull_request_review`, Needs a release follows `push` and
`release`. A delivery rebuilds only the panels it can have changed.

**A rebuild bumps `version` only when the blob it produced is different**, and
that guard is what made promoting a `push`-driven card affordable. A bump is not
a cheap signal — `live.js` re-fetches all nine overlay panels on any change, and
both drilldown subject caches are keyed on `version`, so a bump discards up to
7,047 folded payloads. Most pushes move no repo across the release threshold and
produce a byte-identical panel, and those cost nothing beyond the ~12ms rebuild.
`computed_at` is still written, because the panel really was recomputed; that is
a different claim from "the answer moved".

### Which panels a tick rebuilds

A delivery that wrote something stamps `wrote:<table>` in `meta` with the time
of the write. Each entry in `PANELS` lists the tables it reads, and the cron
rebuilds a panel only when one of those was stamped after the panel's own
`computed_at`:

| Panel | Reads |
|---|---|
| analytics | pull_requests, reviews |
| contributors, drilldown, repos | pull_requests, reviews, issues |
| issues | issues |
| approvedUnmerged, changesRequested | pull_requests, reviews, labels |
| needsRelease | repos, commits, releases, pull_requests |
| ciHealth | repos, workflow_runs |
| byLabel | labels, pull_requests |
| labelSync | labels, repo_labels |
| facets, which also writes labelUsage | pull_requests, issues |

A tick that only saw CI runs rebuilds `ciHealth` (~80k rows) instead of every
panel (~12M). A `label` delivery writes `repo_labels`, which only `labelSync`
reads, so it rebuilds that and nothing else.

A few rules sit on top of that:

- **The heavy six are rebuilt at most once an hour.** `analytics`, `issues`,
  `repos`, `contributors`, `drilldown` and `facets` carry `hourly: true` in
  `PANELS`. They are most of the rows a full build reads, and they chart
  months and years or feed a picker, so a ten-minute cadence buys nothing
  anyone can see. A written table
  holds them until they are 55 minutes old rather than 60, because a tick lands
  a few seconds either side of the one an hour before. The recompute reports
  them as `held` in its result while they wait, and `refreshTier` answers
  `hourly` for them so their cards are purple. A quiet heavy panel is rebuilt
  after six hours rather than one.

- **Any other panel older than an hour is rebuilt anyway.** Several panels bake day
  counts against the time they were built (`ageDays`, `daysSinceRelease`), so a
  panel whose tables have been quiet still has to move with the clock.
- **A handler that throws stamps every table**, since it may have written any
  of them before it failed.
- **A failed panel keeps its old `computed_at`**, so the next tick sees it as
  due and tries again, while the previous blob stays served.
- **The drilldown subjects** fold from pull_requests, reviews and issues, and
  their caches are keyed on `version`. A stamp on any of those newer than the
  last run (`checked_at`) bumps `version` even when every panel blob came back
  the same. This replaces the old `dirty_subjects` flag.
- **`?force=1` rebuilds everything**, whatever the stamps say.

`dirty` and `dirty_subjects` are no longer read. Production D1 still has both
rows, and they are harmless.

### The main dashboard

`dashboard.gtnh.app` is the dashboard for everyone below admin, with no
Cloudflare Access and so no seat limit. Its workers.dev address is off, since
sign-in only works on the host the OAuth App's callback names. It serves the
same `web/` pages as the admin Worker; the API answers per tier and the sidebar
hides what the tier can't open. The plan is in the "Developer Login Plan"
project doc. Built so far: the public tier, signing in, each signed-in person's
own panel versions, and Queries for signed-in members and developers. Dev
Resources comes next.

**What it serves.** Every read is a version (see **Access sets and panel
versions**), answered under the plain name, so the page doesn't know which
version it got. The public tier reads `<row>@public`. A signed-in member or
developer reads `<row>@<key>` for their own access set, so Org Analytics
includes the private repos they can see on GitHub and no others. The key comes
from the session's join to `member_access` on every request, never from the
request, and must look like a set key. Until that set's rows exist (a set new
since the last hourly build), each panel falls back to `@public`, never to the
full row:

| Route | Returns |
|---|---|
| `/api/whoami` | `{ role, scoped: true, login, signedIn }`, plus `note` when a signed-in person gets the public tier and `adminUrl` for admins |
| `/api/version` | `version`, `checkedAt` and `behind` only, without the admin Worker's Updates, filter and exclusion stamps |
| `/api/dashboard` | The public panels from the viewer's version |
| `/api/panel/:name` | One of `panelsFor("public")` from the viewer's version |
| `/api/search`, `/api/search/facets` | Members only. Search over their allowlist; facets from `facets@<key>`, else `facets@public`, else a live answer over the allowlist |
| `/api/panel/drilldown` | Members only. The drilldown picker index from `drilldown@<key>`, else `drilldown@public` |
| `/api/contributor/:login`, `/api/repo/:name` | Members only. One drilldown subject folded over their allowlist |

**Member queries.** Search, live facets and drilldown subjects read the tables
on the request, so they run on a `scopedDb` with an allowlist: the snapshot's
public repos (`meta.public_repos`) plus the viewer's set from `access_sets`,
cached a minute per isolate. A repo that isn't on the list, including one the
snapshot doesn't name, is invisible, so a hidden repo's drilldown is a 404.
Without the public list the query refuses (503) rather than running unscoped,
and `scopedDb` throws if asked for an allowlist without a list of names. A
subject is cached under `<id>@<key>` (`@public` for a member with no private
repos), so people with different access never share a payload; an id with `@`
in it is a 404. To the public tier, and to a signed-in ex-member, these routes
are a 404; a POST to them is a 405, as on every known route.

Everything else under `/api/` is a 404, for any method: admin panels, panels
with no versions (`needsRelease`, `byLabel`, `ciHealth`) and every admin
route. The name regex doesn't accept `@`, so a version row
can't be asked for by name, and nothing in the request picks the version.
Without an `@public` row the panel is down, never the full row. Responses are
`private, no-store` with no CORS header.

The Worker binds D1 and the static files only: no GitHub App key, Permissions
object or Org-Manager binding.

**Signing in.** The dashboard runs its own GitHub login (`worker/src/auth.js`),
with an OAuth App owned by GTNewHorizons, separate from the one Access uses.
GitHub only says who someone is; what they get comes from `member_access`.

1. `/auth/login` makes a random `state` and a PKCE verifier, keeps both in a
   ten-minute `__Host-signin` cookie, and sends the browser to GitHub with no
   scopes.
2. `/auth/callback` checks `state` against the cookie (no GitHub call
   otherwise), exchanges the code with the verifier, and asks `GET /user` for
   the numeric `id` and `login`. The GitHub token is then revoked
   (`DELETE /applications/{client_id}/token`); it is never stored.
3. The person must have a `member_access` row with their **user id** and a
   tier, and the snapshot behind the table must have been read from GitHub in
   the last 24 hours. Otherwise no session is made and the page says why
   (`?signin=not-member`, `unavailable`, `failed`, `cancelled`).
4. The session is a random 32-byte token in `__Host-session` (HttpOnly, Secure,
   SameSite=Lax, Path=/, no Domain), for seven days. D1's `sessions` row keys
   on the token's SHA-256 and holds the user id, login and dates only. A sign-in
   sweeps expired rows, replaces the browser's previous session and keeps each
   person's newest five.

Matching on the user id means a renamed account keeps its tier and a new account
that takes an old login gets nothing.

**Every request re-checks.** A request that needs to know who's asking joins
its session to `member_access` on the user id, so the tier is whatever the
recompute last stored: someone who leaves the org or moves to hiatus loses the
tier within a tick, without signing in again. If the snapshot is over a day old
(`meta.access_read_at`), everyone signed in gets the public tier. An unknown,
malformed or expired cookie is the public tier and is cleared. `/api/version`
carries nobody's data, so it never reads a session.

| Tier on the main Worker | Who |
|---|---|
| `public` | No session, or signed in but not (or no longer) a member |
| `member` | Org member, including Developers on Hiatus |
| `developer` | Under Developers; admins too, with a link to the admin Worker |

**Signing out** is a `POST /auth/logout` whose `Origin` must be the dashboard's
own: it deletes the row and clears the cookie. The page's CSP forbids form
posts, so the sidebar's **Sign out** sends it with `fetch`. Deleting a person's
`sessions` rows cuts them off at once. On the main Worker the sidebar shows
**Sign in** to the public tier and **Sign out** once signed in, with a short note
when a sign-in didn't give more than the public tier (`web/js/account.js`).

**Setting it up.** Create an OAuth App under GTNewHorizons → Settings →
Developer settings → OAuth Apps, with callback
`https://dashboard.gtnh.app/auth/callback`. Put its client ID in
`wrangler.dashboard.toml` and its secret with `wrangler secret put`. Run
migration `016-dashboard-login.sql` first.

**Which panels a tier reads.** `panelsFor(tier, { scoped })` in
`web/js/roles.js`. On this Worker (`scoped`) every tier reads only
`VERSIONED_PANELS`, the live panels the recompute also writes per access set.
`panelsFor("member")` without `scoped` would keep every non-admin panel, but no
site serves that since the admin Worker refuses members. An unknown tier gets the scoped list.

**The sidebar.** `restrictTo(tier, keep)` in `pages.js` drops the sections a
tier can't open and every card whose `reads` names a panel it can't read. For
the public tier that leaves Org Analytics without the CI card on Org Overview
and Label mix and Actions load on PR Analytics. Without the drilldown pages,
contributor and repo names link to GitHub instead. **Sign out** is removed.
Signed-in members and developers also get Queries.

**Edge cache.** Public answers go through the Cache API (`edge-cache.js`), so
most anonymous views never reach D1. Only the public tier is answered from it;
a signed-in member's reads go to D1. Keys are built by the Worker under
`/__edge/public/`, never from the request. `/api/version` is kept 30 seconds;
`/api/dashboard` and each panel 10 minutes under a key that carries the
version, so a bump is never answered from an older copy. Anything per person
must never go through this cache. Webhook deliveries that move an admin panel
bump the version too, which costs one D1 read per public panel per data centre.

**Testing.** `npm run test:dashboard`, in the deploy workflow. It checks that no
full or per-set row is ever served (including before the versions exist), that
`/api/version` has no admin stamps, that admin panels and routes are 404s, the
edge cache's keys and version bump, the Worker's bindings, and the public
sidebar. `npm run test:login`, also in the workflow, covers signing in against
a fake GitHub: the redirect and its cookie, a mismatched or missing `state`, the
PKCE exchange and token revocation, non-members, outside collaborators and
reused logins, each tier (hiatus as member, admin as developer), expired and
forged sessions, an ex-member and a tier drop on the next request, a stale
snapshot, sign-out's `Origin` check, the session housekeeping, and which version
a signed-in person reads: their own set's, `@public` for a set with no rows yet
or a key that isn't one, and never the full row. It also covers member queries:
search, facets, the drilldown index and subjects see the public repos plus the
viewer's own and nothing else, hidden repos are 404s, two sets never share a
cached subject, a missing public list refuses, and all of it is a 404 without a
session.

**Viewing as.** On the admin dashboard, admins get a **Viewing as** switch in
the top bar: Admin, Developer, Member, Public. Picking a tier sets the
`__Host-view-as` cookie (session-long, `SameSite=Strict`) and reloads. While it
is set, the admin Worker answers every `/api/` request through the main
Worker's own routes (`answerAs` in `dashboard.js`, `view-as.js`), so the pages,
cards and data are what that tier gets on `dashboard.gtnh.app`. Developer and
Member use the access set most people on that tier have; the bar says how many
private repos it holds and how many people share it. Nothing can be changed
while viewing as another tier, since the main Worker has no write routes, and
admin routes are 404s. The cookie is ignored for anyone who isn't an admin, and
previews are never edge-cached. Pick **Admin** to go back. Tests are in
`npm run test:app`.

### Folded panels

A panel in `PANELS` with `fold` instead of `fn` doesn't query D1 itself. The
first one due in a run calls `loadRows` (`worker/src/rows.js`), which reads the
tables in its `reads` with one `SELECT` each, one table at a time, and every
fold panel in that run shares the result. The rows are dropped once the last
fold panel has run.

Every hourly panel is folded:

| Panel | Reads | SQL version read |
|---|---|---|
| `analytics` | `pull_requests`, `reviews` | ~6.1M |
| `issues` | `issues` | ~4.3M |
| `repos` | `pull_requests`, `reviews`, `issues` | ~0.98M |
| `drilldown` (index only) | `pull_requests`, `reviews`, `issues` | ~0.80M |
| `facets` (and `labelUsage`) | `pull_requests`, `issues` | ~0.43M |
| `contributors` | `pull_requests`, `reviews`, `issues` | ~0.27M |

Together they read each of the three tables once, ~107k rows an hour on the
export, where the SQL versions read ~12.9M.

The drilldown index was folded rather than filtered at serve time: filtering
would still leave its SQL reading ~0.8M rows every hour, and the fold needed
nothing but two more pull request columns and the shared maps.

- **Excluded repos.** `loadRows` goes through the scoped handle, so a fold never
  sees an excluded repo.
- **Shared derived maps.** Numbers more than one fold needs (the PR index, each
  PR's first human review, approvers, PRs with changes requested, each author's
  first PR and first issue, the parsed issue records with closer and fixer) come
  from `worker/src/folds/derive.js`. PR-keyed maps are a `PRMap` (one map per
  repo, keyed on the number, so no string per key), each PR's approvers are a
  flat `[login, at, …]` list walked with `forEachApproval`, and an issue record
  reads through to its row, keeping only the parsed labels and assignees (label
  names shared across rows), closer and fixer. Each is built the first time a fold asks
  for it and cached on the rows object, so the second fold gets the same map
  and a filtered view of the rows gets its own. None of them depend on the
  clock. A fold that needs one of these must use it rather than build its own.
- **Memory.** Measured on the export, as JSON-shaped rows (what D1 hands back),
  not node:sqlite objects, with `--expose-gc`:

  | | Size |
  |---|---|
  | On the wire | PRs 14.0 MB, reviews 5.7, issues 16.3 |
  | Parsed rows held for the run | ~44 MB (PRs 17.6, reviews 7.7, issues 18.6) |
  | Derived maps held for the run | ~9 MB (review facts 3.8, issue records 3.6, PR index 1.5, first PR/issue 0.3) |
  | Smallest heap that loads the three tables and runs all six folds | ~74 MB |

  Loading the tables at once instead of in turn put the peak at ~92 MB, because
  every response was in hand before any was parsed. Before the maps were
  trimmed they held ~22 MB, and two folds needed ~83 MB. ~80 MB is the point at
  which to look again; the next lever is the issue `title` column, which only
  triage and *Most discussed* use.
- **Timing.** The Workers clock doesn't move during pure CPU work; it catches
  up on the next I/O. Measured the obvious way, every fold reported `ms: 0` in
  production. So a fold's `ms` is read after the cache read that follows it,
  which adds one D1 round trip (a few ms) to the fold's own time. The load is
  timed on its own and returned as `load: { ms, rows }` in the recompute's
  result. `test:recompute` runs one build on a clock that only moves on I/O to
  keep this honest.
- **Columns.** `COLUMNS` in `rows.js` lists what each table loads. A fold that
  needs another column adds it there.
- **Parity.** `npm run test:parity:read-once` runs the SQL panel and the fold
  on the same database at the same clock and requires the JSON to be
  byte-identical. It runs at the export's own clock, 400 days earlier, and
  with the three busiest repos excluded. The SQL panel file stays as that
  reference until every heavy panel is folded and production agrees.

Converting a panel: write `worker/src/folds/<panel>.js` from the SQL panel's
rules and the maps in `derive.js` (add a map there if a second fold will need
it), add any columns it needs to `COLUMNS`, switch its `PANELS` entry from
`fn` to `fold`, add it to the parity test, and lower `BUDGET.fullBuild`. The
SQL a fold mirrors sometimes orders rows itself; match it with `byBytes` from
`worker/src/folds/facets.js` (UTF-8 byte order), not `<`.

**The drilldown is the one panel whose tint is not decided by the panel alone.**
It arrives in two pieces — an index once per session and one payload per subject
— and either half can fall through to the build file on its own. So a green
index over a build-file subject would be a confident blue about data the API
never served, across 22 of the 65 cards at once. `drillOnBuild` in
`web/js/data.js` reads both halves, and either one on the file makes the card
red.

The colour itself comes from the subject, not the index. The index only feeds
the pickers, while every card on a drilldown page draws from the subject
payload, which is folded on the request against the current `version`.
`fetchSubject` keeps the subject's own `x-refresh` header on its cache entry and
`freshness` reads that, so the cards stay blue whatever the index's tier is.

**The topbar counts cards, not panels.** That distinction is the whole reason
the line was rewritten. A panel is a data source and a card is a thing on
screen, and the two are not one-to-one: `analytics` is a single panel behind all
eleven PR Analytics cards, `contributors` a single panel behind five. The
old line counted panels — "7 panels live" — above a page whose rings could never
be added up to seven, which made the indicator unfalsifiable and therefore
useless. It now counts the cards this render actually drew, so the tally and the
rings are the same thing said twice. It moves as you change page or open a tab
for that reason; a fixed dashboard-wide total would be back to a number with
nothing on screen to check it against.

`visibleIds()` and `tierCounts()` in `web/js/render.js` are the two halves, both
exported so `test/freshness.test.js` can assert the unit directly. Tiers with no
cards print nothing rather than a zero.

### Access sets and panel versions

The main dashboard (`dashboard.gtnh.app`, see **The main dashboard**)
shows each person only the repos they could see on GitHub. The webhook Worker's
recompute prepares that data. The public tier is served the `@public` rows and
anyone signed in their own set's rows.

**Access sets.** Every tick, the recompute reads the Permissions object's
`/entities` (org, teams and repos, without the change history). For each org
member it uses `personAccess` from `web/js/permissions-calc.js`, the Permissions
page's own calculation, with archived repos included. The repos that aren't
public are that member's set. Members with the same set share it. A set's key
is the first 12 hex digits of the SHA-256 of its sorted names; the empty set is
`public`.

- `access_sets (key, repos)` holds each set, `repos` a JSON list.
  `member_access (login, set_key)` holds each member's key. Logins match
  without case.
- Outside collaborators aren't members, so they aren't listed and get the public
  tier.
- A hash of the whole answer is kept in `meta.access_hash`. An unchanged
  snapshot reads neither table. A changed one rewrites only the rows that moved.
  Sets are written before the members that point at them, and gone sets
  removed last.
- The snapshot's public repos are kept in `meta.public_repos` (sorted JSON
  names), written with the sets and only when the list changes. The main
  dashboard's member queries build their allowlist from it.
- If the binding is missing, the read fails, or the snapshot is incomplete
  (`completeSnapshot`), the tables are left as they are, no version is built,
  and the recompute's result says why under `access.skipped`. There is no
  "show everything" fallback.
- Migration `015-access-sets.sql` creates the tables. Until it runs, the
  recompute reports `failed.access` and builds no versions; the full panels are
  unaffected.
- Each `member_access` row also carries the member's GitHub `user_id` (from
  `org.ids` in the snapshot) and their dashboard `tier` (see **Dashboard tiers**
  in `Calculations.md`), for the main dashboard's sign-in. Both are part of
  the hash, so a tier change alone rewrites that one row. After each good read
  the recompute stores the snapshot's `readAt` in `meta.access_read_at`.
  Migration `016-dashboard-login.sql` adds the columns and `sessions`; until it
  runs, the recompute reports `failed.access` and the stored versions stop
  moving.

**Versions.** When the hourly fold panels are due, each also gets:

- `<row>@public`: only public repos;
- `<row>@<key>` for each set: public repos plus that set's private ones.

`labelUsage` is admin-only, so it gets none. A version is the same fold over the
same loaded rows, filtered by repo (`worker/src/versions.js`), so it costs no D1
reads. The filtered tables are new arrays over the same row objects.

- **One at a time.** Once the full panels are written, their derived maps are
  dropped (`forget` in `derive.js`). Then each version is filtered, folded,
  written and dropped before the next. Memory doesn't grow with the number of
  sets.
- **Sets that fold to the same answer share one fold.** Only the repos that
  have rows matter, so sets that differ only in repos with no PRs, reviews or
  issues are folded once and written under each key. A set that can see every
  repo with rows writes the full panels' JSON without folding.
- **Pruning.** When the stored sets change, `<row>@<key>` rows for keys no
  longer in `access_sets` are deleted. A set that's new since the last hourly
  build has no rows until the next one; the main Worker serves `@public`
  until then.
- **Repos missing from the snapshot are hidden.** A version keeps only the
  repos the snapshot says are public, plus the set's own. A repo that has rows
  but isn't in the snapshot (deleted, or renamed since) appears in no version.
  None do on the 2026-11-29 export.
- **Cost.** On the export, in Node: about 0.85 s of folding per distinct
  version, as much as the full panels take. Smallest heap that survives a full
  build plus three or eight folded versions: 78 MB (76 MB with none).
  D1: about one read and one write per version row per hourly build; ~15 more
  rows read on the forced full build.
- **Tests.** `npm run test:access-sets`. The first half carries its own
  snapshot and runs in the deploy workflow. The second runs the recompute on the
  export with a snapshot made from its `repos` table. It checks that:
  - the full rows stay byte-identical;
  - no private repo name appears in any `@public` row;
  - each set's rows name exactly its own private repos;
  - a set's rows equal the folds over its filtered rows;
  - a failed or incomplete snapshot keeps the tables and the old versions;
  - a set that goes away takes its rows with it.

### When a card last refreshed

The blue and purple counts in the topbar carry how long ago their cards were
last known to be current — `11 hourly (38 min ago)` — and the tooltip gives the
clock time. Green cards carry none, since they are as current as the last
delivery, and amber and red have no live source to date.

"Last refreshed" is not the same as `computed_at`. A panel whose tables had
nothing new is not rebuilt, and it is just as current as one that was. So every
run of the recompute writes two keys to `meta`:

- `checked_at`, the time of the run.
- `behind`, a JSON list of the panels that run left out of date: the hourly
  panels it held and any panel that failed.

`/api/version` returns both alongside the version, so the page learns them on
the same one-minute poll and repaints the topbar even when the version did not
move. `refreshedAt` in `web/js/data.js` then dates each card:

| Card | Refreshed at |
|---|---|
| Panel listed in `behind` | its own `computed_at` |
| Any other blue or purple panel | the later of `computed_at` and `checked_at` |
| Drilldown subject | `checked_at`, since it is folded against the version that run left |

The topbar shows the oldest time among the cards on screen in each tier.

### Rows-read budget

D1 bills on rows read, and a query that quietly starts scanning full history
looks fine in every other test. `npm run test:rows-read` loads `worker/seed.sql`,
or `worker/prod.sql` when there's no seed, into local D1 through wrangler's
`getPlatformProxy`, sums the `meta.rows_read` each query reports, and fails
when any of these goes over its budget. The data is written straight into local
D1's database file, because sending an export through the proxy a batch at a
time takes many minutes.

| Measured | On the export (2026-11-29) | Budget |
|---|---|---|
| A forced full build, with versions for five access sets | ~277k (2.76M before repos, contributors, facets and the drilldown index were folded, 13.08M before analytics) | 300k |
| A clean cron tick | 40 (the panel stamps are read by name, so version rows don't add to it) | 100 |
| The instant refresh for a `pull_request` delivery | ~4.4k | 5k |
| `/api/search/facets` once the cache is built | 1 | 10 |
| A `labelSync` rebuild | ~9.1k (all of `repo_labels`) | 10k |

To make the export, on the Mac (it's ignored by git through `worker/*.sql`):

```
cd worker
npx wrangler d1 export nh-dashboard --remote --output=prod.sql
```

`test:recompute` and `test:parity:read-once` use the same file. On an export,
`test:recompute` can occasionally miss a version check by one: the data is only
minutes old, so a rebuild during the run can cross an hour or day boundary and
genuinely change a blob.

The five most expensive queries are printed under each result, so a failure
names what regressed. The budgets live in `BUDGET` at the top of
`worker/test/rows-read.test.js`. When a change makes something cheaper, lower
its budget there so it can't drift back up. Like `test:recompute` it skips when
there's neither a seed nor an export, so it only runs locally.

## Reconciling D1

A green ring says the card was rebuilt seconds after GitHub delivered. It does
not say the row underneath it is right, and for four days it wasn't.

D1 was loaded once by `worker/seed.js` and every row since has come from a
webhook delivery. That makes the store forward-only in a way worth stating
plainly: GitHub does not re-send a delivery it has already made, `handleWebhook`
answered 200 even when the handler threw, and the daily workflow writes
`data/*.json` rather than D1. A delivery that never arrives — or arrives and
fails — leaves a row wrong permanently, and nothing anywhere reports it.
`worker/src/index.js` said the reconcile sweep would correct whatever was
missed. There was no sweep.

What that cost, on the record. The crawl behind the seed ran roughly 18:35–19:00
UTC on 2026-08-29, the seed loaded at about 19:20, and the webhook went live at
19:52. Three pull requests merged inside that hour:

| PR | merged (UTC) | `updated_at` D1 held |
|---|---|---|
| Variable-Horizons#11 | 19:43:47 | 18:32:22 |
| GT5-Unofficial#7891 | 18:40:59 | 18:33:56 |
| Applied-Energistics-2-Unofficial#1558 | 18:54:28 | 09:22:04 |

Each row froze at its last approval and stayed `OPEN` with a null `merged_at`,
so Approved-not-merged went on listing all three long after they were merged.
The panel SQL was correct throughout — it was answering truthfully about rows
that were not. And because `live.js` overlays the Worker's copy on top of the
built file, the daily build's correct answer was overwritten by the stale live
one on every poll. The live tier is the *more* dangerous place for a wrong row
for exactly this reason: green claims currency.

`worker/backfill-prs.js` is the sweep that was missing.

```
npm run backfill:prs -- --since 2026-08-29 --out worker/prs.sql
cd worker && npx wrangler d1 execute nh-dashboard --remote --file prs.sql
```

It walks each repo's pull requests newest-first, stops at the window, and emits
upserts for the PRs and their reviews. `--days N` sets a rolling window instead
of a date; `--repos A,B` narrows it. A PR enters the window by `updatedAt` and a
merge always moves `updatedAt`, so anything whose state changed inside the
window is reachable — what a window cannot reach is a row that went wrong and
has been quiet since, which is what widening `--since` is for.

Two details that would be easy to get wrong, both asserted in
`worker/test/backfill-prs.test.js`:

**Upsert, not `INSERT OR REPLACE`.** The seed uses the latter because it writes
into an empty table. Here the rows exist and carry columns GraphQL does not
return — `merge_commit_sha` above all, which the commit join depends on.
Replacing a row nulls it, and the commits it orphans start reading as direct
pushes on a card nobody would think to check.

**Review lists are replaced per PR, not merged into.** `review:approved` is
current state rather than history, and a review can be dismissed. An upsert can
only ever add, so a review GitHub no longer reports would keep a PR on the
approved card indefinitely. The delete is skipped when the list came back
truncated, because deleting fifty-one reviews to reinsert fifty loses one.

`.github/workflows/reconcile.yml` runs it every six hours over a three-day
window — see **The reconcile** above. That closes the hole for pull requests and
reviews. Every other D1-backed table is still fed by the webhook alone and
carries the same exposure; see **Not built yet**.

### The sweep only ever moves a row forwards

The walk is sequential over the whole org and the SQL it writes is applied only
once the last repo is done, so every row in that file is a snapshot from some
minutes earlier. A pull request merged *after* its own repo was crawled is in
the file as `OPEN` with a null `merged_at` — and an unguarded upsert would write
that back over the webhook's correct row, put the PR back on Approved-not-merged,
and leave it there until the next run six hours later. The sweep would be
undoing the thing it exists to do.

So both writes are gated on `updated_at`, which a merge always moves: the upsert
carries `WHERE excluded.updated_at >= pull_requests.updated_at`, and the review
delete compares the crawl's timestamp against the stored row before removing
anything. A reconcile can repair a row that is behind GitHub and cannot touch
one that is ahead. `worker/test/backfill-prs.test.js` asserts both directions —
the stuck row still flips to `MERGED`, and a stale crawl cannot reopen a PR the
webhook already closed or delete the reviews under it.

### When a card does not update

Every instant rebuild logs a line per panel, carrying the `x-github-delivery`
id that triggered it:

```json
{"instant":"approvedUnmerged","delivery":"…","event":"pull_request","rows":9,"changed":true,"ms":43}
```

The point of it is that a rebuild which produced the same answer and a rebuild
that never happened were otherwise both silence, and they are the two halves of
every "the card didn't move" report. Given a delivery id from GitHub's webhook
page:

- **No line at all** — the rebuild never ran or threw. Check for the matching
  `console.error`, and for a 500 on the delivery itself, which is what
  `handleWebhook` answers when a handler throws.
- **`changed: false` on a `pull_request` `closed`** — the rebuild ran, read the
  store, and still found the pull request open. That is a read that did not see
  a write which had already returned, so check whether read replication is
  enabled on the D1 database: nothing here uses `withSession`, so a replica
  moments behind the primary would produce exactly this.
- **`changed: true` but the card is stale** — the Worker is right and the page
  is not. `overlay()` keeps the built copy for any panel that fails to answer,
  and the card's ring goes red when that happens.

`markWritten` stamps the table on every delivery that wrote one, so the
ten-minute cron rebuilds over anything the instant path got wrong. A card still
wrong after about eleven minutes is not a rebuild that was missed — it is a row
that never changed.

### Missed and out-of-order deliveries

The rows behind the Dream Panel used to go wrong a few times a month: a PR
merged or a release published, and the card kept listing it until somebody
found the delivery on the App's page and pressed Redeliver. Redelivering always
fixed it, which says the first delivery's write never stuck. Four things now
stand between that and a stale card, cheapest first.

**Handlers only move rows forwards.** GitHub sends a merge as several events at
once and does not deliver them in order, so a `labeled` or `review_requested`
built a moment before the merge can arrive after the `closed`, still saying
`open`. The upsert used to write that, which reopened the PR and put it back on
Approved-not-merged. Now:

- A `MERGED` row only takes payloads that also say merged. Nothing un-merges a PR.
- An open payload only reopens a `CLOSED` row when its `updated_at` is later than
  the row's `closed_at`. The close is the yardstick rather than `updated_at`,
  because `issue_comment` moves `updated_at` too, and a comment that landed first
  would otherwise make the real `closed` look stale.
- A review that is already stored is only replaced by a `dismissed`. A late copy
  of the original can't bring back an approval that was withdrawn.
- A release can't go from published back to draft unless the action is
  `unpublished`. Publishing fires `created`, `edited`, `published` and `released`
  within a second or two, and a draft payload landing last used to make the repo
  fall back to its previous release and reappear on Needs a release.

**Failures are retried, then reported as failures.** A handler that throws on one
of the errors Cloudflare documents as transient (`Network connection lost`, an
object reset, overloaded) is run again, up to three times. Every handler is an
upsert, so a second run writes the same rows. If it still fails, the delivery is
answered 500. It used to be a 200 with `"ok": false`, which showed green on the
App's delivery page while the row stayed wrong.

**The cron redelivers what failed.** `redeliverFailed` in `worker/src/github.js`
runs first on every ten-minute tick. It reads the App's last hour of deliveries
from `GET /app/hook/deliveries` and groups them by `guid`, which a redelivery
keeps. A group with no `OK` attempt is redelivered with
`POST /app/hook/deliveries/{id}/attempts`. After three attempts it stops and
logs the delivery with `console.error`, since a delivery that fails three times
is a bug rather than bad luck. It only sees what GitHub was told had failed,
which is why the 500 matters. A timeout counts too: GitHub marks anything over
ten seconds as failed.

**The cron checks the cards against GitHub.** `verifyDreamPanel` in
`worker/src/verify.js` runs next and asks GitHub directly:

- Every PR on Approved-not-merged and Changes requested is looked up. One that
  was merged or closed behind a lost delivery comes off.
- GitHub's own `review:approved` and `review:changes_requested` searches are run.
  A PR the cards should list and don't is added, with its reviews.
- The Worker checks published releases, stable tag commits and default heads.
  If a release's tag is gone, it looks for the next older stable release on
  the default branch. With no comparable release, the repo stays off the card.
  It reuses completed comparisons when the head and stable candidates match,
  except that a commit with no PR is checked again at least 5 minutes later,
  because GitHub can be slow to link a PR after its merge.
  The next ten-minute tick retries incomplete comparisons. This can recover
  missing commits for the release card without importing them into other panels.

Deploying code leaves the stored panel in place. As an admin, open **Dream
Panel** and press **Verify against GitHub** in the toolbar. This calls
`POST /api/verify` and rebuilds all three instant cards even if no rows needed
repair. Changed output bumps the dashboard version. Check for incomplete
comparisons in the result. The existing `meta` table holds the comparisons,
so this needs no migration or bulk commit backfill for tracked repos.

Both cron steps are skipped, and say so in the log, until `GH_APP_PRIVATE_KEY`
is set. Each cron step catches its own errors, so if GitHub is down the
recompute still runs. The log lines are `{"cron":"redeliver",…}`,
`{"cron":"verify",…}`, `{"cron":"settings",…}` (the GitHub Logs settings check,
see **GitHub Logs → Settings with no webhook**), `{"cron":"recompute",…}` and
`{"cron":"updates",…}` (the Updates card's scan). In Workers Logs, search for
`"cron":"verify"` with a non-empty `fixed` to see what the webhook missed.

**Deploying it.** Order matters for the secret, not the code:

1. `wrangler secret put GH_APP_PRIVATE_KEY` from `worker/`, and again with
   `-c wrangler.app.toml`. Paste the PKCS#8 key.
2. Push to `main`; `worker.yml` deploys both Workers.

No migration is needed.

## Dream Panel

Five cards, ordered by how close each one is to "somebody press the button":
Approved-not-merged and Needs a release side by side, then Changes requested,
By label and Updates across the full width.

By label is full width because it isn't one list — it draws a column per label
— and three columns squeezed into half a row is three columns of nothing.
Changes requested took the full row when Time since last update was removed,
rather than sit beside a hole. The Updates card covers what that card was
estimating, from the build files themselves.

**Where a card opens is `DEFAULT_SORT` in `table.js`, and it is almost always
nothing.** A card with no entry keeps whatever order its panel's SQL produced,
which is right: the ordering is decided by the code that knows what the card is
for, and a second opinion held in the frontend is a thing to keep in sync.

Changes requested is the one exception. Its panel orders by `updated_at`,
because the question the *panel* answers is what has gone quiet — but the card
is worked as a queue, and a queue is worked oldest first, so the card opens on
Opened descending. The panel keeps its order rather than the two being forced to
agree. `events.js` resolves a header click through the same default, so a first
click on Opened reverses it instead of re-applying it.

**A list that reaches the bottom of its card.** On the overview a card is
stretched to its row's height, and the row is as tall as whichever card in it
has the most to say. A table just ends where its rows end, so a card of
one-line rows beside one whose titles wrap to two leaves a slab of empty card
below it. A module can set
`fillList` to hand its scroller the leftover height instead, and raises
`previewLimit` alongside it, because filling the space is only an improvement
if there are rows to fill it with. The flex basis is `0` rather than `auto`
there, or the card's natural height would count all twenty-five rows and it
would set the row height rather than answer to it.

It isn't only a Dream Panel trick. Issue Analytics has the same pairing twice:
**Where the issues are** sits beside Who files, answers and closes, which is
three ranked lists tall, and **Label mix** sits beside Response and resolution's
chart-and-tiles. Six bars and nine bars against those left both cards as a strip
of chart over a slab of empty panel. Both are `fillList` now, both carry twenty
rows, and both scroll inside whatever height their row turns out to be. The rule
matches `.tscroll` and `.scroll` alike — a table's wrapper and a list's — since
what takes the leftover height depends on what the card is holding.

Where the issues are also gained a second figure per row. Open is what ranks the
list, and closed beside it in the same cell is the difference between a busy
tracker somebody is on top of and one nobody has looked at — 40 open against 900
closed and 40 against 3 are not the same repo. That's what `note` on `hbars` is
for: a fact worth carrying that isn't what the bar is measuring.

### Releasing a daily

Next to Verify, admins get **Release new daily**. It runs
DreamAssemblerXXL's `daily-modpack-build.yml` on `master`, the same as pressing
"Run workflow" on GitHub, through `POST /api/daily` on the app Worker.

Pressing it first asks the Worker for `GET /api/daily`: the five newest runs of
that workflow (read as NH-Dashbot), and the last five releases pressed from the
dashboard. That fills the confirm dialog. If a build is already queued or
running, the dialog says which one and who started it, and the button becomes
**Release another anyway**. Cancel is focused by default, and Escape closes it.

The dispatch itself is made as Org-Manager, so GitHub shows the run as started
by `org-manager[bot]`. Who actually pressed it is kept in `meta` under
`daily_release_log`, as JSON holding the newest twenty presses (login, time,
and the run it went alongside, if any), and written to Workers Logs as
`{"at":"daily-release",…}`. Keeping it in `meta` means no migration.

The Worker refuses, whatever the page shows:

- anyone not on the admin team, and a POST from another origin
- a second release within two minutes of the last one, even when forced,
  because a fresh dispatch takes a few seconds to appear in the runs list and
  two admins pressing together would otherwise both see nothing running
- a release while a build is running, unless the dialog's "anyway" button sent
  `?force=1`

If GitHub refuses the dispatch, the toolbar says what to check (usually
Org-Manager's Actions permission not being accepted yet, or the repo missing
from its installation) and nothing is logged.

Under `wrangler dev` with `DEV_ROLE`, the release is a dry run: it goes through
every check and writes a log entry marked as a dry run, but sends nothing to
GitHub, and a dry run doesn't start the two-minute wait.

`worker/test/daily.test.js` (`npm run test:daily`, in the deploy gate) covers
the cooldown, the running-build check, which App makes which call, and the
log. The route guards are in `app.test.js`.

### Release all

Next to Release new daily, admins get **Release all**. It's the quick way to
release everything on the Needs a release card, after that card's own repo
exclusions. The full set of options lives on the **Releases & Tags** page.

Pressing it previews those repos through `POST /api/releases/preview`, the same
preview the page uses. A dialog then lists each repo with a checkbox, its last
tag, the predicted tag in an editable box, and the commit it will be tagged at.
Editing a tag shows **prediction was wrong**, the same as on the page.

**Release** sends the ticked repos to `POST /api/releases/run` in batches of
25, as predicted releases, with the same lock, recheck, learning and GitHub
Logs line as the page. The toolbar says how many were released, and a second
dialog lists any failures.

**More options** closes the dialog and opens Releases & Tags with the same repos
ticked and previewed, for a bump, pattern, branch, pre-release or not-latest
release.

### What counts as needing a release

**Exclude direct commits** starts checked under **Needs a release → Exclusions**.
Uncheck it to include direct pushes. The shared setting applies to all admins.
The card counts default-branch commits outside the latest published stable
tag. GitHub prereleases and tags ending in `-pre` never reset it. A dev commit
only enters the range when it reaches the default branch. Both builds check
tag ancestry to skip maintenance releases. The Worker also skips saved
snapshot lines.

An estimate (≈) means the commit range or PR associations are unverified.
A lower bound (≥) counts only the inspected portion of a comparison.
An unknown count (?) means GitHub could not verify the range.

For **Release all** and a default-branch preview, a newer published prerelease
in the same version series sets the next number even on dev. Stable
`1.2.4` followed by `1.2.7-pre` suggests `1.2.8` on the default branch.

### Exclusions

Each card has one **Exclusions** button at the right edge of its header. It
opens a modal listing everything hidden **from that card only**:

| Card | Repos | Labels | Custom |
| --- | --- | --- | --- |
| Approved, not merged | ✓ | ✓ | ✓ |
| By label | ✓ | ✓ | ✓ |
| Needs a release | ✓ | | ✓ |
| Changes requested | ✓ | | ✓ |
| Updates | ✓ | | |

Repo and label lists sit side by side, each with its own search and Clear, and
the custom rules sit under them. The button's badge counts everything the card
hides. Needs a release is repo-level data with no labels on it, and Changes
requested is a list you want to read whole. Updates lists repos, not PRs, so it
has no custom rules.

#### Custom exclusions

A rule is an author, a word in the title, or both. A PR matches when its author
is that login and its title contains that text, both compared case-insensitively.
A rule with one box empty matches on the other alone, and the text matches
anywhere in the title, so "workflow" also catches "Workflows".

On the PR cards a matching PR is hidden. On **Needs a release** each matching
commit stays out of the count while the rule is active. A later eligible change
can bring the repo back without restoring earlier matches. An unmatched PR
commit still counts if the store cannot identify its PR.

That's how a batch of housekeeping PRs can go in without flagging their repos,
e.g. a rule for author `UltraProdigy` and word `workflow`. Rules stay until
someone removes them.

The Worker and static build send the direct commit count and the PR number,
title and author for each identified PR commit. The page applies the rules.

**Per card rather than per page.** The cards ask different questions, and
the same repo can be noise in one and the point of another: nobody here cuts
DreamAssemblerXXL's releases, but a PR sitting approved in it still wants
looking at. One shared list forced those two answers to be the same. It also put
the buttons on the page toolbar, above a grid of cards — which is where a
control that changes the whole page belongs, and reads that way whether it is
one or not.

Within a card the filter still applies to the rows themselves rather than to the
By-label selection: a PR carrying an excluded label disappears from
Approved-not-merged whichever label it was found under. Tab counts follow the
exclusions, because a badge that disagrees with the list under it is worse than
no badge.

**The lists are shared by every admin.** Hiding a repo or label hides it for
everyone, not just in your browser. They're kept in D1's `meta` table under
`dream_filters` as `{ <card>: { repos, labels, custom } }`, read with `GET
/api/dream/filters` when an admin loads the page and changed one tick at a time
with `POST /api/dream/filters` (`{ panel, kind, name, on }`, `{ panel, kind:
"custom", rule: { author, title }, on }`, or `{ panel, kind, clear: true }`).
Both are admin-only and the POST is same-origin only. A rule is trimmed, loses
a leading `@`, and is refused if both parts are empty; adding one that differs
only in case does nothing.

Each change is a single add, remove or clear rather than a whole list, so two
admins ticking different boxes at once both land. The Worker applies it to the
stored value and writes it back only if nobody else wrote in between, retrying
up to five times. The page updates straight away and then takes the Worker's
copy. If the save fails it reloads the shared list and says so at the top of the
modal.

Each change also stamps `dream_filters_at`, which `/api/version` returns as
`filtersAt`. Open pages already poll that every minute, so another admin's
change shows up within a minute without an extra request.

There are no defaults in the code. `worker/migrations/012-dream-filters.sql`
seeded the list once with what the page used to hardcode, using `INSERT OR
IGNORE` so running it again never overwrites a list admins have changed. Run it
before deploying, or the first admin to tick anything starts the list from
empty. The old per-browser lists in `localStorage` (`nh:dreamExcl:v2`) are no
longer read.

`web/js/dream-filter-rules.js` has the cards and kinds each one offers
(`DREAM_EXCL_KINDS`) and the add, remove and clear rules. The page and the
Worker both use it. Tests are in `worker/test/dream-filters.test.js` and
`app.test.js`.

Repo names arrive in two spellings — the search-backed panels carry
`GTNewHorizons/Angelica`, the release sweep carries a bare `Angelica` — so
everything is compared bare.

#### What a list offers

Two groups: **On this card**, then **Elsewhere in the org** (every repo the CI
sweep walked, every label the page has seen plus the tracked ones). The second
group is what makes the filter usable before the fact — several of the repos
worth hiding from Approved have no PR open in them today, and a list that only
offers what's currently on screen can't be told about them until the morning
they turn up.

They're checkbox lists rather than native `<select multiple>` boxes. The native
control is a fixed-height scrolling box that can't show which of eighty repos
are ticked without scrolling, and ctrl-clicking to deselect one entry is a
well-known way to lose the other nine.

**Anything currently hidden is pinned to the top**, above both group dividers,
and stays there while you search — with 250 repos in the list, "what am I hiding
right now" is the first question it has to answer, and it shouldn't require
scrolling an alphabetical list to audit. The full name is on each row's `title`,
since the visible one ellipsises.

**Clear** empties one list, for everyone. Each list and the rules have their
own, so clearing Approved's repos can't silently un-hide its labels, drop its
rules or touch the card next to it. There's no Reset, since there are no
defaults to go back to.

#### The modal is drawn outside the card

The modal renders into `#popLayer` at the end of `<body>`, not inside the card:
a card is `overflow: hidden` and a `container-type: inline-size` query
container, and neither suits an overlay. Every page render rebuilds it, so the
focused field, its caret and each list's scroll position are carried across.
Escape, Close or a click on the backdrop closes it. The author box suggests
logins seen on any Dream card.

#### The option row

Absolutely positioned checkbox, ordinary block for the name. Flex and grid have
both been tried here and both failed the same way — the box ended up adrift in
the middle of the row with the name crushed against the right edge, because each
has free space to hand out and each managed to hand it to the wrong place. This
construction has no free space to distribute, so there is nothing left to
distribute wrongly.

### By label is several labels at once

One label at a time behind a dropdown made the card answer a question nobody
was asking — "what's tagged X" — when the actual question is which of the
handful of labels that gate a merge has something under it this morning.
Answering that meant reopening the picker once per label, and holding the
previous answer in your head while you did.

So the card is the width of the page and every label it watches gets a column.
It opens on **Testing on Zeta**, **Affects Balance** and **Requires Admin** —
what's in test, what moves the game's numbers, and what needs somebody with the
rights to move it — and nothing about those three is fixed:

- Each column's header is a `<select>`. Changing it swaps that column and
  leaves the others alone.
- **+ Label** adds a column. It seeds the new one with the first
  label nothing is showing; the select changes it from there.
- **×** on a column removes it.
- **How many** depends on where you're looking: **four** on the overview,
  **twelve** in the card's own tab. Four 240px columns is about what a laptop
  fits without the row wrapping, and a card that wraps to two rows of columns
  has stopped being something you take in at a glance — which is the only
  reason to put labels side by side at all. The tab has the whole page and
  nothing to be glanced past, so it goes wider.
- **Reset** puts the columns back to the three default labels. It doesn't touch
  the card's repo and label filters, which are shared.

A label already up doesn't appear in another column's options, so the same list
can't be drawn twice. Excluded labels drop out of every option list and any
column set to one stops being drawn — the entry survives in the saved list, so
un-hiding the label brings its column back where it was.

Columns past the overview's four are held back rather than dropped: they stay
configured, stay saved, and are drawn in full in the tab. The overview says how
many it's holding, and **+ Label** greys out there with a title saying where the
rest of the room is rather than looking broken. Which limit applies is read off
`state.tab` in one place, so the button, the grid and the held-back count can't
disagree about it.

The columns are per browser, saved under `nh:dreamLabels:v1`, unlike the
filters: which labels you watch is a view choice, not a decision about what the
team cares about. An empty list is a decision (you removed every column), not
"never set".

**Two lines per PR, not a table row.** A column is around 240px and six table
columns don't fit in that. The title is what you're reading; the repo and the
age underneath are what tell you whether it's yours and whether it's been
sitting. Six per column on the overview, all of them in the card's own tab.

**The tab badge counts distinct PRs.** A PR tagged both Affects Balance and
Requires Admin is one thing to deal with, and a badge that counted it twice
would disagree with the card underneath it.

The columns are `repeat(auto-fit, minmax(240px, 1fr))` rather than a count
pinned to how many labels are up. The card is full width in both views, but the
sidebar collapses under both, so how many columns fit isn't something the label
count can predict.

### Updates

Which repos need their buildscript, Gradle wrapper or dependencies bumped. It
reads the files from every repo. The newest buildscript is GTNHGradle's latest
release, the newest Gradle is the highest version anyone in the org is on, and
the newest of a dependency is that repo's latest tag. The exact rules are under
**Build updates** in `Calculations.md`.

A GTNHGradle tag counts as soon as it exists. If its publish to the GTNH Maven
failed, update PRs would point at a version that can't be downloaded, so check
it's there before opening a lot of them.

**Refresh** in the card's header runs a scan through `POST /api/updates/scan`.
The scan is one paginated GraphQL query over the org's repositories, 25 to a
page, that pulls `settings.gradle(.kts)`, `gradle-wrapper.properties`,
`dependencies.gradle(.kts)` and the 15 newest tags for each repo in the same
request. About a dozen requests cover the org. Repos without the settings
convention plugin get a second, batched query for the first line of their
`build.gradle`, ten repos at a time, for the legacy `//version:` header. A page
that GitHub times out is retried at half the size, down to three.

The scan runs as NH-Dashbot, so it needs nothing new: Contents: Read was already
granted. It skips archived repos, repos in `NH_INGEST_EXCLUDE`, and repos with
none of those files (the website, the issue trackers).

The result is cached in `meta` under `build_updates`, so no migration, and the
card reads it from `GET /api/updates` on load and again after five minutes. It
says when it was scanned and by whom.

A scan and a pin also write `build_updates_at` to `meta`, and `/api/version`
returns it as `updatesAt`. The page already polls that endpoint every minute,
so a page that's open when another admin scans or pins sees the new stamp on
its next poll and reloads the card. That's one more row on a query the page was
making anyway, and no extra request.

The webhook Worker's cron also scans, through `scanIfStale`, once the last scan is
six hours old, whoever ran it. The card then says it was scanned by *the schedule*.
A Refresh restarts the six hours. Every other tick reads one `meta` row and stops.
A scheduled scan that fails is tried again on the next tick, ten minutes later. Its
log line is `{"cron":"updates",…}`.

A scan holds a lock (`build_updates_lock`) for up to
three minutes. It is claimed in one upsert that only overwrites a lock older than
that, so two presses landing together can't both get it: one scans, the other
gets a 409 naming who started it. Claiming the lock also writes
`build_updates_at`, so every open page learns a scan has started on its next
poll. While one runs, Refresh is disabled on every page and reads *Scanning…*,
with the name of whoever started it on other admins' pages, and those pages
check every five seconds until it lands. The scan runs under `waitUntil`, so it still finishes and drops
its lock if the tab is closed partway through.

**The card** shows only the repos that are out of sync, ten at a time with *See
all* opening the tab. The tab adds the newest versions, the scan details, and
two checkboxes that are remembered per browser:

- **only out of sync** (on by default). Untick to list every repo with Gradle
  files.
- **count dependencies as out of sync** (off by default). Nearly every repo is
  behind on some dependency, so counting them would hide the buildscript and
  Gradle gaps. Dependencies are still listed either way.

Buildscript and Gradle sort by version, not by status. The first click puts
the newest at the top, and the second puts the oldest there. A legacy
buildscript counts as older than any plugin version, and repos with no
buildscript or no wrapper stay at the bottom whichever way the column is sorted.
Ties go alphabetically. Columns can carry a `compare(a, b, dir)` for this,
which `sortRows` in `table.js` uses in place of `get`.

Each row's dependencies open to show every one that is behind, its version, and
the dependency's latest tag linked to that release. **Pin** stops a dependency
counting as behind in that one repo, for when it's held back on purpose.
**Unpin** puts it back. Pins are shared by every admin and kept in `meta` under
`build_updates_pins` through `POST /api/updates/pin`.

A **legacy** buildscript (the `//version:` header with no settings convention
plugin) is flagged **migrate** rather than **behind**: those need
`updateBuildScript`, not a version bump.

`worker/test/build-updates.test.js` (`npm run test:build-updates`, in the
deploy gate) covers the parsers, the comparison, pins, the lock and the scan
against a stubbed GitHub. The route guards are in `app.test.js`.

### Update PRs

The Updates tab can open the PRs that fix what it finds. Each repo row has a
checkbox, and the bar under the toggles has:

- **behind on**: *anything* (the usual view), or only repos behind on
  buildscript, Gradle or dependencies. Picking one ignores *only out of sync*,
  so repos that are only behind on dependencies can be listed without ticking
  *count dependencies*.
- **Select N shown** adds every row currently listed to the selection, and
  **Clear** empties it. The header checkbox does the same for the rows shown.
  The selection is kept while the filter changes, so "behind on Gradle → Select
  shown → behind on buildscript → Select shown" picks both groups.
- **buildscript, Gradle, dependencies**: which parts to update. All on by
  default.
- **Open PRs…** opens a review: the target versions, what each selected repo
  will get, and which selected repos won't get a PR and why. It has a **dry
  run** box, which reads every repo and reports what would change without
  writing anything.

Nothing is sent from the browser but the repo names, the ticked parts and the
dry-run flag. `POST /api/updates/prs` re-plans from the stored scan and pins
(`planUpdates` in `updates-calc.js`), so the page can't ask for a version the
scan didn't find:

- **Buildscript** only for repos on the settings plugin and behind. Legacy
  repos are skipped with "legacy buildscript needs migrating by hand".
- **Gradle** for repos behind on the wrapper.
- **Dependencies**: every GTNH dependency marked *behind*, bumped to its repo's
  latest tag. Pinned ones are left out.

The job runs in `UpdatePrJobs`, a Durable Object in the app Worker, one repo at
a time and one job at a time. Others queue behind it. For each repo it:

1. Skips it if it's archived, or already has an open PR from a branch starting
   `org-manager/build-updates`, linking that PR.
2. Re-reads the files at the default branch's head, so anything updated since
   the scan is left alone. Nothing is ever downgraded.
3. Makes one commit per part, each on top of the last: *Update buildscript to
   X* (the plugin version in `settings.gradle(.kts)`), *Update Gradle to X*, and
   *Update dependencies* (each bump listed in the message).
4. Creates `org-manager/build-updates-<id>`, one branch name per job, and opens
   the PR against the default branch. The title names the parts. The body lists
   each version change and the requester's GitHub login (not their email).

The Gradle commit changes `distributionUrl` in the repo's own
`gradle-wrapper.properties` and copies `gradle-wrapper.jar`, `gradlew` and
`gradlew.bat` from a repo already on the newest Gradle (ExampleMod1.7.10 when
it is, otherwise another non-fork repo already on the newest buildscript), only
where they differ. That's what running `gradlew wrapper` would produce. A
`distributionSha256Sum` line takes the source's checksum when the distribution
matches and is dropped otherwise. `gradlew` keeps mode `100755`. The source repo
is only read.

Edits change only the version text. Commented-out lines are left alone, and
dependency versions with `$`, `+` or no digit are never touched.

Writes are spaced a second apart, and a repo doesn't start until its worst case
(11 writes) fits under 70 a minute and 480 an hour. A rate limit waits and
retries the repo up to five times. A retry reuses the job's branch, moving it
with a forced update rather than failing. **Cancel** stops after the repo in
progress; what's done stays done. The last five jobs are kept.

The tab polls `GET /api/updates/prs` every three seconds while a job is queued
or running, and shows its progress, each repo's result and a link to its PR.
Locally (`DEV_ROLE` on localhost) every job is a dry run, and without
Org-Manager's key it doesn't contact GitHub at all.

| Route | |
|---|---|
| `GET /api/updates/prs` | The jobs and the current or last one's items |
| `POST /api/updates/prs` | `{ repos, kinds: { buildscript, gradle, dependencies }, dry }`. 400 with `skipped` if nothing would change, 503 without Org-Manager's key, otherwise the job id, how many jobs are ahead and the skipped repos |
| `POST /api/updates/prs/cancel` | `{ job }` |

All three are admin-only, and the POSTs are same-origin only.

`UpdatePrJobs` is created by the `v2` migration in `wrangler.app.toml`.
`worker/test/update-prs.test.js` (`npm run test:update-prs`, in the deploy gate)
covers the edits, the planning and whole jobs against an in-memory GitHub,
including dry runs, retries and cancelling.

## Releases & Tags

Under Admin Resources, after the Dream Panel. Makes releases on any set of repos
on demand, and deletes releases and tags in bulk. The Dream Panel's **Release
all** dialog stays as the quick version for the Needs a release card, and uses
the same routes. Admin-only, like the rest of the admin site.

The page is two cards: **Repos**, to choose what to act on, and a second card
that either makes releases or deletes them. The **Snapshots** button on the
Repos card opens the saved release lines in a window over the page. It shows
how many there are, and closes with Close, Escape, a click outside it, or
**Load into Make releases**.

### Choosing repos

`GET /api/releases/repos` lists every repo in the org, with each one's custom
property values and the org's property definitions. It reads GitHub as
NH-Dashbot each time the page opens (again if it's been open five minutes, and
on **Refresh**), so a property changed on GitHub shows up on the next open:

- `GET /orgs/{org}/repos`, 100 a page, for the names, default branches and
  which are archived
- `GET /orgs/{org}/properties/schema` for each property's name, type and
  allowed values
- `GET /orgs/{org}/properties/values`, 100 a page, for every repo's values

None of it touches D1. Archived repos are left out, since GitHub won't release
or delete in them, and the card says how many.

The list can be searched by name, and narrowed by a filter on custom
properties. The filter is a tree:

- A **group** has an AND / OR switch and holds conditions and other groups,
  which are the brackets, up to three levels deep.
- A **condition** is a property and one of *is any of*, *is none of*, *is set*
  or *is not set*. Select, multi-select and true/false properties show their
  values as chips. Text and URL properties take a comma-separated list.
- A multi-select property matches *is any of* if any of its values is ticked.
- An empty group, or a condition with no property or no values, is ignored
  rather than matching nothing.

The filter runs in the browser and is remembered per browser.

The builder is `web/js/property-filter.js` and the list loader is
`web/js/repo-list.js`, both shared with the Labels page's **Sync status**
filter. The two pages keep separate filters (`nh:rel-filter` and
`nh:labels-filter`), but read the same copy of the list: whichever page reads
it first, the other reuses it until it's five minutes old. **Refresh** here
always reads it again. Until the list arrives, or if custom properties can't be
read, the filter lets every repo through, so a saved filter never hides rows
the page can't explain.

**Ticking is separate from the filter.** The filter only decides what's shown.
**Tick all shown** adds what's shown to the ticked set, and **Needs a release**
ticks the Dream Panel card's repos. A ticked repo stays ticked when the filter
changes, and the count says how many ticked repos the filter is hiding. The
actions below run on every ticked repo.

### Making releases

**Preview** sends the ticked repos to `POST /api/releases/preview`, 50 at a
time. For each one the Worker reads, as NH-Dashbot, in one GraphQL query per
10 repos, three queries at a time:

- the default branch and its HEAD commit, or the HEAD of the branch asked for
- the ten newest releases with their commits
- the names of the hundred newest tags

Asking for each tag's commit as well made a 20-repo query too heavy for GitHub,
which answered 502. If a query still fails, it's split in half and retried
down to single repos. Only a repo GitHub never answers for gets a row saying
so, and the rest of the preview carries on.

From that it returns:

- the last tag, as Calculations.md's **Predicted release tag** defines it
- whether the target commit is the same as the last release's (no commits
  since). This needs the last tag to come from a release, since tag commits
  aren't read.
- any rule learned for the repo
- every tag name already taken

The predicted tag and the bumps are then worked out in the browser, by the same
`web/js/release-tags.js` the Worker uses, so changing a bump or a pattern needs
no second request.

Above the table, these apply to every row:

- **Bump.** *Predicted* is the predictor as before, including learned rules.
  *Patch*, *Minor*, *Major* and *Super* bump the last, second-to-last,
  third-to-last and fourth-to-last number of the version. How the version is
  found in an odd tag, and what happens when a tag has too few numbers, is in
  Calculations.md.
- **Tag pattern.** A tag for every repo at once. It can be literal
  (`2.8.0-freeze`) or use `{next}` (the row's bump), `{last}`, `{date}` (UTC,
  `YYYY-MM-DD`) and `{repo}`. A pattern that comes out as a tag the repo
  already has marks that row invalid instead of counting up.
- **Branch.** The branch to tag, for every repo. Blank means each repo's
  default branch. Changing it previews again. On another branch, the last tag
  is the newest tag on that branch, not the repo's last release (see
  **Branch tags** below).
- **Pre-release.** Adds `-pre` to the tag.
- **Not latest.** Makes the release with `make_latest: "false"`, so it doesn't
  become the repo's Latest release. This is for release-branch patches and
  one-off custom tags. If a release on another branch is left without it, the
  confirm step warns that it will become Latest.

Changing any of these resets that setting on every row. Each row can then be
changed on its own: its bump, the pre and not-latest boxes, the tag typed in by
hand, and its branch (which re-reads just that repo).

**Not latest survives the release workflow.** `release-tags.yml` deletes the
dashboard's release and recreates it with the jar. GitHub makes any newly
created release Latest by default, so before GTNH-Actions-Workflows#76 a
not-latest release became Latest a few minutes later anyway. Since #76 the
workflow keeps the old release's Latest status when it rebuilds it.

**Pre-release is the `-pre` suffix, not GitHub's pre-release flag.** The org's
`release-tags.yml` workflow reads `-pre` from the tag name. It then skips
Modrinth and CurseForge, and it deliberately never sets GitHub's flag, because
DreamAssemblerXXL breaks on releases flagged that way. The workflow also deletes
the dashboard's release and recreates its own, so a flag set here would be lost
anyway.

**Branch tags.** For each row whose branch isn't the default, the preview makes
one more query per repo, three repos at a time: the newest 100 tags with their
commits, and the branch's newest 100 commits. Tags are paged to 300 and history
to 500 commits only if needed. The first commit back from the branch HEAD that
has a version tag gives the last tag and its commit, so "No commits since" works
on branches too. The row says "Counting from `<tag>`, the newest tag on
`<branch>`" when that differs from the repo's last release, or that no tag was
found and the repo's last release is used. Tag commits are read one repo at a
time because asking for them across a batch made GitHub answer 502. The tags
read this way are also counted as taken.

**Needs a release on a branch.** For a row on another branch whose last tag was
found on that branch, the preview also decides whether it needs a release. It
uses the same rule as the Dream Panel's Needs a release card: at least one
commit since the tag, and at least one of them through a pull request, so a
buildscript bump pushed straight to the branch doesn't count. Where there are
new commits, one more query reads them, up to 100, with whether each has a
pull request. The row says how many commits there are and how many came
through a pull request. A summary above the table says how many need a
release. Rows that don't need one start unticked, and can still be ticked.
More than 100 commits with none of the newest 100 through a pull request
counts as needing one. If the check fails, the row says so and stays ticked.
The default branch isn't checked here, because the Needs a release card covers
it.

**Warnings that don't block a row:**
- "No commits since `<last tag>`": the target commit is the last release's.
  A deliberate re-tag with a custom pattern is the reason these are allowed.
- A bump that fell back to a lower number, or dropped an `-RC-2`-style marker.
- More than 20 repos at once: the confirm step says how many workflow builds
  that starts.

**These block a row:** no target commit (for example "No `dev` branch", with the
branch box there to clear it), and a missing, invalid or already-taken tag.

A repo tagged by date (GT-New-Horizons-Modpack and Questbook-Releases) always
uses its dated prediction or a pattern. Its bump box is greyed out.

**Running.** **Release** asks first. It then sends the ticked rows to
`POST /api/releases/run` in batches of 10. Inside a batch the Worker creates
each release as Org-Manager, a second apart to stay under GitHub's secondary
limits on content-creating requests. Each release is made with
`POST /repos/{org}/{repo}/releases`:

- `tag_name`: the tag
- `target_commitish`: the commit the preview showed, rather than whatever HEAD
  is by then
- `name`: the tag
- `generate_release_notes`: on

Each row then shows **Released** with a link, or why it failed. A summary and
the list of failures go under the table.

What a release sets off in a repo is the same as it was for Release All. A repo
without the workflow just has its release, with GitHub's notes. One with
`release-tags.yml` also gets the tag push. The workflow builds the jar, deletes
the release the dashboard made (its "Delete old release if it already exists"
step), recreates it with the jar and its own notes, and publishes. A tag made by
a GitHub App's token starts workflows, unlike one made with `GITHUB_TOKEN`.

**Following the rebuild.** After a run, each released row also says what the
workflow has done with it, updated every 15 seconds while the page is open, for
up to three hours:

| Row says | Meaning |
|---|---|
| waiting for the release workflow | Nothing yet |
| the workflow is rebuilding it | The dashboard's release was deleted |
| re-released by the workflow ✓ | A release with the same tag and a new id appeared |
| build passed, the release wasn't replaced | The tag's build passed and the release is still the dashboard's |
| no rebuild seen yet | Still nothing after 30 minutes, usually a repo without the workflow |
| the build failed … | With a link to the run, and whether the release is now gone, still the dashboard's, or already recreated |

A line under the table counts each kind. None of this reads GitHub. When a
release is made, the run keeps the id GitHub gave it in `release_tag_feedback`.
The webhook Worker fills in the rest from events it already receives:
- a `release` deleted with that id
- a `release` under the tag, not a draft, with another id
- a completed `workflow_run` pushed for the tag, with its conclusion and link,
  before skipping it as not the default branch

A run that failed and is re-run updates the row with the newer conclusion. A new
preview stops following the last run.

**Two runs can't collide.** This replaced Release All's two-minute cooldown with
two checks:

1. **One run at a time.** A run holds a lock row, `release_manager_run` in
   `meta`, from its first batch to its last. It's claimed with a conditional
   upsert, so two batches can't both take it. A run from anyone else is refused
   with who holds it. A lock left behind by a closed tab frees itself three
   minutes after its last batch.
2. **A recheck on each repo.** Just before creating releases, the Worker reads
   each repo again. If its last tag isn't the one the preview saw, that repo is
   refused with what was released, by whom and how long ago ("`0.11.55` was
   released 40s ago by … since the preview. Open the preview again"). The rest
   of the batch still goes. This is what stops a second run from bumping
   everything twice, without a timer. A row released on another branch sends
   its branch, and is rechecked against that branch's newest tag. A row from a
   snapshot is refused if the snapshot no longer holds the tag the preview
   counted from, or if the branch's newest tag isn't the one the preview saw.

**Learning.** Every release made is a row in `release_tag_feedback`, as before,
plus `bump` (`predicted`, `patch`, `minor`, `major`, `super` or `pattern`).
*prediction was wrong* only shows on a *Predicted* row whose tag was typed over.
Only those rows teach the predictor, and *Predictions kept as-is* counts
predicted rows only.

### Snapshots

A snapshot is a named list of repo → tag for a release line, plus the branch
that line is released from. The first one is `2.9.x`: at 2.9.0, every repo got
a `release/2.9.x` branch. Master moves on to 2.10 with a Minor bump, and 2.9.x
gets Patch releases off the branch that aren't marked latest. The bump, Not
latest and Pre-release aren't part of a snapshot. They're chosen each time,
like any other release.

**Making one.** Tick the repos, set **Branch** to the release branch, preview,
then press **Save as snapshot**. The dialog takes a name (the branch's last
part by default) and the branch. It stores each row's last tag, which is the
newest tag on that branch, then opens the Snapshots window on the new snapshot. Rows with a problem (such as no such branch) or no tag are left
out, and the dialog says how many. Rows whose line can't be told apart from
master's (one number like `rv3-beta-1091`, or dated) are saved with a warning.
Saving under a name that exists offers **Merge into it** or **Replace it**.

Do it before the Minor bumps if you can, though reading the branch means it's
still right afterwards.

**Releasing from one.** Open **Snapshots**, pick it and press **Load into Make
releases**. That ticks its repos, sets Branch to the snapshot's branch, and
previews. Bump, Pre-release and Not latest stay as they are, so set them first
(for 2.9.x, Patch and Not latest). A banner says the rows count from the
snapshot. Each row's last tag is the snapshot's tag, and **Needs a release on a
branch** (above) leaves unticked every repo with nothing to release, so each
round releases only the repos that need it:
- If the branch has a newer tag in the same line (released outside the
  dashboard), the row says so and offers **Count from `<tag>`**, which updates
  the snapshot.
- If the branch's newest tag is from somewhere else, the row names it.

Changing Branch to something else, or **Stop using it**, previews normally
again. After a release, each released repo's tag in the snapshot moves forward
to the new tag. The results say how many moved. A repo whose snapshot changed in
the meantime isn't moved, and the result says to set it by hand.

**Master stays on its own line.** For repos in a snapshot, the default-branch
prediction and its recheck skip releases on the snapshot's line, so a 2.9.x
patch made after `5.09.55.0` doesn't make master predict `5.09.54.235`. The
Dream Panel's Needs a release card skips them too, so a patch doesn't make
master look just released. If master hasn't moved past the line yet, the row
says a Minor bump keeps the two apart. The exact rule is **Snapshot lines** in
Calculations.md.

**Editing.** The Snapshots window shows each repo's tag (editable), the tag it was saved
with, and when it last changed and by whom, plus the snapshot's branch. Tick
**remove** to drop a repo. **Save changes** sends the edits, checked against
the tags the page read. If someone else changed one in the meantime, nothing is
saved and the page says to reload.

**History and revert.** Every save, import, edit, removal, release and refresh is
one change, with each repo's tag before and after. A release run is one change,
however many batches it took. **Recent changes** shows the last 15, and 50 are
kept. **Revert** puts each repo in that change back to its earlier tag, where it
still has the tag that change gave it. The rest are skipped and named. A change
can be reverted once. Reverting only changes the snapshot, never a release or
tag on GitHub.

**Export and import.** **Export** downloads `release-snapshot-<name>.json`:

```json
{
  "kind": "nh-dashboard-release-snapshot",
  "version": 1,
  "name": "2.9.x",
  "branch": "release/2.9.x",
  "exportedAt": "2026-11-04T08:00:00.000Z",
  "repos": [{ "repo": "GT5-Unofficial", "tag": "5.09.54.234", "base": "5.09.54.233" }]
}
```

**Import** reads a file like that. `base` is optional, and defaults to `tag` for
a repo new to the snapshot. `bump`, `notLatest` and `pre` in a file exported
before they were dropped are ignored. Before anything is saved, a dialog shows
the name and branch, both editable. For an existing name it offers merge or replace
and counts what would be added, changed and removed.

**Delete** needs the name typed. It removes the snapshot and its history, can't
be reverted, and leaves GitHub alone. Export first if it might be wanted again.

**Storage.** Three D1 tables, from migration 008 (009 drops the bump, Not
latest and Pre-release columns it first had):
- `release_snapshots`: the name and branch
- `release_snapshot_tags`: per repo, `tag`, `base_tag`, `series` and `since`
  (when the row was saved)
- `release_snapshot_changes`: the history

A page open reads all three once. A save, edit or revert is one batch.

### Deleting releases and tags

Choose **Tags matching** a pattern, or **Each repo's latest release**, then
**Find matches**. The ticked repos go to `POST /api/releases/delete-preview`,
20 at a time. Each repo is read as NH-Dashbot, six at once.

A pattern is a glob: `*` matches anything and `?` matches one character. The
Worker pages through the repo's tags using the pattern's literal prefix as
GraphQL's `query` filter, up to 1,000 tags, then applies the glob itself. It
also reads the hundred newest releases, drafts included.

Each match is a row: repo, tag, whether it has a release (draft, pre-release or
normal) and a tag, its date, and what will happen to it. Every match starts
ticked. Two options apply to all of them:
- **Delete the release** (on)
- **Also delete the tag** (on)

A draft release has no tag, so only the release goes. A tag with no release can
only go as a tag. A repo with more than 100 releases shows older matches as
"release?", and the Worker looks the release up by tag when deleting.

**Delete** needs the number of matches typed in to confirm. The matches go to
`POST /api/releases/delete` in batches of 10, as Org-Manager, a second apart:
- `DELETE /repos/{org}/{repo}/releases/{id}`, then
- `DELETE /repos/{org}/{repo}/git/refs/tags/{tag}`

A tag that's already gone counts as done. A ruleset that protects the tag is
explained as such. Deleting only the tag of a published release turns that
release back into a draft on GitHub, and the page says so. The `release`
webhook's `deleted` action removes the row from `releases`, so Needs a release
moves on its own. `release_tag_feedback` is left alone, since it's history.

Deletes share the release lock: only one run of either kind at a time.

### Logging

Each run posts one line to **Releases & packages** on the GitHub Logs page,
from its last batch, with who pressed it:
- For releases: the first eight repos and their tags, and how many failed.
- For deletes: how many releases and tags were deleted, with the pattern.

The releases and deletes also show up there from their own webhooks, as made by
Org-Manager. Workers Logs gets `{"at":"release-manager",…}` for every batch,
with each repo's result.

### The API

All under `/api/releases/`, admin only:

| Route | |
|---|---|
| `GET repos` | the repo list and custom properties |
| `POST preview` | `{ repos: [{ repo, branch, snapshot }] }`, up to 100 |
| `POST run` | `{ run, last, items: [{ repo, tag, sha, previous, predicted, bump, wrong, notLatest, snapshot, observed }] }`, up to 25 |
| `POST status` | `{ items: [{ repo, tag }] }`, up to 500: how the release workflow's rebuild of each is going |
| `POST delete-preview` | `{ repos, pattern }` or `{ repos, latest: true }`, up to 100 |
| `POST delete` | `{ run, last, pattern, items: [{ repo, tag, releaseId, release, deleteTag }] }`, up to 25 |
| `GET snapshots` | every snapshot with its repos and last 15 changes |
| `POST snapshot-save` | `{ name, branch, repos: [{ repo, tag, base }], mode: new \| merge \| replace, kind: save \| import }`, up to 1,000 repos |
| `POST snapshot-edit` | `{ name, branch, set: [{ repo, tag, was }], remove: [{ repo, was }], kind: edit \| refresh }` |
| `POST snapshot-revert` | `{ name, change }` |
| `POST snapshot-delete` | `{ name, confirm }`, where `confirm` is the name again |

The POST routes also refuse another origin. `run` and `delete` refuse:
- a run id that isn't 8 to 64 letters, digits and dashes
- a tag that isn't a plain tag name
- a commit that isn't a full 40-character SHA
- the same repo twice in a batch
- a delete item that deletes nothing

A branch has to be a plain branch name. Under `wrangler dev` with `DEV_ROLE`,
`run` and `delete` are dry runs that change nothing, teach nothing and take no
lock.

### Deploying

Run the migrations, in order, before deploying the Worker:

```bash
cd worker && npx wrangler d1 execute nh-dashboard --remote --file migrations/007-release-bump.sql
cd worker && npx wrangler d1 execute nh-dashboard --remote --file migrations/008-release-snapshots.sql
cd worker && npx wrangler d1 execute nh-dashboard --remote --file migrations/009-snapshot-tags-only.sql
cd worker && npx wrangler d1 execute nh-dashboard --remote --file migrations/010-release-rebuilds.sql
```

The preview's stats and the feedback write both read 007's column. Without it,
the preview says past releases couldn't be read (so nothing learned is
applied), and the feedback write is logged as failed. Without 008, the
Snapshots window says to run it, and previews, releases and the Needs a release
card carry on without snapshots. 009 only drops unused columns, so it can run
before or after the deploy. Without 010, released rows say rebuilds aren't
tracked yet, and the webhook Worker logs the skipped update without failing the
delivery. In every case releases are still made.

NH-Dashbot needs organization **Custom properties: Read** for the filter.
Org-Manager needs **Contents: Read and write** on every repo, which Release All
already needed.

### Testing

`worker/test/release-manager.test.js` (`npm run test:release-manager`, in the
deploy gate) covers:
- the predictor and the chosen bumps on odd tags, with their fallbacks
- planning a row with patterns and pre-release
- globs
- the repo list and a missing property permission
- the preview, including branches
- releasing across batches, the lock and the recheck
- learning only from predicted rows
- partial failures and the dry run
- finding matches and deleting, including protected and already-gone tags
- snapshots: series, saving, counting from one, moving it forward after a run,
  master skipping its line, the recheck, edits against a stale read, revert,
  import by merge and replace, and delete
- following the rebuild: the release id kept, the dashboard's own release
  webhook ignored, deleted, recreated, a failed build, and working without
  migration 010
- needing a release on a branch: commits since the tag, through a pull request
  or pushed directly, more than 100, and a failed check

`releases.parity.test.js` covers Needs a release skipping a snapshot's line.
The route guards are in `app.test.js`.

## Labels

The Labels page under Admin Resources compares every repo's labels with the
managed set from Label-Sync-GTNH and lists the labels nobody manages. It is
read-only for now: nothing on it writes to GitHub. Members never reach it, and
the Worker refuses both of its panels to anyone who isn't an admin.

| Card | What it shows |
|---|---|
| Managed labels | The managed set as chips in the config's colours, each with open and total PRs and issues across the org. The tab adds the description, the colour, and how many repos are missing each label or have it wrong |
| Sync status | One row per repo: managed labels missing, and managed labels with the wrong colour, description or case. The tab expands each row into what the nightly run would do, in words. Filter by repo with the toolbar box, tick "only repos with drift", or build a custom property filter on the tab (the same builder as Releases & Tags, saved separately). The overview card applies the saved filter too, and both say how many repos it hides. Archived repos, the source repo and repos whose labels haven't been read are greyed and say why |
| Repo labels | Every label in one repo, managed or custom, with its status and usage. The repo drilldown has a **Labels →** button, for admins, that opens this card on that repo |
| Unmanaged labels | Every label name that isn't managed, grouped across repos: how many repos use it, whether its colour differs between them, and whether anything carries it. The tab lists where each colour is used |

### Where the data comes from

| Panel | Built from | Rebuilt |
|---|---|---|
| `labelSync` | `labels` (the managed set), `repo_labels` (every repo's labels) and `repos` (which repos exist and which are archived), about 7k rows | On the cron, when `labels` or `repo_labels` is stamped, and otherwise once it's an hour old |
| `labelUsage` | The `facets` pass's label query, which already reads every label on every PR and issue | Hourly, with `facets` |

The Sync status property filter isn't a panel. It reads `GET /api/releases/repos`
live from GitHub, the same list Releases & Tags uses (see **Choosing repos**),
when the card is drawn and the shared copy is missing or five minutes old.
Nothing about custom properties is stored in D1, so the `repo_properties` table
the Labels plan once proposed isn't needed.

`repos` is read but deliberately not in `labelSync`'s `reads`. Nearly every
delivery stamps it, so listing it would rebuild the panel every tick for a list
that rarely changes. A new or archived repo shows up at the next hourly rebuild
instead.

`labelUsage` costs no extra scan. The `facets` label query groups by repo,
label, issue or PR, and open or not, and the search pickers' org-wide list is
summed from those rows in JavaScript. One panel function writing two cache rows
is what `writes` in `PANELS` is for. Both rows share `facets`' `computed_at`,
tier and `behind` entry. Measured on local D1, the query reads the same rows it
did before (33,950 before, 33,924 after, on the same data).

### The planner

`src/shared/label-sync/plan.js` is a pure copy of what Label-Sync's
`syncRepository` decides, with no `fetch`, no `node:` imports and no D1, so the
Worker and Node can both import it. `planRepository` takes a repo's labels, the
label set for that repo, the deleted and GitHub-default lists, the replacements
and the two flags. It returns the ordered actions (`create`, `update`, `rename`,
`migrate`, `delete`), each with a reason, plus the managed labels that are
already right. The definitions are in **Label metrics** in
[Calculations.md](Calculations.md).

`npm run test:label-plan` checks every branch against a table of cases. When a
Label-Sync checkout sits beside this repo (or `LABEL_SYNC_DIR` points at one),
it also runs the real `scripts/sync-labels.mjs` in dry-run mode against the same
cases, with `fetch` mocked, and compares its `+`, `~` and `-` lines with the
planner's. Without a checkout that half skips, which is how it runs in the
deploy gate. Run it after pulling a Label-Sync change to `syncRepository`.

### What isn't in D1 yet

Only `labels.jsonc` is in D1, through `npm run backfill:labels`. The planner is
therefore given empty lists for `deleted-labels.jsonc`,
`github-default-labels.jsonc` and `automaticSync.labelReplacements`, and the
repository-filter blacklist isn't applied. So:

- Sync status counts managed labels only, and says so. A repo with a deleted
  label or an exact GitHub default still present reads as in sync.
- Those labels show as custom on Repo labels and in the unmanaged inventory.
- A blacklisted repo is listed as though the sync covers it.

The panel's `checks` field records which of those inputs it had. The page adds
the extra Sync status columns when they're true, so loading the rest of the
config needs no page change.

## One period control per page

Every page carries exactly one time control, in the same shape: a segmented
**All / 1m / 3m / 6m / 1y / 2y / 5y**. It scopes the KPI tiles and the charts
together.

The org pages used to carry two — a `window` dropdown driving the aggregates
and a separate `range` picker driving the chart x-axis — sitting side by side
on one toolbar, answering subtly different questions about the same page. A
3-month window next to a 1-year range is not a state anyone chose on purpose.
They're now one control, and the charts read the window like everything else.

Analytics and Contributor Activity default to **6 months**; the drilldowns keep
their own setting and still default to all time. Looking at the org you want
the recent picture, looking at one subject you want their whole history first
and then to narrow. The two settings are independent, so moving between them
doesn't reset either.

Six rather than three because three is short enough that a quiet fortnight
moves every number on the page, and on an org this size the question being
asked is nearly always "what does the last half-year look like".

**New Faces is the exception**, and keeps a period of its own defaulting to
3 months. "Who's new" and "who's busiest" want different spans by nature — six
months of first-timers is a long list of people who stopped being new some time
ago. The alternative, rewriting the page's period whenever you open that tab,
changes what Leaderboard was showing behind your back.

`OWN_WINDOW` in the frontend is the whole mechanism: a module id mapped to the
slot of `state` its period lives in, which `windowKey()` consults before
falling back to the page's.

The card carries its own period control, in its header, via `cardWindow()`. It
used to have none — the toolbar's control quietly rewrote New Faces' period
when you were on its tab and did nothing to it at all from the overview, which
is two different wrong answers to "what does this button do". In the toolbar a
period control can only read as the page's; on the card it reads as the card's,
which is what it is. Its caption still names the period, because on the grid
this card is showing a different span from the three beside it.

Both homes emit the same buttons, each carrying the state slot it writes in
`data-windowkey`, so `windowClick()` in `events.js` serves the toolbar and the
card header without either knowing about the other.

Granularity is a separate control, because it isn't a time range — it's what
one bar *means*. It's labelled **x-axis** for exactly that reason, and offers
**by day / by week / by month**.

Both controls carry their label — **period** and **x-axis**. "3m" and "by
month" are both short strings of time sitting next to each other, and which one
is the range and which one is the bucket size isn't guessable from the buttons
alone.

Daily buckets only reach back `DAY_SERIES_DAYS` (two years). The org's history
starts in 2014, so an all-time daily series would be ~4,300 buckets — about
800 KB in a file that's committed on every build, drawn as a chart nobody can
read at that width. Two years is 731 buckets and 139 KB. When the selected
period reaches further back than the daily data goes, the chart says so rather
than quietly plotting a shorter span than the control promised.

Review latency at daily granularity is mostly gaps by design: a point only
appears once a bucket has more than three merges, and most days don't.

## Org Overview

The landing page, and the first page a member sees. It answers "is the org
alright" in five cards, then hands off to the page that owns each number.
Nothing on it is a chart, a table or a tab.

**No panel of its own.** Every figure comes from `analytics`, `issues`, `repos`,
`contributors` or `ciHealth`, all of which are in `LIVE_PANELS` and fetched on
every load anyway, so the page costs zero extra D1 reads: no `PANELS` entry, no
parity test, no `BUDGET` line. It also introduces **no new calculation** — every
tile is a figure another card already renders, read through the same helper, so
`Calculations.md` has nothing to add. If a tile ever needs arithmetic of its
own, it belongs on the page that owns that number instead.

**One card per panel.** `ciHealth` is on the cron tier and the other four are
hourly, so a card mixing them would wear one ring over two tiers and stay a
confident purple through a `ciHealth` outage. Each card declares `reads`, and
`PAGE_PANEL` deliberately has no `overview` entry.

| Card | Span | Reads | Tiles | Hands off to |
|---|---|---|---|---|
| Pull requests | 6 | `analytics` | PRs opened, merge rate, median time to merge, open backlog | PR Analytics |
| Issues | 6 | `issues` | Issues opened, backlog moved, median first response, open now | Issue Analytics |
| Repos | 4 | `repos` | Repos, active in this period, quiet 3 months or more, stale open PRs | Repo Activity |
| People | 4 | `contributors` | Known contributors, new faces, gone quiet, top author | Contributor Activity |
| CI | 4 | `ciHealth` | Pass rate, runs per month, hours per month, average run | PR Analytics ▸ Actions load |

The 4-wide cards carry four tiles rather than three. `mobile.css` pins any KPI
strip in a card under 420px to two columns, and a span-4 card on a 1440px
laptop is about 376px, so three tiles drew 2+1 with an empty cell. Four tile as
2×2 there and 4-across on a wide monitor.

A few tiles are worth knowing about:

- **Backlog moved** carries no delta, for the reason Issue Analytics' Pulse
  gives: it is signed, and a percentage change against a period that closed more
  than it opened comes out backwards.
- **People has no active-contributor count.** `activeAuthors` is on the PR card
  two columns away, counted differently, and two numbers a reader would try to
  reconcile and can't is worse than one fewer tile.
- **New faces reads the page's period**, not New Faces' own `newFacesWindow`, so
  it can differ from the card on Contributor Activity. The tile names its period.
  The rule is `newFaces()` in `contributor-data.js`, which both cards call.
- **Top author** is the first row of `rankedBy("prs")`, the same ranking Most PRs
  opened draws, so the two cannot name different people.

Every card is `tab: false`, so the tab bar hides itself — five tabs would have
been worse copies of four other pages. In place of **See all →**, each header
carries a `→` link through `controlsHtml()`, marked `data-pagelink` so a plain
click routes through `go()` and keeps the period. The CI card links to Actions
load because CI Health is still locked. Four cards take `controls: ["window"]`,
writing the shared `state.window`; the CI card has nothing with a time axis and
takes none.

### The quick-links bar

Links to GitHub, drawn above the grid by `overviewLead()` in
`modules/overview.js` through one branch in `pageBody()`. It is **not a module**:
it reads no panel, so as a card it could claim no freshness tier honestly, and
`test/freshness.test.js` would rightly refuse it. GitHub Logs' status line is
the precedent.

Members get eight chips — Organization, Repositories, Open PRs, Awaiting my
review, Open issues, Modpack tracker, People, Teams — with the org name taken
from `state.data.org`. Admins get a second row of four (Org settings, Installed
apps, Rulesets, Audit log), gated on `isAdmin(state.role)`, because every one of
them 404s for a member. Admins can verify Dream Panel data from its toolbar.

## Contributor activity

Review approvals are nested under each PR, so there's no query that answers
"how many reviews has X approved". The only way is to walk every PR in the org.
That's too slow to do live, so it's a separate ingestion step:

```bash
npm run ingest      # first run walks all-time history; Ctrl-C is safe, it resumes
npm run build       # aggregates the store into the dashboard
```

The ingest is resumable (state saved per repo) and incremental after the first
pass — later runs only fetch PRs updated since the last run, and skip repos with
no pushes since. Records are append-only and keyed `repo#number`, so a late
review on an old PR correctly supersedes the earlier record.

The store lives in `data/ingest/prs.ndjson` and **is committed** — that's what
lets the hosted Pages build show contributor stats, and it doubles as a raw
dataset you can query directly.

Writes during a run are append-only so an interrupted run can't corrupt the
file. At the end of each run the store is compacted: deduplicated (newest
record per `repo#number` wins) and sorted by repo then PR number. That keeps it
from growing without bound as PRs get updated, and makes the output
deterministic so git diffs show only genuinely changed lines instead of a
reshuffled 9 MB file.

CI runs the ingest too, so the hosted dashboard stays current without you
running anything locally.

Set `NH_STORE_DIR` to point the store somewhere else — tests use this so they
can't clobber real data.

### First active and last active

The Leaderboard's last two columns bracket somebody's time in the org: when they
turned up and when they were last seen. Neither is windowed — they're facts
about the person, not about whatever period the toolbar is set to — and both
come from the same `bump()` that counts everything else, so "first active" is
the earliest of their first PR, their first merge and their first approval,
whichever came first.

Sorting on **First active** is what the column is for: one direction gives you
the newest names on the board, the other gives you who has been here longest,
which the page previously had no way to ask. It renders through `agoText` rather
than `age`, because `age` tints anything past six months as stale — the right
signal beside Last active and precisely the wrong one here, where it would paint
every long-serving contributor in the warning colour for having been around a
while. The exact date is in the tooltip.

### Active days

The Leaderboard and every contributor drilldown show what share of a period
somebody was actually working — *3,173 of 4,274 days · 74%*.

**An "activity" is one timestamped event attributed to one person.** Six kinds,
and nothing else counts:

| Event | Timestamp | Credited to |
| --- | --- | --- |
| Opened a pull request | `pr.createdAt` | `pr.author` |
| Submitted a review, any verdict | `r.submittedAt` | `r.author` |
| Filed an issue | `i.createdAt` | `i.author` |
| First to reply on an issue | `i.firstResponseAt` | `i.firstResponder` |
| Closed an issue | `i.closedAt` | `closerOf(i)` |
| Wrote the PR that closed an issue | `i.closedAt` | `fixerOf(i)` |

**An "active day" is that timestamp truncated to a UTC calendar date**, put in a
`Set` per person. So it's a date on which at least one activity happened, and the
Set dedupes: forty pull requests in one afternoon is **one** active day, not
forty. `activeDays` is the size of that set, and `first` and `last` are its
earliest and latest members — not when somebody joined GitHub, not today.

Reviews count whatever the verdict was, not just approvals. A day spent reading
a diff and asking for changes is a day worked, and on this org the people who do
most of that reading approve comparatively little of it.

Their own pull request being merged by somebody else is **not** on the list.
That's a day they had, not a day they worked, and counting it would credit
people for other people's Tuesdays.

**It lives in `src/panels/activeDays.js` rather than in whichever panel wanted
it first**, because two of them want it and they read different stores. The
drilldown reads pull requests and issues; the contributors panel reads pull
requests alone. Two implementations would mean the Leaderboard saying 62% and
that same person's profile saying 74%, with no way to tell which was wrong from
either page. Both now take their numerator *and* their denominator from the one
index, and the frontend's `activeShare()` just divides two numbers it was
handed.

#### The period always ends today

This is the part that matters, and the first version got it wrong.

The share is `active days ÷ days in the period`, and the period runs to **today**
— never to the person's own last active day. Those sound equivalent and aren't.

Dividing by `last − first` freezes the clock the day somebody stops, so leaving
is invisible to the arithmetic. Somebody who opened four pull requests in one
afternoon of 2023 and never came back had a span of *one day*, was active on
*one day*, and scored a flat 100% — sorting above ten years of work. That wasn't
an edge case: 3,727 of the 6,789 people in the store have exactly one active day,
3,864 of them scored 100%, and every single one had a span under a month. A row
could read `100%` and `last active 2 yr ago` side by side without contradicting
itself, which is a fair sign the number was answering a question nobody asked.

Running the denominator to today fixes it at the root rather than by threshold,
because the gap since somebody's last commit is now *inside* the denominator and
grows every day they stay away. Nobody in the store scores 100% under it, and
nobody scores 90%.

```
                     last − first            today − first
Oleksey-Korolenko    1 /     1 = 100%        1 / 1,080 =   0.1%
chavalitp            5 /     7 =  71%        5 / 1,828 =   0.3%
Dream-Master     3,173 / 4,272 =  74%    3,173 / 4,274 =  74.2%
```

Dream-Master barely moves, because he was active yesterday. That's the property
worth having: the figure only rewards people who are *still here*.

Two flavours of period, one rule:

| Period | Runs from | Denominator | Shared? |
| --- | --- | --- | --- |
| A fixed window (1m … 5y) | `today − N` | N days, for everybody | yes — sortable against each other |
| All time | their first active day | their own tenure | no — people started at different times |

The Leaderboard column follows whichever window the toolbar is on; the drilldown
tile shows the all-time reading, which is the "how much of your run have you been
working" number and the one the tile's own **Active since** date sets up.

The denominator ships alongside the count — `activeDenom` in the leaderboard's
per-window records, `activeSpan` on a drilldown record — rather than being
recomputed in the browser. Two pages divide these numbers, and a second
implementation of "how long is the period" is precisely how they would come to
disagree. `activeShare()` in `format.js` is the only thing that divides them, and
it reads both field names for that reason.

### What each record carries

Beyond the identity and timing fields, every PR record holds:

| Field | Feeds |
|---|---|
| `title` | Most grossing, Biggest PRs, Pull requests |
| `additions`, `deletions`, `changedFiles` | lines-changed metrics everywhere, Biggest PRs |
| `commits` | commit counts per repo and per contributor |
| `comments` | Most commented, engagement totals |
| `reactions`, `thumbsUp`, `thumbsDown` | Most 👍 / Most 👎 |
| `reviewCount`, `reviews[]` | approvals, review latency, Collaboration, ongoing reviews, active days |
| `isDraft` | Pull requests / Backlog state column |
| `assignees[]` | Reviews card, assignment log |
| `reviewRequests[]` | Reviews card, pending requests |
| `labels[]` | label filtering on the drilldown tables |

Most of them are scalars or `totalCount`-only connections on the PR itself, so
they cost nothing against the GraphQL node budget. `assignees`, `reviewRequests`
and `labels` do have nodes, which takes a page from 2,500 to 4,500 — still
nowhere near the limit. The expensive part was never the fields; it was the
one-time re-walk to populate the records that predate them.

`labels` is the newest of them and the Dream Panel does not use it: that page
asks about a handful of tracked names and gets them from one search query per
label, which is cheaper than reading every PR's list. These are for the
drilldowns, where the question is "what is on the pull request in front of me",
and there is no search that answers that in advance.

`reviewRequests` only ever holds *pending* requests, because that's all GitHub
keeps: the request is deleted when the review lands. On a closed PR it's an
empty list, and that's the truth rather than a gap — nobody is waiting on a
merged PR. `assignees` behaves the opposite way and is meaningful on every
record, which is why the two have very differently priced backfills.

Titles are clipped to 160 characters on the way in. They're the single largest
field in the store, a ranked-list row ellipsises long before that, and only a
handful of PR titles are really a paragraph.

### Backfilling a newly-added field

The incremental walk is watermark-driven, so adding a field to the GraphQL
query only populates it for PRs that happen to change afterwards. Everything
already in the store keeps its old shape indefinitely.

`backfillField` closes that gap. It takes a predicate for "records that still
need this" and a query to re-walk the repos holding them with, and runs after
the main pass so anything that pass already refreshed is skipped. Four are wired
up in `BACKFILLS`, in this order:

| Pass | Predicate | Query | Cost |
|---|---|---|---|
| Draft status | open records missing `isDraft` | `OPEN_PRS` | ~118 requests |
| Review requests | open records missing `reviewRequests` | `OPEN_PRS` | ~118 requests |
| Close timestamps | closed-unmerged records missing `closedAt` | `CLOSED_PRS` | ~2,051 records |
| Diff size, comments, reactions, titles | any record missing `additions` | `PRS` | ~570 requests, once |
| Assignees | any record missing `assignees` | `PRS` | ~570 requests, once |
| Labels | any record missing `labels` | `PRS` | ~570 requests, once |

`CLOSED_PRS` is the third cheap shape, and it exists because a merged PR
already carries its end date in `mergedAt` — only the 2,051 unmerged closures
need fetching, and GitHub's PR state enum makes `MERGED` its own value rather
than a flavour of `CLOSED`, so `states: CLOSED` selects exactly them.

D1 is ahead of the store here, which is the one thing to watch when deploying.
`closed_at` has been in `worker/schema.sql` from the start and both the webhook
handler and `worker/backfill-prs.js` populate it, so the SQL panel will use real
close times while a static build from an un-backfilled store is still falling
back to `updatedAt` — the two then disagree about the closed side of the volume
series and about `closed` per window. Run `npm run ingest` before relying on
either. The parity test cannot catch this: `worker/seed.sql` was written from
the store, so its `closed_at` is null throughout and both sides agree on null.

Until it has run, `medianAbandonHours` is null and the Outcomes card says so.
The *counts* are more forgiving and fall back to `updatedAt`, which is wrong by
however long the PR kept drawing comments after it was shut — see **Time to
abandon** in Calculations.md.

The order is the point. The cheap shapes go first,
because the expensive ones may well be interrupted. The full re-walks are
ordered so a store needing several pays for one: every one of them re-fetches
through the same `toRecord`, so the first to run fills in all the fields the
query now carries and leaves the later passes with nothing stale to find. A
store that needs only the last of them pays for a walk of its own, which is the
price of adding a field to a 29,000-record store.

A full re-walk is unavoidable for those two. Diff size is meaningful on merged
PRs and assignment outlives the close, so neither can be scoped to open records
the way draft status and review requests can. It's paid once, and 570 requests
against a 5,000/hour budget is an inconvenience rather than a problem.

Every pass is **self-limiting** — once the field is populated it costs one local
store read and zero requests — so both can stay in place permanently. They're
also **naturally resumable**: records written before an interruption already
carry the field, so the next run picks up at the repos that didn't get there.
Appends happen per repo rather than batched at the end for exactly that reason.

Until the second pass has run, everything derived from diff size reports
honestly rather than guessing. Windows carry `sizedPRs` — how many PRs in that
window actually had diff data — and the tiles say "no diff data yet" and point
at `npm run ingest` rather than rendering a confident `0`. PRs missing the data
are dropped from Biggest PRs entirely instead of being ranked at zero, which on
an un-backfilled store would be a list ordered by nothing.

Draft state is the same deal: the drilldowns show `unknown` rather than
guessing, because rendering "ready" for a PR we've never asked about would be a
quiet lie.

The Reviews card reports the same way, and separately for each of its two
fields. `prFieldCoverage` in the drilldown payload counts how many open PRs
carry `reviewRequests` and how many records of any state carry `assignees`, and
an empty list says which of "nobody has asked you anything" and "the ingest has
never asked GitHub" it means — the second one is a command the reader can run,
so it prints the command.

That distinction survives the port in name only, and the reason is the schema:
D1 declares `labels`, `assignees` and `review_requests` as
`NOT NULL DEFAULT '[]'` and the webhook handler writes each of them from every
payload, so there is no unasked state to report and the live index reports
complete coverage. It is true of that store, and `Calculations.md` records what
it costs. Ongoing reviews are derived from `reviews[]`, which
has been in the store from the start, so that column is right on an
un-backfilled store.

## PR analytics

The page was called **General Analytics** until it was renamed, which was the
only thing general about it: every card on it reads the PR store, and the panel
behind it opens "org-wide analytics, aggregated from the ingested PR store". It
now reads as the pair it always was with Issue Analytics, and the sidebar icon
is the pull-request glyph against that page's issue circle.

The page id is still `analytics`. It is the URL segment, the key in `PAGE_PANEL`
in `data.js`, and the `page:` value on thirteen modules — renaming it would
break every existing bookmark to buy nothing.

**Actions load stays**, despite being CI rather than PRs. Nearly all of the
org's Actions minutes are spent on pull requests, and it needs a home.

Two cards were added rather than a second page, because a second page reading
the same panel would have duplicated it and then drifted:

| Card | Reads | Why it is not somewhere else |
|---|---|---|
| **PR size** | `analytics.sizes` | Diff size was ingested and used only on the drilldowns; there was no org-level view of it, and the size-against-merge-time relationship is the most actionable thing in the panel |
| **Outcomes** | `analytics.byWindow` | Scoped to what *happened* to a PR. The reviewer-shaped numbers — unapproved merges, top-5 reviewer share — deliberately stay on Review load rather than being repeated |

Two things that look missing are not:

**Most discussed** is already the `commented` third of **Most grossing**, whose
own subtitle says "most discussed and most reacted-to PRs in the org". A
separate card would have been the same query under a second name.

**A changes-requested round histogram** is not built on purpose. 94% of PRs have
no rounds at all, so the chart is one bar and four slivers; the share alone is
on the Outcomes card, which is the part that carries information.

## Issue analytics

The same trade the contributor panels make, applied to issues: walk them once,
store them, and every question about history becomes free.

```bash
npm run ingest                    # both stores
npm run ingest -- --only=issues   # just this one
npm run ingest -- --bulk=NAME     # first-load one big tracker over REST
```

The issue store lives in `data/ingest/issues.ndjson` with its own watermark
file, `issues-state.json`. It's separate from the PR store on purpose — the two
have independent watermarks, so a run that dies halfway through issues doesn't
cost the PR pass its progress, and a checkout can legitimately have one and not
the other. The build treats the issue panel as optional for that reason: no
issue store means the Issue Analytics page says so and every other page carries
on.

Only repos with the issue tab switched on are walked. Most of the org's repos
have it off, and asking them costs a request each.

One difference from the PR ingest worth knowing about: there's no "nothing
pushed since we last looked" shortcut. Issue activity doesn't imply a commit —
somebody can comment on or close an issue in a repo that hasn't been touched in
years — so every issue-enabled repo costs at least one request per run. The
watermark keeps it to exactly one.

### What each record carries

| Field | Feeds |
|---|---|
| `title` | every ranked list on the page |
| `state`, `closedAt`, `stateReason` | volume, time to close, completed vs. not planned |
| `labels[]` | Label mix, unlabeled counts |
| `assignees[]` | unassigned count |
| `comments` | Most commented, engagement totals |
| `reactions`, `thumbsUp`, `thumbsDown` | Most 👍 / Most 👎 |
| `firstResponseAt`, `firstResponder` | first-response latency, "never answered", who answers |
| `closedBy`, `closedVia`, `closerKnown` | who closes, closed-by-hand vs. closed-by-a-PR, every triage metric |

First response is derived at ingest time rather than stored raw. The question
is "when did somebody other than the reporter first say anything", and keeping
ten comment nodes per issue to recompute that later would roughly double the
store for nothing. Ten comments are fetched per issue; when all ten are the
reporter or bots and more exist, the record sets `responseUnknown` instead of
claiming silence, and those issues are dropped from both sides of the response
stats rather than counted as unanswered.

### Two orderings, and why

A first walk and a refresh want opposite things from the same query.

The refresh wants newest-updated first, so it can stop at the first issue it
has already seen — that is what makes a daily run cost one request per repo.
But ordering by update time reads a secondary index and seeks further into it
on every page, so cost grows with depth. That is invisible on a few hundred
issues and fatal on tens of thousands.

So a repo with no watermark is walked oldest-created first instead. A first
walk takes everything anyway, so it has nothing to stop early at, and creation
order runs with the grain of the rows rather than against an index. It is also
the safer order to paginate: issues opened mid-walk are appended past the end
instead of shifting the window under the cursor.

The switch is automatic — `seenThrough` is only set once a repo finishes, so a
resumed first walk keeps the ordering that produced its cursor.

### Bulk loading a large tracker

Even oldest-first, GraphQL could not fill the modpack from empty. 22,000
issues asked for 50 at a time, each page carrying labels, assignees and
comments, is refused by GitHub's abuse limit — not the hourly quota, a
*secondary* limit about pace and cost, which returns a flat 60-second penalty
however small the request that tripped it.

`--bulk` fills one repo over REST instead, and `src/ingest/issuesBulk.js`
explains why that works where GraphQL doesn't. Briefly: 100 items a page
instead of 50, `since` walking forward through an index rather than paging into
an offset, and list endpoints cheap enough not to look like scraping.

It runs two passes. The first streams every comment in the repo in creation
order to learn who replied first on each issue; the second streams the issues
and writes complete records. Both checkpoint — the comment map lives in a
sidecar beside the store until the load finishes, then is deleted.

First response comes out *better* than the GraphQL path's. That one samples ten
comments per issue and sets `responseUnknown` when that isn't enough; this sees
every comment in the repo, so `responseUnknown` is never set. It keeps the
first three distinct commenters per issue and credits the first who isn't the
reporter, so somebody replying to their own bug report twice before anyone else
speaks is not recorded as the response.

Records are written in exactly the shape the GraphQL walk produces — the panel
cannot tell which path wrote one. Afterwards the repo has a watermark and every
future run uses the normal incremental path at one request.

`--bulk` refuses to run on a repo that already has a watermark, so it cannot be
fired by accident later.

### Progress survives interruption

Both the GraphQL walk and the bulk loader checkpoint per *page*, not per repo.
The distinction matters at this scale: an earlier version accumulated a repo in
memory and wrote on completion, so twenty-five minutes of fetching the modpack
evaporated when the connection gave out on the last page, and every retry
started from the top. A page is the unit of work you can afford to lose.

### Adding a field later

The PR store grew a bespoke backfill pass per field added. The issue store
carries a version number on every record instead: bump `REC_VERSION` in
`src/ingest/issues.js` when the query changes, and the next run re-walks every
repo holding a record below it. Same properties as the PR backfills — it's
self-limiting once the store is current, and resumable, because records
rewritten before an interruption are already excluded from the next run's set.

**But a bump is the expensive option, and it is often the wrong one.** The
re-walk uses the full query, which is the shape GitHub's abuse limit refuses on
the modpack — the closer field learned this the hard way, and `patchClosers` is
what replaced it. When a new field can be fetched *on its own*, fetch it on its
own: a query of just that field, a hundred a page, merged onto the record already
on disk, with a cursor saved per page. Reserve the bump for changes that really
do need every field re-read, and reserve `--bulk` for filling a tracker from
nothing.

`--limit=N` bounds both passes as well as the main walk now, so a cautious first
run is actually cautious.

### Caveats worth knowing

**Close reasons are a moving target.** GitHub has grown the list over time —
`DUPLICATE` arrived well after `NOT_PLANNED` — and the panel treats both as
unresolved, with everything else counting as completed. That means a reason
added in future fails towards the flattering side, so `UNRESOLVED` in
`src/panels/issues.js` is worth re-checking against live data now and then.
Issues closed before GitHub recorded a reason at all appear to have been
backfilled to `COMPLETED`; the null branch stays anyway, and `unknownReason` in
the totals reports how many landed there so the assumption stays visible if it
ever starts firing.

**Reactions aren't collected.** Three aggregate counts per issue is 150
aggregations on a 50-issue page, and that was the part GitHub's abuse limit
kept refusing on the modpack. They fed the 👍/👎 lists and nothing else, so
Most Discussed ranks on comment count instead — a plain field on the issue that
costs nothing. Reinstating them means a `REC_VERSION` bump and a re-walk.

**Closing credit is a floor until the store is re-walked.** The next section says
why, and what to run.

**"First ever" is a property of a record, not of a second.** Both panels mark a
PR or an issue as somebody's first by asking whether it *is* their earliest one,
matched on `repo#number`. They used to ask whether its timestamp equalled their
earliest timestamp, which is a different question: GitHub stamps to the second,
so anybody who filed two issues in the same one had both counted, and all-time
first-time reporters came out at 6,063 against 6,062 reporters — a subset larger
than the set it belongs to. One person in the store had managed it. Ties now
break on the identifier, so exactly one record wins however many share a second,
and it wins the same way on every build.

### Who closed it

The store used to know *when* an issue closed and not by whose hand, which left
the org's actual triage work invisible: the people whose job is to sort, answer
and close tickets appeared in no number on the dashboard, while anybody who
opened a one-line PR appeared in several.

The ingest now asks for the last `CLOSED_EVENT` on each issue and keeps two
things from it:

- **`closedBy`** — who pressed the button.
- **`closedVia`** — what closed it: a pull request (with its number, repo and
  author), a commit, or nothing at all, which means somebody closed it by hand.

That is one timeline node per issue, about 2% on top of a page already carrying
fifteen labels and ten comments per issue — nothing like the reaction aggregates
that had to be abandoned. `last: 1` because an issue can be closed and reopened
several times and only the close that stuck describes the record's state.

Both are credited separately everywhere they appear, because on this org they are
usually two different people doing two different jobs:

- **Closed** — they pressed the button. Split further into their own issues and
  other people's, and into closed-by-hand versus closed-by-a-PR.
- **Closed by their PR** — the pull request that closed the issue was theirs,
  whoever pressed the button.
- **Triage acts** — first replies plus closes of somebody else's issue. The one
  number for "how much triage is this person doing". Deliberately a sum of acts
  rather than a weighted score: weighting answering against closing would be
  inventing a judgement the data can't support.

The same close can therefore be counted for two people in two different columns.
That's the honest reading, and every card that shows both says so.

Existing records don't have any of this, and getting it to them is where the
first attempt went wrong. It rode `REC_VERSION`, which orders a full re-walk —
and a full re-walk uses the *heavy* query, fifty issues a page carrying fifteen
labels, ten comments and five assignees each. That is the exact shape GitHub's
abuse limit refuses on the modpack, the reason `--bulk` exists in the first
place. It cleared all 86 repos in a request each and then sat in a 60-second
penalty every few requests, forever.

So the closer gets a pass of its own instead: `patchClosers` asks only for the
number and the one timeline node, and merges it onto the record already on disk
rather than rebuilding it, so nothing else is re-fetched to obtain one field. Open
issues are stamped locally, for free — the answer is known without asking.

The first version of that pass took a hundred a page with `states: [CLOSED]`,
reasoning that a fifth of the nodes at half the requests must be cheaper. It was
refused anyway. **Filtering a connection is not free**: the server still walks the
rows and discards, so a filtered page is *more* work than an unfiltered one of the
same size, not less. It now mirrors the shape that demonstrably works — unfiltered,
fifty a page, creation order — carrying one timeline node instead of thirty
assorted others. Matching a proven shape beats reasoning about which shape ought
to be cheaper.

It walks **newest-first**, the one deliberate difference from the first walk. The
backfill it replaces went oldest-first and died partway, so on the repos it touched
the oldest issues are the patched ones and the newest are the gaps: coming down
from the top reaches them immediately and stops when the set is empty. That is 149
pages for the modpack instead of 366. Both directions read the creation index
rather than a secondary one, which is the part that matters for cost.

It is resumable on two axes. The set it works on is "closed records that don't
know their closer", so anything already patched is excluded next time, *and* the
page cursor is saved per page, so an interruption costs one page rather than a
repo. That second part is what the version-driven backfill could never do — it
had no way to record where in a repo it had got to, so a refused request three
hundred pages into the modpack threw away all three hundred.

Measured against the real store with a stubbed API: 219 pages, every record
attributed, nothing else in any record altered.

### When the token is in cooldown

A secondary limit that keeps firing whatever the spacing is isn't a pace problem,
and no amount of politeness inside one process fixes it. Both patch passes carry a
breaker: three consecutive failures and the pass stops, says that this is a
cooldown rather than a pace, and points at running the same command later.

It counts two shapes of failure, because the first version only counted one. A
throttled page the client retried into success shows up as a bump in its
rate-limit counter; a page still throttled after all five attempts arrives as a
thrown 403. Counting only the first meant a cooled-off token failed quietly for
five minutes a repo, thirty-six times over. A first repo that fails before a
single record has come back stops the pass immediately — five attempts a repo at a
minute each means confirming the obvious costs ten minutes.

The important half of that fix is one line in `backfillStale`: a record whose only
gap is the closer belongs to the patch pass, so the version-driven walk skips it.
Without it, the breaker stopped the light pass and the heavy query then attacked
the very same records — the pattern that caused the cooldown in the first place.

Until that pass has run, closes read as unattributed rather than as zero.
`closerKnown` is a per-record tri-state, the panels count what they can't
attribute, and every affected card says how many closes it couldn't see and what
to run. A record only counts as attributed if it says out loud that it asked — a
bulk load over REST cannot ask, so it writes `closerKnown: false` rather than
staying silent and being mistaken for "closed by nobody".

The version-driven backfill is still there for fields that genuinely need every
other field re-read, and it got safer on the way past: it appends per page and
tracks which issue numbers are still stale, instead of accumulating a whole repo
in memory and writing on completion.

### By contributor

The issues page has a **By contributor** tab: one row per person, every column
sortable, covering all four things somebody can do to an issue — file it, answer
it, close it, or fix it with a pull request. It carries the medians too, so
"answers quickly" and "answers a lot" are separable.

Two things on that card are worth reading before quoting it:

- **Median reply lag is measured from when the issue was filed**, not from when
  the person picked it up. Somebody who works through old threads looks slow. It
  describes the queue as much as the person.
- **Concentration**: the KPI row reports what share of all triage acts the top
  five people account for. That's the number an admin acts on — if five people
  are doing four fifths of it, the queue has a bus problem no median will show.

The table is capped at the 200 busiest people per window and packed positionally
against `personFields`. The store holds 6,400 distinct issue participants, nearly
all of them somebody who filed one bug in 2019; a full per-window table of those
would be most of a megabyte in the file every page loads. Anyone who falls off
the cap still has a complete record on their own drilldown, which is where you go
when you want one person rather than a ranking.

### Labels are a per-repo taxonomy

The modpack names labels `Prefix: Value` — `Mod: GT`, `Status: Stale`,
`Type: Recipe` — across 233 of them, and the prefixes are different questions
rather than one long list:

| Group | Labels | Answers |
|---|---|---|
| `Status:` | 9 | where an issue is stuck |
| `Bug:` | 3 | how bad it is |
| `Type:` | 30 | what kind of thing it is |
| `Platform:` | 3 | which OS |
| `Mod:` | 174 | which component |
| no prefix | 14 | Suggestion, Crash, and friends |

Flattened into one ranked chart, the nine `Status:` labels that describe where
work is stuck disappear under a hundred that describe what it is about. So the
card groups by prefix, and the overview shows `Status:` alone — the triage
pipeline is the part you act on. A repo with no `Status:` labels falls back to
its busiest and says so.

Label stats are stored per repo, because a taxonomy belongs to the tracker that
invented it. The card used to be per repo too, opening on `ISSUE_LABEL_REPO` and
reachable to the others only through a dropdown — which made the modpack's 235
labels the whole of what the page said about labelling, and the twenty-one other
trackers something you had to already suspect existed.

**It opens on all of them now**, with a row of toggle chips to narrow. One chip
per labelled repo with its label count, plus an *All repos* chip that clears the
selection — a row of buttons rather than a dropdown or a popup, because
twenty-two of them wrap into three lines and the point of the control is to say
what you're looking at without being opened.

Combining is only honest for some of the columns:

- **Open, closed, all time, unanswered** are sums. `Bug: Minor` open across the
  org is every tracker's count added up, and that number is real.
- **Median response and median close** are not. There is no arithmetic that
  turns per-repo medians into a median, so they're absent from the combined
  view rather than filled with a plausible average of averages. Select a single
  repo and they come back.
- **Repos** takes their place — how many trackers carry that label. Sixteen of
  the 294 distinct labels appear in more than one, which is exactly the kind of
  thing the per-repo view could never show.

Monthly trends are kept for the focus repo only, and only for labels with 20+
issues. That bound is deliberate — series size scales with labels times months,
and a trend line for a label carrying four issues is two dots and a gap. The
chart is offered whenever that repo is part of the current selection, including
the all-repos default, and names the repo it's about so it can't be read as
org-wide.

### Triage

Three counts drive the page, and they mean different things:

- **Unlabeled** — nobody has classified it.
- **Unassigned** — nobody owns it.
- **Unanswered** — nobody except the reporter has said a word. A label or an
  assignment doesn't count here, because neither is visible to the person
  waiting for a reply.

Needs attention ranks the open issues three ways — oldest, longest untouched,
never answered — because an issue can be bad news in any one of them
independently. The ones sitting in all three are the ones worth opening first.

## Repo activity

The org-wide counterpart to the repo drilldown: one row per repo across both
stores, where the drilldown holds one repo in detail. `pages.js` had reserved
the page — id, label, sidebar slot and icon — since before it was built, with an
empty `modules` array drawing the under-construction card.

**The panel is `repos`, not a block inside `analytics`.** Two reasons, and the
second is the binding one. `analytics` is already the most expensive panel on
D1, and it reads pull requests only — it cannot see the trackers at all, which
caps a repo-shaped page at half of what it should answer. 237 of the 299 repos
here have never had an issue, so the issue columns are mostly empty; mostly
empty is still the difference between a tracker nobody is on top of and a repo
that does not use issues.

It exists twice like every panel here — `src/panels/repos.js` folding the two
stores, `worker/src/panels/repos.js` counting in D1 — with
`worker/test/repos.parity.test.js` holding them together across 299 repos, seven
windows and ten metrics: 20,930 figures plus the scalars and the org block.

### What it computes

Per repo per window: `opened`, `merged`, `closed`, `mergeRate`, `approvals`,
`people`, `reviewers`, `medianMergeHours`, `issuesOpened`, `issuesClosed`.
Unwindowed, because they are facts about the repo rather than the period:
`openPRs`, `staleOpenPRs`, `unreviewedOpenPRs`, `openIssues`,
`unansweredIssues`, `first`, `last`, `idleDays` and the lifecycle rung.

Plus an org roll-up: repo counts per lifecycle rung, and per window the active
repo count, the totals, and the top-5 concentration share.

The definitions and their boundaries live in `Calculations.md`. Two are worth
repeating here because they are choices rather than arithmetic: **last activity
is dated from acts, not `updatedAt`**, and **the closed side is dated by
`closedAt`**, which puts this panel one definition ahead of
`shared/drilldown-fold.js`. The drilldown should follow; until it does, that is
a documented divergence rather than an accident.

### Rows are packed positionally

The per-window metrics ship as arrays against `windowFields` rather than as ten
named keys per window per repo — the same deal `issues.js` gives its `people`
block. Named, the payload is 387 KB, most of it the string `medianMergeHours`
written 2,093 times; packed it is 140 KB. A reader expands a window on first use
and memoizes it onto the panel data.

### Eleven queries, and why seven of them are the same query

Four grouped scans — pull requests, open-and-unreviewed, approvals, issues —
then one percentile pass per window. A median per repo per window is the only
figure here that cannot be reached with `SUM`, and it needs `ROW_NUMBER()` over
a partition, which is the shape `percentileByBucket` uses in the analytics twin
with the repo as the bucket.

Seven separate queries rather than one seven-arm `UNION`, for the reason
`contributors` splits its own: D1 caps the terms in a compound `SELECT` well
below SQLite's default and rejects six. Local SQLite accepts what D1 refuses, so
that failure cannot be caught anywhere but against D1.

### Staging

`repos` is registered in `PANELS` in `recompute.js` and deliberately **not** in
`LIVE_PANELS`, which is the same staging `ciHealth` and `issues` had. Building
the cache is what makes `/api/panel/repos` answerable, and answering is what
lets it be diffed against a real build before any card claims to be current.

No card reads it yet — the page still draws the under-construction card — so
nothing is user-visible either way until the cards land.

## CI health

The one panel that can't come from the ingest store. Workflow runs aren't
attached to pull requests in any way the ingest walks, so "is this repo's CI
green, and how flaky is it" has to be asked directly.

Two stages, same shape as Needs release: a GraphQL sweep for names and default
branches that stops at `STALE_REPO_CUTOFF_DAYS`, then one REST call per
surviving repo for its most recent completed runs on that branch. Repos with no
workflows return an empty list and drop out for free.

Cancelled, skipped and `action_required` runs are excluded from the pass rate —
they describe the humans, not the code, and counting them as failures makes
every repo where someone cancels a slow run look broken. A repo whose only runs
were cancelled reports no verdict rather than 0%.

The panel is optional in the build: reading Actions runs needs a token scope
the other panels don't, so a token that works everywhere else can still fail
here without turning the build red or blocking the Pages deploy.

`CI_RUN_SAMPLE` in `src/config.js` sets how many recent runs are sampled. It's
one request per repo regardless, so raising it is free until 100, where the API
starts paginating.

### Actions minutes

The Health tab reports **Actions time**: the summed wall-clock duration of the
runs already sampled, with the run count beside it. It costs nothing — the
durations were being computed for the median anyway.

It is deliberately **not** GitHub's billable minutes, and the panel says so.
Billing is per *job*: a run with eight matrix jobs in parallel bills roughly
eight times what it took on the clock, and macOS bills 10x, Windows 2x. A
duration can't know any of that.

The real figure comes from `/actions/runs/{id}/timing`, which is one request
per run — ~20 per active repo, or roughly 4,000 per build on top of what this
panel already costs. That would dominate the rate-limit budget for a number
nobody is going to reconcile against an invoice. Summed over a known run count,
wall-clock still answers the question being asked: which repos are the
expensive ones.

The org's actual billed total is one request to
`/orgs/{org}/settings/billing/actions`, but it needs `admin:org` and has no
per-repo breakdown, so it would be an Analytics tile rather than anything the
repo drilldown could use. Not built.

### Actions load, org-wide

PR Analytics carries an **Actions load** card projecting the same sampled
runs onto the whole org: runs per month, wall-clock hours per month, average
run duration, and the aggregate pass rate. It costs **zero extra requests** —
every number comes from samples the CI health sweep already fetched.

The projection is per repo and then summed. Each repo's sample covers a span
(`sampleSpanDays`, the gap between its oldest and newest sampled run), which
turns "20 runs" into a rate; that rate times 30 days is its contribution. A
repo with fewer than two runs has no span to divide by and is skipped rather
than reported as infinite — `projectedFrom` on the card says how many of the
repos actually contributed.

The card states its limits rather than burying them, because the numbers are
large and large numbers get quoted:

- **It's an estimate from a recent sample.** A repo that hammered CI last week
  and has been quiet since projects a month that won't happen.
- **It's a floor, not a total.** Only completed default-branch runs are
  sampled, and `exclude_pull_requests=true` drops PR-triggered runs outright.
  On most repos those are the majority of all CI activity.
- **Minutes are wall-clock**, with the same matrix-and-macOS caveat as above.
- **There are no job counts.** `/actions/runs` returns runs, not jobs. A job
  breakdown needs one more request per run — roughly 1,500 a build — which
  would cost more than every other panel combined. The card says so instead of
  quietly reporting runs under a heading that says jobs.

The expanded tab adds a sortable per-repo table — estimated minutes and runs
per month, median run, pass rate — which is the form that answers "which repos
are the expensive ones".

The panel's payload is `{ repos, org }` rather than the flat repo map it used
to be. A flat map left nowhere to put an org-wide roll-up that a repo couldn't
accidentally shadow; an org containing a repo named `org` would have overwritten
it. The frontend reads `p.data.repos ?? p.data`, so a stale `dashboard.json`
still renders while a rebuild is pending.

## GitHub Logs

Under Admin Resources. One line for every webhook delivery the
App receives, sorted into boxes by kind, and pushed to the page the moment it
lands. No polling: the page holds a WebSocket open while you're on it and closes
it when you leave.

| Box | Events |
|---|---|
| Repo settings | `repository`, `label`, `branch_protection_rule`, `branch_protection_configuration`, `repository_ruleset` on one repo, `public`, `custom_property_values`, and the 10-minute settings check (below) |
| CI & deploys | `workflow_run` (default branch only), `workflow_dispatch`, `deployment` |
| Pull requests | `pull_request` |
| Reviews & PR comments | `pull_request_review`, `pull_request_review_comment`, `pull_request_review_thread`, and `issue_comment` on a PR |
| Issues | `issues`, `issue_comment` on an issue, `milestone`, `sub_issues`, `issue_dependencies`, `issue_relates_to` |
| Pushes & branches | `push`, `create`, `delete`, `commit_comment` |
| Releases & packages | `release`, `registry_package` |
| Security | `dependabot_alert`, `code_scanning_alert`, `security_and_analysis`, `deploy_key`, `personal_access_token_request`, `org_block` |
| Org & people | `organization`, `member`, `membership`, `team`, `team_add`, `custom_property`, `repository_ruleset` org-wide, `installation`, `installation_repositories`, `installation_target` |
| Community | `discussion`, `discussion_comment`, `gollum`, `star`, `watch`, `fork`, and anything not listed above |

The mapping is `boxOf` in `web/js/log-boxes.js`, shared by the page and the
webhook Worker so they can't disagree. Two events are routed by their payload
rather than their name: a comment goes with reviews when it's on a PR and with
issues when it's on an issue, and a ruleset goes to Org & people when it has no
repository. A newly subscribed event needs no code to show up: it lands in
Community until it's given a box, and gets a generic line until `DESCRIBE` in
`worker/src/event-log.js` learns to word it.

Each box has an ⓘ button in its header. Hovering, tapping or tabbing to it
opens a list of exactly what that box receives: a plain-English line per event
with the event's name beside it, plus a note where a filter applies. The list
is built by `monitors()` from the same map `boxOf` reads, so it can't drift
from what the box actually gets. It's drawn outside the card, like the Dream
Panel's exclusion popup, because a card clips anything that overflows it.

`sub_issues` and `issue_dependencies` arrive once for each side of the link, so
only one side is shown (`sub_issue_*` and `blocked_by_*`).

Edge colours: red for failed builds and new or reopened alerts; green for
merges, approvals, passing builds, releases and fixed alerts; amber for risky
changes, such as protection or a ruleset removed, a repo made public, a deploy
key or collaborator changed, a security feature disabled, someone removed from
the org or a team, a token request approved or a user blocked.

`check_run`, `check_suite`, `status`, `workflow_job` and `merge_group` are
dropped before anything is stored (`DROPPED_EVENTS`), in case one is ever
subscribed. They fire several times per job on every PR build.

CI off the default branch is dropped before it is stored. It is roughly 85% of
`workflow_run` traffic and is all PR builds. Excluded repos (`NH_INGEST_EXCLUDE`)
are dropped too, for the same reason every panel drops them.

### Settings with no webhook

GitHub sends nothing when most of a repo's settings page changes: allowed merge
types, auto-merge, auto-delete head branches, "always suggest updating
branches", web commit sign-off, Issues/Wiki/Discussions/Projects/Sponsorships
on or off, forking, template repo, and the default commit titles and messages.
`repository` `edited` only fires for the description, homepage, topics and
default branch. The rest only reach the org audit log, which this App can't read.

So the cron reads them. `checkRepoSettings` in `worker/src/event-log.js` runs
every tick, after the verify. It fetches those fields for every repo in one
paginated GraphQL query (`worker/src/repo-settings.js`, four pages for ~350
repos, four points of the hourly 5,000) and posts the snapshot to the
`EventLog` object. The object compares it with the last one it kept in its
own `repo_settings` table and writes a line to Repo settings for each repo that
changed, for example "changed settings: squash merging off, auto-delete head
branches on".

- **Up to ten minutes late, and no "who".** The line shows *10-min check* where
  the person would be, so it's clear it isn't a webhook.
- **The first run only takes a baseline.** Nothing is logged until the second.
- **A new repo** is added to the snapshot silently, since `repository` `created`
  already logs it. A repo that disappears is dropped from the snapshot.
- **Excluded repos are never fetched into it.**
- **A snapshot that can't be finished is never posted**, so a GitHub hiccup
  partway through can't make every repo look changed.
- Archived, visibility and default branch are left out on purpose, because their
  webhooks already log them instantly.

To watch another setting, add the GraphQL field to `SETTINGS` in
`repo-settings.js` with its label. The ⓘ list on Repo settings describes the
check as one line (`repo_settings` in `web/js/log-boxes.js`). The cron's log
line is `{"cron":"settings",…}`.

### Where it lives

A Durable Object, `EventLog`, defined in the webhook Worker (`nh-dashboard`) and
bound into the app Worker by `script_name`. There is one instance, named
`github-logs`.

- The webhook hands each delivery to it through `ctx.waitUntil`, after GitHub
  already has its answer, so a slow or failing log never fails a delivery.
- It is not D1 on purpose. Nothing here stamps a table, so it can never set the
  heavy recompute running, and it costs nothing against the D1 rows-read budget.
- It keeps the newest 200 lines per box (`KEEP_PER_BOX`) in its own SQLite and
  trims on every insert. A busy box can't push a quiet one out.
- Sockets use the hibernation API, and the page's 30-second `ping` is answered
  by the runtime without waking the object. An open page that's just waiting
  isn't billed.
- A socket opened with `?only=` and a comma-separated list of events is only sent
  those events, and gets no history when it connects. The Custom Properties page
  uses it to hear about property changes without receiving the whole log.

The app Worker serves it at `/api/logs`. It refuses anyone not on the admin
team, any request that isn't a WebSocket upgrade (426), and any upgrade whose
`Origin` isn't the dashboard's own. The page is also missing from the sidebar
for members, but the server check is the one that matters.

### Cost

About 1,800 deliveries a day reach the object after the CI filter, so around
55k Durable Object requests a month against the 1M included in Workers Paid.
Each costs a few rows written in the object's own SQLite, against 50M included.
Opening the page reads at most 2,000 rows. None of it touches D1.

### Deploying

The webhook Worker has to deploy before the app Worker the first time, because
the app's binding points at a class that must already exist. `worker.yml`
already deploys in that order. The `[[migrations]]` block in `wrangler.toml`
creates the class; never edit or remove `v1`, only add new tags after it.

### Event subscriptions

What the boxes can show depends on what the App is subscribed to, under the
App's settings → Permissions & events → Subscribe to events. A greyed-out event
needs a permission the App doesn't have yet, and adding a permission has to be
approved by an org owner before deliveries start. The full list of permissions
and events, and the ones left off on purpose, is in the "GitHub Logs Plan"
project doc.

Two read permissions are deliberately not granted: **Secret scanning alerts**,
which can read the leaked secret values themselves, and **Repository security
advisories**, which can read privately reported vulnerabilities before they're
fixed. Anything the App can read, its private key can read, so these stay off.

### Testing

`npm run test:event-log` covers the summaries, the filters, the per-box cap and
the broadcast against a SQLite shim. `npm run test:app` covers the route's
refusals. Neither runs the real socket.

A WebSocket can't cross between two separate `wrangler dev` sessions, so to see
the page live, run them as one from `worker/`:
`wrangler dev -c wrangler.app.toml -c wrangler.toml --var DEV_ROLE:admin`. Only
the app is reachable that way, so send test deliveries to a webhook-only session
first. They're stored locally and show up as the page's history.

## Permissions

Under Admin Resources, after GitHub Logs. Who has access to what across the
org: owners and the base permission, every team with its members and repos,
every repo's teams and direct collaborators, and everyone's effective level on
every repo with where it comes from. Admin-only like GitHub Logs: missing from
the sidebar for members and refused by the server for them regardless.

Changes are made from the page too: edited, saved, reviewed, then applied to
GitHub by Org-Manager. Every edit goes through the same tray and review, whether it's one
dropdown or a bulk change over hundreds of repos. The base permission is the one
thing shown but not editable; it's changed on GitHub.

### The page

From the top:

- **Search** over people, teams and repos. Arrow keys and Enter pick a result.
- **Show archived repos.** Off by default, and remembered per browser. It applies
  to every box, panel and the search, which says when archived repos matched
  but are hidden. Recent changes is a log and isn't filtered.
- **Org level**: owners, the base permission, counts of members, outside
  collaborators, teams and repos, and which teams and people hold an org role
  that gives repo access (All-repository admin and the like).
- **Repo admins & maintainers**, **Direct grants & outside collaborators**,
  **Teams overview**, **Problems & pending** and **Recent changes**. What each
  counts is in Calculations.md under **Permissions**.

Every name on the page opens a **detail panel**, a modal over the page, for that
person, team or repo, and names inside a panel open theirs, with a back button.
The open panel is in the address (`?person=`, `?team=` with the slug, `?repo=`
with the name) the same way Org Search keeps its filters there, so a panel can be
linked to. Esc, ✕ or a click outside it closes it, unless it has unsaved edits.

A person's repos and a repo's people can be narrowed with **From**: direct access,
org owners, the base permission, an org role, or one team (which includes an org
role that comes through that team, and access inherited from it as a parent).

The page fetches `/api/permissions` when you open it and every minute while it's
open and visible. A full render keeps the search box's text and caret, the open
panel and whatever's being typed in Bulk change.

### Editing

Nothing on the page changes GitHub straight away. There are two steps before
anything is sent:

1. **Save.** An edit in a panel is unsaved at first: the dropdown is highlighted
   with an *undo* beside it, it's listed under **Changes here** as *not saved*, and
   the panel's footer counts it with **Save** and **Discard**. The panel won't close
   with unsaved edits; it asks you to save or discard them first. Bulk change and
   New team have their own Save button.
2. **Review & apply.** Saved changes wait in the **tray** pinned to the bottom of
   the page (and in the panel footer) until they're reviewed and applied.

Saved changes live in the browser (mirrored to `localStorage`, so a reload keeps
them) and nowhere else until they're applied. Saving the same thing twice keeps
the last value; setting it back to what GitHub has drops it.

Where each edit lives:

| Where | What can be changed |
|---|---|
| Person panel | Org role (owner or member). Role on each team, or remove. Add to a team (an invite for someone outside the org). Their direct grant on each repo, or remove. Give direct access to a repo |
| Team panel | Rename, parent, delete. Each member's role, or remove. Add a member. The team's **own** grant on each repo, or remove. Give it a repo. An inherited grant isn't editable here, since removing it from the child wouldn't change anything; it's changed on the parent |
| Repo panel | Visibility and archived (one repo at a time, never in bulk). Each team's own grant, or remove. Give a team access. Each person's direct grant, or remove. Give someone direct access |
| Org roles | Not editable here. They're shown wherever they give access, and changed on GitHub |
| Teams overview | **New team**, with a name and a parent. New teams are created closed, which GitHub needs for a team to have a parent |
| Bulk change | Below |

Effective access isn't edited, only its sources: a row whose level comes from a
team says *via team X* and links to it, and one from an org role names the role.

**Owner-only.** Owners, and anything about the admin team itself (its members, its
repos, its name, its parent, deleting it, or moving another team under it), can
only be changed by an org owner. For everyone else those controls are disabled
with the reason, a bulk change with the admin team as its subject is blocked, and
the server refuses them regardless. How the dashboard knows who's an owner is under
**The API**.

#### Bulk change

A card at the bottom of the page. Pick a **subject** (one team, or one person by
login) and an **action** (set read, triage, moderate, write, maintain or admin, or remove
access). Every non-archived repo is listed with what would happen to it, and the
list narrows by repo name, visibility, the subject's current level and, after
**Filter by custom property** loads them from `/api/releases/repos`, custom
properties. A team's own grant is what's changed, as everywhere else; for a person
it's their direct grant.

- **Raises** are ticked to start with.
- **Lowers**, and grants whose level isn't known yet, are flagged and left unticked.
- Repos the change wouldn't move are hidden.
- Someone outside the org getting a new grant is flagged as an **invite**.

**Save** puts every ticked repo in the tray as its own change. *Bulk change for
this team/person* in a panel opens the card with that subject picked. How a row's
result is worked out is in Calculations.md under **Bulk change**.

#### Review and apply

**Review & apply** in the tray (or in a panel's footer) lists every saved change grouped
by subject, worded the way it'll appear in Recent changes, and marks:

- **invite**: GitHub will send an invite, and nothing changes until it's accepted;
- **check**: admin level, removals, visibility, archive, deleting a team, owners;
- **deletes child teams**: GitHub deletes a team's child teams with it;
- **owner only** or **gone**: you can't make it, or the team or repo isn't in the
  snapshot any more. These have to be removed before Apply is allowed.

**Apply** sends the list to `POST /api/permissions/apply`. The tray then turns into
a progress bar: done, invited, skipped and failed so far, the change in flight,
and **Cancel**. **Details** opens the per-change results, which update live and
stay viewable, with **Results**, until the next batch starts. Closing the tab
doesn't stop a batch, and reopening the page picks its progress back up.

A batch confirmed while another is running waits behind it, and the tray says so.

### Applying

**`PermissionJobs`**, a Durable Object in the **app** Worker (one instance, named
`permission-jobs`), so Org-Manager's key stays in the one Worker that already holds
it. The apply route checks the batch and hands it over; the object works through
it in order, **one change per alarm**, so no invocation runs long.

The apply route (`normaliseBatch` in `worker/src/permission-jobs.js`):

- rebuilds every change from the snapshot by id, so a team or repo is always the
  one its id names, whatever slug or name the page sent;
- refuses the whole batch, saying which changes and why, if any names something
  not in the snapshot, has a value that isn't valid for its kind, would put a team
  under one of its own children, reuses an existing team name, or is owner-only and
  the sender isn't an owner;
- drops no-ops, keeps the last of any change staged twice, and caps a batch at 1,000;
- stamps the batch with the sender's GitHub login.

For each change, the object:

1. **Re-reads that one thing from GitHub.** If GitHub already shows the new value
   it's skipped as already done; if it no longer shows what the admin saw when they
   staged it, it's skipped and says what GitHub shows instead. Nothing is forced
   over a change someone made in the meantime, which matters because a large batch
   can take a while. A team's grant is re-read from `GET /repos/{owner}/{repo}/teams`,
   the only list of direct grants.
2. **Tells the `Permissions` object to expect it** (below).
3. **Makes it** with an Org-Manager installation token:

   | Change | Call |
   |---|---|
   | Team member, role | `PUT`/`DELETE /orgs/{org}/teams/{slug}/memberships/{user}` |
   | Team grant | `PUT`/`DELETE /orgs/{org}/teams/{slug}/repos/{owner}/{repo}` |
   | Direct grant | `PUT`/`DELETE /repos/{owner}/{repo}/collaborators/{user}` |
   | Visibility, archived | `PATCH /repos/{owner}/{repo}` |
   | New team | `POST /orgs/{org}/teams`, closed |
   | Rename, parent | `PATCH /orgs/{org}/teams/{slug}` |
   | Delete team | `DELETE /orgs/{org}/teams/{slug}` |
   | Owner | `PUT /orgs/{org}/memberships/{user}` |

   A team renamed earlier in the batch is addressed by its new slug from then on.
4. **Hands the result to the `Permissions` object**, which patches the snapshot so
   the page shows it straight away.

**Pacing.** GitHub's secondary limits are about 80 writes a minute and 500 an hour,
and it asks for a second between writes. The object keeps writes a second apart,
under 70 a minute and 480 an hour, counted across batches. A full-org bulk change of
~350 repos finishes in under ten minutes. A rate-limited answer leaves the change
waiting as long as GitHub says (`retry-after`, the primary limit's reset, or a
minute for a secondary limit with neither), shown in the tray, and it's tried again
up to five times. An expired token is minted again once.

**Cancel** stops after the change in flight. Nothing already applied is rolled
back, and the results say exactly what was and wasn't done. A queued batch can be
cancelled before it starts.

**Progress** goes out over a hibernating WebSocket (`/api/permissions/jobs`), like
the GitHub Logs socket: the whole state when it connects and on every state change,
and each change's result as it lands. The page reloads the snapshot a moment after
anything is applied.

**Local dev.** With `DEV_ROLE` on localhost, a batch runs as a **dry run**: every
change is marked done and nothing is sent to GitHub.

The object's log line is `{"at":"permission-jobs",…}` with the job, who sent it and
its counts when it finishes.

### Who made it

Changes made from the page show on GitHub as made by Org-Manager. So that Recent
changes and GitHub Logs name the admin instead:

- Before each change, the job tells the `Permissions` object which webhook it will
  cause (`expectKeys` in `web/js/permission-changes.js`), with the admin's login,
  for 30 minutes.
- When that webhook arrives from a bot, the snapshot is patched as usual, its
  GitHub Logs line reads ***login* via dashboard**, and it isn't logged in Recent
  changes, because:
- once the change is made, the object logs its own line in Recent changes with the
  admin's login and *via dashboard*.
- Owner changes and team role changes send no webhook at all, so for those the
  object also posts its line to GitHub Logs → Org & people.

The same change made by a person on GitHub is credited to them as before.

### Where the data comes from

**A snapshot, every 10 minutes.** `checkPermissions` in
`worker/src/permissions.js` runs in the cron after the recompute,
so its read never delays the cards. With NH-Dashbot it reads
(`worker/src/permissions-read.js`):

| What | How |
|---|---|
| Members and owners, with each one's user id | GraphQL `membersWithRole` |
| Pending org invites | REST `GET /orgs/{org}/invitations` |
| Base permission | REST `GET /orgs/{org}`, `default_repository_permission` |
| Teams: slug, name, privacy, parent, members with role, repos with level | GraphQL `teams`, with follow-up pages for a team past 100 members or repos |
| Repos: visibility, archived, direct collaborators with level | GraphQL `repositories` with `collaborators(affiliation: DIRECT)` |
| Org roles: each role's repo level, and the teams and people holding it | REST `GET /orgs/{org}/organization-roles`, then each role's `/teams` and `/users` |

That's about 18 calls, plus two per org role that anyone holds, and half a
minute, nearly all of it waiting on GitHub, and a handful of GraphQL points from
the hourly allowance. Three things about what GitHub sends back:

- **A team's repos already include what it inherits from its parent.** So does
  `GET /orgs/{org}/teams/{slug}/repos`. Only `GET /repos/{owner}/{repo}/teams`
  lists direct team grants, and that's one call per repo. The snapshot keeps
  GitHub's list and works out which grants are the team's own.
- **A collaborator edge's `permission` is their overall level**, not their
  direct grant. The direct grant is the `roleName` of the edge's Repository
  `permissionSources`. Their `permission` field is no use either: it only knows
  read, write and admin, so maintain comes back as write.
- **An org role isn't a repo grant.** The admin team's admin on every repo comes
  from the *All-repository admin* organization role, which no team or collaborator
  list mentions. The roles are read on their own: listing them needs NH-Dashbot to
  have organization **Custom organization roles: Read**; their teams and users only
  need Members. Without the first, the snapshot is stored without roles and the Org
  level card says access from roles isn't being counted. A role nobody holds is
  left out, and so are roles with no repo level (CI/CD Admin, say) everywhere but
  the panels that list a team's or person's roles.

**Pending repo invites** are one REST call per repo, too many for one tick. Each
tick reads the few repos checked longest ago (the repo count over 144, rounded
up), so every repo comes round about once a day. A repo that fails is skipped
and tried again next tick. The Problems & pending box says how many have been
read so far.

**Stored** in the `Permissions` Durable Object, one instance named
`permissions`, one row per org, team and repo in its own SQLite. A tick only
rewrites the rows that moved. Not D1, for the same reasons as the event log:
nothing here may stamp a table or spend the rows-read budget.

- **The first read is a silent baseline.**
- **A read that fails partway is never stored**, and the object refuses one
  with no members or no repos, so a GitHub hiccup can't make everything look
  removed.
- **Excluded repos (`NH_INGEST_EXCLUDE`) are included.** Access is an org
  security question, and a hidden repo is exactly where an unexpected admin
  matters. They're still left out of GitHub Logs.

**Webhooks in between.** `member`, `membership`, `team`, `team_add`,
`organization` and `repository` deliveries patch the snapshot as they arrive
(`applyDelivery`), handed to the object through `ctx.waitUntil` like the event
log, so a slow object never fails a delivery.

- A patch stamps the rows it touched. A 10-minute read that started before the
  stamp leaves those rows alone, so a delivery landing mid-read isn't undone.
- Where a payload doesn't say a level or a role (a team membership, `team_add`
  without permissions), it's stored as **unknown** and shown as `?` until the
  next read fills it in.

Org role assignments have no webhook, so a team or person gaining or losing a role
is only noticed by the 10-minute diff.

**Recent changes** keeps the newest 200 lines in the same object. Permission
deliveries add their GitHub Logs line there too, and so does every change made
from the page. Each read is also diffed
against the last, and anything no webhook reported (owner promotions, the base
permission, team maintainer roles, a missed delivery) is logged with *10-min
check* as the actor. Those lines also go to GitHub Logs → Org & people, except
for excluded repos. Unknown becoming known is never a change, which is how a
change a webhook already logged isn't logged again. What the diff counts is in
Calculations.md.

The cron's log line is `{"cron":"permissions",…}` with the counts, how many
lines it logged, and any repo invite reads that failed.

### The API

All of it refuses anyone not on the admin team (403).

| Route | What |
|---|---|
| `GET /api/permissions` | The snapshot, the repo invites, Recent changes and a `viewer` block: email, the admin team's slug, `canApply` (Org-Manager's key is set), and the owner check below. 503 if the binding is missing |
| `POST /api/permissions/apply` | `{ changes }`. 400 with `problems` (each with its index and reason) if anything can't be applied, 409 before the first snapshot, 503 without Org-Manager's key. Otherwise the job id and how many batches are ahead of it |
| `POST /api/permissions/cancel` | `{ job }`, or the running batch if none is named |
| `GET /api/permissions/jobs` | The job state, or the progress socket with `Upgrade: websocket` |

The POSTs and the socket need the page's own origin, like the other admin writes.

**Who's an org owner.** The Access identity carries GitHub orgs and teams, but
owners aren't a team, so it can't say. `ORG_OWNER_EMAILS`, a secret on the app
Worker, lists the owners' Access emails, comma-separated, case doesn't matter.
Someone listed gets `viewer.owner` and `viewer.ownerEdits`, and their owner-only
changes are accepted. Without the secret nobody can make owner-only changes, and
the Org level card says so. When the list's length doesn't match the snapshot's
owner count, the card says that too, since it means the list is out of date: it
has to be updated by hand when owners change.

### Deploying

The `Permissions` class lives in the webhook Worker and is created by the `v2`
migration in `wrangler.toml`. The app Worker binds it by `script_name`, so the
webhook Worker has to deploy first, which `worker.yml` already does. The reads use
NH-Dashbot's existing `GH_APP_PRIVATE_KEY`. The first snapshot lands on the first
tick after the deploy.

`PermissionJobs` lives in the app Worker and is created by the `v1` migration in
`wrangler.app.toml`. Editing also needs:

- **Org-Manager's permissions**, approved by an org owner:

  | Permission | For |
  |---|---|
  | Organization → Members: write | Team membership and roles, creating, renaming, moving and deleting teams, org invites, owners |
  | Repository → Administration: write | Team and direct grants on repos, visibility, archive |

  Organization → Administration isn't needed: it's only for the base permission,
  which the page doesn't change.
- **`ORG_MANAGER_PRIVATE_KEY`** on the app Worker, which Releases already uses.
- **`ORG_OWNER_EMAILS`** on the app Worker for owner-only changes
  (`wrangler secret put ORG_OWNER_EMAILS -c wrangler.app.toml`).

### Testing

`npm run test:permissions` covers the reader against a fake GitHub, the object
against a SQLite shim, the diff, every webhook patch, the mid-read race, the
repo invite rotation, the effective-access calculation, bulk change rows, and
patching and crediting changes made from the page. `npm run test:permission-jobs`
covers the shared change helpers, `normaliseBatch`, every kind of change read and
made against a fake GitHub, and the job object: skipping, rate limits, token
refresh, renames mid-batch, cancel, the queue, dry runs and pacing. `npm run
test:app` covers the routes' refusals and the owner check. Both permission suites
run before every deploy.

## Team Management

Under Admin Resources, after Permissions. Running the org's teams: what changed
lately, who on Developers has gone quiet, who on Developers on Hiatus is back,
every team in its hierarchy, open review requests by team, and which teams share
members. Admin-only, like Permissions.

It's drawn inside the Permissions page's shell (`permissionsBody("teams")`), so
it has the same search, the same team, person and repo panels, and the same tray.
A change staged on one page is in the tray on the other, and everything goes to
GitHub through the same review and `POST /api/permissions/apply`. There's no
second write path and Org-Manager needs nothing new.

The plan it was built from is the "Team Management Plan" project doc.

### The page

From the top:

- **Recent team changes.** Newest first, with a team filter and a kind filter
  (added, removed, role changed, invited, team changes). Lines come from
  webhooks, the 10-minute check and the dashboard, credited the same way as on
  Permissions.
- **Inactive developers.** Everyone on Developers or a team under it with
  nothing recorded in the last 365 days, oldest first. Each row says when they
  were last active and what they did (linked), when they joined Developers, and
  which teams they'd leave. Everyone listed starts ticked. **Move N to
  Developers on Hiatus** stages adding each ticked person to Hiatus and taking
  them off Developers and every team under it. The adds are staged before the
  removals, so a batch cancelled halfway leaves people on both teams, never on
  neither.
- **Developers on Hiatus.** Everyone on Hiatus, most recently active first.
  Anyone active in the last 30 days is marked **back** and starts ticked. **Move
  N to Developers** stages adding them to Developers and taking them off Hiatus.
  Sub-teams they left aren't restored.
- **Teams.** Every team in its hierarchy, child teams under their parent, with
  members, repos (inherited included), review requests, and the newest member
  with when they were added. **New team** is the same as on Permissions.
- **Review requests.** Open pull requests where a team itself was asked to
  review, oldest update first, for every team or one picked from the list.
  Requests to a member by name don't count, here, in the Teams table or in the
  team panel.
- **Cross reference.** Tick two or more teams to see a grid of the members each
  pair shares, and a list of the people in all of them, in any of them, or only
  in the first one ticked.

Both mover panels have an **Exclude** button per row, with an optional note, and
an **Excluded** list underneath where anyone can be excluded ahead of time or
included again. The lists are shared: one list per panel, stored in D1, and every
admin sees the same one. A change reaches other open pages within a minute,
through `/api/version`. Excluded people drop out of their panel and its moves.

Someone already staged shows **staged** instead of a tick box.

The team panel (on both pages) gained two member columns, **Since** and **Last
active**, and two sections: **Review requests**, the open pull requests where the
team itself was asked to review, and **History**. It also edits
the team's description, visibility (visible or secret) and notifications. Secret
teams can't be nested, so a batch that would nest one, or make a nested team
secret, is refused. GitHub has no API for a team's code review settings, so the
panel links to them on GitHub instead.

### Member since

GitHub doesn't record when someone joined a team, and the audit log API is
Enterprise only. So "since" is the newest time the dashboard saw them added,
from `team_history` (below). Anyone already on a team before that history starts
reads as *before* its start date.

### Last active

The newest of:

- what the store records: a pull request opened, a review submitted, an issue
  filed, a first reply on an issue, an issue closed, or a commit pushed to a
  default branch (`worker/src/team-activity.js`, defined in Calculations.md), and
- the newest webhook delivery the person triggered, kept by the GitHub Logs
  object in its `last_seen` table. That catches comments, discussions, wiki edits,
  pushes to other branches and anything else the store doesn't keep. It only
  knows about deliveries from the day it shipped.

Neither costs a GitHub call. The store side is one query for every org and team
member, an index step per person per kind, and it reads D1 directly rather than
through `scopedDb`, so work in an excluded repo still counts. Those repos' names
are left out of the answer.

Without migration 014, replies, closes and commits are left out and the page
says so.

### Where the data comes from

| What | Where |
|---|---|
| Teams, members, repos, settings | The permissions snapshot, which now also reads each team's description and notification setting |
| Team history, member since | `team_history` in the `Permissions` object: every team line it logs, 5,000 kept, seeded from the 200-line changelog on first start. Leaving the org counts as being removed from each team |
| Last active | D1, as above |
| Last seen | `last_seen` in the `EventLog` object, upserted on every delivery whose sender is a person |
| Review requests | `pull_requests.review_requests` (people) and `team_review_requests` (team ids) on open pull requests, through `scopedDb` |
| Exclusions | `team_exclusions` in D1 `meta`, changed by compare-and-swap like the Dream Panel filters, stamped in `team_exclusions_at` |

`team_review_requests` holds team ids, so a renamed team still matches. The
webhook writes it in its own statement after the upsert, matched on
`updated_at`, so a database without migration 013 still takes the rest of the
pull request. It's only ever filled from webhooks: a request made before
the column existed isn't there, and the reconcile doesn't touch it.

### Settings

In `wrangler.app.toml`:

| Var | Default | What |
|---|---|---|
| `DEVELOPERS_TEAM` | `developers` | The team whose inactive members are listed, with every team under it |
| `HIATUS_TEAM` | `developers-on-hiatus` | Where they move to |
| `INACTIVE_DAYS` | `365` | Nothing recorded for this long counts as inactive |
| `RETURN_DAYS` | `30` | Anything in this long counts as back |

A slug that matches no team makes its panel say so.

### The API

| Route | |
|---|---|
| `GET /api/teams` | Config, team history and member-since dates, last active and last seen for every org and team member, review requests, exclusions. A part that fails is named in `problems` and the rest still answers |
| `POST /api/teams/exclusions` | `{ panel, login, on, note }`. Credited to the admin's GitHub login |

Both are admin only, and the POST is same-origin only.

### Deploying

Run both migrations before deploying:

```bash
cd worker && npx wrangler d1 execute nh-dashboard --remote --file migrations/013-team-review-requests.sql
cd worker && npx wrangler d1 execute nh-dashboard --remote --file migrations/014-activity-indexes.sql
```

The webhook Worker has to deploy too, since the `Permissions` and `EventLog`
objects live there. `worker.yml` already deploys both.

### Testing

`npm run test:team-activity` covers last active against a real schema, with and
without migration 014. `npm run test:team-management` covers the exclusions,
review requests with and without migration 013, and the combined answer with a
part failing. `test:permissions` covers the history and the team settings,
`test:permission-jobs` the new change kinds, `test:event-log` last seen,
`test:handlers` the team review requests, and `test:app` the routes.

## GitHub Webhook

Under Admin Resources, after Custom Properties. Decides which GitHub events reach the
two Discord channels. The org-level webhook posts to a relay Worker instead of
straight to Discord; the relay keeps whatever the rules say to keep out of the
public channel and passes the rest to Discord's `/github` endpoint byte for
byte, so the messages look exactly as they did when GitHub posted to Discord
directly. What it keeps out goes to the admin channel instead (the **admin
mirror**). A second org webhook, for admin events Discord can't draw, posts to
the same relay and comes out in the admin channel as cards. Admin-only, like
the rest of Admin Resources.

The page has a **Public channel / Admin channel** switch at the top. Each has
its own rules, event list and log; unsaved changes on the one you're not
looking at are kept, and marked with a dot on its button.

The plans, with what was decided and why, are the "GitHub Webhook Plan" and
"Admin Channel Plan" project docs.

### The rules

Anything a rule doesn't mention is sent. A new repo, or a new action on an
event the webhook already sends, reaches Discord until someone turns it off.

| Rule | Drops |
|---|---|
| Repos | Everything from a repo that's unticked. Stored as the list of unticked names, so a repo created later starts ticked |
| Events | An event that's unticked, or one of its actions that's switched off. A merged PR counts as action `merged`, not `closed`, so merges and unmerged closes can be split |
| A repo's own events | A repo can have its own event list. It **replaces** the default list for that repo; the default doesn't apply to it at all |
| Excluded senders | Deliveries sent by these logins, any case |
| Drop bots | Senders with `type: Bot` or a login matching `BOT_PATTERN` |
| Pushes | `push` to anything but the default branch, when set to default branch only. Tag pushes always pass this rule |

They're checked in that order and the first one that matches is the reason
recorded. On the admin webhook the push rule doesn't apply (see below). Repo names are matched exactly and ignore case. Events with no
repository (org-level ones) only go through the default events, senders and
bots. The logic is `decider` in `worker/src/relay-rules.js`.

### The admin mirror

On the public webhook, a delivery the rules drop goes to the admin channel
(`DISCORD_ADMIN_WEBHOOK_URL` + `/github`) instead, unchanged. **Admin mirror…**
on the Relay card opens a modal with a switch for the whole mirror and a box
per kind of drop: unticked repos, events off, actions off, excluded senders,
bots, other branches. An unticked kind still goes nowhere. It's stored in the
rules as `mirror: { on, skip }` and saved with them; rules saved before it
existed mirror everything.

Each unticked repo in the Repos card also gets **To admin** or **Drop**. Drop
keeps that one repo out of both channels (reason `repo dropped`, no pings),
while the rest stay mirrored. It's stored as `dropRepos`, only ever holds
unticked repos, and defaults to empty, so everything goes to admin until a repo
is set to drop. With the mirror off for unticked repos the choice is greyed
out, since they're all dropped anyway.

So a public delivery ends up in one of three places, recorded on the log entry
as `to`: `public`, `admin` or `null`. The log shows mirrored ones as
`admin · <reason>`, with a **To admin** filter.

### Pings

Each webhook's rules can mention Discord users when an event is sent to its
own channel. Stored as `pings` in the rules, keyed by `event` (any action) or
`event:action`, each holding up to 25 Discord user IDs; both keys add up, so
`repository` and `repository:created` can ping different people. On the admin
webhook `push` means a force push to the default branch. A delivery the rules
drop, or mirror to the admin channel, pings no one.

Admin cards carry the mentions in the card's own message. Discord's `/github`
endpoint can't mention anyone, so a public delivery is followed by a short
message to the plain webhook URL with the mentions and the summary line. Both
set `allowed_mentions` to exactly those users. A failed ping is recorded on
the log entry (`ping: { ids, discord }`, shown as an `@n` pill) but never fails
the delivery, so GitHub doesn't redeliver it.

The IDs are typed in by hand for now (the **Pings** card). They're meant to be
picked from a GitHub login to Discord member list later; since the rules store
plain IDs, only the card has to change.

### The admin webhook

A second org webhook posts to `https://nh-discord-relay.gtnh.workers.dev/admin`,
signed with `GITHUB_ADMIN_WEBHOOK_SECRET` (or `GITHUB_WEBHOOK_SECRET` when that
isn't set). Discord's `/github` endpoint ignores most of these events, so the
relay draws each one itself (`worker/src/admin-cards.js`) as an embed and posts
it to the admin channel's plain webhook URL. Every card links to what changed,
names who did it, and pings no one unless a ping rule says to (see **Pings**).

| Event | Card links to |
|---|---|
| `push` | The compare view. Only force pushes to the default branch (`forcedToDefault`); every other push is answered and ignored before the rules, and isn't logged |
| `branch_protection_rule`, `branch_protection_configuration` | The rule, or the repo's branch settings |
| `repository_ruleset` | The ruleset (repo or org level), or the rules settings when deleted |
| `repository` | The repo; the org's repo list when deleted. Renames, transfers and visibility say from and to |
| `custom_property_values` | The repo on the dashboard's Custom Properties page (`DASHBOARD_URL`), listing old → new |
| `label` | The repo's labels filtered to that label |
| `org_block` | The user, plus the org's blocked users page |
| `member` | The repo's access settings, with the permission or its change |
| `organization` | Pending invitations, the person in org People, or their profile. An invite by email never shows the address |
| `team`, `membership` | The team, its members, or the repo's access settings for repo access and permission changes |
| `secret_scanning_alert` | The alert. A push-protection bypass is called out |
| `exemption_request_*`, `bypass_request_*` | The request |
| `personal_access_token_request` | The org's PAT requests page |

Anything else gets a generic card (event, action, repo or org) rather than
vanishing, and so does a payload a card's formatter chokes on. The admin
webhook has its own rules, same shape as the public ones; a drop there goes
nowhere.

GitHub may only offer `personal_access_token_request` to GitHub Apps; if the org
webhook doesn't list it, it isn't coming. Don't subscribe both webhooks to the
same event, or it posts twice.

### Dashboard alerts

Under **Admin channel → Events → Dashboard alerts**, configure per-event
filters, repo overrides and pings as for the native events. These alerts use
the signed NH-Dashbot feed and read-only GitHub checks. They never use the
public channel. One PR can match several enabled rules. The relay combines
their mentions in a single message. Disable all matching rules to silence it.

- The App needs `pull_request`, `push`, `workflow_run` and `issues` deliveries
  for all monitored repos, including private ones. Keep the existing admin
  org hook's `push` subscription for default branch force pushes. App
  subscriptions to `branch_protection_rule`, `branch_protection_configuration`
  and `repository_ruleset` accelerate protection checks for affected repos.
- Direct commits to a repo's default branch alert, whatever it's called. The
  monitor gives the merge event 20 seconds to arrive, then checks the pushed
  commit against merged PRs for the branch, so a merge is never reported as
  one. Pushes by GitHub Apps and Actions bots are left out. Automation that
  pushes with a user's token looks like that user, so it does alert; the
  sender list can silence it. Force pushes to the default branch come from
  the admin org hook, and other protected branches have their own switch.
- Review alerts match the configured admin team slug or a review team form
  opened in Dev-Requests. Native requests to join a team are outside this feed.
- A completed push workflow that fails on a protected branch triggers a
  failure alert. The next successful run or rerun on that branch for that
  workflow triggers a recovery. PR, scheduled and manual runs are excluded.
- The monitor processes up to 40 queued signals per minute. Every ten minutes
  it checks organization policies, app installations and granted permissions,
  invitations, organization webhooks, the App's own hook, and Actions secret
  and variable metadata. An invitation whose disappearance cannot be explained
  is marked ended. An uninstalled App registration is invisible to this scan.
- Four repos per minute rotate through branch protection, webhook, secret,
  variable and environment checks. At 346 repos a pass takes about 87 minutes
  before delays. The monitor reserves 500 API requests for other operations.
  Only GitHub's `core` limit counts toward that reserve. Reading webhooks draws
  on a separate `webhook_deliveries` limit of 500, which would always look low.
  Existing settings and permission scans also feed the relay every ten minutes.
  The first successful observation per resource is a silent baseline. A failed
  read preserves the previous snapshot. Changes reversed between scans can
  escape detection and snapshots usually lack the actor. The monitor discards
  variable values, fingerprints hook destinations and never requests secret values.
- Confirm App read access for repository contents, PRs, issues, Actions,
  administration or rulesets, webhooks, environments, secrets and variables,
  and organization administration, members, webhooks, Actions policy settings,
  secrets and variables. Endpoint availability also depends on the plan and
  GitHub's token restrictions. The monitor reports missing subscriptions,
  inaccessible checks and lost repositories. A failed check's card gives GitHub's
  HTTP status, or the error itself if GitHub didn't refuse. Repeated errors are
  suppressed for a day. After the first check, the relay flags 15 minutes
  without a completed tick. Check **Relay** for the last check time.
- Deploy the relay first, then the webhook Worker and app Worker. The webhook
  Worker owns the SQLite-backed `AdminMonitor` object and a minute cron.
  It uses the existing NH-Dashbot credentials. Discord URLs stay in the relay.
  Verify a heartbeat and inspect monitoring failures before relying on coverage.

#### Merge alerts

A merge alerts in these cases, each with its own switch under **Events**:

| Event | When |
|---|---|
| `bypass_merge` | A required check had failed or not finished |
| `self_bypass` | The same, and the author merged it |
| `self_merge` | Every required check passed, but the author merged it without a valid approval |
| `review_bypass` | Every required check passed, but someone else merged it past a required review |
| `private_merge` | Any merge in a private repo |

An approved PR with its required checks passing is a normal merge, whoever
merged it. Untick `self_merge` to stop hearing about unapproved self-merges.
Bypassing only something else, such as the merge queue or the merge method,
doesn't alert, but is listed on a card sent for another reason.

- What was bypassed comes from GitHub's rule suite for the merge commit, which
  records each check as it stood at the merge. GitHub sometimes files it under
  the PR's temporary merge commit, so one from the same person within a minute
  also matches if that commit has the PR's head as a parent. Required checks from classic
  branch protection aren't in rule suites, so those are compared with the PR's
  head commit. Checks that rerun or finish after the merge don't change the
  result. `success`, `neutral` and `skipped` count as passing.
- The card lists the bypassed checks and every other check that had failed or
  was still going, required or not.
- For the label test (any check named `label-test`), the card quotes the reason
  from that run's log, under `Label Test failed:` in Label-Sync's
  `check-pr-label-policy.mjs`. If that wording changes, the card says the log
  gives no condition. A label test that hadn't finished at the merge has no
  reason yet, so the monitor waits up to about two minutes for one.
- An approval counts if it is the reviewer's latest verdict at the merge, isn't
  the author's own, and the reviewer has write access. A required review GitHub
  says was bypassed, such as a missing code owner, isn't a valid approval.
- Private repos can't have rulesets or branch protection on GitHub's free plan,
  so there is nothing to bypass in them.
- Rule suites need the App's repository **Administration: Read-only**, and label
  test logs need **Actions: Read-only**. If GitHub refuses the rule suites, a
  "Merge bypass checks" monitoring failure is sent, at most daily per repo.

### Which events are listed

The admin page always lists Dashboard alerts separately. For native events,
the page reads subscriptions in this order:

1. **From GitHub.** The app Worker reads the hook with NH-Dashbot
   (`GET /orgs/{org}/hooks/{id}`, the id coming from the `X-GitHub-Hook-ID` of
   any delivery, or by finding the hook whose URL contains `nh-discord-relay`).
   This needs NH-Dashbot to have **Organization permissions → Webhooks:
   Read-only**; without it the page says so. It's re-read on a page load at
   most every 10 minutes (`HOOK_TTL_MS`), or straight away with **Re-read**.
2. **From the ping.** GitHub's `ping` carries the hook's event list, and the
   relay keeps it. A re-read that fails keeps whatever was last known.
3. **Neither.** Every event in `web/js/webhook-catalog.js` (`ADMIN_EVENTS` for
   the admin webhook) plus anything seen in the log is listed, and the same
   when the hook sends everything (`*`).

The admin webhook is the one whose URL ends in `/admin`; the public one is any
other pointing at `nh-discord-relay`.

A rule for an event the webhook has since stopped sending stays, marked "not
subscribed", so it can be cleared. Actions come from the catalog plus whatever
has been seen.

### The page

- **Relay**: when the last delivery came in, the last 24 hours received, sent,
  mirrored to admin (public only), dropped and failed at Discord, where the
  event list came from, and on the public side the admin mirror's state.
- **Repos**: every non-archived repo in the org (from `/api/releases/repos`),
  plus any seen in the log or named in the rules that aren't in that list any
  more, marked "gone". A tick box each, a filter box, All / Sending / Unticked /
  Own events, and Tick shown / Untick shown for whatever the filter leaves.
- **Events**: the default list. A repo's **Events** button switches this card
  to that repo; the first change there gives it its own list, starting as a copy
  of the default. **Use the default events** removes it again.
- **Senders & branches**: the sender list, Drop bots and the push branch rule,
  for every repo.
- **Pings**: one row per ping rule, with the event, the action (or any) and
  the IDs. Bad IDs and rules that can never fire (event unticked, action off)
  are flagged. Discord's Developer Mode gives **Copy User ID**.
- **Recent deliveries**: the last 500 deliveries with what happened to each:
  sent, dropped and why, or the status Discord answered with. Hovering a row
  gives **Untick repo**, **Drop action** (default list) and **…for this repo**
  (that repo's own list).

Nothing applies until **Save**. While there are unsaved changes the deliveries
list shows what they would do to each delivery (`sent → would drop · bot`), and
**Would change** filters it down to just those. The preview is computed by the
app Worker against the log with the same `decider` the relay runs.

A save carries the `updatedAt` it started from. If someone else saved in
between it's refused with a 409, their rules are loaded, and the change has to
be made again rather than silently overwriting theirs.

### Where it lives

A third Worker, `nh-discord-relay` (`worker/wrangler.relay.toml`,
`src/relay.js`), with a Durable Object, `DiscordRelay`, holding the rules, the
hook's event list and the log for each webhook (`public`, `admin`). There is
one instance, named `discord-relay`. What it held before the admin webhook
existed became the public webhook's the first time it started.
The app Worker binds it by `script_name` as `DISCORD_RELAY`, like `EVENT_LOG`.

Per delivery the relay:

1. Verifies `X-Hub-Signature-256` with the same `verifySignature` as the
   webhook Worker (`src/signature.js`).
2. Asks the object to decide. It applies the rules, records the delivery and
   the reason, and answers. Rules are read from the object on every delivery,
   so a save applies from the next one.
3. To the public channel or a mirror, POSTs GitHub's raw body with
   `X-GitHub-Event`, `X-GitHub-Delivery` and GitHub's `User-Agent` to
   `DISCORD_WEBHOOK_URL` or `DISCORD_ADMIN_WEBHOOK_URL` + `/github`. For the
   admin webhook, POSTs the card to `DISCORD_ADMIN_WEBHOOK_URL`. A rate limit
   of 4 seconds or less is waited out and retried once.
4. Records Discord's status on the entry through `waitUntil`.

**It fails to the admin channel.** If the object can't be reached, a delivery
goes to the admin channel and is logged by Workers Logs only, never to the
public channel, since it's the rules that keep things out of that one. With no
admin URL set it's dropped. An admin-webhook delivery is sent to the admin
channel either way.

**Delivery retries.** The relay acknowledges queued admin cards as soon as
they are stored. It paces sends, retries 429s, server errors and network
failures with backoff, and records the final outcome in Recent deliveries.
Failed public deliveries and pings also enter the retry queue. A ping retry
does not resend a successful message. Oversized failed payloads require manual
redelivery. Exhausted retries produce one admin alert. If the admin destination
itself is down, check the delivery log and Worker logs.

It's separate from the `nh-dashboard` webhook Worker on purpose: a dashboard
deploy or a D1 problem can't stop the Discord feed. It doesn't use D1 at all, so
it can't stamp a table or cost anything against the rows-read budget. The
object keeps the newest 500 deliveries per webhook (`KEEP_DELIVERIES`) and
trims on every insert.

### The API

All of these refuse anyone not on the admin team, and the POSTs need the
dashboard's own `Origin`. Each takes the webhook as `hook` (`public`, the
default, or `admin`): in the query on the GET and `/hook`, in the body on the
others.

| Route | Does |
|---|---|
| `GET /api/webhook` | Rules, who saved them and when, the hook's event list, and the log, newest first. Re-reads the hook from GitHub when the last read is over 10 minutes old |
| `POST /api/webhook/hook` | Re-reads the hook from GitHub now, and returns the same as the GET |
| `POST /api/webhook/preview` | `{ rules }` → what each logged delivery would get under them. Saves nothing |
| `POST /api/webhook/rules` | `{ rules, base }` → saves, signed with the admin's login. 409 if `base` is stale |

Rules are normalised on the way in (`normalizeRules`): unknown fields, bad
repo, event or action names and empty entries are dropped, so the stored shape
is always the one `decider` expects.

### Setting it up

1. Deploy the relay before the app, since the app's binding points at its
   class: `npx wrangler deploy -c wrangler.relay.toml` from `worker/`.
   `worker.yml` deploys in that order.
2. Set its two secrets with `wrangler secret put NAME -c wrangler.relay.toml`:
   `GITHUB_WEBHOOK_SECRET` (a new value, also pasted into the org webhook) and
   `DISCORD_WEBHOOK_URL` (the Discord URL the org webhook uses today, with or
   without `/github`; a `?thread_id=` is kept).
3. Deploy the app Worker.
4. Give NH-Dashbot **Organization permissions → Webhooks: Read-only** in the
   App's settings (an org owner approves it), so the page can read the hook's
   event list.
5. In the org's Settings → Webhooks, edit the Discord webhook: payload URL
   `https://nh-discord-relay.gtnh.workers.dev/`, content type
   `application/json`, the same secret. Leave its events as they are.
6. Deliveries start appearing on the page. With no rules saved, everything is
   sent.

To roll back, put the Discord URL back on the org webhook.

For the admin channel:

1. Make a Discord webhook in the admin channel and set it on the relay as
   `DISCORD_ADMIN_WEBHOOK_URL`. Set `GITHUB_ADMIN_WEBHOOK_SECRET` too if the
   admin webhook gets its own secret.
2. Deploy the relay, then the app Worker.
3. Add an org webhook: payload URL
   `https://nh-discord-relay.gtnh.workers.dev/admin`, `application/json`, the
   secret, and the events in the table above.
4. Take any of those events off the public webhook.

Until step 1, mirrored deliveries are logged with Discord `no url` and go
nowhere.

### Testing

`npm run test:admin-monitor` exercises the monitor, combined alerts, snapshots,
heartbeat and durable retries with simulated deliveries.

`npm run test:relay` covers the rules (repo overrides included), the mirror,
the object (two webhooks side by side, moving the old single set over, logging,
trimming, the hook's event list, the 409), forwarding and the rate-limit retry,
the admin webhook's force-push filter and cards, failing to the admin channel,
reading each hook from GitHub, and the API's refusals and preview, against a
SQLite shim, a fake GitHub and a fake Discord.

## Custom Properties

Under Admin Resources, after Team Management. Every custom property in the org, how
each repo has it set, and changing both. Admin-only: missing from the sidebar for
members and refused by the server for them regardless. Archived repos are left
out entirely, the same as on Releases & Tags.

The plan it was built from is the "Custom Properties Plan" project doc.

### The page

A row of tabs, then the buttons that work from any of them: **New property**,
**Import CSV** and **Refresh**.

- **Overview**: counts, then one row per property with its type, how many repos
  have it set, its values with a count each, its rules (required, default, who
  can edit). Below that, the newest changes from History.
- **Grid**: repos down, properties across. Click a cell to change it: a dropdown
  for single select and true/false, a text box for text and URLs (Enter or
  leaving the box stages it, Esc cancels), and a list of boxes for multi select.
  A staged cell is outlined with an undo button beside it. A name search and the
  same AND/OR property filter as Releases & Tags narrow the rows, and **Export**
  downloads the rows shown as a CSV.
- **Compare**: the property filter again, saved separately, with the repos it
  matches. Below it, a **cross-tab**: pick two select or true/false properties and
  every pair of values gets a count. Clicking a count lists those repos with a
  **Tick these** button.
- **Gaps**: required properties that aren't set, repos with nothing set, each
  property's repos without a value, values that aren't allowed any more,
  properties no repo uses, and allowed values no repo uses. Each list of repos
  has **Tick these**, which ticks them and opens the Grid ready for Bulk edit.
- **History**: the newest 300 changes, filterable by property, repo and where
  the change came from.

Ticks carry between Grid, Compare and Gaps. With repos ticked, **Bulk edit**
sets, clears, adds or removes (multi select only) one property's value on all of
them, and says how many would actually change before staging.

Every property and repo name opens a **panel**, linked from the address as
`?property=` or `?repo=` (and `?view=` for the tab).

- A **property** panel has its definition (description, allowed values with
  their counts, reorderable, default, required, require explicit values, who can
  edit), **Rename or merge values**, **Rename**,
  **Delete**, every repo's value (editable, and narrowable to repos with or
  without one), and its history. A type can't be changed once made.
- A **repo** panel has every property with its value, editable, and the repo's
  history.

### Staging, review and apply

Nothing is written on click. Every change, whether one cell, a bulk edit, a CSV
import or a definition, goes into the tray at the bottom of the page. The tray is
saved per browser, so it survives a reload.

**Review & apply** lists the changes by kind, each removable, with warnings
above them:
- saved property filters in this browser (Releases & Tags, Labels, and this
  page's two) that use a property being renamed or deleted
- repos that use allowed values being removed by an edit, which points at Rename
  value instead
- a property becoming required, and how many repos get the default
- a delete, with how many repos lose their value
- changes staged against values GitHub has since changed
- another admin applying right now

**Apply** posts the batch to `POST /api/properties/apply`. The Worker:

1. Takes a lock in `meta` (`properties_apply`). It's renewed after every write
   and lapses three minutes after the last one, so a Worker that died can't hold
   it. A second apply while it's held gets a 409 naming who holds it.
2. Reads the schema and every repo's values from GitHub again.
3. Skips any change whose starting value or definition no longer matches GitHub,
   as **changed on GitHub**. Two admins can't overwrite each other: the later one
   is told, not applied.
4. Plans the writes with `planBatch` in `web/js/properties-calc.js`, the same
   module the page uses, then makes them as Org-Manager, a second apart:
   1. Creates, and definition edits widened to keep any allowed value still in
      use, so nothing disappears yet.
   2. Value writes. Repos getting exactly the same values share one
      `PATCH /orgs/{org}/properties/values`, 30 repos at a time.
   3. Definition edits again, now with their final allowed values.
   4. Deletes.

   Each write lists the ones it depends on, and is skipped if any of them
   failed. A rename's delete waits for every copy, and a value rename's last
   write waits for every repo it moves, so a failure never deletes a property or
   a value that repos haven't been moved off.
5. Streams a line per write back to the page (`application/x-ndjson`), which
   fills the progress bar in the tray. The batch runs under `waitUntil`, so
   closing the tab doesn't stop it halfway.

`PUT /orgs/{org}/properties/schema/{name}` replaces the whole definition and
resets anything left out, so a definition is always sent whole.

A batch is capped at 150 GitHub writes and 5,000 changes. Under `wrangler dev`
with `DEV_ROLE` it's a dry run: every check, nothing sent, no history written.

The results dialog lists every change as done, failed, skipped, refused or
changed on GitHub. Done and changed-on-GitHub ones leave the tray; failed and
skipped ones stay so they can be tried again.

### Rename and merge

GitHub can't rename a property or a value, so the page does it in steps:

- **Rename a property**: create the new one with the old definition, copy every
  repo's value across, then delete the old one.
- **Rename a value** (one ticked) or **merge values** (several ticked): add the
  target to the allowed values if it isn't there, move every repo off the old
  values (a multi select keeps its other values), then remove the old values. A
  default on an old value follows it.

Saved filters don't follow either; the review says which.

Values can be staged on a property that's being created in the same batch.
Values can't be staged on one that's being renamed or deleted, and a property
gets one definition change per batch (several value renames count as one).

### History

D1 table `property_history`, from migration 011:

```
cd worker && npx wrangler d1 execute nh-dashboard --remote --file migrations/011-property-history.sql
```

Until it's applied, History says it's off and everything else works. The webhook
handlers skip the write instead of failing the delivery.

- **From the dashboard**: every write's rows go in as `pending` before any call to
  GitHub, with the admin's login. Each write's rows become `done` when it
  succeeds and are deleted when it fails. Only `done` rows are shown.
- **From GitHub**: the webhook Worker writes a row for each `custom_property_values`
  change and each `custom_property` created, updated or deleted, with the
  sender's login.
- **Echoes**: Org-Manager's own deliveries for a dashboard write aren't logged
  twice. A delivery from a bot that matches a dashboard row from the last ten
  minutes (same property, and the same repo and value, or a definition row for
  that property) is skipped, and the GitHub Logs line names the admin with
  "via dashboard". A person's change is never treated as an echo.

### Reads and live updates

`GET /api/properties` reads the repos, the schema and every repo's values from
GitHub as NH-Dashbot (the same read as Releases & Tags, which now keeps every
field of a definition), the newest history and whether an apply is running. It's read when the
page opens, after five minutes, on **Refresh**, and after an apply, which also
refreshes the shared repo list Releases & Tags and Labels use.

The page holds the GitHub Logs socket open with
`?only=custom_property,custom_property_values`, and re-reads two seconds after a
property event arrives. The socket hibernates, so an open page costs nothing
while it waits. Excluded repos never reach the log, so a change to one shows up
on the next re-read instead.

A background re-read doesn't redraw over a cell or field being edited; it waits
until focus leaves it. An open definition with unstaged edits keeps them.

### Rulesets aren't checked

Org rulesets can target repos by custom property, so a rename or delete could
quietly change what one covers. GTNH is on GitHub's free plan, which has no org
rulesets, and repo rulesets can't target by property, so nothing in the org can
depend on a property and the page doesn't look. Reading org rulesets would
also need organization Administration write on an app.

If the org ever moves to a plan with org rulesets, the warning would need
adding: either an app with Administration write reading
`GET /orgs/{org}/rulesets`, or each repo's `rulesets?includes_parents=true`
(one call per repo, cached).

### Permissions it needs

- **Org-Manager**: organization **Custom properties: Admin**. Admin covers the
  definitions as well as the values.
- **NH-Dashbot**: organization **Custom properties: Read**, which Releases & Tags
  already uses.

### Testing

`npm run test:properties` (in the deploy gate) covers the planner, an apply
against a stubbed GitHub, conflicts, the lock, dry runs, a failed copy stopping a
rename's delete, the history and its echoes, the CSV import, the views'
calculations and the log socket filter. The route guards are in `app.test.js`.

## Org Search

**Org Search** — `/find`, first under **Queries** in the sidebar — looks up one
issue or one pull request by title, across both stores at once. It is the only read on the
dashboard that is not a rollup.

It is deliberately its own page rather than a tab on Issue Analytics:

- **That page already has a search box.** `state.filter` puts one in the
  toolbar, and it narrows the rows a card has already shipped — forty, at most.
  A second box beside it, looking identical and querying all 55,252 records, is
  a distinction you would only discover by being wrong about it once.
- **It has no freshness tier.** Every other page maps to one panel in
  `PAGE_PANEL` and its cards are ringed by how that panel is rebuilt. Search
  reads the tables directly, so there is no rebuild for it to be fresh or stale
  against, and it is absent from that map on purpose — the card draws no ring
  rather than borrowing a misleading one.
- **PR analytics will want the same thing.** Here that is one more value on the
  type toggle; on a second page it would be a second copy of all of it.

### What it searches, and what it does not

Titles only. Issue bodies and comments are not in the store — nothing ingests
them — so a word that appears in a thread but not its title cannot be found
here, and the empty state says so rather than leaving you to conclude the issue
does not exist. For that, GitHub's own search is the right tool.

A query that is all digits, with or without a leading `#`, is read as a number
instead: `4821` and `#4821` both go straight to that issue or pull request in
whichever repos have one. It is the one search that is an index lookup rather
than a scan, and it is what pasting a number out of Discord means every time.

### Filters

| Filter | Notes |
|---|---|
| Type | Everything, issues, or pull requests |
| State | Open, closed, or merged. **Closed is not the negation of open** — a pull request has three states, and folding merged into "closed" would mean the opposite of what this org uses the word for. Asking for merged issues returns none rather than all of them. |
| Repo, author, label | Pickers, sharing the drilldown's subject-picker popup, listing what the store actually holds with a count beside each — see **The pickers' lists** below. Authors carry an avatar; repos and labels don't, on the same rule the drilldown follows: a login is a person you recognise by face, a repo is a string. "Any repo" at the top of each list is how a filter is unset — the box empties on focus and is restored if you click away, so deleting the text is a cancel rather than a clear. |
| Sort | Recently updated, newest, oldest, most discussed |

**An empty form is answered, not refused.** The page opens on the fifty most
recently updated records across the org, and the endpoint takes the same view.
It used to return nothing on the reasoning that no question had been asked —
but picking a state and nothing else is equally "no question" and always
returned a list, so either both refuse or both answer. Answering is the better
page: it opens on what has just moved rather than on an instruction. The `LIMIT`
is what makes it safe, since no query shape here can return more than fifty rows.

**Repo and author names link into their drilldowns**, the same as everywhere
else — but they keep their own colour rather than going accent blue, because
the title beside them is already the link you came to click and a second blue
name competes with it. The underline on hover is the affordance instead. A
deleted account renders as an unlinked `ghost`, which is GitHub's placeholder
and not somebody's login.

**Label chips carry their repo's colour.** The endpoint sends a
`repo → name → hex` map beside the rows, nested by repo because the same label
name is a different colour in different repos and every row knows which one it
came from — see **Label palettes** below. A name with no colour anywhere draws
the default border, which is what every chip did before the palettes existed, so
a gap degrades to the old look rather than to a wrong colour.

Results are capped at 50 with no page two. Past fifty rows a filter gets you
there faster than paging would, and a total count would cost a second scan of
both tables to produce a number nobody acts on — "1,284 results" and "50+" lead
to the same next move.

Sorting a results column reorders the fifty rows in hand, not the store. The
sort control is what reorders the search itself.

### The pickers' lists

`/api/search/facets` returns every distinct repo, author and label in the store,
each with the number of records carrying it, busiest first. The page fetches it
once and keeps it for the session.

It exists because the obvious cheap thing was wrong. The lists were built out of
panels the page had already loaded, on the reasoning that a picker is a
suggestion and an incomplete one costs a hint rather than an answer. Measured
against the store, "incomplete" turned out to mean:

| List | Old source | What was missing |
|---|---|---|
| Labels | `labelsByRepo` on the issues panel | 21 repos' worth of **issue** labels. Every pull-request label in the org, and every label on a repo with no labelled issues — GT5-Unofficial contributed nothing at all, so a release label on it could not be picked. |
| Repos | the issues panel's repo list | 61 repos, the ones with issues. A repo with pull requests and no tracker was absent. |
| Authors | the contributors panel | People who have opened a pull request. Somebody who has only ever filed issues was absent. |

A picker that cannot offer the thing you came to filter by is not a thin hint,
it is a broken control, so the store answers instead. `DISTINCT` does the
de-duplication, which is also why a label carried by nine repos appears once
rather than nine times.

Counted in SQL that was three scans of about 382k rows, so the lists are built
by the recompute as the `facets` panel, hourly like the other heavy panels,
folded from the rows the recompute already loads (see **Folded panels**), and
the route serves that cached blob. A Find visit costs one row read. A repo,
author or label seen for the first time can take up to an hour to appear in a
picker. If the cache has no `facets` row yet (a fresh database, before the
first tick), the route runs the live query instead. It is still its own route
rather than something `/api/search` returns on every keystroke. A value the list has never
heard of still searches, so typing beats the list when the list is wrong.

The label scan groups by repo, PR or issue, and open or not, rather than by name
alone. The picker's list is summed from those rows, and the same rows become the
Labels page's `labelUsage`. See **Labels**.

### Label palettes

Issues and pull requests store label **names** — the arrays stay JSON on the
row, for the reasons in `worker/schema.sql` — so a chip has no colour of its
own. `repo_labels` is where it gets one: about 4,500 rows over ~300 repos,
keyed on `(repo, name)`.

Keyed that way rather than on the name alone because the same name is a
different colour in different repos, and every row that needs a colour carries
its repo, so there is nothing to guess.

It is deliberately **not** the `labels` table beside it. That one holds the
twenty managed labels read out of the Label-Sync-GTNH config and answers "which
labels does the org manage", which `byLabel` reads as its definitive column
list. Widening it to the 292 names actually in use would change what that panel
means. `labels` does still act as the fallback when a palette has no answer, so
colouring degrades to exactly what it was before the sweep rather than to
nothing.

Two writers, on different clocks:

| Writer | When |
|---|---|
| `npm run backfill:repo-labels` | Seeds the table, and picks up repos added since. One GraphQL query per repo, ~300 against a 5,000/hour budget, ~4,500 rows against a 100,000/day ceiling. Emits SQL for `wrangler d1 execute`, the same two-step as `backfill:labels`. |
| the `label` webhook | Keeps it current. `created`, `edited` and `deleted`, unconditionally — labels are edited a handful of times a year, so there is no volume argument for filtering an action out the way `workflow_run` needs one. |

A rename arrives as `edited` with the old name under `changes.name.from`, and
the handler deletes the old row. The name is half the key, so an upsert alone
would leave the previous name behind as a palette entry no record refers to and
nothing would ever clean up.

The backfill clears only the repos it actually read, so a repo whose query
failed keeps the palette it had rather than losing it to a partial run.

**A palette read that fails costs the tint and nothing else.** This is a guard
learned the hard way: `worker.yml` deploys on push, migrations are applied by
hand, so the code reached production before `repo_labels` existed — the query
threw, `handleSearch` turned it into a 503, and every search on the dashboard
was down over a colour nobody had asked for. Colour is decoration and the rows
are the answer, so the read is wrapped and any failure returns an empty map.

The general form of that: **a schema change the Worker reads needs its migration
applied before the deploy that reads it**, and code that reads a new table
should degrade rather than throw, because the two cannot be made simultaneous.

`repo_labels` is in `scope.js`'s table list like every other table with a repo
column. `labels` is not, having none.

### It needs the live API

`/api/search` reads D1 directly. There is no static fallback and there is not
meant to be: every other panel keeps `dashboard.json` underneath it and an
outage costs freshness, but a search has nothing to be stale *from*, and an
empty table would claim an issue does not exist when the truth is that nobody
asked. So an unreachable Worker gets its own message and the rest of the
dashboard carries on unaffected.

### Cost

A text search is a full scan of both tables — 55,252 rows, 9.3ms on the local
replica, so roughly 20ms projected on D1 at the ratio `analytics` established.
On the Workers Paid plan that is about 450,000 searches against the 25 billion
rows a month the plan includes.

There is no FTS5 index, and the reason is not the read budget. An index over
titles would have to be kept in step with every writer in `handlers.js` by
trigger, and the failure mode of that going wrong is a search quietly returning
last week's answers — which is exactly the class of quiet wrongness the rest of
this pipeline is built to avoid. At 20ms there is nothing worth buying with it.
The number to watch is the scan, which grows with the store; the allowance does
not.

Excluded repos are filtered by `scopedDb` like everywhere else, and this is the
endpoint where that matters most: a leak from an aggregate panel is a number
being slightly too large, while a leak here is the row itself, with its title, on
a public endpoint. `worker/test/search.test.js` asserts it directly rather than
trusting the wrapper.

## Drilldowns

Two pages answer "how is *this* one doing" rather than "how is the org doing":
**Contributor Drilldown** and **Repo Drilldown**. Pick a subject with the search
box; the toggle beside it switches between the two, landing on the equivalent
tab where there is one.

Both are pure local computation over the same ingest store, so a subject costs
nothing to add and every time window is equally cheap. No extra API calls.

Deep links carry the subject, so they're shareable:

```
/contributor/Dream-Master           overview
/contributor/Dream-Master/@activity a tab
/contributor/Dream-Master/cProfile  a tab that's a single card
/repo/GT5-Unofficial/@prs
```

A segment starting with `@` is a group tab; anything else is a single module.
Links made before the tabs were consolidated still work — `cActivity` resolves
to `@activity` and the address bar is rewritten to match. See **Tabs and
groups**.

**The page fetches this in two pieces, on two different clocks.** It used to be
one fetch of `data/drilldown.json` — 23 MB — read to find whichever single
subject you had asked for.

- **The head**, from `/api/panel/drilldown`: the two picker indexes, the column
  orders, the window list and the coverage counts. ~470 KB, once per session.
  Registered with `lazyPanel` in `web/js/live.js` rather than listed in
  `LIVE_PANELS`, so nothing fetches it until you open a drilldown and the poll
  refreshes it afterwards like any other panel. That laziness is the point:
  two of the six pages need it, and the other four would otherwise pay 470 KB
  for a picker they are never shown.
- **One subject**, from `/api/contributor/{login}` or `/api/repo/{name}`,
  computed on the request and cached by the Worker against the current version.
  Fetched as you navigate, and cached in the browser against that same version
  — so the local copy expires exactly when the server's row does. A stale copy
  keeps rendering while its replacement is on the way; blanking the page every
  ten minutes because a fresher payload exists would be worse than the
  ten-minute-old numbers.

Head to head fetches each opponent the same way, so a lineup fills in as they
arrive.

`data/drilldown.json` (~23 MB, 3.4 MB gzipped) is still the floor, but a lazy
one — fetched only after the API has failed, never on the normal path. See the
tint table under **Freshness** for what that does to the cards.

**A subject payload carries its own `labelNames` table**, and this is the one
thing here that fails silently if it is missed. Rows carry interned label
indexes, and a cached payload cannot point into a global table: the recompute
renumbers that table underneath the cached row at any tick, and an index into a
renumbered table resolves to *the wrong name* rather than to nothing. So
`labelText` in `web/js/drilldown-data.js` resolves against the table belonging
to the subject being rendered. Get it wrong and every chip renders blank —
`labelsOf` filters blanks out, so the label filter matches nothing and no error
is raised anywhere.

`test/drilldown-live.test.js` is the suite for all of the above. None of it is
reachable from the parity tests, which compare two readings of one store and
never run the frontend.

Both stores feed it. Pull requests answer "what did they build"; issues answer
"what did they sort out", and those are frequently different people. A subject can
exist because of issue activity alone — a reporter or a triager with no PRs — or
because of PRs alone, on a repo with the issue tab switched off. Every card
tolerates the other half being absent and says which case it's in rather than
rendering a grid of noughts.

#### What it costs, and where that went

Folding in the issue store took the file from 6.3 MB to 19 MB, and the subject
count from 1,200 to 6,700. Four things bounded that, and they're worth knowing
because they're the shapes the frontend has to unpack:

- **Issue window records are packed positionally** against
  `issueWindowFields.contributors` / `.repos` — 12.9 MB down to 2.0 MB. Named
  objects meant writing `medianResponseLagHours` twenty-one thousand times.
- **Issue series are sparse month maps**, not padded arrays, and an empty series
  is `null` rather than 240 nulls in a row. PR series still pad: their subjects
  are people who open pull requests in consecutive months, and issue subjects are
  dominated by "one bug report, once".
- **Backlogs are `null` when empty** and carry bucket counts without their
  labels, which the payload states once at the top as `backlogBuckets`. Both the
  PR and issue backlogs work this way now, so both are read through the
  `backlogOf` / `issueBacklogOf` accessors rather than reached into directly.
- **Labels are interned.** Every row that can carry them — resolved PRs, open
  PRs, the review queue, the assignment log, filed issues, closed issues, both
  backlogs — holds indexes into `labelNames` at the head of the payload rather
  than the strings. There are a few hundred distinct labels in the org and tens
  of thousands of rows to put them on, so `[3,17]` against `"Mod: GT"` written
  out each time is the difference between half a megabyte and several. A row
  with no labels is `null`. One table serves both stores: a PR label and an
  issue label with the same name are the same string, and two tables would mean
  the frontend having to know which store a row came from.
- **Slim records.** The 3,900 people whose entire footprint is one or two bug
  reports get name, dates, packed windows and their filed rows — no ranked maps,
  no partner lists, no series. They still get a page, because a ranked list that
  links to a page that doesn't exist is worse than either; they just don't get
  eight ranked maps describing a single event. `substantial()` in
  `src/panels/drilldown.js` is the bar: any PR, any approval, any reply, any
  close, any assignment, or three issues filed.

Issue-side ranked lists are capped at 200 (`ISSUE_TOP_N`), unlike the PR ones.
The distributions aren't comparable: the median repo has ten distinct PR authors,
and the modpack has 5,086 distinct issue reporters.

### One time control

The drilldowns have exactly one: a segmented **All / 1m / 3m / 6m / 1y / 2y /
5y**, defaulting to all time. It scopes the numbers and the charts together.
Every other page now works the same way — see "One period control per page"
above; the drilldowns just got there first.

Each drilldown module declares which controls it actually uses, so Collaboration
(all-time by nature) and Reviews (a queue, which is about now) show no time
control at all rather than one that does nothing when you touch it.

The setting is per-page: changing it here doesn't touch Analytics or
Contributor Activity, which keep their own. Looking at one subject you
generally want their whole history first and then narrow; looking at the org
you want the recent picture.

### The profile tiles

The first tile is **PRs opened** for the period, with **PRs closed** for the
same period underneath — closed meaning everything that reached a terminal
state, merged or dropped. It used to read "N all time", which put a windowed
number directly above a lifetime one. Two numbers on the same clock compare;
two on different clocks just sit there.

Because the charts follow the window, the series has to reach back far enough
to answer "5 years" and "all time" — so `SERIES_MONTHS` is a ceiling of 240
rather than a flat 24, and each subject is trimmed to its own first month. A
1-month window plots a single bar, which is sparse but honest.

The window list is read from whichever file the page is backed by.
`dashboard.json` and `drilldown.json` are built separately and can disagree
about which windows exist — after a change like adding 2y and 5y, one is
rebuilt before the other — so a drilldown reads its own list rather than
borrowing the analytics one and hiding options its data actually has.

Both profiles also carry **lines changed** and **commits** for the period, with
the median PR size beside them. Added and removed are shown separately rather
than as a net figure — a refactor that moves 4,000 lines nets to zero, which is
the least informative thing that could be said about it — and the median sits
next to the sum because the sum is dominated by whichever PR regenerated a lang
file. The all-window table breaks out added, removed, median and p90 PR size,
commits, files touched and comments.

These come from PR diffs, not from the commit graph, so they miss anything
pushed straight to a branch without a PR. `/repos/{org}/{repo}/stats/contributors`
would cover that — one REST request per repo for true all-time commits and line
counts per contributor — but it's computed asynchronously (a `202` on the first
call, needing retry logic) and caps at each repo's top 100 contributors. Not
built; the PR-derived numbers came free with data the ingest was already
fetching.

**Active since** is a full date, not a year. "2021" is true of twelve months and
tells you which of them only by accident, on a tile sitting next to nine others
carrying real numbers. Underneath it is the density behind the span: *active
3,173 of 4,272 days · 74%*. See **Active days** for what counts as a day worked,
why it's computed once for both pages, and why the Leaderboard shows a windowed
count rather than this share.

The day index is a map beside the subjects rather than another `Set` on each
one, and that's not just about sharing it. The only complete source of review
dates is every review on every PR, and the `person()` helper creates a subject
as a side effect — so marking days through it would promote several thousand
people whose entire trace is one drive-by review comment into full drilldown
subjects. The index is read at flatten time by the subjects that exist for their
own reasons, and the rest of it is thrown away; only the two counts ship.

Ranked lists — top repos, top authors, review partners — are **uncapped**. That
was measured rather than assumed: capping at 10 produced 2.54 MB, at 100 it was
3.11 MB, and uncapped 3.18 MB. The distributions are steep (the median repo has
10 distinct authors, p90 has 45), so the cap was only ever truncating the
handful of subjects where the long tail is the interesting part. Long lists
scroll inside their box rather than stretching the page.

### Avatars

People get their GitHub avatar wherever a person is named. That's the drilldown
header, every ranked `hbars` list, the Contributor / Author / Reporter / By
columns of every table, the "most grossing" bylines, the search popup, the
subject picker, and the head-to-head chips and column headers.

Two renderers, because not every name is a link. `contribLink` is the anchored
one, used where the name routes to a drilldown. `contribName` is the plain one,
used for Author and Reporter columns: those come from the search-backed panels,
which see people the ingest store has never heard of — bots, and anyone whose
only activity falls outside the window that was walked. Linking those lands you
on a drilldown that can only tell you it has nothing. They share a class, so the
face and the name line up whether or not the cell is clickable.

It costs nothing to have. `https://github.com/<login>.png?size=N` is a public
unauthenticated redirect to the avatar CDN, so the browser fetches it directly
and neither the ingest nor `drilldown.json` carries a URL. The alternative —
pulling `avatarUrl` off the GraphQL `User` — would add a field to the store and
a few bytes per contributor in exchange for a URL that can only go stale.

Requested at 2× the rendered box so it stays sharp on a retina display, and
lazily in the search popup, which holds sixty rows and repaints on every
keystroke.

Deleted and renamed accounts 404. The `<img>` removes itself when that happens
and the initial underneath shows through, so a missing face degrades to a
letter rather than a broken-image glyph. That fallback is also what you see
with no network — the local dashboard works offline apart from the pictures.

**Repos don't get one.** A repo has no avatar of its own, only the org's, and a
column of twenty identical GTNH marks is twenty copies of a fact the page has
already established. The one place it earns its keep is the repo drilldown
header, where a single mark anchors the same layout the contributor header
uses; there it's squared off, the way GitHub renders org avatars against round
user ones.

### Team badges

The contributor drilldown header carries a strip of gear badges between the
name block and the GitHub link, one per org team the person belongs to. Seven
roles have a badge, and they always paint in this order regardless of how the
person came by them:

| Badge  | Role             |
| ------ | ---------------- |
| Red    | Owner            |
| Orange | GitHub Admin     |
| Yellow | GTNH Developer   |
| Green  | GTNH Contributor |
| Cyan   | Triage Team      |
| Blue   | Scala Developer  |
| Purple | Balance Review   |

Owner is the odd one out: it's org ownership rather than team membership, so it
has no team to read from and stays hardcoded even once the others are hydrated
from the API.

The order is the declaration order of `TEAMS` in `web/js/teams.js`, and the
lookup walks that array rather than the roster, so a badge can never appear out
of sequence. The images live in `web/assets/teams/`, cut from one source sheet
at 128 px and drawn at 30 px, which is 2× for a retina display and matches the
avatar's optical weight without competing with it.

Each badge names its team on hover. The tooltip is a pseudo-element rather than
a `title` attribute — `title` waits a second before it appears, can't be styled
to match the rest of the page, and on a row of six identical-shaped marks the
whole point is a fast answer to "which one is that". That's also why the badge
is a `<span>` wrapping the `<img>`: images can't carry pseudo-elements.

`teamsOf(login)` folds the login to lowercase before looking it up. GitHub
logins are case-insensitive, and these rosters were typed in by hand, so
matching on exact casing would have silently dropped anyone whose capitalization
didn't survive the trip. Anyone unlisted gets an empty array, the strip isn't
emitted at all, and the button keeps the right edge to itself — which is the
common case, since the header also serves issue reporters and triagers who
aren't on any team.

**Repos don't get them.** A repo isn't a member of anything, so the repo
drilldown reuses the same header markup with the strip omitted.

**The rosters are hand-maintained.** The dashboard isn't installed in the org
yet, so the team API is out of reach and `ROSTER` was transcribed from the Teams
page. It will go stale — someone joins Triage and the header doesn't know. See
*Moving into the org* for what replaces it.

### Numbered rows and shares

Every `hbars` list ranks by exactly one metric, so each row carries its
position. Rank is information in a single-metric list, and "who is seventh"
shouldn't need counting down from the top with a finger. The numbers are right
aligned and tabular so 9 and 10 line up on their last digit rather than the
list developing a kink at every power of ten.

The contributor's **Repos** card and the repo's **People** card also show each
row's **share of the list total** beside the count. Those breakdowns are
exhaustive — every PR someone opened lands in exactly one repo — so the list
total is the subject's total, and the percentage is meaningful rather than a
share of some truncated top-N. It changes what the number means: "48 PRs in
GT5-Unofficial" is a different fact at 12% of someone's output than at 80%, and
on the repo side one person at 70% is a bus factor where three at 25% each
isn't. The bar alone can't say this — it compares each row against the biggest
one, not against the whole.

### Ranked lists have a maximum width

An `hbars` row is four parts read left to right — rank, name, track, count — and
on a 12-column card at desk-monitor width that row was 2,000px long. The name
sat at one edge, the count at the other, and finding out what somebody scored
meant tracking the eye across the whole screen past a metre of empty track. It
looked like a chart and worked like a puzzle.

`.hbars` is capped at 880px, which is roughly where the four parts stop reading
as one row. That fixes the readability and creates a second problem: a lone
capped list in a wide card leaves two thirds of it empty.

`barGrid()` is the other half. It takes several titled lists and lays them out
`repeat(auto-fit, minmax(min(100%, 320px), 1fr))` — three across on a monitor,
two on a laptop, one on a phone — so the width goes on more lists rather than on
longer rows. Head to head's four headline metrics, Who files/answers/closes'
three or four rosters, and Busiest repos' opened-and-merged pair all use it.
Blocks with nothing in them drop out rather than leaving a titled hole.

Anything already narrower than the cap — a duo box, a bargrid column, a
four-column overview card — is untouched by it, since it's a ceiling and not a
width.

Review relationships ("who approves their PRs") are counted over all time. A
review relationship accumulates slowly, and windowing it mostly produces noise.

### Authored vs. reviewed, by repo

The contributor's **Repos** card carries two ranked lists — PRs opened per repo
and PRs reviewed per repo — both following the period control. Authoring and
reviewing are different jobs that land in different places: plenty of people
open PRs against one mod and review across a dozen, and one list only ever told
half that story. It's the mirror of the repo drilldown's **People** card, which
splits the same pair by person instead of by repo.

Stacked on the overview, side by side in the expanded tab. The overview slot is
four columns wide and two ranked lists beside each other there ellipsis the
repo names down to nothing.

Inside a paired box the label/bar split is inverted from the wide cards: the
name takes whatever's left and the track is capped at a third, rather than the
name being capped at 34%. In a half-width box that cap ellipsised repo names
after about twelve characters while the bar sat in acres of empty panel — and
in these lists the name is the thing you're reading, with the bar only there
for a sense of scale.

The reviewed list is built the same way as the authored one, from the same
`_counts` map — the key just carries a `reviewed` segment instead of `opened`.
It sums exactly to that window's approval count, which is the cheap check that
the two haven't drifted. It costs about 0.6 MB on `drilldown.json`, which is
gitignored and regenerated on every build.

Activity charts label their months upright, with the month stacked over its
year on two lines — at 24 buckets a single line of "Aug '26" doesn't fit the
slot, and rotating it makes the axis hard to read.

Up to twelve buckets every one is labelled. Past that the labels thin to a
stride picked from a per-granularity list — every 2nd, 3rd, 6th or 12th month,
never every 5th, because a stride only reads if it means something. All time is
57 months and lands on 6, which is "twice a year". The stride is anchored on the
*newest* bucket, so the right-hand edge is always dated; the leftmost bucket may
not be. There is still one grid column per bucket — the thinned ones render an
empty cell — so a label always sits under its own bar.

The year prints only when it changes. Repeating "2022" under twelve consecutive
months is what made the all-time axis unreadable: at that density the years ran
together into a solid bar of digits, and they were the least informative thing
on the row.

None of this loses anything. Every bucket keeps its hover zone, so the exact
month and its counts are one pointer away.

Those labels are HTML beneath the plot rather than SVG `<text>`, because the
charts use `preserveAspectRatio="none"` — anything drawn inside gets squashed
horizontally as the card narrows, which is survivable for six labels and
unreadable for twenty-four. The org-wide charts on Analytics still thin theirs;
at weekly granularity over two years there are 104 buckets and nothing fits.

On the overview grid, list cards (Repos, Collaboration, People) grow to the
height of their row instead of stopping at a fixed height and leaving a strip
of empty panel below. In the expanded tab view they take their own max-height
instead — the card stands alone there, so an uncapped list would just make the
page metres long.

### Pull requests

The contributor drilldown carries every PR of theirs in one table, with a
toggle for All / Opened / Merged / Closed. It respects the time control like
everything else, so all-time by default. Full width on the overview, since a
half-width table of six columns looked cramped.

This was two cards — Open PRs and Closed PRs — and the split was arbitrary in a
way that showed. An open PR and a merged one are the same object at different
points in its life; the two tables shared five of six columns; and answering
"what has this person got going in GT5-Unofficial" meant reading one table,
scrolling, and reading the other. **All** is also a thing the old pair could not
express at all, since neither card knew about the other's rows.

The State column carries both halves of that question. An open PR shows its
draft status (`draft` / `ready` / `unknown`, the last meaning the ingest hasn't
backfilled it yet) and a resolved one shows its outcome (`merged` / `closed`) —
the same question, "where is this", asked at different points. Opened and
Resolved are separate columns because an open row has no resolution date, and
Reviewed? is blank on resolved rows rather than guessing: the flag records
whether anyone other than the author had reviewed an open PR, which isn't a
claim the store can make retrospectively.

The two halves are windowed by the only date each has — open PRs by when they
were opened, resolved ones by when they ended. That's exactly what the two old
cards each did on their own, so no row changes which window it lands in.

This toggle and the Reviews pair live in **their own card's header**, via
`controlsHtml()` — the same `.card-filters` slot the Dream Panel's exclusion
buttons use, rendered at a smaller size with `.seg.mini` so a four-way control
doesn't set the header's height. `cardSeg()` takes several names and puts them
in one slot, because Reviews has two and two slots would each claim the header's
slack and leave a gap between them that reads as a gap between unrelated things.

They went through the other two homes first, and neither worked. As
`tabControls` they vanished from the overview entirely, which is exactly where
you want to flip them while scanning. Moved to `controls` they appeared in the
page toolbar, which put a filter for one card above a grid of eleven and read as
page-wide — and on the grouped Pull requests tab it sat above three cards while
affecting one. On the card itself it's unambiguous in both views: the control is
attached to the thing it controls. See **Controls have two homes**.

There are 25,660 of these org-wide, and the obvious
`{repo, number, at, merged}` shape cost ~1.9 MB in repeated key names and
repeated repo strings — more than every other contributor field combined. They
ship packed instead: positional rows, with the repo replaced by an index into a
short per-contributor list, since people work in a handful of repos even when
they have hundreds of PRs. The frontend expands them on first use like the
series, destructuring positionally against `RESOLVED_FIELDS`:

```
[repo, number, at, merged, additions, deletions, commits, comments, title, ageDays, labels]
```

Timestamps are stored as plain dates. The list sorts by recency and renders
"3 days ago"; the time of day was 25,660 records' worth of bytes nobody reads.
`ageDays` was appended when the two cards merged — open rows have carried it
since the backlog existed, and the combined table needs both halves able to say
how old they are.

Diff size, commits and comments ride along on these rows rather than living in
a separate "biggest PRs" list. A precomputed top-15 per contributor would have
been barely smaller — 17,835 rows against 25,660 — and could only ever answer
one question. Carrying the numbers here means Biggest PRs, the Pull requests
table and its state toggle all read the same array, and every one of them
follows the period control for free.

Rows written before those columns existed are four long, so the tail
destructures to `undefined` and is normalised to `null` — "we haven't asked" and
"this PR changed nothing" have to render differently. Append to
`RESOLVED_FIELDS`, never reorder it.

### Reviews

The card in the six columns Open PRs used to hold, answering a question the old
one didn't: what is somebody waiting on this person for. Three counts across the
top — **review requests**, **ongoing reviews**, **assigned PRs** — over one
table with two toggles: All / Requested / Reviewing / Assigned for *why* the PR
is on their plate, and All / Open / Merged / Closed for where the PR itself got
to.

- **Requested** is a pending review request on a live PR. GitHub deletes the
  request the moment the review lands, so this is genuinely "still waiting",
  never a history of who was once asked.
- **Reviewing** is a PR they have already said something about that hasn't
  merged. The verdict shown is their *newest* one, which is the only one still
  true: someone who requested changes and then approved is not blocking
  anything, and the reverse very much is. An approval sitting on an unmerged PR
  is as much an open loop as a request for changes — just somebody else's.
- **Assigned** is every PR they were put down as owning, open or closed.
  Assignment outlives the close, and "what did I own last quarter" is as fair a
  question as "what do I owe now". It's the only one of the three that keeps
  resolved rows.

A PR can carry more than one reason and often does — being re-requested after a
round of changes puts it in both review lists, and being assigned something
you're also asked to review is normal. It's one row either way, with every
reason on it as a pill, so the card can't read as three times the work it is.

**The state toggle exists because the three reasons don't agree about time.**
Requested and Reviewing are live by construction; Assigned is the only one that
keeps resolved rows. With one control that difference was invisible: picking
Assigned handed you a list mostly made of PRs that closed years ago, on a card
whose caption says "on their plate". The second toggle pulls that apart, and it
opens on **Open** — the card is a queue, and a review request on something that
merged last spring is not waiting on anybody. Merged and Closed are still there,
and are almost entirely assignments, because that's still the only one of the
three lists with resolved rows in it.

The three counts across the top ignore both toggles. They're the shape of the
queue, not of whatever slice you're currently reading, and a headline that moved
every time you changed the filter under it would be a fourth thing to keep track
of rather than a summary.

**Individual reviewers only.** A team review request resolves to a `Team`, which
has a name rather than a login, and attributing one to its members needs org
read the ingest token doesn't have. The query selects `... on User { login }`
and a team request drops out rather than landing as a null in somebody's queue,
so a PR whose only outstanding request is to a team is absent here. That's a
known gap, not a silent one — see **Moving into the org**.

Two of the three need fields the PR store didn't originally carry, and the card
distinguishes "nobody has asked you anything" from "the ingest has never asked
GitHub" — the second is a command the reader can run, so it says the command.
`prFieldCoverage` in the payload head is what it reads: how many open PRs carry
`reviewRequests`, and how many records of any state carry `assignees`. Ongoing
reviews need neither and worked the day the card shipped, since review lists
have been in the store from the start.

The two backfills have very different price tags, which is why they're separate
entries in `BACKFILLS`:

| field | population | query | cost |
| --- | --- | --- | --- |
| `reviewRequests` | open PRs only | `OPEN_PRS` | ~118 requests |
| `assignees` | every PR | `PRS` | the full re-walk, ~570 requests |

`assignees` runs last on purpose. A store that needs both it and the diff-size
pass pays for one, because that pass re-fetches with the same query and fills
this field on its way through. See **Backfilling a newly-added field**.

### Biggest PRs

The contributor page ranks their PRs by lines changed, with commits, comments
and outcome beside them. "Biggest" has four plausible meanings, so all four
columns are sortable in the expanded tab and diff size only leads because it's
the one that most often matches what somebody means by "their big PR".

Open PRs are included alongside resolved ones. A 6,000-line PR that has been
sitting open for a year is exactly what this card should surface, and excluding
it for not having landed would be perverse. Resolved PRs are windowed by when
they ended and open ones by when they were opened — the only dates each half
has, and the same ones the Pull requests card windows by, so the two agree about
what "last 6 months" contains.

It reads `resolvedAll()` rather than `prRows()`, deliberately: the latter also
applies the Pull requests state toggle, which isn't shown on this card. Reusing
it would let a setting made on the card above quietly halve the list — and now
that both are stacked into the Pull requests tab, "above" is literal.

### Most grossing

Three ranked lists — most commented, most 👍, most 👎 — on every repo
drilldown, and an org-wide version on PR Analytics. They answer a different
question from everything else here: not how much work happened, but what the
org actually argued about, liked, or hated.

**All-time, in both places**, and the caption says so rather than displaying a
period control that would do nothing. A window-keyed top 5 across three kinds
and seven windows is 105 rows per repo — with titles attached that's roughly
9 MB across 1,400 repos, to slice a list whose whole appeal is that it's the
hall of fame. Windowing would also leave the 1-month view as three empty boxes
on most repos, since the median PR draws no reaction at all.

The org board shows ten rows where a repo shows five: a top 5 across 1,400
repos is almost entirely one repo's greatest hits, which is the opposite of
what an org-wide board is for.

Lists are truncated at whatever actually scored, never padded — a repo where
nothing was ever discussed shows an empty box and says so, rather than claiming
a ranking among PRs with zero comments. Ties break on PR number so the output
is deterministic across builds instead of reshuffling with whatever the store
happened to yield first.

Rows are rendered without bars. These counts span three orders of magnitude — a
400-comment thread next to a 6-comment one — and a proportional track renders
four invisible slivers under one full-width one, which tells you less than the
numbers already did.

The ranking lives in `src/panels/grossing.js` rather than in either panel.
Both own half of it otherwise, and having `analytics.js` import it from
`drilldown.js` would make a needless import cycle out of forty lines of sorting.

### Issue cards on the drilldowns

The contributor page carries three, after the PR ones rather than interleaved
with them — they answer a different question about the same person, and reading
them as a block is how anyone uses them:

- **Issues** — the profile tiles' counterpart. Filed, accepted share, how long
  their own reports waited, first replies given, how fast they answer, closes
  split by whose issue it was and by hand versus by a PR, and what's assigned to
  them. Expanded, the same thirty metrics across all seven windows.
- **Triage** — where they answer and where they close, as two ranked repo lists,
  plus who they help and who helps them, plus the full log of everything they
  closed with a column saying whether their own pull request did it.
- **Filed issues** — every issue they reported with its outcome, how long it
  waited for a reply, and its comment count. Expanded, a monthly chart of all four
  activities at once.

The repo page carries four:

- **Issues** — opened, closed, backlog movement, both latencies, answered and
  resolved shares, reporters, responders, closers, and the by-hand/by-PR split.
  Expanded, the all-window table and monthly volume and people charts.
- **Issue backlog** — open right now, with unanswered, unlabeled and unassigned
  counts, age and last-activity profiles, and the full open list.
- **Issue people** — most filed, first to reply, closed the most, whose PRs closed
  them, and who's assigned.
- **Labels** — that repo's label mix, grouped by prefix, read straight out of
  `dashboard.json`. The issues panel already carries every label of every repo
  with its counts and medians, so the drilldown duplicates none of it; the
  consequence is that this card needs the issues panel to have built, and says so
  when it hasn't.

### Head to head

Both drilldowns have a **Head to head** tab. It pins the page's own subject as the
first column, takes up to four more from its own search box, and lays every
metric out side by side on whichever period the toolbar is set to.

Five columns is the limit on purpose: a table of ten is not a comparison, it's a
leaderboard, and the People and Repos pages already are one.

Every metric it shows is one that already exists on the page it's part of. A
lineup that computed its own numbers would eventually disagree with the profile
of the same person, and then one of them would be wrong.

The highlighted cell is the one **leading** that row, and on the volume rows that
is all it means — whoever opened more pull requests is not thereby better at
anything. Latency rows highlight the lowest, share rows the highest, and rows
where leading is meaningless (first seen, median PR size, open counts) highlight
nothing at all. A tie highlights both cells rather than silently picking whoever
was added first, and a row where everybody scored zero has no leader.

Below the table, each headline metric gets a ranked bar block — four of them
laid across the card by `barGrid`, not stacked, for the reason in *Ranked lists
have a maximum width* — and two overlaid monthly line charts show PR and issue
volume per subject. Each subject keeps one colour across the chips, the table
headers, the bars and both charts.

**The picker's popup lives inside the card**, unlike the Dream Panel's, which
sit in a layer at the end of `<body>`. It has to: it belongs to an input that
must keep the caret while you type, and moving it out would mean rebuilding the
input on every keystroke. The cost is that a card is `overflow: hidden` so its
table can have rounded corners, and the list was being sliced off at the card's
bottom edge — on the overview, where the card can be nothing but a chip row,
that meant most of it.

So the card makes room while the picker is open, via `:has()` on the popup's own
`hidden` attribute. The list is absolutely positioned, so the reserved height is
empty space below the chips rather than a shove: nothing under it moves, the
card is just taller for as long as you're picking. Two heights for two list
lengths — the tab offers forty rows and scrolls at 320px, the overview card
offers three and says "keep typing" underneath them, because a card that grew by
320px every time you clicked into the box would push the rest of the grid down
the page.

The lineup is held per mode (`state.vs.contributor` / `.repo`), so flipping from a
contributor to a repo doesn't drag four logins along, and coming back finds the
lineup you left. It isn't in the hash: a five-subject comparison is a thing you
assemble, not a thing you link to, and encoding four names in a URL would double
its length for a case nobody shares.

The picker is a second combobox rather than the toolbar's. The toolbar's changes
which subject the page is *about*; this one adds a column to one card. Sharing the
widget would have meant one input with two meanings depending on where the caret
happened to be.

### The search popup highlights two different things

Both comboboxes share `.combo-opt`, so the contributor search, the repo search
and the head-to-head picker are one component with one set of rules.

Rows highlight on hover. They didn't for a long time, which made a list of sixty
clickable rows look like a list of sixty labels — the cursor was already a
pointer, but nothing under it moved.

The keyboard cursor needs to stay distinguishable from that, because both can be
true at once: arrow-key down four rows, then rest the mouse somewhere else, and
two rows are lit. Hover gets the background alone; `aria-selected` gets the
background *and* an inset accent bar down its left edge, so the row Enter will
pick is always the one with the bar.

### "+ N more" counts what was truncated

`renderTable` derives its "+ N more — open the tab for the full list" line from
the array it was handed, and says nothing when nothing was cut.

It used to take a separate `total` and subtract the rows shown from it. Callers
passed the pre-filter count, so searching an already-complete list produced
"+ 312 more — open the tab for the full list" underneath every matching row:
the list *was* complete, the search had simply removed 312 rows on purpose. A
count of hidden rows has to come from the same array the rows came from, or it
ends up answering a different question than the one the sentence asks.

### Getting there

**Every contributor name in the dashboard links to their drilldown**, not to
github.com — leaderboards, New Faces, Gone quiet, top authors and reviewers,
the repo People lists, all of it. The drilldown answers more of what you were
asking when you clicked a name here, and it carries a "View on GitHub" button
of its own, so the profile is one more click rather than gone.

The one exception is that button itself, on the drilldown header.

They're real anchors to `/contributor/<login>`, so middle-click and
open-in-new-tab behave normally. Plain clicks are intercepted only so they
route through `go()` and clear the sort and filter, which letting the browser
follow the link wouldn't — and it would reload the whole app to do it.

**Repo names work the same way**, linking to `/repo/<name>` — the Busiest repos
list, the repo columns on every PR table, the contributor's Repos card, all of
it. Same trade, same reasoning: the drilldown answers more of what you were
asking when you clicked a repo name here, and it carries its own "View on
GitHub" button.

Org Search follows both rules and adds one wrinkle of its own: the names link
as usual, but keep the table's own colours rather than the accent, since the
row's title is already a link and two blue things in one row read as a choice
nobody meant to offer.

The one exception is **Needs a release** on the Dream Panel. That card exists to
send you somewhere to press a button, and the button is on github.com — routing
it through a drilldown would add a step to the one place on the dashboard whose
entire purpose is not having steps. Which is why `COLUMNS.release` keeps its
direct links while `COLUMNS.pr` doesn't.

Everything is compared bare before linking, since the search-backed panels carry
`GTNewHorizons/Angelica` and the drilldown is keyed on `Angelica` — the same
`bareRepo` the exclusion filter uses.

### The URL is the state

Routes are real paths:

```
/analytics
/analytics/actions
/issues/@attention
/repo/GT5-Unofficial/rProfile
/repo/_/rProfile
/find?q=crash&type=issue&state=open
```

They used to be fragments — `#analytics/actions`. That works, and it's what
every static host can do without help, but a fragment is the part of a URL a
server never sees: it means "an anchor within this page", and the browser is
entitled to try to scroll to it. Using it to say *which page* is a workaround
for hosts that can't rewrite, and it leaks — a `#` in a URL somebody pastes
into an issue reads as a link to a heading.

`_` is still the placeholder for "a tab is selected but no subject is", which
happens when you flip modes with a tab open. Without it `/repo/rActivity` would
be indistinguishable from a repo named rActivity.

**Search is the one page whose state is a query string rather than segments.** A
route is "which page, which subject, which tab", and those are segments because
there is exactly one of each; a search is seven independent values, most of them
usually unset, and encoding those positionally would mean a URL full of
placeholders saying "no author, no label, any state". It keeps the same rule in
the part of a URL built for it. Only what differs from the defaults is written,
in a fixed key order — the canonicalisation in `readRoute` compares the address
bar against a freshly built string, so two spellings of one search would
`replaceState` in a loop. Typing rewrites it with `replaceState` rather than
`pushState`, so Back means the page you were on before the search rather than
the previous keystroke.

`404.html` passes any other query parameters through beside `?route=`. Without
that a shared search link would arrive with an empty form — on Pages only, which
is the deployed site and not the one anyone develops against.

**Three things make this work on a static host.**

`js/paths.js` derives `BASE` — where the app is mounted — from its own
`import.meta.url`. That's `/` under `npm run serve` and `/NH-Dashboard/` on
GitHub Pages, and neither has to be configured, because a module always knows
where it was loaded from. Every link into the app and every data fetch goes
through it. The fetches especially: `pushState` moves the document URL, so
`fetch("data/drilldown.json")` from `/contributor/Dream-Master` would go looking
for `/contributor/data/drilldown.json`.

`web/404.html` catches deep links. The app Worker serves it for any path that
isn't a file (`not_found_handling = "404-page"`), as GitHub Pages used to. It hands the route back in `?route=`, and the
router puts it in the address bar with `replaceState` before the first render —
so the redirect is a flicker in the address bar rather than something you end up
looking at. It works out the mount point by checking whether the first path
segment is one of the app's own page ids, which is a fact it can check; the
hostname isn't, since a user site and a project site look identical from the
client.

`src/serve.js` does the same thing with a 302, rather than serving `index.html`
under the requested path. It has to: `index.html` pulls in its styles and
scripts relatively, so it can only be loaded from the one place those resolve.

**Old links still work.** A URL with a fragment gets rewritten into a path on
arrival, the same way a relayed one does, so every `#analytics/actions` link
already pasted somewhere lands where it always did. That's on top of the
existing redirect from a card id to the group tab that now holds it.

### Remembering where you were

Each page remembers its last tab, and the drilldowns also remember their last
subject, so moving between pages resumes rather than resetting. The mode toggle
does the same: flipping to Repo puts you back on the repo you were looking at,
falling back to the equivalent tab only if you've never been there.

This is in-memory for the session. The URL stays the source of truth, so a
reload or a shared link lands exactly where it says — the memory only fills in
what a navigation didn't specify.

### Getting back

Because every repo and contributor name is a link into a drilldown, most visits
to one start somewhere else — halfway down a sorted table, three tabs into the
Dream Panel. The browser's Back is a poor way home from there: it unwinds every
tab and period you touched after arriving, one press at a time, and it can't
restore a sort or a scroll position that were never in the URL to begin with.

So the drilldowns carry **a back button, left of the search box** — a small
circular arrow that returns you to the exact spot the link was clicked, with
that page's tab, sort, filter and scroll position as you left them. Arrive under
your own steam — the search box, the picker chips, the sidebar — and it isn't
drawn at all, because there's nowhere it would honestly take you.

It's one trail of origins in `router.js`, pushed by `drillFromHere` and popped by
`goBack`, so a chain of hops back out in order: Analytics → a repo → one of its
contributors → back, back.

Two rules keep it from offering something stale:

- Only a followed link pushes. The search box and the sidebar clear the trail
  outright, since an offer to return somewhere you left ten minutes ago is worse
  than no offer.
- Each entry records the drilldown it was pushed *for*, and `backFrom` checks it
  against where you actually are. Switching tabs on the drilldown keeps the
  offer — you're still on the page you were sent to — while the browser's own
  Back and Forward move the URL out from under the trail, and an entry that no
  longer describes where you are simply stops applying.

The button is omitted rather than disabled in that case. It was greyed out for a
while, to stop the rest of the toolbar shifting sideways as you moved between
pages that had a trail and pages that didn't — but a greyed control still reads
as something you ought to be able to use, and on a page you opened yourself there
is no answer to what would make it work. The shift is one 30px button at the far
left, which is the cheaper of the two.

## Pages and sections

Eighteen pages, in three sidebar sections:

| Section | Pages |
|---|---|
| **Admin Resources** | Dream Panel, Releases & Tags, Labels, CI Health *(locked)*, Rulesets *(locked)*, GitHub Logs, Permissions, Team Management, Custom Properties, GitHub Webhook |
| **Org Analytics** | Org Overview, Issue Analytics, PR Analytics, Contributor Activity, Repo Activity |
| **Queries** | Org Search, Contributor Drilldown, Repo Drilldown |

The split is what you *do* with a page, not where its data comes from. Admin
Resources is a queue you act on, Org Analytics is a number you read, and Queries
is a question you ask about one named subject. That is why CI Health sits under
Admin rather than beside the analytics pages it otherwise resembles: a red build
on a default branch is something somebody has to go and fix, and a page whose
rows are all chores belongs with the other chores.

Sections are read off the `section` field in `pages.js` **in array order**, and
a heading is drawn wherever the value changes. There is deliberately no second
list of memberships to keep in step — moving a page between sections is moving
it in that array, and the sidebar cannot disagree with the file about where
anything lives. Same reasoning the tab bar is built on.

Collapsed to the rail the headings lose their words and keep a hairline. The
grouping is still information once the labels are gone, and three short runs of
icons read better than twelve in one column.

### Two pages about repos

`repo` is the drilldown — one repo, named in the URL. `repos` is Repo Activity —
every repo at once. They are one letter apart in the path and a section apart in
the sidebar, which is the pair the naming has to survive: the same distinction
runs through Contributor Activity and Contributor Drilldown, and through Org
Search, which is the one page that starts from neither.

### URLs are the names in the sidebar

A page's URL segment is its label, lowercased and hyphenated, and so is a tab's:

```
/pr-analytics/actions-load
/issue-analytics/needs-attention
/contributor-drilldown/Dream-Master/pull-requests
/org-search?q=crash&type=issue
```

Both are **derived** — `slugify(page.label)`, `slugify(tab.label)` — rather than
declared in a field of their own. A slug held beside the label is a second name
for the same thing, and the two only have to disagree once for a link to say
something the sidebar doesn't.

The page **id** is unchanged and is not what you see. It still keys
`PAGE_PANEL`, `DRILL`, `isDrill`, and the `page:` on forty-six modules, none of
which any reader ever meets. Renaming those to change a URL would be a rename
with a blast radius, which is the trade the PR Analytics rename declined — the
slug buys the readable URL without reopening it. `state.tab` likewise still
holds `actions` and `@prs`; only the address bar is spelled in labels.

**Old links still land.** `pageBySlug` answers to the id as well as the slug,
and `resolveTab` takes a module id or an `@group` as well as a tab slug, so
every URL this dashboard has produced — `/analytics/actions`,
`/repo/GT5-Unofficial/@activity`, `/find?q=crash` — still opens the right page
and is rewritten to the current spelling by the canonicalisation `readRoute`
already did. Both halves are derived rather than read off a list of retired
names, the same way the tab consolidation's old ids resolve.

The cost is the obvious one: **renaming a label moves the URL.** The id keeps
the old link working, but a label renamed twice has only its id left. That is
the trade for URLs that never disagree with the nav, and it is worth naming
before somebody renames a page and wonders why a bookmark drifted.

Two things assert what cannot be derived:

- `test/find-route.test.js` checks that no two pages slugify alike, that no
  page's slug is another page's id, and that no two tabs on a page collide.
  Nothing else in the app would notice — one of the two would simply stop
  being reachable.
- The same test checks `web/404.html`'s page list against `PAGES`. That file
  runs before any module loads, so it cannot import the names and has to
  repeat them; it is what decides whether the first segment of a deep link is
  the repo or a page, and it only matters on a user or org site served from
  `/`. A name missing there breaks that link *there and nowhere else*, which
  is the worst shape a bug can have.

### Pages that aren't built yet

A page with an empty `modules` array is a stub. It sits in the sidebar, it
routes, and it draws one dashed card saying so:

```js
{ id: "rulesets", label: "Rulesets", section: ADMIN, icon: `…`, modules: [] }
```

Nothing else has to be told. `tabsFor` finds no tabs so the bar hides itself,
the toolbar gathers no controls so it hides too, `visibleIds` is empty so the
freshness tally counts nothing, and there is no panel to tint a card against.
Filling one in is adding modules to the array; there is no stub to take back
out.

A stub with `locked: true` draws a large lock and "You aren't authorized to
access this resource" in place of the under-construction card. CI Health and
Rulesets carry it. It is a placeholder only — nothing is checked and nothing is
hidden — and it stays until the dashboard has real access control for those
pages to sit behind.

```js
{ id: "rulesets", label: "Rulesets", section: ADMIN, locked: true, icon: `…`, modules: [] }
```

They are in the nav now rather than appearing when they work, because the
sidebar is the map of what this dashboard is going to be. Somebody who can see
that CI Health is coming stops wondering whether they missed it — a nav that
quietly grows an entry every few weeks tells them nothing until it does.

### The landing page

A bare URL lands on **Org Overview**, set by `state.page` in `state.js` rather
than taken from the top of the sidebar. What somebody should read first is a
separate decision from what sits first in the nav, and deriving one from the
other would make reordering the sidebar a change of default that nobody
announced.

Dream Panel was the landing page until Org Overview was built; pointing at it
ahead of time had meant every visit opened on the under-construction card. It
matters for members too: `restrictToMembers()` removes Admin Resources, and
`main.js` used to fall through to the first page with any modules, which was
Issue Analytics by nothing but array order. Org Overview is in Org Analytics,
so a member now lands on it directly.

## Tabs and groups

Every card on an overview grid has a tab that opens it full-width. That 1:1 rule
is why the dashboard is easy to reason about, and it's still the default — but
two things bend it, because taken literally it produced 52 tabs across the
seven built pages, and a tab bar that long is a worse index than the grid it's
indexing.

**A group is several cards under one tab, stacked.** Contributor Drilldown had
Open PRs, Closed PRs and Biggest PRs as three tabs; they're views of one
question and nobody opens one without wanting the others. Groups are declared in
`pages.js`:

```js
groups: [
  { id: "prs", label: "Pull requests", twin: "@prs", count: "cPRs",
    modules: ["cReviews", "cPRs", "cBiggest"] },
]
```

`page.modules` is untouched — it's still the overview grid, same order, same
spans, same twelve-column tiling. A group only affects the tab bar, and it
appears there at the position of its first member, so there's no second ordering
to drift out of sync with the layout. Its own `modules` list is the *stacking*
order, which is deliberately not always the grid's: the grid puts Biggest PRs
before Pull requests to fill a row, but stacked they read best as queue, then
the full list, then the ranking.

`count` names the one member whose badge the group borrows. Summing members
would double-count — Biggest PRs overlaps everything else — and a badge that
disagrees with the lists underneath it is worse than no badge, so a group
without a `count` simply doesn't get one.

**A card can decline a tab** with `tab: false`. `topAuthors` and `topReviewers`
are `contributorRows()` ranked by one column the Leaderboard already has, so
expanding either gives you 25 bars where that tab gives you every column,
sortable. They're worth a glance on the grid and nothing as a tab, so they keep
the card and lose the See all button.

The result is 33 tabs. Dream Panel is untouched: four separate queues, each a
list you act on independently.

### The drilldown groups are the twin map

Each drilldown card names its opposite number with `twin:`, which is what the
contributor/repo toggle follows. Grouping the two pages had to preserve that,
and it turned out the twin map already *was* the grouping — every pair lands in
the same-named group on both sides, and no pair is split across two:

| Contributor | Repo | Group |
| --- | --- | --- |
| `cActivity` | `rActivity` | Activity |
| `cRepos` | `rPeople` | Activity |
| `cCollab` | `rHealth` | Activity |
| `cPRs` | `rBacklog` | Pull requests |
| `cBiggest` | `rGrossing` | Pull requests |
| `cReviews` | — | Pull requests |
| `cIssues` | `rIssues` | Issues |
| `cFiled` | `rIssueTriage` | Issues |
| `cTriage` | `rIssuePeople` | Issues |
| — | `rLabels` | Issues |

Groups carry their own `twin`, so the mode toggle works the same on a group tab
as on a single card. The two pages have to move together for that reason — if
one grouped and the other didn't, the toggle would drop you on Overview half the
time.

### Cards with nothing behind them

Most repos in this org have no issue tracker and most people in it have never
touched a pull request — 237 of 299 and 5,607 of 6,818. Their drilldowns
rendered the cards regardless, four or five in a row each saying its own version
of "nothing here", which buries the two or three cards that do have something to
say and makes the page of a prolific bug reporter look like the page of nobody.

A module declares `empty()` and returns the sentence saying why it has nothing.
Three things follow from a non-null answer:

- **The card isn't drawn**, on the grid or in its tab.
- **The tab says so** — a dashed, dim `none` where the count badge goes, with
  the sentence as its tooltip. It stays clickable, because the tab is how you
  find out the tracker doesn't exist; removing it would hide the answer along
  with the absence.
- **Opening the tab gives you the sentence once**, in one card, instead of four
  times in four.

`emptyReason()` short-circuits while no subject is selected or the drilldown
payload is still loading — every one of these predicates reads the subject, and
before there is one there's no question for them to answer. `renderToolbar` and
`pageBody` both work from `liveMembers()` rather than `tabMembers()`, or a
grouped card's toggle would land in neither of its two homes: the toolbar would
think the tab was still a group while the renderer had reduced it to one card.

**The predicate is the footprint, not the headline count.** `noPRs` on the
contributor page can't just check `totalPRs`: twenty-one people in the store have
approved somebody else's pull request without ever opening one, and their review
history is precisely what their page exists to show. It checks approvals, the
review queue, assignments and the collaboration lists too. One predicate serves
all six PR cards, so "Pull requests: none" means nothing PR-shaped at all rather
than nothing under one of six headings.

Two cards deliberately have no `empty()`. **Health** on the repo page draws CI
and release figures that come from the API rather than the PR store, and those
are true of a repo nobody has ever opened a PR against. **Profile** is the
page's identity card, and a drilldown with no profile at all would be worse than
one whose profile is mostly zeroes — though that card is still ten PR tiles for
an issue reporter, and is the obvious next thing to fix here.

### Sort is per card

`state.sort` is a map of module id to `{ key, dir }`, not one key for the page.
It used to be one key, which worked only because exactly one table was ever
sortable at a time — the overview grid renders every card with
`sortable: false`. A group breaks that: three stacked tables that all have a
`repo` column would have re-sorted together on one click.

Rather than thread an owner argument through the thirty-odd `renderTable` and
`sortRows` calls, `render.js` names the module it's about to call — it's the
only thing that ever calls one — and `table.js` reads it from a render-scoped
variable, cleared in a `finally` so a module that throws can't leave its name
behind. `renderTable` writes that name into its wrapper as `data-sortowner`,
which is how the click handler knows whose sort to change.

### Controls have two homes

A module's `controls` reach the page toolbar whenever it's on screen. Its
`tabControls` are ones that would be clutter above a grid of cards they affect
one of. Its `overviewControls` are the mirror of that — needed on the grid and
not on the module's own tab.

`overviewControls` exists for the two Pulse cards. The card reads one period
against the one before it; the tab is every period side by side, which is a
table a period control cannot change. Pulse's `sub()` is handed the same
`expanded` flag the renderer passes to `render()`, so the caption says "last 6
months vs. the 6 months before" on the grid and "every period side by side" on
the tab, rather than naming a period the tab isn't showing.

Grouping reintroduces that problem one level down: a toggle in the toolbar doing
nothing to two of the three tables under it reads as page-wide and isn't. So
`tabControls` go in the toolbar when the module has its tab to itself, and in
that card's own header when it's sharing. `controlHtml()` in
`module-helpers.js` builds the markup for either home.

**`filter` is the exception, and reaches the toolbar either way.** The other
toggles are one card's opinion about its own rows; `state.filter` is a single
value every table on the page reads, so a search box in the toolbar of a grouped
tab is exactly as page-wide as it looks. It also has to be there, because the
card-header slot renders through `controlHtml()`, which has never known how to
draw a search box — a grouped member declaring `tabControls: ["filter"]` was
getting no box at all, on six tabs.

Fifteen cards use it, all of them for `filter` — the tables whose search box
only makes sense once you're looking at the whole list rather than a seven-row
preview. Open backlog, Actions load and the repo drilldown's Backlog were
declaring it as `controls`, which put a box on the overview that read the
filter nowhere: all three ignore it in their collapsed card and only apply it
to the full table on their tab. A control that can't change what's under it is
worse than no control, because you spend a moment assuming it's broken data
rather than a misplaced box.

Reviews, Pull requests and Biggest PRs were the same mistake in a louder place.
They declared `filter` as `controls`, which put a search box at the head of the
Contributor Drilldown's overview — where eight of the eleven cards below it are
charts, ranked lists and KPI strips that read nothing at all. Typing a repo name
there narrowed three previews out of eleven and left the page looking broken.
They're `tabControls` now, so the box appears on the Pull requests and Issues
tabs, which is where the tables it filters actually live. That's how the Repo
Drilldown had always been built; this is the contributor side catching up.

**The box says what it matches.** It read "Filter by repo, title, or author" on
every page, which is true of the PR and issue tables, false of Label mix — whose
filter only ever looked at the label name — and incomplete everywhere once
labels became matchable. A control naming three fields and matching one reads as
broken data rather than a wrong caption, and sends you hunting for the bug in the
wrong place.

A module lists what it matches in `filterHint`, and the toolbar builds the
placeholder from the **union** across whatever is on screen. Union rather than
"give up unless they agree", because one box really does search all of them: the
repo drilldown's Issues tab holds a table matching titles and a label card
matching labels, and "Filter by repo, title, author, or label" is the honest
description of what one keystroke does to that page.

**Labels are matchable everywhere.** `applyFilter` reads them through `labelsOf`,
which is the one thing that knows all three shapes a label list arrives in: the
drilldown interns them as indexes, the issues panel carries plain names, and the
Dream Panel's PR rows carry `{ name, color }` objects from the search query. So
typing `Mod: GT` narrows the Pull requests table, the filed-issues log and the
Dream Panel's queues alike, without any of them knowing where their rows came
from. The four drilldown tables that show rows a label can be on grew a Labels
column to go with it — unsortable, because a row can carry several and there is
no order over sets that means anything to a reader.

Pull request labels are newer than the ingest, so a store that hasn't had the
backfill run shows an empty column. `prFieldCoverage.labels` is what the PR
tables check to tell "this PR has no labels" from "we have never asked", and the
second one prints the command — the same treatment `reviewRequests` and
`assignees` get.

**`controlsHtml()` is the third home**, and the right one for a control that
belongs to a single card in *both* views: it renders in that card's header on
the overview and on its tab, so it's never somewhere it could be mistaken for
page-wide and never absent when you want it. The Dream Panel's exclusion buttons
were the original case; the Pull requests and Reviews toggles are the newer ones.

The rule of thumb between the three:

| Where it belongs | Use |
| --- | --- |
| Affects the whole page | `controls` |
| Affects one card, and only makes sense expanded | `tabControls` |
| Affects one card, and only makes sense collapsed | `overviewControls` |
| Affects one card, wanted everywhere that card is | `controlsHtml()` |

**The period control is a `controls` entry like any other.** It used to be added
by the toolbar renderer for every page except the Dream Panel and the
drilldowns, on the reasoning that nearly everything reads it. Nearly isn't
every: Open backlog, Label mix, Triage state, Needs attention and Actions load
are all "right now" or "all time" questions with no time axis in them, and on
each of those tabs the control sat there taking clicks and changing nothing.
The drilldowns had always declared it per module for exactly this reason; the
org pages do now too.

Both toggles render from one `seg()` helper and carry the state key they write
in a `data-seg` attribute, so a single `segClick` handler in `events.js` serves
both homes and a third toggle costs a line in `CONTROL_HTML` and a line in
`SEG_KEY` rather than an identical `if` in two listeners.

## Layout

```
src/config.js        tracked labels, thresholds, org — tune here first
src/github/client.js API client: auth, pagination, rate limits, caching
src/panels/          one module per panel
src/panels/grossing.js  shared by analytics and drilldown, owned by neither
src/build.js         runs all panels → data/dashboard.json + data/drilldown.json
src/serve.js         local static server (the page itself now needs the app Worker)
web/index.html       page markup — no logic, no styles
web/styles/          one stylesheet per region of the page
web/js/              frontend (native ES modules, no build step)
data/                generated output — committed on purpose
```

The frontend is plain ES modules loaded by the browser. There is no bundler and
no build step: `web/index.html` links the stylesheets and loads `js/main.js`,
and the browser resolves the rest. Both the local server and the Pages deploy
copy `web/` verbatim, so what you edit is what runs.

```
js/state.js            the single mutable state object, plus its constants
js/format.js           escaping, numbers, durations, dates, entity links
js/charts.js           hand-rolled SVG chart primitives
js/table.js            column definitions, sorting, filtering, table markup
js/data.js             reads dashboard.json: panels, windows, deltas
js/drilldown-data.js   reads drilldown.json: one subject's pull requests
js/issue-data.js       reads drilldown.json: one subject's issues, unpacked
js/versus-data.js      the head-to-head lineup and its metric catalogue
js/contributor-data.js the contributor rows shared by the people modules
js/module-helpers.js   fragments several modules render the same way
js/dream.js            Dream Panel exclusions and By label's columns
js/updates.js          the Dream Panel's Updates card: scan, pins, table
js/updates-calc.js     Gradle file parsers and the Updates comparison, shared
                       with the app Worker
js/pages.js            the twelve pages, the section each sits under, the
                       modules each shows, and its tab groups
js/modules/            one file per page's modules; index.js composes them
                       and derives the tab bar from pages.js
js/paths.js            where the app is mounted, and links into it
js/render.js           sidebar, tabs, toolbar, cards; and the drilldown fetch
js/router.js           path routing, and the back trail behind the drilldowns
js/events.js           every delegated listener
js/scroll.js           keeps scroll positions through a redraw
js/theme.js            dark/light toggle
js/main.js             entry point: boot, /api/whoami, /api/dashboard, first render
js/roles.js            LIVE_PANELS and ADMIN_PANELS, shared with the app Worker
```

```
styles/tokens.css      colours, both themes, and the body grid
styles/sidebar.css     the nav column, and its collapsed rail
styles/layout.css      topbar, tabs, content padding, toolbar controls
styles/cards.css       the twelve-column grid, cards, KPI strips
styles/tables.css      tables and their scroll wrapper
styles/charts.css      avatars, bars, heatmap, chart primitives
styles/drilldown.css   subject header, combobox, paired boxes, head-to-head
styles/pills.css       status pills
styles/dream.css       the Dream Panel's exclusion popup, By label columns and Updates
styles/mobile.css      what changes below 760px — loaded last
```

**Redraws keep their place.** Nearly every click redraws by replacing
markup wholesale, and a replaced list starts back at the top. Wrap the
replacement in `keepScroll(root, paint)` from `js/scroll.js`. It notes every
list inside `root` that has been scrolled, runs `paint`, then scrolls the
matching new list back to where the old one was, along with the page itself.
Lists are matched by tag and classes plus their position among lists with the
same classes, so a redraw that keeps the same layout lands in the same place.
`render()` only does this when the page, tab and subject haven't changed, so
moving to a different page still starts fresh. Any new code that repaints part
of the view with `innerHTML` should go through it too.

Dependencies run one way, roughly top to bottom in that list — `state` and
`format` know about nothing, `main` knows about everything. A module that
renders a card only ever imports helpers, never the renderer that calls it, so
there are no import cycles.

**`data/` is gitignored and no longer written by any run.** It used to be
committed on purpose: with a cron running the build, the git history of
`dashboard.json` was a free time-series of point-in-time values the API cannot
reconstruct later — star counts, CI pass rates, team membership. That was traded
away when the store moved to the Actions cache, because committing meant every
run pushed into an org that broadcasts push events, and because a tracked
`data/` cannot coexist with ingesting private repos. Most historical metrics
*are* reconstructible from `created_at`/`merged_at` timestamps and never needed
it; the handful that aren't now have D1 keeping them instead.

**Six files are still tracked anyway**, because `.gitignore` does not untrack
what was already committed — `dashboard.json` and the two NDJSON stores among
them, 36 MB, last written in August. They are dead weight in every clone, and
`data/ingest/prs.ndjson` predates `NH_INGEST_EXCLUDE`, so it may hold records
for repos the exclusion now withholds from the published site. `git rm --cached
data/` drops them going forward; purging the history is a separate decision.
Both workflow jobs delete `data/*.json` after checkout so that nothing depends
on which answer was chosen.

The practical consequence for a fresh clone: no drilldown data until someone
runs `npm run build`. `Dashboard.command` does that before serving, and the
frontend shows a "run the build" message rather than breaking if the file is
absent, so this only ever surfaces if you open `web/index.html` directly.

## Narrow screens

Below **760px** the sidebar stops being a column and becomes a drawer: fixed
over the page, opened by a hamburger in the topbar, closed by the scrim, the
Escape key, or picking a page — which is what it was opened for. `main` gets
the full width either way, because the drawer is out of the grid entirely.

The open state is one class on `<body>` and nothing else. The CSS decides
whether `nav-open` means anything, so there's no viewport width tested in
JavaScript and nothing to keep in step with the breakpoint if it moves.

The rail is not the mobile answer. Collapsed, the sidebar is 56px of icons —
fine as a sixth of a desktop, a sixth of a phone spent on navigation you look at
twice. `mobile.css` also undoes the collapsed rules outright, because somebody
who collapsed the sidebar on their desktop still has `nh:collapsed` in
localStorage when they open the same page on a phone, and in a drawer that
setting would hide every label.

Everything else follows from the column being the whole viewport:

- **Search boxes lose their minimum width.** 260px and 280px floors on a 320px
  screen is a toolbar wider than the page.
- **The period control shrinks rather than wraps.** Seven buttons have to stay
  on one row: wrapped, a segmented control reads as two separate controls, which
  is worse than small text.
- **KPI strips go two across**, via a container query at 420px like the rest of
  the strip rules — three tiles on a 320px card is six lines of type in a box the
  size of a stamp.
- **See all keeps its border.** It appears on `.card:hover` on a desktop, and
  there is no hover on a touch screen.

Two things were broken at every width and only obvious on a phone. The
all-windows tables — both Pulse tabs, both Profile tabs, and the head-to-head —
were emitted bare rather than through `renderTable`, so they missed its scroll
wrapper: seven period columns overflowed the card, and `.card` is
`overflow: hidden` to clip its corners, so the rest was cut off with no way to
reach it. And the head-to-head's sticky first column only sticks to a
scrollport, which the card isn't. Both are wrapped in `.tscroll` now.

## Tuning

Everything worth adjusting lives in `src/config.js`:

- `TRACKED_LABELS` — which labels get a tab
- `RELEASE_COMMIT_THRESHOLD` — raise it if repos that auto-release on merge are noisy
- `RELEASE_EXCLUDED_REPOS` — repos that never want a release, hidden from that panel
- `STALE_REPO_CUTOFF_DAYS` — skips dormant repos in org-wide sweeps; the main cost lever
- `COMMIT_LOOKBACK_DAYS` — how far back the commit backfill sweeps each repo's history
- `ISSUE_STALE_DAYS` — how long an open issue sits untouched before Triage state calls it stale
- `ISSUE_LABEL_REPO` — the only tracker with per-label trends; Label mix itself opens on every repo
- `CACHE_TTL_MINUTES` — local API response cache

`RELEASE_EXCLUDED_REPOS` takes repo names without the org prefix, matched
case-insensitively. `*` and `?` wildcards work, and a leading `!` re-includes
something an earlier pattern caught:

```js
export const RELEASE_EXCLUDED_REPOS = [
  "GT-New-Horizons-Modpack",  // released out of band
  "Horizon-*",                // all the tooling repos…
  "!Horizon-QA",              // …except this one
];
```

`NH_RELEASE_EXCLUDE=a,b` in the environment adds to that list instead of
replacing it, so CI can suppress a repo without a commit.

Pass `--no-cache` (or `npm run build:fresh`) to bypass the cache.

## Rate limits

GitHub enforces two unrelated limits and they need opposite responses.

The **primary quota** is a budget — 5,000 points an hour. Spend it as fast as
you like and wait for the reset. Nothing in this project comes close.

The **secondary limits** are about pace: concurrent requests, points per
minute, server CPU per minute. Hitting one costs a flat 60-second penalty
regardless of how small the request that tripped it was, and against a limit
like that going flat out is strictly worse than going steadily — a walk that
trips a penalty every fifth request averages twelve seconds a request, where
the same walk spaced a second apart may never trip one.

So `src/github/client.js` starts at zero spacing and widens it by 250 ms every
time a secondary limit is hit, up to three seconds, settling wherever the API
is willing to be talked to. `NH_REQUEST_SPACING_MS` sets a floor for a run that
already knows it will be throttled.

It also prints which limit was hit and GitHub's own message. That matters more
than it sounds: before it did, every throttle looked identical from outside,
and the only way to tell an exhausted quota from a pace limit was to guess.

## Moving into the org

The GitHub API layer is isolated in `src/github/client.js` and reads its token
from `src/config.js`. To cover private repos, swap in a token with full `repo`
scope — no panel code changes. GitHub Pages access control is Enterprise
Cloud only, which is why the dashboard moved to a Worker behind Cloudflare
Access instead.

**Team review requests need this too.** The Reviews card tracks individual
reviewers only: a team request resolves to a `Team`, which carries a name rather
than a login, and expanding one into its members needs org read the current
token doesn't have. Once that's available, `PR_FIELDS` gains
`... on Team { name }` alongside the `User` fragment, and the queue can credit a
request to everyone on the team — or, better, show the team as the row and the
members as the tooltip, since "the whole team was asked" and "you personally
were asked" are different amounts of obligation.

**Team badges want it as well.** `ROSTER` in `web/js/teams.js` is a hand-typed
snapshot of six teams' membership, plus the owner list. Org read turns it into
`organization { teams { nodes { slug members { nodes { login } } } } }` — one
paged query for the whole org — written into the build output and fetched
alongside the rest of the data. Only `ROSTER` changes: `TEAMS` keeps the badge
order and the id-to-image mapping, `teamsOf` keeps its signature, and nothing
in `render.js` moves. Worth keeping the file's shape in mind when editing it by
hand in the meantime.

## Not built yet

- **Reconciling issues, commits, releases and runs.** `reconcile.yml` covers
  pull requests and reviews, and the cron's Dream Panel verify covers the PRs on
  those cards and each repo's latest release. That is where the gap was caught,
  not where it ends. Every D1-backed table is fed by the same forward-only webhook path and
  carries the same exposure: `onIssueComment` in particular issues a bare
  `UPDATE`, so a comment on a PR whose `opened` delivery was lost changes no
  rows and reports nothing. The sweep's shape generalises; each table needs its
  own walk.
- **Per-repo detail beyond PRs and CI** — stars, watchers, open issues, topics.
  None of it is in the ingest store. CI health opened the door to per-repo API
  enrichment, so adding these is now a matter of extending that sweep rather
  than building a new one.
- **Per-workflow CI breakdown.** The Health tab aggregates all default-branch
  runs together, so it tells you a repo is flaky but not which job is at fault.
  That needs an extra request per repo to list workflows.
- **Job-level Actions data.** Jobs per run, per-job duration and per-job
  pass/fail all need `/actions/runs/{id}/jobs` — one request per run, roughly
  1,500 a build even capped at five runs per repo. Actions load reports runs
  instead and says plainly that it can't report jobs.
- **Real billed Actions minutes.** One request to
  `/orgs/{org}/settings/billing/actions`, but it needs `admin:org` and returns
  no per-repo breakdown. It would be worth adding as a single calibration tile
  next to the projection if the estimate ever needs defending.
- **True commit and line counts.** Everything on the dashboard is derived from
  PR diffs, so commits pushed straight to a branch are invisible — Time since
  last update is the one exception, and it only reads their dates, not what they changed.
  `/repos/{org}/{repo}/stats/contributors` would cover them at one request per
  repo, at the cost of `202`-and-retry handling and a top-100-contributors cap.
- **Cross-referenced PRs that didn't close anything.** `closedVia` catches the
  pull request that actually closed an issue, which covers "whose fix landed".
  It doesn't catch a PR that mentions an issue without closing it, or the several
  PRs that touched one before the last did. That needs
  `closedByPullRequestsReferences` or the full timeline, and it's a much larger
  query than one node per issue.
- **Who applied which label, and when.** Labelling is most of what triage
  actually is, and the store can only see the labels an issue ended up with — not
  who put them there or how long it took. Both live in the timeline as
  `LABELED_EVENT`, which is unbounded per issue rather than one node.
- **Comment counts per person.** The store knows who replied *first*, which is
  the number that matters for latency, but not who wrote the other four hundred
  comments on a long thread. That's a paginated connection per issue.
