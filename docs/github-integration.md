# GitHub integration

Mullion can connect to GitHub to surface repo status — open issues/PRs and
CI/Actions workflow status — for any project whose git `origin` points at
github.com. This is one credential per install (Settings → GitHub),
not per-project or per-user: everyone using the dashboard shares the same
connected GitHub identity.

## What you get once connected

- A **Dock widget row** for any project with a github.com `origin` remote,
  showing `owner/repo`, open issue count, open PR count, and a CI status dot
  (success / failure / in progress).
- A **GitHub view** in the right sidebar (open it from the Dock row's GitHub
  chip, the rail's GitHub icon, or by typing "GitHub" in the command palette)
  listing open PRs and issues with links, plus the latest run status per
  Actions workflow. There is no separate grid panel: a saved layout that still
  holds one is closed on load and opens this view instead.
- From a PR's or issue's drill-in in that panel: **comment** on it, **reply to**
  and **resolve** a PR's review threads, and **submit a review** (Comment,
  Approve or Request changes). These are writes; see
  [Sidebar writes](#sidebar-writes-additional-scope-1672) for the scope they need
  and the identity they post as.
- With Task Master on, the PR and issue rows mark who is working them (a blue
  left edge for a task, grey for a hand-started session) and carry the task's
  **quick actions** on hover or focus (always shown on touch): Claim on a ready
  task, Retry on a failed one, Re-review and Approve (it arms first, then
  confirms) on one in review, Open session on one that is running. They are the
  task panel's own handlers and gating; a tracking epic's "approve anyway?"
  opens the task. Each section's **All / Task Master / Manual** filter is applied
  by the server for issues (`GET /api/projects/:id/github/issues?origin=tm|manual`,
  where `tm` is an issue a task tracks): it scans every page, up to the same
  20-page cap as a title search, so a match on a later page is found and the
  section count is the number of matches (a lower bound when the scan stopped
  at the cap). The scanned pages are kept for a minute per repo, query and
  token, so "Load more" and refetches filter them in memory; the match is
  re-applied each time, so a newly queued issue counts at once. The PR count is
  the filtered count too.

Owner/repo is derived by parsing the project's own `.git/config` — no
`git remote` shell-out. Non-github.com remotes (GitHub Enterprise, GitLab,
Bitbucket) and projects with no `origin` at all are silently treated the
same as "no repo detected": no widget, no error.

## Connecting

Settings → GitHub offers two independent ways to connect:

### Personal access token (always available, zero setup)

Create a **fine-grained PAT** with read access to **Contents, Issues, and
Pull requests**, paste it into Settings → GitHub, and click Connect.
The token is validated against GitHub's `/user` endpoint before being
stored, so a malformed or already-revoked token is rejected immediately
rather than failing mysteriously later.

For webhook support the PAT also needs permission to manage repository
webhooks — "Administration: Read and write" for a fine-grained PAT, or
`admin:repo_hook` scope for a classic PAT. Without it the webhook toggle
in Settings turns on but registration fails silently per repo (see
Troubleshooting below).

This is the tighter-scoped option — if you only care about issue/PR counts
and don't need Actions workflow status, a PAT without `Actions: read` still
works, it just leaves the CI dot empty rather than erroring.

#### Task Master (additional scope)

The base scope above is **read-only** and is all the Dock widget/GitHub
panel ever need. [Task Master](tasks.md) is different: claiming a task,
syncing its state back to the issue, and promoting an approved task to a
PR are all GitHub **writes**. If you plan to turn on Task Master — whether
via `MULLION_TASK_MASTER_ENABLED` or Settings → Task Master's "Enable Task
Master" toggle — re-provision the fine-grained PAT with **write** access
to:

- **Issues** — labels (`mullion-claimed`/`mullion-reviewing`/`mullion-done`),
  comments, assigning the task to the connected identity, closing the
  issue on promotion.
- **Pull requests** — opening the promotion PR.
- **Contents** — pushing the task's branch.

A PAT provisioned only per the read-only scope above will connect and work
fine for the Dock widget/GitHub panel, but **403s on the very first Task
Master write** (claiming a task, most commonly). That write is
fire-and-forget with respect to the local row (the task's own status is
never blocked by a GitHub failure), but the failure itself is not silent:
every write failure — including that first claim — is logged server-side
**and** recorded on the task's `githubSyncError` field, rendered directly
in the task detail drawer regardless of the task's status (see
[`tasks-internals.md`](tasks-internals.md#github-sync)). If claiming a task never actually
labels/comments on its GitHub issue, the task itself will say why. If
you're setting this up ahead of time, save yourself that round trip and
provision write access up front.

#### Release (additional scope, #744)

A repo whose `.github/workflows/` includes a `workflow_dispatch`-triggered
release-please workflow gets a **Release** section in the GitHub panel: it
shows the open `chore(main): release` PR (if any), a **Run** button that
dispatches the workflow on demand instead of waiting for the next push to
the default branch, and a **Merge** button gated hard on GitHub's own
mergeability verdict — never a force/override path.

**Run** needs `Actions: write` (classic PAT: the `workflow` scope) on top of
whatever scope you've already provisioned above — none of the read/write
sets do. Without it the button still renders (detecting the workflow only
needs `Actions: read`, already covered by the base scope), but every click
fails; the panel doesn't currently distinguish that from any other dispatch
failure (see Current limitations below — the same gap this doc already
notes for the CI dot). **Merge** reuses whatever write scope Task Master's
own **Pull requests** permission already provisioned above; no separate
grant needed.

**Autorelease (`#744`, [Task Master](tasks.md)'s per-project
`autoTagRelease` setting)** reuses the exact same Merge decision logic as the
button above (`resolveReleaseMerge`, `services/release-merge.ts`), from a
reconciler sweep instead of a click — same token scope as **Merge**, nothing
additional. Unlike **Run**, the sweep never dispatches: a task PR's own merge
is already the push that regenerates the release PR, so the sweep needs no
`Actions: write`/`dispatch`-scoped token at all. See
[Autorelease after tasks land](tasks-internals.md#autorelease-after-tasks-land-744) for
the trigger, the quiet-window batching, and the `workflow_dispatch`-only
degradation (a repo without an `on: push` trigger on its release workflow
never gets a release PR out of a task landing, so the sweep waits forever —
the human still needs the manual **Run** button there).

**Conventional Commits title auto-enable (`project-release-please.ts`).**
Separately from the Release section above, Mullion probes a repo's root for
`release-please-config.json`/`.release-please-manifest.json` via the GitHub
contents API (`detectReleasePleaseConfig`, github.ts) — a repo-root
directory listing, riding the same `contents: read` scope the base read
token already carries, no additional scope needed. Deliberately not the
Actions-workflow detection above: most real release-please repos call an
org-level reusable workflow rather than naming the file
`release-please.yml`/`.yaml`, so that narrower, filename-based check
routinely misses them (see [Task Master's own writeup](tasks.md) of the
incident this fixed). See tasks.md's "Detection and auto-enable" for the
one-shot/human-wins mechanics.

#### Sidebar writes (additional scope, #1672)

The GitHub panel's comment, reply, resolve and review actions are writes, made
with the same **write** token as Task Master and the PR **Squash and merge**
button. That token needs **Issues** and **Pull requests** write access: a
fine-grained PAT set to "Read and write" for both, a classic PAT's `repo`
scope, or a device-flow token (which carries `repo` already). With only the
read-only base scope the panel still shows everything, but each write answers
403 "the connected token lacks write access", and the box keeps your draft.

**Who the write posts as.** Your connected account (device flow or PAT): a
comment, reply, resolve or review from the sidebar is yours, and the PR composer,
the issue comment box and a thread's reply box say so ("Posts as @you"). Only when no account is connected does the write post
as the [GitHub App](#github-app-opt-in-layers-on-top-of-the-patoauth-token)'s bot
(the installation token), and then the sidebar offers **Comment** only: an
Approve or Request changes must be your own verdict, not the App's, so the
server refuses it (409). There is no silent fallback
from your account to the App: if GitHub refuses your token's write the box says
so rather than posting as the bot. Merging, labelling an issue for Task Master, updating a PR branch, release
runs, the issue list and the scaffold push are your actions too and run as your
account; with none connected they answer "GitHub is not connected" rather than
falling back to the App. Task Master, the pollers and the review relay keep the
App identity. GitHub also does not let a pull request's author
approve it or request changes on it, so **Approve** and **Request changes** are
hidden on a PR you opened; **Comment** always works.

**Whether your token can write here.** The PR and issue detail also say whether
the connected token can write to the repo, so the box warns before a post fails:
a classic or OAuth token is judged by its scopes (`repo`, or `public_repo` on a
public repo) and by `GET /repos/{owner}/{repo}` (a 404 means it cannot see the
repo; a 403, which may just be a rate limit or SSO, stays unknown). Then the "Posts as" line says the token can't write here, with a pointer to
Settings → GitHub, and the post buttons are disabled; **Resolve** needs push access
too, unless you are the PR's author. A fine-grained token carries no scopes and
its grants cannot be introspected, so `canWrite` stays unknown and posting is not
disabled (GitHub's refusal still shows if a post fails); its push access is still
read, so Resolve can be disabled for it. Reconnecting a token clears the answer. The answer is cached for ten
minutes per repo.

### Device flow ("Connect with GitHub" button, opt-in)

This requires one-time setup by whoever operates the Mullion instance:

1. Register a **GitHub OAuth App** at
   [github.com/settings/developers](https://github.com/settings/developers)
   and enable **Device Flow** for it. (This is a classic OAuth App, not a
   GitHub App.)
2. Set `GITHUB_OAUTH_CLIENT_ID` to that app's client id in the **primary's**
   environment and restart. This is a public identifier, not a secret —
   safe to bake into the built frontend bundle or a log line, unlike
   `DB_ENCRYPTION_KEY`. (Agent hosts never need this —
   GitHub integration is primary-only, same as the rest of the DB.)
3. Settings → GitHub now shows a "Connect with GitHub" button. Click
   it, and follow the device code / `github.com/login/device` flow shown in
   the modal.

Device-flow tokens use OAuth scope `repo` — broader than the fine-grained
PAT path above — because GitHub OAuth Apps don't offer a finer-grained
classic scope for read-only repo access, and (unlike a GitHub App's
user-to-server token) they don't expire, so there's no refresh handling to
build. If scope minimization matters more to you than one-click connect,
use the PAT path instead.

`repo` already includes read+write on issues, pull requests, and contents,
so a device-flow token works for [Task Master](tasks.md) out of the box —
no re-provisioning needed the way a read-only fine-grained PAT requires
(see Task Master (additional scope) above).

Only one device-flow attempt is in flight per install at a time; starting a
new one supersedes any pending attempt.

### GitHub App (opt-in, layers on top of the PAT/OAuth token)

Everything above — the PAT and device-flow paths — is a **classic OAuth
App**, not a GitHub App (see the note above). This section is a deliberate,
narrower-scoped addition on top of that connection, not a replacement for
it: a genuine GitHub App. **Who is acting decides the identity**: what you do
yourself (sidebar issues, PRs, comments, merges, release runs) uses your
account; the App serves Task Master and status checks. It is used for both [Task Master](tasks.md)'s own writes
(sync comments/labels, PR promotion, the branch push, issue ingest) and,
read-only, for the base GitHub integration's own polling (repo-status
widget, PR/CI poller). Everything else — including webhook registration,
which has no App-token equivalent (a GitHub App doesn't create per-repo
hooks, it receives events by installation) — keeps using the PAT/OAuth
token unconditionally.

Configuring one:

1. Register a **GitHub App** at
   [github.com/settings/apps](https://github.com/settings/apps) (or your
   org's equivalent) with **Issues: Read & write**, **Pull requests: Read &
   write**, **Contents: Read & write**, **Actions: Read & write** (#744 —
   `Read-only` covers the CI dot and repo-status widget, but not
   dispatching the release-please workflow), **Checks: Read-only** and
   **Commit statuses: Read-only** (#1672 — CI that isn't GitHub Actions; see
   the **checks-read** set below, which also needs Contents: Read-only, covered
   by the Read & write above), and **Metadata: Read-only**
   permissions. No webhook subscription is needed here — that's the
   classic-App webhook path above.
2. Generate a private key for it and install the App on whichever
   repositories/orgs it should cover.
3. `PUT /api/integrations/github/app` with `{ "appId": "<numeric App id>",
"privateKey": "<PEM contents>" }`. Before persisting, the backend verifies
   the pair against GitHub's own `GET /app` — a genuine `401` (the key
   doesn't work) or a mismatched App id in the response (the key works, but
   for a _different_ App) is rejected with `400`, nothing stored. A
   response the backend can't get at all — a timeout, a `5xx`, or another
   `4xx` like a secondary rate limit — is treated as "GitHub had a bad
   moment," not "this credential is wrong": the App is still persisted, and
   the response reports `{ "verified": false, "warning": "..." }` instead
   of failing the request outright. On success the response is `{
"verified": true, "appSlug": "...", "keyFingerprint": "..." }`. Stored
   encrypted at rest, independent of the PAT/OAuth token — configuring one
   doesn't disturb the other. `DELETE /api/integrations/github/app` clears
   it. Settings → GitHub shows whether an App is configured,
   its App id, installation count, and the current key's fingerprint —
   never the private key itself, which no endpoint echoes back.

Once configured, a call for `owner/repo` mints a short-lived (~1h)
installation token scoped to exactly that repository and one of the
permission sets — never the App's full installation grant, and never bound
to a single issue (a GitHub App installation token can't scope to an
individual issue, only a repository):

- **write** — Issues, Pull requests, Contents — used for Task Master's own
  writes and its issue-label ingest reads.
- **read** — Actions, Metadata, Pull requests — used for the repo-status
  widget and PR/CI poller. Deliberately excludes `administration`.
- **issues** — Issues, Pull requests, Metadata (all read) — used only to
  list a repo's open issues for the sidebar's Issues count (`GET
/repos/{owner}/{repo}/issues`). A token without Issues access gets only
  the PRs back, which is why this isn't folded into **read**: adding
  `issues` there would 422 every read mint on installs not yet re-approved
  with Issues. Pull requests rides along because that same call also
  supplies the open-PR entries. Until the App registration is re-approved
  with Issues read, this scope's mint fails. `resolveGitHubToken` then returns
  the shared PAT if one is configured (so the list still populates), and
  otherwise the call falls back to the read token, which can't see issues:
  the sidebar then shows "The GitHub token can't list issues". To fix that,
  re-approve the App's new permission in its GitHub settings (Settings →
  Developer settings → GitHub Apps → Permissions & events → Repository
  permissions → Issues: Read-only), then accept the update on the
  installation.
- **dispatch** (#744) — Actions: write, Metadata — used for the
  release-please "Run" trigger (`POST .../actions/workflows/:id/dispatches`)
  and for Task Master re-running a red check's failed Actions jobs (its own
  retries and a human's **Re-run failed jobs** button)
  (`POST .../actions/runs/:id/rerun-failed-jobs`, `rerunFailedJobs`). Both need
  `actions: write`, a permission none of the other sets grants. An install that
  has not accepted it 403s the re-run, which Task Master reads as a refusal and
  parks the task for a human. Deliberately its own set rather than folded into `write`: Task
  Master's ordinary issue/PR/push writes have no business holding an
  Actions-write scope.
- **checks** — Checks: write, Metadata — used only for the Hermes review
  protocol's in-flight marker, which is a check run on the reviewed commit
  (`POST /repos/{owner}/{repo}/check-runs`). Writing one needs `checks:
write`, a permission none of the other sets grants, so it is its own set
  rather than a widening of `write`. **Unlike the other sets there is no
  PAT/OAuth fallback:** GitHub only lets a GitHub App create check runs ("You
  must authenticate via a GitHub App"), so a user token would be refused every
  time. Without an App that is installed on the owner and has been approved for
  Checks: Read & write, the relay skips the marker — the review itself still
  runs, but the repository's own review workflow cannot see it and may start a
  second one. Mullion says why instead of failing quietly: the review
  response, `review status` and Settings → Review relay → Recent reviews carry
  a `marker` with a reason (`app-not-configured`, `not-installed`,
  `permission-not-granted`, `mint-failed` or `write-failed`), and Settings →
  GitHub → GitHub App shows the last failure. To fix it on the App
  itself: Settings → Developer settings → GitHub Apps → Permissions & events →
  Repository permissions → Checks: Read & write, then accept the update on the
  installation. (Reading check runs, which the relay does to continue a PR's
  session, works with any token.)

- **git-read** — Contents: read and Metadata: read, used for Mullion's own
  `git clone` and `git fetch` (managed checkouts, task branch fetches). The
  **read** set has no Contents, so GitHub would answer a private repository with
  "Repository not found". An installation without Contents falls back to the
  PAT for these calls only.

- **checks-read** (#1672) — the **read** set plus Checks: read, Commit
  statuses: read and Contents: read — used for the PR reads that select the
  head commit's
  `statusCheckRollup` (the PR poller's review-state enrichment, which feeds the
  PR list's CI dot, and the PR drill-in) and for Task Master's check-run reads.
  **Auto-approve on a private repository needs Checks: read:** the **read** set
  cannot list its check runs (403), so an approved task is held until the
  grant is approved. Public repositories are readable without it. With only the
  **read** set, that rollup sees just the Actions check runs; a third-party CI's check runs need Checks:
  read, and a commit status (posted through the statuses API, the way many
  external CI services report) needs Commit statuses: read. On a private
  repository, GitHub's GraphQL API returns commits only to a token with
  Contents: read; without it the head commit's rollup and each review's commit
  id are missing. It is a separate
  set, not three more keys on **read**, so an installation that hasn't
  approved them yet 422s this mint alone. **It has no PAT fallback:** a
  failed mint keeps the App's own read token for those reads, which is
  exactly the Actions-only CI of before, rather than moving the PR reads to
  the PAT. To see non-Actions CI on such an install, re-approve the App:
  Settings → Developer settings → GitHub Apps → Permissions & events →
  Repository permissions → **Checks: Read-only**, **Commit statuses:
  Read-only** and **Contents: Read-only** (or higher), then accept the update
  on the installation. The failed mint
  is negative-cached like any other scope, so the change shows up once that
  cache entry expires (or after a restart). **One missing permission of the
  set fails the whole token** (Checks: read granted but Commit statuses not is
  enough), and GitHub does not say which one, so Mullion reads the
  installation's granted permissions and names the missing ones in a warning
  (at most once an hour per owner).

The sets are minted and cached independently, so an installation that only
granted the write set (e.g. one approved before Actions/Metadata were added
to the App definition) still gets Task Master's writes covered while the
read- and dispatch-scoped calls fall back to the PAT (the checks set is the one exception, above). If the App isn't
installed on a given `owner`, a mint 422s because the installation never granted that
permission set, or the mint fails outright (a transient GitHub outage), the
call transparently falls back to the PAT/OAuth token instead of failing
outright. The fallback itself is quiet — it's a debug/warn server log
line, not something surfaced on the task — because it's the expected
steady state for any repo the App simply isn't installed on, or any
installation that hasn't re-approved a widened permission set. Only a
_subsequent failure of the fallback write itself_ (e.g. the PAT also
lacking scope) reaches the task's `githubSyncError` field, the same way
any other write failure does (see [`tasks-internals.md`](tasks-internals.md#github-sync)). A
"not installed on this owner" or "permission denied" result is itself
cached for the same ~1h per repo _and_ per flavor, so installing the App on
a new owner (or re-approving a widened permission set) and expecting the
very next call to pick it up won't work — re-`PUT` the App config (even
with unchanged values, or via Settings → GitHub → **Rotate
key** with the same key pasted back in) flushes both caches immediately
instead of waiting out the hour. Because the `PUT` now makes a live call to
GitHub (see above), this workaround itself degrades gracefully during an
outage: the caches still flush (`setGitHubApp` runs either way), just with
`verified: false` in the response rather than a confirmed check.

#### Rotating the private key

GitHub allows up to 25 active keys per App at once specifically so a
rotation never has a gap where nothing works — use that. There is no
separate "rotate" endpoint; `PUT /api/integrations/github/app` is both
"configure" and "rotate," and Settings → GitHub → **Rotate
key** is the same request with the App id prefilled.

**Planned rotation:**

1. On GitHub, generate a **new** private key for the App. Don't delete the
   old one yet.
2. `PUT` the new key to Mullion (or use Settings' **Rotate key**). Confirm
   the response's `keyFingerprint` matches the fingerprint GitHub shows for
   the new key on its own App settings page.
3. Only now delete the old key on GitHub. Deleting it first would 401 every
   mint in the gap before step 2 lands.

Step 1–2's overlap window (old and new key both active on GitHub, only the
new one configured in Mullion) is the normal case GitHub's own multi-key
support exists for — but Mullion's JWT signing
(`signAppJwt`, `src/services/github-app.ts`) is deliberately single-key
only and sends no `kid` header claim, and that function's own doc comment
flags the multi-key window as a real-but-untested edge: GitHub's docs
don't state whether `kid` is required once an App has more than one active
key, so a mint during the overlap _could_ 401 and silently fall back to
the PAT rather than being confirmed to work. If a mint does fail during
this window, that's the edge case in question — see that comment before
assuming it's a Mullion bug.

**Suspected compromise** — invert the order: delete the key on GitHub
immediately, accept that installation-token mints fail and every call
falls back to the PAT/OAuth token until step 2, then `PUT` the replacement.

**What rotation does and doesn't do.** `PUT`ting a new key immediately
flushes every cached installation token and installation-id lookup for
this App (`clearInstallationTokenCacheForApp`), so Mullion stops _serving_
tokens minted under the old key right away. It does **not** revoke
already-minted tokens at GitHub's end. Installation access tokens are
independent, opaque credentials, not something GitHub invalidates as a
side effect of a key change — an installation token handed out moments
before rotation stays valid there for up to its own ~1h lifetime no matter
what happens to the key that signed the JWT which minted it, and deleting
the old key on GitHub doesn't change that either (it only stops _future_
JWTs from working, per GitHub's own docs on managing App private keys).
The only way to invalidate a specific already-issued token immediately is
`DELETE /installation/token`, called with that token itself — Mullion
doesn't do this today (a deliberate scope decision: the caches hold the
tokens, so it's feasible, but it would turn a synchronous cache flush into
a background sweep of `DELETE` calls with its own partial-failure mode). If
that ~1h residual window is unacceptable for a specific suspected
compromise, GitHub's own installation-suspend
(`PUT /app/installations/:id/suspended`, called with the App's own
credentials — GitHub's docs describe this as an App-owner/manager action,
not something available from the installing account's own Settings UI)
blocks that installation from the GitHub API immediately. GitHub's docs
don't explicitly say whether an already-issued installation token stops
working the moment an installation is suspended, or only future API calls
against it stop being authorized either way — confirm this against
GitHub's current documentation before relying on it as a guaranteed
immediate revocation, rather than trusting this paragraph's characterization
of it.

### Reviewer App (opt-in, a second identity — #737)

The GitHub App above and the review-agent PR review [Task Master](tasks.md)
posts (`createPullRequestReview`, `src/services/github-write.ts`) share the
same identity: the App that opens the draft PR is the same App that reviews
it. GitHub rejects both `APPROVE` and `REQUEST_CHANGES` from a PR's own
author with a 422, so that review is always `event: "COMMENT"` — it can
never gate merge, no matter how a repo's branch protection is configured.

A **second, separately-registered GitHub App** — used for nothing except
submitting that review — fixes this: as a distinct identity, its review can
be `APPROVE`/`REQUEST_CHANGES`, which a required-approving-reviews branch
protection rule can count. Entirely optional and independent of the primary
App above — configuring one, the other, both, or neither are all valid
states. With no reviewer App configured, every review keeps posting as
`COMMENT` exactly as it does today.

**The permission grant is load-bearing, not just least-privilege hygiene.**
Confirmed empirically against a real repo (a throwaway public repo with a
`required_pull_request_reviews` rule, `required_approving_review_count: 1`):
a second App's `APPROVE` only counts toward that numeric rule if the App
also holds **Contents: Read & write**. An otherwise-identical App scoped to
just `Pull requests: Read & write` + `Metadata: Read-only` posts a real,
visible `APPROVED` review, but GitHub's own `reviewDecision` for the PR
stays `REVIEW_REQUIRED` and `mergeable_state` stays `blocked` — the review
simply isn't counted. Isolated against a `github-actions[bot]`-style default
token was not part of this test; what was directly compared, on the same
PR, was the same mechanism (an App's installation-token review) with two
different permission grants. Granting `Contents: Read & write` and nothing
else changed flipped the same PR to `reviewDecision: APPROVED` /
`mergeable_state: clean`. The likely reason: GitHub derives a reviewing
App's effective repository permission level (used to decide whether its
review counts as a _collaborator_ approval) from the App's overall granted
permissions, not from the narrower per-call token scope Mullion actually
requests when minting (`REVIEW_PERMISSIONS` in `github-app.ts` still only
asks for `pull_requests: write` + `metadata: read` — that stays as-is; the
fix is only in what the App is registered with on GitHub, not in what
Mullion requests at mint time).

Configuring one:

1. Register a **second GitHub App** at
   [github.com/settings/apps](https://github.com/settings/apps) — genuinely
   a different App from the one above, not the same App reused. Grant
   **Pull requests: Read & write**, **Metadata: Read-only**, and
   **Contents: Read & write**. That last one is not optional — see above;
   without it, every review this identity posts is real but silently
   uncounted. It still gets no Issues grant: this identity only ever calls
   `createPullRequestReview`.
2. Generate a private key for it and install it on the same
   repositories/orgs as the primary App.
3. `PUT /api/integrations/github/reviewer-app` with the same
   `{ "appId": "...", "privateKey": "..." }` shape and the same live-verify-
   before-persist behavior as `PUT /api/integrations/github/app` above —
   see that section for the full verified/unreachable/rejected response
   contract, which this route shares byte-for-byte. **One additional
   check**: a `400` if `appId` matches the primary App's currently-configured
   id — configuring the same App as its own reviewer would silently
   reintroduce the exact 422 this mechanism exists to route around, so it's
   caught at config time instead of surfacing later as a mysterious
   COMMENT-only review. `DELETE /api/integrations/github/reviewer-app`
   clears it. Settings → GitHub shows a second "Reviewer App"
   card, identical in shape to the App card above (App id, installation
   count, key fingerprint, rotation date) and rotated the same way.
4. Optional: give it a distinct avatar so its reviews are visually
   distinguishable from the primary App's in a PR's timeline.
   `docs/assets/github-reviewer-app-logo.png` is a variant of Mullion's own
   tile-grid mark — same geometry, recolored to indigo with a diagonal
   accent pair (standing for the two verdicts this identity can cast) —
   ready to upload as-is under the new App's Display information → Logo.
   Its artwork fills the canvas edge-to-edge, matching `icon-512.png`'s own
   geometry — GitHub's circular crop will clip each tile's outer corner
   slightly, the same tradeoff the app's own icon already accepts
   elsewhere. Set the App's background color to `#eef1ef` to match the
   thin transparent margin. The SVG source is alongside it if you need to
   re-export at a different size.

**Wired up and live.** Once a reviewer App is configured, the review agent's
own verdict maps straight onto a gating event on `createPullRequestReview`
(`src/services/github-write.ts`), posted from the reviewer identity via
`resolveReviewerToken` (`src/services/github-integration.ts`):

- review agent verdict `clean` → `event: "APPROVE"`
- review agent verdict `changes-requested` → `event: "REQUEST_CHANGES"`
- verdict missing/inconclusive → `event: "COMMENT"` (unchanged — same as
  with no reviewer App configured at all)

This posts while the PR is still in Task Master's draft state — confirmed
(same real-repo test as above) that a draft-era review survives
`markPullRequestReadyForReview`'s flip to ready, and that GitHub gates on
the _latest_ review per reviewer: a reviewer App's fresh `APPROVE` supersedes
its own earlier `REQUEST_CHANGES` on the same PR without needing dismissal
or an admin grant. `attemptMerge`'s `"blocked"` handling
(`src/services/task-merge-blocked.ts`) uses this — when a later Mullion-pushed
update (an auto-rebase, a "branch is behind" update) dismisses an
already-counted approval (also confirmed directly: the dismissed review
object flips to GitHub's own `DISMISSED` state), it re-asserts a fresh
`APPROVE` from the reviewer identity rather than leaving the task stranded,
bounded by pushes to the head branch via `lastReassertedSha` — never a spin.

**No PAT fallback, ever** — unlike `resolveGitHubToken`, `resolveReviewerToken`
never falls back to the shared PAT/OAuth token. Falling back would hand a
gating review to the primary identity, reintroducing the 422-from-the-
PR's-own-author problem this whole mechanism exists to avoid. Not
configured, not installed on this particular owner, or a mint failure all
mean the same thing: that round's review quietly downgrades to `COMMENT`
from the primary identity, logged at `debug`, never surfaced as a
`githubSyncError` — the same "this is the expected steady state for a repo
the reviewer App isn't covering" posture `resolveGitHubToken` already has
for the primary App.

A reviewer App is **not** a substitute for a CODEOWNERS entry — a GitHub App
can't be a CODEOWNER. It can only satisfy a branch protection rule's numeric
"required approving reviews" count, and only when granted `Contents: Read &
write` per above. See [`tasks-internals.md`](tasks-internals.md#merge-on-approve) for what this
means for merge behavior once branch protection actually requires an
approval, and what an operator needs to turn on for any of this to matter:
with no `required_pull_request_reviews` rule on the target branch, a
reviewer App's `APPROVE` still posts but satisfies nothing, and a task never
reaches `mergeable_state: "blocked"` for review reasons in the first place.

## Watching a pull request from a session (#3982)

Only Task Master tasks are sent back to work by a red check or a review. An
ordinary session can ask for the same: turn on its **watch**, and Mullion tells
it when the pull request on its branch changes, so it need not poll by hand.

- **Turn it on** from the session itself: the `watch_pull_request` MCP tool
  (`{enabled: true}`), `mullion session watch-pr on|off`, or the control-socket
  op `sessions.watch_pr`. These act on the calling session only. From the
  dashboard, toggle **Watch pull request** in the pane actions menu or the
  session row menu (shown for agent sessions with a matching open PR that are
  not Task Master sessions); while watching, the session row shows a small eye
  indicator. Anything with the dashboard's credentials can also
  `PATCH /api/sessions/:id` with `{"watchPr": true}`; the flag comes back as
  `watchPr` in the session row. A Task Master session cannot watch (409): its
  own loop handles its PR.
- **What wakes it:** the poller's transitions for the PR whose head branch the
  session has checked out: CI failed, merge conflicts, a review submitted, new
  comments, merged, closed. A merge or close that nobody saw through the poll is
  still found, because a PR that vanishes from the open list is looked up. Local
  and remote-host sessions both work (a remote one's branch is read on its host).
- **How it arrives:** one `system` message in the durable message queue, typed in
  once the session is idle. Transitions that arrive while it is still queued are
  folded into it, and a check that goes green again before delivery takes its
  own "CI failed" back out (a message left empty is cancelled, and its wake-up
  and the spacing of the previous wake are given back). Turning the watch off
  cancels a wake-up that is still queued.
- **What it contains:** only values Mullion generates: PR number, `owner/repo`,
  what happened, counts (new comments, unresolved threads) and the PR's URL. It
  never carries a PR title, branch name, check name, review verdict or comment
  text, so nothing a third party wrote reaches the agent's prompt; it tells the
  agent to read the details with `gh`.
- **Limits:** a new wake-up is not tried earlier than 2 minutes after the
  previous one (a flapping check is coalesced rather than answered each time), at
  most 10 wake-ups per watch (the 10th message says the watch is over), and a
  merge or close ends the watch with a final message. Turning the watch on again
  starts a fresh count; turning it on while it is on does not.
- **No browser needed:** the poller runs from the server and a webhook marks the
  repo dirty whether or not a dashboard is open, so a watched PR is followed
  with no browser open.

## Webhook delivery

Once connected, the backend polls GitHub for repo status. Enabling webhooks
replaces the fixed 60s poll cycle with push delivery: GitHub POSTs events
to your Mullion instance, and the poller adapts to a slower, rate-limit-
friendly quiet cycle after a webhook confirms there's nothing new.

Webhooks are opt-in. Enable them in Settings → GitHub and
set `MULLION_WEBHOOK_BASE_URL` (see Configuration below). When enabled, the
backend registers a webhook on every connected repo that has a github.com
origin, using the stored PAT/OAuth token, subscribed to `pull_request`,
`push`, `issues`, `workflow_run`, `release`, and `issue_dependencies`
(`#667` — see the Task Master paragraph below for what that last one
drives). A project added, or re-pointed at a different repo, after
webhooks are already enabled gets a hook immediately too —
`routes/projects.ts`'s create/update handlers register one the same way
`enableWebhooks` does — with a periodic reconciler (every 6h, plus a pass
shortly after boot) as a backstop for anything that path doesn't cover (a
project added by direct DB write, a seed script, or while the primary was
down; a registration attempt that failed outright; **or, since `#667`, a
hook whose subscribed-event list is behind the one this version of Mullion
registers** — the reconciler diffs on `eventsVersion`, not just presence,
so a hook registered by a version of this install that predates an
event-list change re-registers automatically within one reconcile pass,
no manual re-enable needed). Deleting a project unregisters its hook.

Re-enabling webhooks (or the reconciler repairing a missing registration)
updates an already-existing Mullion hook's secret in place rather than
skipping it — this is what keeps a locally-stored secret and the one
GitHub's hook actually signs with from diverging after a restart with no
`MULLION_WEBHOOK_SECRET` set (each such restart would otherwise mint a
fresh local secret while the live hook kept the old one, silently 401ing
every delivery afterward).

Settings → GitHub shows how many repos currently have a
live registration (`webhookRegisteredCount`), read from the same
per-project registration record the reconciler diffs against.

### How it works

Projects that resolve to the same `owner/repo` (compared case-insensitively)
share one GitHub webhook. A delivery is still broadcast to every matching
project, but only the oldest creates tasks from `issues` events (#2233).
Deleting one of those projects leaves the hook in place; it is removed only
when the last project on the repo is deleted (#2251).

When a webhook-enabled event occurs on GitHub (PR, CI run, issue, push,
etc.), GitHub sends an HTTP POST to
`MULLION_WEBHOOK_BASE_URL/api/webhooks/github`. The backend verifies the
payload via HMAC-SHA256 and forwards relevant updates to connected
frontends via a WebSocket channel (`/ws/github`). Deliveries are only
verified — and therefore only acted on — while webhooks are enabled; a
secret left over from a previous enable no longer verifies anything once
disabled.

`/ws/github`'s wire contract, unlike [`/ws/tasks`](tasks.md#the-task-board)
(which pushes every task event install-wide with no handshake): a client
sends `{"type": "subscribe", "projectId": <number|string>}` per project it
wants events for — one socket can subscribe to several projects — and the
server pushes the matching `GitHubWSEvent` (`pr`/`issue`/`ci`/`release`/
`push`, see `github-ws-broadcast.ts`) to every socket subscribed to that
`projectId`. `{"type": "unsubscribe", "projectId": …}` (#1672) drops that one
project from the socket, which stays open for the others (the frontend sends
it when the last view of a project unmounts); closing the socket clears all
of its subscriptions.

Task Master shares this same delivery path (`#490`): a `labeled`/`opened`
issue event drives ingest immediately (`opened` is needed too — an issue
created _with_ the task label already on it fires `opened`, never
`labeled`), a `closed` event syncs the linked task to `done` immediately,
and an `unlabeled` event of the task label fails a `backlog`/`ready` task
(reversible via Retry) or leaves an already-claimed one alone — all three
using the exact same logic the poll-based watcher's own read-back uses
(`upsertIssueTask`/`syncClosedIssueToLocal`/`syncUnlabeledIssueToLocal`),
so the two paths can't produce different results for the same issue. This
is additive to, not a replacement for, the poll-based watcher described in
[`tasks.md`](tasks.md#task-model) — which keeps running as the fallback for
any install without webhooks enabled, or (per-repo, briefly) for a project
added after webhooks were already turned on, until the create/update
handler's immediate registration or the periodic reconciler catches up
(see the registration paragraph above).

Dependency-aware claiming (`#667`, see
[`tasks-internals.md`](tasks-internals.md#dependency-aware-claiming-667)) rides the same
webhook two ways: an `issue_dependencies`/`blocked_by_added` or
`blocked_by_removed` delivery re-checks the blocked task's own dependency
state immediately, and a `closed` delivery for an issue with dependents
(`issue_dependencies_summary.blocking > 0`) re-checks each of them via
`GET .../dependencies/blocking` — the latter is what makes a landed
blocker unblock its dependents in ~1s instead of waiting for the next poll
tick. Both are fire-and-forget, same posture as the rest of this section;
a failure just leaves the affected task's dependency state as it was until
its next check.

The adaptive poller continues as a safety net.

#### Polling

Each repository has its own due time, and one sweep refreshes only the
repositories that are due (once each, however many projects share one). Sweeps
never overlap.

| Repository                                                      | Interval (default)     |
| --------------------------------------------------------------- | ---------------------- |
| active: an open PR, or activity in the last 2 minutes           | 15s                    |
| active, but no webhook for `GITHUB_POLL_STALE_THRESHOLD`        | twice the active (30s) |
| quiet, and a webhook has been received since the server started | 5 minutes              |
| quiet, no webhook seen                                          | 60s                    |

Silence alone never makes a quiet repository faster. A repository is refreshed
about 2 seconds after (a debounce, and only that repository):

- a webhook that can change its PR list, CI or reviews, or
- Mullion's own write to one of its pull requests or workflow runs (open, merge,
  close, update branch, review, re-run).

The project list is re-read at least every quiet interval, so an added, removed
or re-pointed project is picked up without a restart. At startup, repositories
start 2 seconds apart. A failed refresh is rescheduled like a successful one. A
cached PR status is marked `stale` once it is older than its own repository's
interval.

The open PR list, the runs of each head commit and the runs of the default
branch are conditional requests (`If-None-Match`): an unchanged answer is a 304,
which does not count against the rate limit. Stored answers are keyed by
endpoint and token identity (not token text, so a renewed installation token
keeps using them). The default branch's name is cached for an hour.

### Delivery options

Choose **one** of the following methods to make your Mullion instance
reachable from GitHub.

#### Option A: Public Traefik route (recommended for production)

Add a dedicated webhook endpoint to your Traefik configuration:

```yaml
# traefik-dynamic.yml
http:
  routers:
    mullion-webhooks:
      rule: "Host(`hooks.yourdomain.com`) && PathPrefix(`/api/webhooks/github`)"
      service: mullion
      middlewares:
        - chain-public # optional rate-limiting, no auth
  services:
    mullion:
      loadBalancer:
        servers:
          - url: "http://localhost:3000"
```

`3000` above is `PORT`'s own default (`src/plugins/env.ts`) — use whatever
you've actually set it to; `deploy/traefik-dynamic.yml`'s own template
points its example service at `http://127.0.0.1:3450` instead, so match
whichever value your `.env` actually sets `PORT` to, not either example
literally.

Set `MULLION_WEBHOOK_BASE_URL=https://hooks.yourdomain.com` in the Mullion
environment. The `deploy/traefik-dynamic.yml` template includes a
commented-out webhook router ready to use.

#### Option B: smee.io tunnel (recommended for development)

For local development or hosts without a public IP:

1. Install the smee client: `npm install -g smee-client`
2. Start the tunnel:
   `smee --url https://smee.io/YOUR_CHANNEL --path /api/webhooks/github --port <PORT>`
   (your instance's own `PORT`, default `3000`)
3. Set `MULLION_WEBHOOK_BASE_URL=https://smee.io/YOUR_CHANNEL` in the
   Mullion environment.
4. The smee client forwards POSTs to your local instance.

#### Option C: Authentik / reverse-proxy gateway

If you already expose the main Mullion frontend via Authentik, you can
expose the webhook endpoint through the same route by adding an exception
for `/api/webhooks/github` in Authentik's protected paths. The endpoint
performs its own HMAC verification and does not require app-level auth.

### Troubleshooting webhooks

- **Webhook registration fails**: Ensure the PAT has `admin:repo_hook`
  scope.
- **Webhook not received**: Check Traefik/smee connectivity. Verify
  `MULLION_WEBHOOK_BASE_URL` matches what GitHub will POST to.
- **HMAC verification fails**: Check that `MULLION_WEBHOOK_SECRET` matches
  between the Mullion backend and the GitHub webhook configuration. If
  auto-generated, the secret is stored in the DB — to regenerate, disable
  and re-enable webhooks from the Settings UI.

## Connection recovery

GitHub API calls use their own HTTP/1.1 connection pool
(`src/services/github-connection.ts`). If its connections break, retries reuse
them and keep failing, so Mullion replaces the pool itself; no restart is
needed.

- A failure is a timeout or network error. Any HTTP response, including 403,
  429 and 5xx, counts as reaching GitHub.
- After 5 consecutive failures the pool is replaced. While failures continue it
  is replaced at most once every 60 seconds.
- Replacing the pool aborts requests still in flight on it. Reads are retried
  as usual; writes (`POST`, `PATCH`, `PUT`) are not, as with any timeout.
- The server log has one `warn` per replacement and one `info` when GitHub
  answers again.

The device-flow login calls to github.com do not use this pool.

### Dashboard warning

Once GitHub API calls have been failing without any response for 2 minutes, the dashboard shows
one warning above the workspace: "GitHub unreachable since HH:MM. Pull
requests, reviews and issue sync are delayed and will be retried." Clicking it
opens the GitHub settings. It cannot be dismissed, and it goes away when GitHub
answers again. An HTTP error or a rate limit does not raise it, because GitHub
was reached.

The dashboard reads `github.unreachableSince` from `GET /api/system-stats` once
a minute, so the warning can appear or clear up to a minute late.

## Request budget and reserve (#4238)

GitHub gives each credential an hourly budget, counted separately for REST
(`core`) and GraphQL (`graphql`). Mullion reads the `X-RateLimit-Limit`,
`-Remaining`, `-Reset` and `-Resource` headers of every response and keeps the
latest values for each App installation and for the shared token, in memory,
until they reset. Without these headers nothing changes.

Requests are `normal` or `background`. Background are the pull request poller
(with the review state and default-branch CI it reads), relay rehydration, and
the task watcher's display-only checks (blocker badges, parent titles and
progress). Everything a user asks for, and everything a task needs to move on,
is normal. So is the unlabel read-back, which takes a closed or unlabeled
issue's task out of `ready` before auto-claim can start it.

| Remaining budget | Background requests                                  | Normal requests |
| ---------------- | ---------------------------------------------------- | --------------- |
| 25% or more      | Unchanged.                                           | Unchanged.      |
| Under 25%        | Sweeps run at 4 times their interval.                | Unchanged.      |
| Under 10%        | Not sent until the reset, so the rest is for others. | Unchanged.      |

The thresholds are not settings. A background request held back this way does
not pause anything else.

When GitHub itself refuses a REST request (a `429`, or a `403` that names a
limit), Mullion pauses until the time it gives. GitHub counts limits per
credential, so the pause is per credential too: each App installation, each
App's JWT, the shared token, and requests without a token. A renewed
installation token or JWT keeps its pause.

- **Primary limit** (`X-RateLimit-Remaining: 0` with a reset still to come):
  only the credential and resource (`core` or `graphql`) that hit it pause,
  until that reset.
- **Secondary limit** (`Retry-After`, or a `429` without budget headers): every
  authenticated credential pauses. Requests without a token do not, and a limit
  on them pauses only them. So the release lookups behind Settings → Hosts keep
  working while a token is exhausted.

No request is sent with a paused credential. A task sweep over several
repositories skips only those whose credential is paused. A paused App
installation does not fall back to the shared token, and neither does a token
mint that was refused for a limit. A refusal of the pull request poller's
GraphQL query also keeps its own backoff for all of its GraphQL reads.

The log has one warning for the refusal (method, path without its query,
status, resource, limit, remaining, `Retry-After` and resume time), or one
`info` line when background requests are held back without a refusal, and one
`info` line, with the duration, when everything is back to normal. Background
sweeps do not log per repository meanwhile.

While any authenticated credential is paused the dashboard shows "GitHub request limit
reached. Mullion resumes at HH:MM." above the workspace. Holding back only
background requests shows nothing. If GitHub is also unreachable, only that
warning shows. Both times are in `github.rateLimit` of `GET /api/system-stats`
(`limitedUntil` and `backgroundPausedUntil`, epoch ms or `null`). `limitedUntil`
is when the last pause of any authenticated credential ends; a limit on
requests without a token does not set it.

## Finding what used the request budget (#4253)

Mullion counts every GitHub API request it sends, per attempt (retries
included). Requests refused locally during a pause are not sent, so they are
not counted. The counts cover the last 60 minutes in one-minute buckets, are
held in memory and start from zero after a restart. Requests made by agent
CLIs or `gh` inside sessions are not included.

Each count is keyed by:

| Field        | Values                                                                                                                                                                                                                                                                       |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `method`     | The HTTP method.                                                                                                                                                                                                                                                             |
| `route`      | The path with names, numbers, SHAs, branches and tags replaced and the query dropped, for example `/repos/:owner/:repo/pulls/:n`. An endpoint missing from the table in `src/services/github-request-stats.ts` shows as `:other`.                                            |
| `credential` | `app` (installation token), `app-jwt` (the App's own JWT), `shared` (PAT/OAuth token) or `none`.                                                                                                                                                                             |
| `caller`     | `pr-poller`, `task-reconciler`, `task-watcher`, `session-reconciler`, `webhook-reconciler`, `git-fetcher`, `session-token-refresher`, `review-marker-sweep`, `worktree-sweep`, `webhook` (work started by a webhook delivery), `request` (a user's HTTP request) or `other`. |
| `result`     | `304` (a conditional request that did not use the primary limit), `response` (any other status) or `no-response` (timeout or network failure).                                                                                                                               |

When GitHub refuses a request because of a limit, Mullion logs one warning per
pause, `[github] GitHub refused a request because of a limit; ...`, with the
refused request (its path includes the repository name), `top`
(the ten largest combinations of the last 60 minutes) and `byCredential`
(`total` and `notModified`, the 304s, for each credential).

At any time, read the same counts for all combinations, largest first:

```sh
curl -s -H "Authorization: Bearer $MULLION_AUTH_TOKEN" \
  http://localhost:3000/api/github/request-stats
```

To find the largest consumer:

1. In `byCredential`, find the credential that ran out. Each has its own limit.
2. Ignore entries whose `result` is `304`. `/graphql` entries spend the separate
   GraphQL budget, which is measured in points rather than requests.
3. Add up the remaining `requests` of that credential by `caller` to find the
   sweep, then take its largest `route`:

```sh
curl -s -H "Authorization: Bearer $MULLION_AUTH_TOKEN" \
  http://localhost:3000/api/github/request-stats |
  jq '[.requests[] | select(.result != "304" and .route != "/graphql")]
      | group_by([.credential, .caller])
      | map({credential: .[0].credential, caller: .[0].caller, count: (map(.count) | add)})
      | sort_by(-.count)'
```

## API surface

| Endpoint                                                         | Method | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/integrations/github`                                       | GET    | Connection summary (`connected`, `tokenType`, `login`, `scopes`, `deviceFlowAvailable`, `webhookEnabled`), plus `githubApp`/`reviewerApp` (each `{configured, appId, installationCount, keyFingerprint, keyRotatedAt}`, all `null` when unconfigured — see the GitHub App/Reviewer App sections above) — never the token itself                                                                                                                                                                                                                                            |
| `/api/integrations/github/token`                                 | PUT    | Set a PAT; validates against `GET /user` first. Rate-limited 10/min                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `/api/integrations/github`                                       | DELETE | Disconnect                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `/api/integrations/github/device/start`                          | POST   | Start device flow; 400 if `GITHUB_OAUTH_CLIENT_ID` isn't set. Rate-limited 10/min                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `/api/integrations/github/device/status`                         | GET    | Poll device-flow progress; 404 if none in progress                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `/api/integrations/github/app`                                   | PUT    | Configure (or rotate) a GitHub App's `appId`/`privateKey`. Verifies against `GET /app` first; 400 on a rejected/mismatched credential, otherwise `200 { verified, appSlug?, keyFingerprint, warning? }`. Rate-limited 10/min — see Rotating the private key above                                                                                                                                                                                                                                                                                                          |
| `/api/integrations/github/app`                                   | DELETE | Clear the configured GitHub App                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `/api/integrations/github/reviewer-app`                          | PUT    | Configure (or rotate) the reviewer App (#737) — same shape/verification as the App route above, plus a 400 if `appId` matches the primary App's. Rate-limited 10/min                                                                                                                                                                                                                                                                                                                                                                                                       |
| `/api/integrations/github/reviewer-app`                          | DELETE | Clear the configured reviewer App                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `/api/integrations/github/webhooks/status`                       | GET    | Whether webhooks are enabled and the configured base URL                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `/api/integrations/github/webhooks`                              | POST   | Enable webhooks: registers hooks on every connected repo. Rate-limited 10/min                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `/api/integrations/github/webhooks`                              | DELETE | Disable webhooks: tears down registered hooks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `/api/github/request-stats`                                      | GET    | GitHub requests sent in the last 60 minutes, by caller and route (see above)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `/api/projects/:id/github`                                       | GET    | Per-project repo status (issues, PRs, Actions runs, `ciStatus`). Rate-limited 30/min                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `/api/projects/:id/github/prs`                                   | GET    | Open PR list for the project's repo; optional `?branch=<name>` filters to the PR (if any) whose head is that branch. Rate-limited 30/min                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `/api/projects/:id/github/prs/:number/update-branch`             | POST   | GitHub's "Update branch" (#1672): merges the base into a PR that has fallen behind it. The button shows when `mergeStateStatus` is `BEHIND` (strict protection) or the PR detail's `behindBy` (REST compare `behind_by`, cached per head; the PR list poller reads it too, for BEHIND PRs only) is above 0, so repos without strict protection get it too. Body `{ headSha }` pins the head the user saw; 409 when GitHub refuses (the head moved, nothing to update, or the merge conflicts), 403 without write access. Needs a `write`-scoped token. Rate-limited 10/min |
| `/api/projects/:id/github/prs/:number/review`                    | GET    | The review relay's state for one PR (#1630): `none` / `requested` / `landed`, the landed review's verdict, author, text and link. Rate-limited 30/min                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `/api/projects/:id/github/prs/:number/threads/:threadId/reply`   | POST   | `{ body }`. Replies to a review thread, addressed by its GraphQL node id (`threads[].id` in the PR detail); answers the posted comment. Write token. Rate-limited 20/min                                                                                                                                                                                                                                                                                                                                                                                                   |
| `/api/projects/:id/github/prs/:number/threads/:threadId/resolve` | POST   | Resolves a review thread. Write token. Rate-limited 20/min                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `/api/projects/:id/github/issues/:number/comments`               | POST   | `{ body }`. Comments on an issue, or on a PR's conversation. Write token. Rate-limited 20/min                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `/api/projects/:id/github/prs/:number/reviews`                   | POST   | `{ event: COMMENT \| APPROVE \| REQUEST_CHANGES, body?, headSha? }`. Submits a review; `body` is required except for `APPROVE`, `headSha` pins it to the commit the user saw. Write token. Rate-limited 20/min                                                                                                                                                                                                                                                                                                                                                             |
| `/api/projects/:id/github/actions/:runId/jobs`                   | GET    | Jobs for one Actions workflow run. Rate-limited 30/min                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `/api/projects/:id/github/actions/:runId/jobs/:jobId/logs`       | GET    | A job's own log lines; optional `?lines=<n>` (default 50). Rate-limited 30/min                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `/api/projects/:id/release`                                      | GET    | release-please detection + the open release PR's status (#744). Rate-limited 30/min                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `/api/projects/:id/release-please/recheck`                       | POST   | Forces a fresh release-please-config detection probe, bypassing the normal one-shot auto-enable sweep (pairs with the project edit modal's "Re-check now" button). Rate-limited 10/min                                                                                                                                                                                                                                                                                                                                                                                     |
| `/api/projects/:id/release/run`                                  | POST   | Dispatches the release-please workflow. Needs a `dispatch`-scoped token. Rate-limited 10/min                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `/api/projects/:id/release/approve-runs`                         | POST   | Approves the release PR's workflow runs that GitHub is holding at `action_required` (`POST /actions/runs/:id/approve`). Needs `actions: write` (the account PAT). 200 with `{approved, reason?}`. Rate-limited 10/min                                                                                                                                                                                                                                                                                                                                                      |
| `/api/projects/:id/release/merge`                                | POST   | Merges the open release PR, gated hard on GitHub's own mergeability verdict. Rate-limited 10/min                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

The four sidebar write routes above (#1672) answer a 403 when GitHub refuses
the write for lack of access (including GraphQL's permission errors, which
GitHub returns as HTTP 200, for an App token or a PAT alike), a 404 when the
issue or PR number is not in the repository, a 422 when it
refuses the content (an unknown thread id, an out-of-range line), carrying
GitHub's own reason, or Mullion's explanation for a self-approval, a 429 while
the rate limit is in effect, and a 502 when no write token is available or
GitHub is unreachable. Like every route here they also answer 204 for a
project with no github.com remote and 503 for an unreachable host. A
successful write drops the PR's cached detail.

`GET /api/projects/:id/github` degrades gracefully rather than erroring: it
returns 204 for no github.com remote, no connected account, or any GitHub
API failure (private repo the token can't see, GitHub rate-limited, etc.).
The only real error status is an unreachable _remote host_ on a multi-host
project (see [`multi-host.md`](multi-host.md)) — 503.

`GET .../release` follows the same 204 posture, but unlike `/github` its
detection result is never collapsed into the 204 — see Current limitations
below for why that distinction exists. `POST .../release/run` and
`POST .../release/merge` follow a different convention from every other
write in this table: a domain refusal (no workflow, checks not green, the
branch moved) is a normal `200 { dispatched: false, reason }` /
`{ merged: false, reason }`, not a thrown error — only a genuine HTTP
failure does. Same posture as `POST /api/projects/:id/git-pull` (see
[`git-panel.md`](git-panel.md)).

## Configuration reference

See [`configuration.md`](configuration.md)'s "GitHub integration" section
for `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_POLL_INTERVAL_ACTIVE`,
`GITHUB_POLL_INTERVAL_QUIET`, `GITHUB_POLL_INTERVAL_QUIET_WEBHOOK`,
`GITHUB_POLL_STALE_THRESHOLD`,
`MULLION_WEBHOOK_BASE_URL`, and `MULLION_WEBHOOK_SECRET` — that's the single
copy of this table now, so it doesn't drift from `.env.example` the way it
once did.

The poll intervals above are also UI-configurable at runtime:
Settings → GitHub → **Update checks** shows "Active
repositories," "Quiet repositories," "Quiet, with webhooks," and "Webhook
silence limit" (each a live override of its env default, no restart needed).

## Security

- The token is stored in the `integrations` table and encrypted at rest via
  `app.encryption` (AES-256-GCM) whenever `DB_ENCRYPTION_KEY` is set — same
  convention as remote-host tokens in `hosts`. As elsewhere in Mullion, this
  encryption is opt-in, not enforced specifically for this feature.
- No route here has its own auth hook; like every other route, it relies on
  whichever gate is actually configured — an external forwardAuth gateway
  (Traefik + Authentik) and/or Mullion's own optional in-process auth
  (`MULLION_AUTH_TOKEN`/OIDC, see [`auth.md`](auth.md)), either or both, off
  by default — see the main [README](../README.md). The one exception is
  `/api/webhooks/github`, which is intentionally unauthenticated at the app
  level (GitHub cannot send custom auth headers) regardless of which gate(s)
  are configured for everything else. Webhook payloads are verified via
  HMAC-SHA256 instead. The route is limited to 1000 deliveries per minute,
  shared by all repositories, because GitHub does not resend a refused one.
- Webhook secrets are encrypted at rest using the same `DB_ENCRYPTION_KEY`
  used for token storage.
- The token is never returned by any API response.

## Current limitations

- One shared credential for the whole install — not scoped per project or
  per browser user.
- The repository widget's issue/PR listings cap at 100 open items in one
  page (no further pagination) and Actions status looks at the latest 100
  runs on the default branch, keeping one latest run per workflow name. It
  is a glance-level widget, not an exhaustive report — a very active repo
  will undercount silently.
- Task Master's labelled-issue read and its check-run read page up to 1000
  items (pull requests carrying the label count). A capped issue read is
  logged, and tracked tasks missing from it are still confirmed one by one;
  a capped check-run read is treated as unreadable, not as green.
- Without webhooks, repo status is cached 60s per `owner/repo` (with ETag
  revalidation to save GitHub's rate-limit budget), so the widget can lag
  real GitHub state by up to a minute. With webhooks enabled the widget
  updates in real time and the poller drops to a slower quiet cycle.
- If the connected token lacks `Actions: read`, the CI dot just stays empty
  — there's no UI signal distinguishing "no workflows" from "no permission."
  The Release section (#744) deliberately does NOT repeat this: its
  detection result distinguishes `"not-configured"` (no release-please
  workflow) from `"no-actions-scope"` (the token couldn't even list
  workflows) — see `ProjectReleaseStatus` in `src/shared/types.ts`. Detection
  matches the workflow file's basename against `release-please.yml`/`.yaml`
  only — a repo whose release-please workflow lives under a different
  filename reports `"not-configured"` too, indistinguishable from actually
  having no release-please workflow at all. This is deliberate (a generic
  `release.yml` is too common a name for something unrelated to safely
  match), but it means renaming the workflow file away from the
  release-please-action default silently drops the Release section.
- The Release section's **Run** button is hidden only when the repo has no
  detectable release-please workflow — it does NOT hide itself when the
  token can list workflows but lacks the separate `Actions: write` dispatch
  scope; every click just fails with a `dispatch-failed` reason. Symmetric
  with the CI-dot gap above, not yet fixed for either.
- Detection reads the workflow file and reports `dispatchable` on the
  release workflow in `ProjectReleaseStatus` (`true`/`false`, or `null` when
  the file couldn't be read). When it is `false` — no `workflow_dispatch:`
  trigger — Run is **disabled up front** with an inline note naming the
  file; `null` leaves Run enabled and lets the real dispatch decide. A
  result that isn't `true` is cached for 5 minutes instead of an hour, so a
  repo that adds the trigger gets Run back quickly. The `reason:
"no-dispatch-trigger"` 422 stays as the fallback (an unreadable file, a
  stale cache): it drops the cached detection and the panel refetches.
- The release PR is listed only under Release, not again under Pull
  requests, and its row opens the normal PR detail view.
- A workflow run GitHub holds at `action_required` (a bot-opened PR such as
  release-please's, or a first-time contributor, waiting for a maintainer to
  approve it) counts as pending — "awaiting approval" — in the PR and
  default-branch CI status, not as failed. Task Master's own CI gate keeps
  treating it as not passing.
- GitHub Enterprise and non-github.com remotes aren't supported.
- `.../dependencies/blocked_by` and `.../dependencies/blocking` (`#667`)
  are each capped at one page (100 items).
