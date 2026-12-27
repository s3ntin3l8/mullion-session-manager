# Task Master internals

This is the reconciler-mechanics companion to [`tasks.md`](tasks.md) — how
Task Master's autonomous machinery actually decides what to do next: the
gates that guard each transition, the auto-return/auto-approve/auto-rebase
loops, the rate-limit grace window, GitHub sync, and the review agent. Read
[`tasks.md`](tasks.md) first for the operator-facing model (enabling,
labeling, lifecycle overview, board actions, safety envelope); come here for
the "why does it actually do that" detail behind each of those.

## File-overlap hold (`#4158`)

With `settings.taskMaster.avoidFileOverlap` on (the default), auto-claim skips
a `ready` task whose issue names a file that an in-flight task (`claimed`,
`in_progress` or `reviewing`, same project) is touching, and goes on to the next
candidate (`task-file-overlap.ts`).

One `claimed` task does not count (`#4374`): a fresh claim (not `resumeQueued`)
that dispatch holds for an open GitHub blocker, or while its blockers cannot be
read. Nobody is editing its files, and it may wait for a long time. It counts
again from the first sweep after that text is cleared, and it is checked against
started tasks before it starts (below). A wait for a slot, quota or host still
counts.

- **Named files** are backticked tokens in the issue body that contain a `/` and
  end in a file extension, fenced code skipped. A task naming none is never held.
- **Ignored files** never cause a hold:
  `settings.taskMaster.fileOverlapIgnore`, by default `**/*.md`,
  `visual/scenes.json` and `visual/covers.json`. `*` matches within one path
  segment, `**` any number of segments, everything else is literal. The reason
  names, and counts, only the shared files that are left. An empty list counts
  every file.
- **A task in flight touches** the files its issue names plus those its branch
  changed (below), leaving out small changes. A file the issue names counts
  whatever the size of its change. A file only the branch changed counts when
  the branch changed more than 30 lines in it (added plus deleted), the change
  is binary, the file is deleted, or it matches `**/_journal.json` or
  `**/migrations/**`. The reason names, and counts, only the files that cause
  the hold.
- **The branch's changes** are read with
  `git diff --raw --numstat <base_sha>...HEAD`, cached with their sizes per
  head. Once the
  default branch contains `base_sha`, the diff starts from the default branch
  instead, so a rebased branch does not hold everything merged since. A kept
  branch with no worktree is read from the project checkout. A worktree on a
  remote host is read by its agent (`/internal/git-changed-files`); when the
  host is unreachable, or its agent predates that route, only the named files
  count. An agent that reports the files without their sizes has every listed
  file counted.
- **A CI fix is not held by parked tasks** (`#4530`). A task is _parked on an
  issue_ when it is `reviewing`, its `needsHumanReason` is `ci-unfixable` and
  its `ciBlockerIssue` is set. A task is a _CI fix_ when an unarchived task of
  the same project is parked on its issue number. No parked task holds a CI
  fix, whichever issue it is parked on and even if its branch diff cannot be
  read: nobody is working on it, and it is brought up to date with the base
  when it resumes. Every other in-flight task still holds the fix, including
  another CI fix that has started. This applies at auto-claim and at dispatch.
  A task that has left its park holds files again.
- When that diff cannot be read, the task holds every candidate that names a
  file that is not ignored (with its last diff still counted), and the failure is
  logged.
- The skipped task stays `ready` with `Held for file overlap: …` in
  `failureReason`, which the card shows. The next sweep after the holder is
  finished clears it.
- A claim, manual or automatic, is held again at dispatch
  (`dispatchClaimedTask`, `#4354`): the task stays `claimed` with the same
  reason, takes no slot, delays nothing behind it and has no backoff or give-up
  clock. Only **started** tasks (`in_progress`, `reviewing`) hold here, so two
  queued tasks never wait for each other: the first in claim order starts and
  then holds the second. It starts by itself once the holder is finished, also
  while auto-claim is paused. An open GitHub blocker is reported first. A sweep
  reads each holder's changed files once. A queued retry or resume
  (`resumeQueued`) is held differently (next point). Turning the setting off is
  the way to override.
- A queued retry or resume is checked at dispatch too (`dispatchQueuedRetry`,
  `#4567`), but waits only for a task that **started after it was queued**
  (`startedAt >= queuedAt`). A task already running then was counted by
  auto-claim, or a manual retry chose to run next to it: a retry finishes
  existing work. A later start means auto-claim did not count that task,
  typically because it was still queued for a blocker. For a resume that
  auto-claim queues, `queuedAt` is the time the sweep read the holders, not
  the time of the claim, so a start during the sweep counts as later. A file
  hold leaves a retry's wait for its host standing (`retryHostId`,
  `retryStrandedOnHost`); the API reports no `retryHostId` meanwhile, so the
  card offers no "Start fresh".
- The resume of a rate-limit park is held by auto-claim:
  once its reset has passed it is held like any other, and keeps its place as a
  resume (also while auto-claim is paused) when the hold ends.

Matching is per exact path: two tasks that only share a directory both run.

## Hold before the push (a task ahead)

The file-overlap hold above keeps a task from starting. This one acts later,
when a finished round is about to be pushed (`task-ahead-hold.ts`). Before the
reconciler pushes a task's branch at the step to `reviewing` (the first push
and the push after each later worker round), it looks for a **task ahead**: a
task of the same project that is `done`, has a merge requested, has an open PR
and changes at least one of the same files. Markdown files do not count, and
both sides of a rename do, as in the pre-merge check. Projects without merge on
approve are never held.

- While held there is no push, no PR, no review and no auto-approve. The card
  reads `Waiting for #<pr> to merge first (both change …)`. It is not a
  failure: no sync error, no retry counter and no request for a human.
- Every sweep asks again. The hold ends when the task ahead is merged, is no
  longer approved (closed PR, sent back), or cannot merge without help (a red
  check, a conflict, changes requested, a needs-human flag), and at the latest
  after 20 minutes. The start time is stored (`aheadHoldStartedAt`), so a
  restart does not extend it, and a worker round is held at most once.
- If the task ahead was merged, the branch is rebased onto the freshly fetched
  default branch before the push. A rebase that cannot run is skipped and the
  branch is pushed as it is. A conflicting one is pushed too: the PR then gets
  no review and goes to the existing conflict handling (auto-rebase or back to
  the worker).
- A rebased branch that has a PR keeps its card line until the push lands, and
  a failed push is retried on the draft-PR backoff: its head has diverged from
  the PR's, which no other sweep pushes.
- A hold never starts once a review is attached to the round.
- A missing answer (files not readable, host offline, a failed GitHub request)
  lets the push go.
- A worker's own `mullion task push` and a human's Approve are never held.
  Only an approved task is waited for, and a `done` task never waits, so two
  tasks cannot wait for each other.
- The review's CI and mergeability waits count from the end of the hold.

## Dependency-aware claiming (`#667`)

Auto-claim (`autoClaimReadyTasks`, `task-watcher.ts`) respects GitHub's
native issue dependencies (`GET .../issues/{n}/dependencies/blocked_by`) —
filing a fully-ordered roadmap and labeling every issue `mullion-task` +
`ready` up front no longer requires hand-gating each one with `Manual: true`
and promoting them one at a time. A `ready` task with an open blocker is
**not** claimed — it stays `ready`, visible and manually claimable, rather
than moving to a separate status. There is deliberately no `blocked`
status: the seven-state lifecycle ([`tasks.md`](tasks.md#lifecycle)) is
unchanged, and a blocked task un-blocks itself with no transition once its
last blocker closes.

A **manual** claim of a blocked task is accepted but queued and held (#2364):
`dispatchClaimedTask` consults the same gate and returns `blocked-held`, so the
task stays `claimed` (no worktree, session or `in_progress` transition) with
"Waiting for #N to close" in `failureReason`, which the card's "Not dispatched
yet" notice shows. It takes no `maxConcurrent` slot, never delays the tasks
behind it, and has no backoff or give-up clock. The blocker-close and
`blocked_by_*` webhooks run a dispatch sweep right after refreshing, and the
watcher tick's sweep re-checks a held task's blockers at most every 5 minutes. A
worker that still ends with no commits while the task has open blockers records
"blocked by #N" in its failure reason.

Blockers that were never observed are read before dispatching. While that read
fails the task is held the same way, as "Waiting to check this task's blockers on
GitHub", and read again at most once a minute (#4218): an unknown state does not
start a task, so a GitHub outage delays it. The one exception is a project with
no repository or no GitHub token, where the check can never succeed: that task is
dispatched with a logged warning. An unreachable remote host or a transiently
failing App token mint is not that case, and holds.

**Queueing the prerequisites (#4218).** `GET /api/tasks/:id/prerequisites`
(`task-prerequisites.ts`) walks a task's open blockers, then theirs, and returns
each once, deepest first. A stored blocker (`owner`, `repo`, `number`) is matched
to a task by the project's repository and the issue number, across projects,
ignoring archived and superseded rows. The walk skips what it has seen (so a
cycle ends) and stops after 50 tasks (`truncated`). It reads unobserved blockers
from GitHub first, for at most 10 tasks per request. Each entry is `underway`,
`automatic` (ready, and auto-claim will take it), `queueable`, `backlog` or
`unavailable` with a reason. The claim body's `prerequisiteTaskIds` must name
`queueable` or `backlog` entries of a freshly computed list (an `underway` one is
skipped); they are queued in list order with `enqueueTask`, moving a `backlog`
one to `ready` first, and then the task itself. A `beforeTaskId` places the whole
group. If one cannot be queued, the earlier ones stay queued, the task is not
claimed and the 409 says which one failed.

The gate is a three-way read off two columns on `tasks`:
`dependencyCount` (GitHub's `issue_dependencies_summary.total_blocked_by`,
captured on every ingest) and `blockedBy` (a JSON array of currently-open
blockers, resolved lazily — see below). `task-dependencies.ts`'s
`dependencyGate` is the single truth table:

| `dependencyCount` | `issueNumber` | `blockedBy` | Gate         |
| ----------------- | ------------- | ----------- | ------------ |
| `null`            | `null`        | `null`      | **clear**    |
| `null`            | set           | any         | `unresolved` |
| `0`               | set           | `null`      | **clear**    |
| `>0`              | set           | `null`      | `unresolved` |
| `>0`              | set           | `"[]"`      | **clear**    |
| `>0`              | set           | `[{…}]`     | `blocked`    |

`dependencyCount` is nullable rather than `NOT NULL DEFAULT 0` on purpose:
`null` means "not yet observed," which is not the same as "verified to have
no dependencies." A local task (no `issueNumber`) is always `clear` and
never makes a GitHub call — the pre-`#667` "auto-claim needs no GitHub
connection at all" behavior is unchanged. A GitHub-linked task whose
dependency state has never been observed (a fresh webhook-ingested row, a
row from before this shipped) reads `unresolved` and is skipped rather than
assumed clear — **fail closed**: claiming a genuinely blocked task out of
order is exactly the harm this feature exists to prevent, so an unknown
state is treated the same as a known-blocked one.

**The check is lazy, not eager, and that's deliberate.** The naive design —
resolve blockers for every `ready` task with `dependencyCount > 0` during
ingest — doesn't survive this feature's own motivating scenario: a
32-issue roadmap labeled `ready` up front has ~31 candidates with
dependencies, so "only check tasks with dependencies" filters nothing, and
a per-sweep cap alone would still mean dozens of calls/project/poll against
GitHub's rate limit. (`#759` added 429/`Retry-After` handling —
see "GitHub rate limiting" below — as the actual backstop against that
overrun; the per-sweep caps here still matter on their own terms, to keep
one project/pass from starving the others out of a poll tick, not just to
avoid tripping GitHub's limit.)
Instead, `autoClaimReadyTasks` only resolves blockers for a candidate it is
actually about to try, bounded three ways, cheapest first:

1. A **capacity pre-count** — zero GitHub calls once `claimed` + `in_progress`
   tasks already fill `maxConcurrent`. Deliberately counts BOTH (task-claim
   queueing, rate-limit-storm fix): this is pure pacing, not the real cap
   (`dispatchClaimedTask`'s own transactional reservation, `in_progress`
   only, is that) — without it, one sweep would drain the entire `ready`
   backlog into `claimed` the moment even one slot opens, since
   `enqueueTask` never itself cap-checks.
2. A **5-minute re-check TTL** (`blockedByCheckedAt`) — a recently-checked
   task isn't re-resolved every poll tick regardless of state.
3. A **per-sweep cap** (`MAX_DEPENDENCY_CHECKS_PER_SWEEP`, 20, mirroring the
   read-back sweep's own `MAX_READBACK_CHECKS_PER_SWEEP`) as a backstop for
   the pathological case where the first N candidates in claim order are
   all blocked — deferred, never permanently skipped, logged when hit.

`autoClaimReadyTasks` and the dispatch sweep order their candidates with
`queueOrder` (`shared/task-queue-order.ts`, read by `task-claim-order.ts`):
"Do next", `Priority:`, the project's priority, hand-placed positions, how many open tasks each one
unblocks, `boardOrder`, `id`. It reads the stored `blockedBy` this section
describes. A trigger clears `placedByHand` on every
status change, and `doNextAt` when the new status is `reviewing`, `done`,
`failed`, `cancelled` or `backlog` (migration `0182`): rebuilding the `tasks`
table must recreate it. Marking a task also runs a claim pass for the marked
tasks at once (`task-claim-request.ts`), not only at the next poll. See [`tasks.md`](tasks.md#lifecycle).

The dispatch sweep waits for a dispatch only until it has reserved its slot
(#4332), so a slow worktree create on one host does not delay the others, and
the watcher tick does not wait for the sweep at all. One create runs per host
at a time: a task placed on a busy host stays `claimed` and is swept again when
the whole dispatch holding that host finishes (worktree create, session spawn and
live-status read). A dispatch that is slow before it has a slot is left
running after 15 s, like other slow per-task work.

A resolved `blocked_by` response's blocker count is compared against the
stored `dependencyCount`: a shortfall (fewer blockers returned than GitHub's
own summary reports) is treated as "some blockers aren't visible to this
token" and recorded as blocked with a distinct reason, rather than assumed
to mean fewer real blockers than reported — GitHub does not document
whether the summary and the list endpoint count private/cross-org blockers
the same way, so this fails toward blocked rather than risk an
under-scoped-token false negative. Verified live (Hermes review) that
`total_blocked_by` itself can lag GitHub's own dependency graph for a few
seconds after an edge is added/removed — a re-fetch immediately after a
`blocked_by_removed` API call can still return the pre-removal count — so a
shortfall isn't always a genuine scope gap; it can be this transient lag.
Because of that, a shortfall result does **not** stamp the task's re-check
TTL — it self-corrects on the very next sweep instead of holding a possibly
wrong "blocked" verdict for the full TTL window.

`GET .../dependencies/blocking` (the reverse direction) drives a second,
push-based path: when a labeled issue with dependents closes (webhook
`issues`/`closed`, or the poll's own close-sync), its dependents are
re-checked immediately rather than waiting for a poll tick — see
[GitHub sync](#github-sync) below and `docs/github-integration.md`'s
webhook event list.

**Display refresh is a separate, decoupled pass.** Everything above is
`autoClaimReadyTasks`'s own lazy check — it exists to gate a _claim
decision_ and is intentionally narrow: gated on `taskMaster.autoClaimPaused` (which
still lets a rate-limit park whose reset has passed through),
scoped to `ready` tasks only, on a tight 5-minute TTL. Before this pass
existed, it was also the _only_ poll-path caller of `refreshTaskBlockers`,
which meant a paused install, or one whose GitHub-linked tasks hadn't been
dragged to `ready` yet, left every one of them at `dependencyGate() ===
"unresolved"` forever — the board's "Checking dependencies…" badge never
converged, because nothing was ever calling `refreshTaskBlockers` for those
rows. `resolveStaleTaskBlockers` (`task-watcher.ts`, called from `pollOnce`
right after `autoClaimReadyTasks`, reusing the same `githubContext`) fixes
this: it resolves blockers for the board's _badge_, independent of whether
anything is eligible to claim. It runs regardless of `autoClaimPaused`
(resolving a blocker for display is not autonomous behavior, unlike
claiming) but still respects `taskMaster.enabled` — when Task Master is
disabled, ingest itself never runs, so `dependencyCount` and every other
GitHub-derived field on every task is already frozen, and refreshing just
`blockedBy` against that frozen `dependencyCount` would leave a row in a
mixed-freshness state.

It differs from the claim-gate check in every dimension that check is
deliberately narrow:

- **Scope**: any status short of `done`/`failed`/`cancelled`, not just `ready` — a
  task past `ready` is not looked at by the claim-gate check, and one in
  `in_progress`/`reviewing` is past `dispatchClaimedTask`'s too, so the board
  has no other path to ever check it.
- **TTL**: a separate, longer `BLOCKER_DISPLAY_TTL_MS` (30 minutes vs. the
  claim gate's 5) — a badge can tolerate more staleness than a claim
  decision, and a blocker that closes is already pushed near-real-time by
  the webhook path above regardless of this TTL. The two _constants_ are
  independent; the `blockedByCheckedAt` column they're both compared
  against is not (see "Backoff on a hard error only" below for why that
  matters).
- **Budget**: its own `MAX_DISPLAY_DEPENDENCY_CHECKS_PER_SWEEP` (10),
  independent of `MAX_DEPENDENCY_CHECKS_PER_SWEEP` and not shared with it —
  same reasoning as the read-back sweep's own two independent caps: sharing
  one budget would let either kind of churn starve the other out of a
  sweep entirely.
- **Candidate filtering happens in the query, not the loop**: rows
  `dependencyGate` already resolves to `clear` for free (`dependencyCount
=== 0`, short-circuiting before `blockedBy` is ever read) are excluded by
  the `WHERE` clause, not skipped inside the loop — otherwise they'd still
  occupy queue positions ahead of the cap, and since they also have
  `blockedByCheckedAt IS NULL` they'd sort to the front, crowding out rows
  that actually need a call on a large board.
- **Backoff on a hard error only.** `refreshTaskBlockers`'s claim-path
  behavior — never stamping `blockedByCheckedAt` on a shortfall, so the very
  next sweep retries with a fresher count (see above) — stays in force for
  this pass too, deliberately, even though it means a persistently
  shortfalling row is re-checked every tick. `blockedByCheckedAt` is a
  single column shared with the claim path's own 5-minute TTL; stamping it
  on a shortfall from here would silently extend that path's freshness
  window to this pass's 30 minutes as well, which very nearly shipped and
  was caught only by tracing what the claim path would read on the next
  sweep after this pass ran. What this pass **does** opt in to,
  via `refreshTaskBlockers`'s `stampOnFailure` flag, is stamping on a hard
  error only (network, 404, 403, an under-scoped token) — an exception has
  no "maybe GitHub just hasn't caught up yet" reading, so there's no
  freshness ambiguity to protect there. A persistently shortfalling row is
  instead bounded the same way the claim path already bounds it: by this
  pass's own per-sweep cap. The claim path and both webhook callers omit
  `stampOnFailure` entirely and keep their documented immediate-retry
  behavior on any failure.

  The hard-error stamp shares that same column too, so the leak isn't
  fully eliminated, only bounded and pushed to a case where it's provably
  safe: if this pass hits a _transient_ hard error (a network blip) on a
  row the claim path also cares about, the claim path's own lazy check
  will read that stamp as "freshly checked" and suppress its own recheck
  for up to its 5-minute TTL, where before this pass existed it would have
  retried on the very next sweep. Deliberately accepted rather than
  introducing a second TTL column just for this pass — a claim decision
  merely gets delayed by at most 5 minutes, it is never made on data that
  reads as more resolved than it is (a hard error never touches
  `blockedBy`/`dependencyCount`, only the TTL stamp), so the fail-closed
  property holds throughout.

- **No same-tick double-refresh with the claim path.** `pollOnce` runs this
  pass right after `autoClaimReadyTasks` in the same tick, and passes it the
  set of task ids the claim path itself already called `refreshTaskBlockers`
  on this sweep. This pass skips those ids outright rather than relying on
  the SQL-level TTL filter to catch them — a shortfall is never stamped (see
  above), so without this a row the claim path just shortfall-checked would
  still read as "never checked" and get a second GitHub call in the same
  sweep.

## Task hierarchy (sub-issues) (`#701`)

Projects that organize their roadmap with GitHub sub-issues (a parent
tracking issue with several children) get that structure surfaced on the
board: a child card names its parent, the toolbar can filter to one parent
("phase"), and the task detail lists both directions.

**Parentage costs zero extra GitHub calls.** `parent_issue_url` and
`sub_issues_summary` ride the exact same `listLabeledIssues` response
`dependencyCount` already reads (`github.ts`) — written on every ingest,
same cadence, same call. This corrects `#701`'s own original scoping,
which assumed no such field existed on the plain issues-list response and
planned a `GET .../issues/{n}/sub_issues` call per parent to derive it; that
call is never made.

Eight columns on `tasks`, all nullable — `parentIssueNumber` /
`parentIssueRepo` (the parent's own `"owner/repo"`, which can differ from
the child's project repo: cross-repo sub-issues are first-class in GitHub's
model) / `parentIssueTitle` / `subIssueTotal` / `subIssueCompleted`, plus
the **parent's own** `parentIssueState` / `parentSubIssueTotal` /
`parentSubIssueCompleted` (`#2919`; `subIssueTotal`/`Completed` above are the
_child's_ own summary, 0/0 for any ordinary issue, and must not be read as its
epic's progress). Unlike
`dependencyCount`, nullability here carries no fail-closed meaning for the
four parent-identity columns — they stay **display-only**, so "not yet
observed" and "known to have no parent" don't need to be distinguishable the
way they do for dependencies.

**`subIssueTotal`/`subIssueCompleted` together are the one exception, since
`#1016`.** `isEpicIssue` (`task-watcher.ts`) reads
`(subIssueTotal ?? 0) - (subIssueCompleted ?? 0) > 0` — i.e. this issue has
at least one **open** sub-issue right now, not merely "has ever had any" —
and `upsertIssueTask` checks it at ingest (and on every re-sighting) to keep
a tracking epic out of `ready` — see [`tasks.md`](tasks.md#lifecycle). An
epic whose sub-issues later all close stops being gated the next time it's
re-sighted, since the same `total - completed` expression then reads `0`;
there's no separate "un-park" transition needed. Neither column alone fails
closed the way an unresolved `dependencyCount` does: `subIssueTotal ===
null` ("not yet observed" — a webhook-sourced sighting) simply defers the
epic check to the next poll sweep, which always carries a real
`sub_issues_summary`.

`parentIssueNumber`/`parentIssueRepo`/`subIssueTotal`/`subIssueCompleted`
follow the same three-state write lockstep `dependencyCount` established in
`upsertIssueTask`: `undefined` (a webhook-built `TaskIssue`, which has no
summary to read) leaves a stored value alone; a poll-sourced value —
including an explicit `null` parent — overwrites it. The `null` case matters
here in a way it doesn't for `dependencyCount`: a parent can be removed, and
a poll-sourced `null` must actively clear a stale one rather than merely
declining to update it.

**The title is the one piece that isn't free**, and gets a deliberately
different shape from the dependency-badge display pass above. Resolving it
is `fillParentIssueTitles` (`task-watcher.ts`), a **one-shot cache-fill**: an
issue's title doesn't go stale in a way that matters to a chip, so this pass
has no TTL and no periodic re-check. (The parent's _state and progress_ are
different: `refreshParentIssueMeta` re-fetches each distinct parent through
`getIssueSummary` at most every 10 minutes, in-memory, never-fetched first
then least recently fetched, capped at 20 parents per sweep, and writes only
rows whose values changed; it also refreshes the title, so a renamed epic
catches up.) The
candidate query is simply `parentIssueTitle IS NULL`, deduped to one
GitHub call per **distinct parent** (not per child — the reference install's
32 children of 10 parents is 10 calls, not 32), converges to zero rows once
caught up, and then costs one cheap `SELECT` per sweep forever, doing
nothing further. `upsertIssueTask` is what re-arms it, by nulling a stored
title only when the parent identity itself changes (a re-parenting). A
parent that 404s (deleted, private) is retried up to
`MAX_PARENT_TITLE_ATTEMPTS` (3) sweeps before this pass gives up on it for
the life of the process — otherwise one permanently-unreachable parent would
burn a cap slot every sweep forever with no TTL to rate-limit it. Trying
every distinct project token a shared parent's children resolve to (not
just the first one found) before counting that as a failure keeps one
under-scoped project's token from starving a sibling project's otherwise-
resolvable children on the same parent.

The candidate query excludes `done`/`failed` tasks, which means a child
that reaches either status before this pass ever reaches it keeps a bare
`#N` chip forever — no re-arm on reopen. Accepted: a terminal task's board
relevance is already winding down, and re-checking it forever would cost a
permanent trickle of calls for a cosmetic detail on a task nobody is
actively looking at.

**The `sub_issues` webhook is deliberately not subscribed.** For
dependencies, the `issue_dependencies` webhook was the cheap path to
correctness because a blocker refresh was an extra, TTL-gated API call.
Parentage already re-syncs on every 60s poll at zero marginal cost (the
parent's own state and progress cost one REST call per distinct parent per 10
minutes, `refreshParentIssueMeta`), so a
`sub_issues` subscription would only buy latency: `upsertIssueTask`'s
`/ws/tasks` push (`kind: "ingested"`) fires only on a task's first sighting,
not a re-sighting, so a re-parenting written by a later poll produces no
live broadcast at all — it surfaces whenever the frontend's own periodic
`refreshTasks()` next runs, not instantly. (The `kind: "hierarchy"` event is
separate and narrower: it's `fillParentIssueTitles` announcing a newly
_filled title_, or `refreshParentIssueMeta` announcing a changed parent state,
progress or title — not a changed parent identity.) Subscribing to the webhook
would also force `WEBHOOK_EVENTS_VERSION` (`github-webhook.ts`) up, which
re-registers the hook on every connected project — accepted deferred cost,
filed as a follow-up rather than bundled in.

**Feature mode (#4619).** `tasks.featureMode` marks an epic's task as the
build of the whole epic (`task-feature-mode.ts` starts and ends it,
`task-feature-hold.ts` holds the sub-issues).

- `featureBuildHold` is the one predicate. It is read by `enqueueTask` and
  `enqueueRetry` inside their reservation transaction, by `markDoNext`, by
  the auto-claim loop (`task-epic-claims.ts`, only to stay quiet), and by both dispatch paths, which
  write the text on a queued task (`feature-held`: no slot, no give-up clock)
  for a sub-issue added after it was queued. It matches a task's stored parent
  against the epic task's issue URL, so a sighting without a parent (a
  webhook) is only held once a poll has stored it. The start stamps the parent
  on the sub-issue tasks that exist then.
- The start reads GitHub, refuses, then adds the label, and only then writes.
  A failed label write therefore leaves nothing held. The checks run again in
  the transaction that sets the flag: a sub-issue is either claimed first (the
  start is refused) or claimed after (it is held), never both.
- The build is finished when the task is `cancelled`, or `done` with no pull
  request left to merge and its sub-issues closed (`featureFinishedAt`). A trigger (`tasks_clear_feature_mode`) clears the
  flag on every path to `cancelled`.
- `attemptAutoApprove` returns before approving such a task, and
  `deriveApprovalState` reports it `awaiting-human`. CI returns still run;
  rebases do not (see the parts below).

**The parts of a feature build (#4621).** The orchestrator splits the epic into
parts, and each arrives as a pull request into the task's own branch, the
feature branch. `task_parts` holds one row per part: key, title, sub-issue,
child session, branch, pull request and state (`planned`, `working`, `review`,
`merged`, `dropped`). `task-parts.ts` owns the rows, `task-part-push.ts` what
happens on GitHub, `routes/task-parts.ts` the session operations.

- Setting the plan matches parts by key. A started part keeps its state; one
  that is left out is dropped only if it had not started.
- An `isolate`d child of the orchestrator gets its worktree from the feature
  branch on `origin`, not from the default branch. Mullion pushes the
  orchestrator's commits first, through the same gate as every task push, and
  fetches the branch on the host the child runs on. Any failure refuses the
  spawn.
- A child pushes the one part it was spawned with. Both ends come from the rows:
  the source is the `mullion/child-*` branch Mullion cut (and the worktree has to
  be on it), the base is the task's branch. A push first looks for an open pull
  request of that head, and the pushes of a part run one at a time, so a lost
  answer does not lead to a second one.
- A workflow change in a part is held on the part's row. The task shows it like
  its own (`workflowChange` in `task-store.ts`), and the operator's approval
  pushes the part. An approval of the same change on the feature branch covers it.
- The orchestrator merges a part with a merge commit and pushes; a part is
  `merged` only once GitHub says so for its pull request (the `pull_request`
  webhook, `processTaskParts`, or the list operation). Its branch on `origin` is
  then deleted. The others go when the feature is merged or its task is deleted.
- The pull request of a part is on no task, so nothing in Task Master merges or
  rebases it.
- **A feature branch is never rebased**, which would flatten the merged parts.
  `attemptAutoRebase` declines a feature task, the hold behind another task
  releases without its rebase, and a branch that is only behind is updated with
  GitHub's merge. On a conflict, `processFeatureConflicts`
  (`task-feature-conflict.ts`), or the review dispatch before a first review,
  returns the task to the orchestrator with a prompt to merge the default branch
  in. An approved task goes back to `reviewing` first and needs a new approval.

**The orchestrator's prompt and the end of a build (#4622).** A first round or
retry of a feature build gets `buildFeatureWorkerPrompt`
(`task-feature-context.ts`, rendered by `task-feature-prompt.ts`) in place of
`buildWorkerPrompt`. Reading the sub-issues fails closed: the dispatch is
released and retried. A follow-up round keeps its own prompt; the preamble
(`task.featureMode`) then asks for `mullion task done`. The flow itself is in
the `task-orchestrator` skill.

After the merge `processFeatureFinishes` (`task-feature-finish.ts`) reads the
epic's sub-issues from GitHub and applies `planFeatureFinish` to the parts. It
is a sweep over `mergedAt` with no `featureFinishedAt`, so every way a merge is
recorded reaches it. Only numbers in GitHub's sub-issue list are closed.
`closeIssueOnMerge` skips a feature build, and its PR body says `Refs`, not
`Closes`.

**When a feature build's turn ends (#4620).** A plain worker's ended turn means
"finished". A feature build's worker is an orchestrator: it also ends its turn
to wait for its child sessions and for a person, so it declares which
(`routes/task-feature.ts`), and `sweepFeatureWorker`
(`task-feature-worker.ts`) reads it in place of the plain handoff.

- `mullion task stop --kind plan|preview|question --note <text>` stores the
  stop, sets `needsHumanReason = 'feature-stop'` and sends the ordinary
  needs-a-person notification. `mullion task done` is refused while a child is
  still in a turn, the worktree is dirty or it has no commits past the base.
  Both are for the worker session of
  a feature build in `in_progress` only.
- `decideFeatureTurn` (`task-feature-turn.ts`) orders the cases: `done` hands
  off to `reviewing` as usual; a stop waits for the person; a busy child waits
  for the children; otherwise the orchestrator is nudged, up to
  `MAX_WORKER_NUDGES`, and then stopped for a person (kind `question`) instead
  of failed. A lost model connection that was given up on stops for a person at
  once.
- A child is **busy** while it is in a turn (working, a subagent, a background
  job that is not just a shell left running, blocked on a dialog), or its host
  or exit cannot be read yet. A child that finished or hit an API error is not:
  its session stays open, and waiting on it would never end. Nor is one with no
  turn end on record that has printed nothing for 10 minutes. A message still
  queued for the orchestrator counts as busy too, and "nothing declared, nothing
  busy" must hold for `FEATURE_IDLE_CONFIRM_MS` (60 s) before it is acted on, so
  a child that just finished is not read as silence.
- `done` counts only for the worker round it was called in (`claimedAt`), so
  every later round (review findings, red CI) calls it again. A turn that ends
  on an API error clears it: it is never "done".
- A stop is answered by `POST /api/tasks/:id/feature-reply` (optional `text`,
  else "Continue"), typed through `promptLiveTaskWorker`; a second copy of the
  same reply is refused. A person submitting input (Enter, not just any key) in
  the orchestrator's terminal also clears the stop.
- A nudge or a rate-limit prompt that cannot be typed for
  `FEATURE_UNTYPABLE_MS` (30 min) becomes a stop for a person.
- On a rate or quota limit the session and its children are kept (never parked
  to `ready`). The orchestrator is prompted once at the stated reset, or after
  `rateLimitGraceMinutes` when none is known.
- The budget is `taskMaster.featureBudgetHours` (default 24, `0` = none) in
  place of `budgetMinutes`; time waiting for a person or a rate limit is not
  counted, and a waiting task is not failed for it, for a stall or handed off
  for a finished shell job.
- Everything above is on the task row, so a restart continues where it was. A
  trigger (`tasks_clear_feature_waits`) clears it when the task leaves
  `in_progress`.

**Labeling a tracking epic today:** A `mullion-task`-labeled epic issue with
`Manual: true` in its body is parked in `backlog` by `isManualOnly`
(`task-watcher.ts`) and never auto-claimed. The `N/M` sub-issue progress
chip on `TaskCard.tsx` renders whenever `subIssueTotal > 0`, regardless of
the parent's status — so a `backlog`-parked epic still shows its children's
progress. The labeling buys the chip without the auto-claim risk, and
`Manual: true` is sufficient to achieve this today; `#1016`'s auto-park on
open sub-issues is an additive safety net (catches the case where the human
forgot `Manual: true`), not the only path.

### The skill governs every agent-filed issue

`taskmaster-issues` is no longer scoped to "an issue meant for autonomous
pickup": its description triggers on _any_ issue filed from a Mullion-hosted
session, and it now also covers the Conventional Commits title and the
repo's scope vocabulary, attaching the issue to an open epic as a
sub-issue, and setting `blocked_by` with the REST command. The workflow
wizard's `issueFiling` question (`workflow-conventions.ts`, right after
`deferredWork`) carries a portable version of the same ask: its
`repo-conventions` answer adds it, `freeform` adds nothing. It is its own
question, not part of `deferredWork`'s `tracked-issue` answer, because it
governs every issue an agent files, not only deferrals. A session sees it at
start-up once `issueFiling` is answered `repo-conventions`. **Side effect of
the split (issue #2225):** an install whose stored text is still exactly the
wizard's output is re-derived on read (`refreshGeneratedConventions`, see
`docs/agent-context.md`), and its new `issueFiling` answer starts empty, so a
`tracked-issue` install loses the title/scope/epic/`blocked_by` sentence until
the operator answers the new question in the wizard. Hand-edited text keeps
what it has.

### `Manual: true` is the exception, not the default

The directive's mechanics are unchanged — a body carrying it is parked in
`backlog` by `isManualOnly` and never auto-claimed — but the shipped
`taskmaster-issues` skill now steers authors AWAY from it unless a human
genuinely has to weigh in before work starts. It used to document
`Manual: true` as one of six ordinary options and list "forgetting it" as
a mistake, which an agent filing a deferral reads as _deferred ⇒
therefore manual_. On a real install that misreading had parked 65 of the
66 issues the watcher ever ingested, so the queue looked empty of
auto-claimable work while the bodies themselves were perfectly good
specs.

The failure is quiet in both directions, which is why it is worth stating
plainly: a backlog full of `Manual: true` issues reads as "Task Master
isn't picking anything up" when in fact it was told not to, and an issue
that a human later closes after doing the work by hand is completed, not
failed, when a **merged pull request** closed it: `syncUnlabeledIssueToLocal`
(poll read-back and the `closed` webhook for `backlog`/`ready` tasks alike)
looks the closing PR up (`getMergedClosingPullRequest`, GraphQL
`closedByPullRequestsReferences`), writes `done` + `prNumber` +
`mergedAt`/`archivedAt` (the PR's merge webhook fired before the row had a
`prNumber`, so nothing else would), and records
`via: "github-sync-closed-manually"` with no GitHub write-back. It bypasses
`canTransition` on purpose — `TASK_TRANSITIONS` gains no `backlog → done`
edge. Closed without a merged PR (not planned, PR closed unmerged) or a
failing lookup still ends `cancelled`.

### The parent-context flow

A worker's prompt **does** receive the
parent epic's title and body (cut at 4,000 characters, and without the epic's
comments or a list of its other sub-issues), framed explicitly as "context only,
not your task" via
`renderParent` (`task-prompt.ts`) and routed through `TaskPromptTask.parent`
(resolved by `task-issue-context.ts`). A worker handed a child issue therefore
sees the epic's spec — but is told explicitly not to implement its other
work. If you want a worker to know specific context, put it in the
child issue's body; the parent block arrives automatically when
`parentIssueNumber`/`parentIssueRepo` resolve. Do **not** assume a labeled
parent buys the parent block — the resolution path fails OPEN
(`task-issue-context.ts`, "advisory, not a gate") on a GitHub hiccup, and
the field is absent for non-GitHub tasks.

Board surfaces: `TaskCard.tsx` renders a `↳ <parent title>` meta chip
(falling back to `#N` until the title pass fills it) and an `N/M` sub-issue
progress chip — the latter renders on zero cards on an install where no
parent issue itself carries the task label, which is the common case, not a
bug. `UnifiedBoard.tsx`'s toolbar gets a phase `<select>` (not chips, like
the project filter — a full-title option list runs long) that composes with
the project/blocked-only filters through the same neighbour-based `dropIndex`
translation that keeps `boardOrder` correct under any combination of them.
`TaskDetail.tsx`'s detail gets a "Hierarchy" section listing the parent link
and any sibling tasks that are themselves known (labeled) Task Master tasks
— a child issue without the task label still counts toward `subIssueTotal`
but isn't individually listed, since nothing on this side of the API knows
it exists.

## Proposed tasks (issues Mullion's own bot filed)

Only an issue whose author is a repo OWNER/MEMBER/COLLABORATOR, or on the
Trusted logins list, becomes a task on its own (`task-trust.ts`). The GitHub App
bot that Mullion files deferred follow-ups as shows up as `CONTRIBUTOR`, so it
used to be dropped silently. Trusting it outright would let any text an agent
had read (an outsider's issue, a web page) reach an unattended worker through a
bot-filed issue, so it is ingested as a **proposal** instead:

- `upsertIssueTask` takes the install's own bot login (`resolveOwnBotLogin`,
  from `integrations.githubAppSlug`, filled in when the App credential is
  verified or lazily from `GET /app`). An untrusted author that equals it is
  inserted as `backlog` with `proposalState = "proposed"`, never `ready`.
  Every other untrusted author is still ignored; the bot's comments are still
  left out of worker prompts.
- A proposal runs only after **Approve** (`POST /api/tasks/:id/approve-proposal`,
  the board card or the task sidebar): it becomes `ready` (stays `backlog` for
  `Manual: true` or an epic with open sub-issues) and `approvedBodySha` pins the
  hash of the title and body the human saw (`task-proposal.ts`). **Dismiss**
  closes the issue on GitHub and fails and archives the task.
- If the issue is edited after approval, the next sweep sees a different hash and
  puts it back to `proposed` (an unstarted `ready` task is demoted; a running one
  is left alone with a warning).
- Apart from the follow-up rule below, nothing else can make a proposal runnable: `PATCH /api/tasks/:id` refuses a
  status change with `proposal-needs-approval`, the board will not drag it, the
  `Manual: true`-removal promotion and relabel resurrection keep it in backlog.
  The routes are not exposed as agent tools: an agent must not approve its own
  proposal.

A worker that declares a red check unfixable files such a root-cause issue as
the bot (see "An unfixable check gets a tracked root cause"), so the task parked
on it waits for a human to Approve the proposal, run it, and merge the fix.

Only the poll decides a proposal, from the author GitHub's API returns: the
webhook path passes no bot login, so a webhook payload's author can never be what
lets an issue in as one (the poll picks it up on its next sweep, 60 seconds by default).

The gate assumes no generic route lets an agent reach these two endpoints: the
Approve check (title and body must match what the caller saw) proves the caller
read the text, not that a human decided, and an agent that filed the issue knows
both. Keep them out of the control-socket and MCP op sets;
`test/services/task-proposal-agent-surface.test.ts` fails if either path appears there.

Approving a `Manual: true` proposal (or an epic with open sub-issues) leaves it in
backlog as approved: from there it is claimed by hand like any other manual task.

The backlog column lists proposals first, under "Proposed by Mullion".

### Auto-approved follow-ups

`settings.taskMaster.autoApproveFollowUps` (default off) approves a worker's own
deferred follow-up without a human (`task-follow-up.ts`):

- **Origin link.** In a task session the `gh` wrapper reports the URL a successful
  `gh issue create` printed, as an `issue_created` hook message. It is recorded only
  when the session (named by the hook handshake, not the message) is a running
  task's worker, and becomes `tasks.originTaskId` when the poll ingests the issue.
  Only a claim by a task of the ingesting project counts, and the issue's GitHub
  `created_at` must be close to the report (10 seconds of clock skew after it to
  30 seconds before), so an older or a not-yet-filed issue cannot be claimed. Two
  tasks claiming one issue link neither. A worker can still claim another bot
  issue of its project filed inside that window if its real filer reports nothing.
- **Rule.** When the link is made, the proposal is approved if the origin task was
  human-created or human-approved (not an auto-approved follow-up, nor a nit-sweep
  issue approved by `nitSweep.autoApprove`), `lintIssue` reports no errors and the body has no `Manual: true`. Errors are
  shown on the card. It is judged only then, so an edit re-proposes it for a human.
- **Remote hosts.** An agent host has no database, so it forwards the report on
  the events stream the primary subscribes to (`created-issue-reports.ts`). The
  primary records it only for a session that runs on the reporting host. It is
  sent live: a report made while that stream is down is lost, and the follow-up
  waits for Approve. A remote project's scene names (for the visual-expect rule)
  are read through its host; if that fails, the proposal waits for Approve.

## The no-commits gate and turn-finished check

[`tasks.md`](tasks.md#lifecycle)'s `in_progress → reviewing` bullet
summarizes the outward behavior; this is the mechanism behind it.

`in_progress → reviewing` fires when the worker session reaches
`sessionStatus === "finished"` (its last turn ended and no background tasks
are still running) **and** that finish postdates this `in_progress` spell
(`task.claimedAt`) **and** the branch has at least one commit past its
recorded `baseSha` (`task-reconciler.ts`'s `checkReviewingGate`, `#722`).
The transition table still lists `claimed → reviewing` as legal
(`task-state.ts`'s `canTransition` stays advisory, bypassed in several
places already), but it is no longer reachable in practice: dispatch always
flips `claimed → in_progress` synchronously, inside its own reservation
transaction, before a session ever exists — so by the time any session
could report "finished," the task is already `in_progress`. (Historically
this WAS a reachable edge, when a single-phase `claimTask` reserved and
spawned in one step and the reconciler polled for activity afterward — see
task-claim queueing, rate-limit-storm fix, for why that changed.)

Two extra conditions close real gaps a plain "finished" signal left open:

- **The commits check is deliberately keyed on "any commits past
  `baseSha`", not tree cleanliness.** A `stop_failure` (a rate-limit, a
  quota exhaustion) produces the identical "phase: done" signal a real
  completion does — without this check, a task could reach `reviewing`
  with zero commits and a dirty tree (observed in production: task
  213765/branchdam issue #201). A **dirty-but-committed** tree still
  advances normally, exactly as before — only "HEAD is still at `baseSha`"
  (genuinely no commits at all) blocks the transition, since an untracked
  scratch file after a real turn is the ordinary case (see
  [Task → PR promotion](#task--pr-promotion)), not the failure this exists
  to catch. When it does block, the task fails instead (see
  [`tasks.md`](tasks.md#lifecycle)'s `* → failed`), and this check fails
  OPEN — advances normally — whenever it can't be determined (no `baseSha`
  recorded, an unreachable worktree).

  **A rate-limited round is measured from the commit it started from
  (`#3807`).** When `lastRateLimitAt` postdates `claimedAt` — this round's
  turn ended in a rate limit, not a stamp left by an earlier round — the
  gate compares the worktree HEAD with that commit instead of `baseSha`.
  A re-seeded round (`lastAutoReturnReason` of `review`, `ci`,
  `suggestions`, `pr-comment` or `conflict`) uses `roundStartHeadSha`,
  the head the spell was seeded against. `autoReturnTask` freezes it
  when it seeds; Reject and a human Retry freeze it too, to the worktree
  head. Reject falls back to `lastReviewedHeadSha` when that cannot be
  read. When that read fails, Retry records null instead of falling back
  to `lastReviewedHeadSha`: the failed spell may have committed past the
  reviewed head, and writing it would look like progress. Neither clears
  `lastAutoReturnReason`. A Retry that resumes a branch writes the
  snapshot at dispatch, once the resumed worktree exists and before the
  session is spawned, so it does not inherit the previous spell's start
  and a commit made before the read returns is not folded into the
  baseline. A branchless Retry and Start fresh clear the column instead:
  those discard the checkout, and a fresh claim at `baseSha` must not
  inherit the abandoned spell's head. The
  reading side does not use `lastReviewedHeadSha`: ingest, the
  inconclusive flag and a human-push re-arm rewrite that column for the
  head a review covered or a later push, so a committed round whose
  review was first ingested as inconclusive would compare HEAD to itself
  and look empty, and a human-push head written there would make an
  empty round look ahead. A first attempt with no recorded head uses
  `baseSha`. A previous round's commit is not progress, so a round that
  added nothing fails with the rate-limit reason once grace has elapsed
  rather than advancing — including a suggestions round, which must not
  complete on the approval it carried. The comparison reads the
  worktree, never the pull request head, so a human push that only
  moved the PR is not the worker's. An unreadable worktree still fails
  open. A re-seeded round with no recorded `roundStartHeadSha` is not
  compared to `baseSha` by the in_progress sweep — that would treat the
  previous commit as progress — so the sweep answers unknown and fails
  open. The reviewing gate, once grace has elapsed, does fall back to
  `baseSha`: it must not invent a "no commits" failure.

  **Runs for every host now, not just the local one (`#1100`).** Before
  `#1100`, the check fell back to "advance anyway" unconditionally for every
  remote-hosted task, because the salvage commit the `* → failed` path
  below relies on could only be taken on the local filesystem — firing the
  gate without a way to salvage would have failed a remote-hosted task,
  terminated its session, and left the tree dirty with no way back, worse
  than not having the check at all. `host-git.ts`'s `commitHostWipChanges`
  (`commitWipChanges` locally, a proxied `/internal/git-commit-wip` route
  remotely) closed that gap, so `checkReviewingGate` now runs unconditionally
  for every host. `failReviewingGate` — the function that actually executes
  a no-commits failure — is what now decides whether a remote host's version
  skew or unreachability should fail this gate open: it probes
  `commitHostWipChanges` **first**, before its own status CAS lands, and
  only proceeds with the failure once that probe succeeds (`ok: true`,
  whether or not anything was actually dirty). An `"unsupported"` (an agent
  build predating that route) or `"unreachable"` result leaves the task's
  status untouched and logs a warning instead — the same fail-open posture
  the gate used to apply to every remote host, now correctly scoped to only
  the version-skew/unreachable case. `hasCommitsPastBase` (the grace-window
  lookup used for the shell-tail/rate-limit checks below) has the identical
  no-host-restriction fix, for the same reason.

- **The finished-since-claim check closes the reject snap-back.**
  `sessionStatus === "finished"` is a level, not an edge — once a
  session's last-turn-ended latch is set, it stays set until that
  session's NEXT turn starts or a genuine keystroke clears it. Reject
  (see [`tasks.md`](tasks.md)'s board actions) deliberately leaves a
  still-alive session's latch untouched so a human can type feedback into
  it themselves; without this check, the very next reconcile tick would
  re-derive "finished" from that SAME stale latch and snap the task
  straight back to `reviewing` before the human ever got a chance to type
  — pushing again and spawning a second review agent that clobbers
  `reviewSessionId`. `claimedAt` is reset on every fresh entry into
  `claimed`/`in_progress` — a new claim, Retry, a human Reject, **and an
  automatic auto-return round** (`autoReturnTask`, issue `#1357`) —
  covering all four without a new column. A rolled-back auto-return (its
  own re-seed attempt failed) restores the original `claimedAt` too, for
  the same "the clock the budget check reads must not have moved" reason.

**Shell-tail handoff (`#1380`, task 441117).** An outstanding background job
normally suppresses the completion signal, so the hand-off to review waits
on it — but a stuck **shell** job (a `until ...; do sleep 5; done` wait loop
the worker started for its own gate run and never stopped) would otherwise
hold the session at `derived.status === "background"` forever, since
nothing re-stamps `backgroundTasksAt` after the final turn and the
stale-latch sweep can't beat the task budget. `isShellTailHandoff`
(`task-reconciler.ts`) treats the worker's turn as finished once its turn
ended since the claim and the ONLY thing keeping the session from deriving
`finished` is outstanding **shell** tasks that have outlived
`SHELL_TAIL_GRACE_MS` (5 minutes) past that turn end — outstanding
agent/subagent/MCP background work still blocks the hand-off regardless
(issue #428). A command that is still working is waited for longer (#4570):
while a fresh resource report (`resources.sessions[<id>].busyCores`, at least
`workingCores`) says the session is using the processor, the reconciler keeps
waiting, up to `SHELL_TAIL_BUSY_MAX_MS` (45 minutes) after the turn ended and
never past the task's time budget. Without a fresh report, or with an unknown
use (an older agent), the 5 minutes stay, as they do for a waiting loop. This backstop feeds two places: the `in_progress → reviewing`
handoff above (once the grace has elapsed, the reconciler stops waiting and
runs the normal commits-past-base gate; a worker with no commits yet keeps
waiting instead, since the gate could only fail it, and the budget is its
backstop — though once `now - lastTurnEndedAt` reaches `SHELL_TAIL_NUDGE_MS`
(20 minutes), `nudgeShellTailWorker` nudges it (at most twice per spell, sharing
`MAX_WORKER_NUDGES`) to check or kill a stuck wait loop), and the per-task time budget
(`tasks.md`'s Safety envelope) — a task that hits its budget while its
worker has finished (cleanly, or behind such a shell tail) **with commits on
the branch** is handed to `reviewing` instead of force-failed, since failing
it now would throw away completed work the normal handoff was about to pick
up anyway. Outstanding non-shell background work, or a worker still mid-turn
with no commits, still fails on budget expiry — except a worker whose
rate-limit grace window is still open (#2930), which is held instead of
force-failed. The budget applies again once that window has elapsed.
A worker that finished behind a shell tail with no commits is not salvaged either; its
failure reason says so (`budget exceeded after N minutes; the worker had no commits and was
waiting on a background shell job`, #3111). The shell-tail helpers live in `task-turn-signals.ts`.
A finished worker whose worktree cannot be read when the budget runs out (its host is
briefly unreachable, so the commits-past-base verdict is `unknown`) is neither
salvaged nor failed at once (#2459): with Task Master enabled, the budget failure
is deferred and the task stays `in_progress` across the first two consecutive unreadable
reconcile ticks and fails on the third (`UNKNOWN_VERDICT_DEFER_TICKS` in `task-budget-salvage.ts`, counted per claim in a
capped in-memory map). A readable verdict on a later tick ends the deferral (`ahead`
is salvaged, `none` fails with the plain reason). If the worktree is still unreadable
on the third tick, the task fails with `budget exceeded after N minutes — the
worktree's commits could not be verified, so a Retry may recover work`.

### Continuation nudge

A worker that ends its turn with nothing committed — a summary that announces
the next step instead of taking it, an offer to continue, a question nobody
will answer — used to fail the task on the spot. Anthropic's Opus 5.5 guide
says to treat a text-only end of turn as a report, not as proof the task is
done, so `failReviewingGate` (`task-gate-failure.ts`) first asks
`nudgeInsteadOfFailing` (`task-nudge.ts`):

- It applies only to an `in_progress` spell whose worker has a finished turn
  and no rate-limit or `api_error` signal (those have their own paths, below for
  a lost model connection).
- It types one short continuation through `promptLiveTaskWorker` (nothing is
  committed yet; nobody can answer; carry on and commit, or state the blocker in
  one line and end the turn), up to `MAX_WORKER_NUDGES` (2) times per spell.
  `tasks.nudgeCount` / `tasks.lastNudgedAt` record it; a count from before the
  latest `claimedAt` belongs to an earlier spell and is ignored, so no reset
  write is needed on retry or reject.
- After a nudge, `agentTurnInFlight` tells the reconciler whether the nudged
  turn is still running. It waits while true, for at most `NUDGE_TURN_GRACE_MS`
  (10 minutes) from `lastNudgedAt`; when false, even an immediate finish can
  earn the next nudge. Older agent builds that omit the signal fall back to
  comparing `workFinishedAt` with `lastNudgedAt` plus a 5-second clock-skew
  tolerance.
- A worker that cannot be typed into (blocked on a dialog, gone, host
  unreachable) fails as before and does not count a nudge. The per-task budget
  stays the backstop for a nudged turn that never ends.
- A no-commit worker stuck behind a background shell job past
  `SHELL_TAIL_NUDGE_MS` (20 minutes) is nudged through `nudgeShellTailWorker`
  (`task-nudge.ts`), sharing `MAX_WORKER_NUDGES` and the same refusals, but
  naming the outstanding job's description so it can check or kill a stuck wait
  loop; if it cannot be typed into or stays behind the same job, it is left
  alone until a new turn ends and the budget remains the backstop.
- A worker whose turn is still open in the current `in_progress` spell
  (`agentTurnInFlight === true` or no `lastTurnEndedAt` since `claimedAt` /
  `lastNudgedAt`, because `agentTurnInFlight` caps at 15 minutes) with no entry
  in `outstandingBackgroundTasks` (note: only Claude-shaped `Stop` /
  `SubagentStop` payloads populate this list, and `beginAgentTurn` clears it at
  turn start), no active subagents (`subagentCount === 0`), not in rate-limit
  grace, and no PTY output (`lastActivityAt`) for at least `WORKER_STALL_MS`
  (45 minutes) is handled by `nudgeStalledWorker` (`task-nudge.ts`) from the
  `in_progress` sweep in `reconcileTasks`: on the first stall (sharing
  `MAX_WORKER_NUDGES` and the fresh-row guard, and recording
  `lastStallNudgedAt`), it types a short continuation prompt; if no real output
  arrives past the nudge's own TUI-redraw echo window (`NUDGE_ECHO_WINDOW_MS`,
  15 seconds) and `NUDGE_TURN_GRACE_MS` (10 minutes) elapses past
  `max(lastStallNudgedAt, lastActivityAt)` (or it hits `MAX_WORKER_NUDGES` on a
  later stall), the reconciler fails it early with `worker stalled: no output
for <N> minutes` and `via: "worker-stalled"` through the same
  diagnostics/kill/sync/worktree-cleanup path as the budget.
- A worker flagged `worker-not-started` (below) is never stall-nudged
  (#3811): it sits on a startup prompt a human may still answer, and a
  continuation typed into that prompt would answer it blindly. The check reads
  the snapshot and then the fresh row, because `checkWorkerStarted` can set the
  flag earlier in the same tick. Its budget stays the backstop.

### Lost model connection

A turn that ends on a transient API error (a `stop_failure`, not a real end of
turn) is handled by `handleLostConnection` (`task-connection-lost.ts`), which
the `in_progress` sweep calls before the stall nudge and the reviewing gate:

- `isTransientApiError` classifies the error detail: `server_error`,
  `overloaded`, `unknown` (Claude Code), `provider.error` and
  `provider.unknown` (opencode), and agy's text starting `UNAVAILABLE`,
  `INTERNAL` or `DEADLINE_EXCEEDED (code N)`. A failure the session flags
  `errorTransient` is transient too (opencode's `unknown` type, whose detail is
  free text). Everything else is not transient.
  `rate_limit` keeps its own path (grace window and park) and never reaches it.
- Up to `MAX_CONNECTION_RETRIES` (3) attempts per spell, 30 seconds, 2 minutes
  and 5 minutes after the error, through `promptLiveTaskWorker`. The task stays
  `in_progress` meanwhile, even with commits past base. The waiting does not
  extend `budgetMinutes`.
- A CLI that carries on by itself gets nothing typed. A `turn_start`,
  `tool_done` or non-`done` `progress` hook stamps `SessionInfo.turnResumedAt`,
  which counts as running when it is later than the error: the hook clears the
  error state well before the output is sustained enough to read as `working`.
  Every new `claimedAt` also clears the lost-connection columns
  (`NO_LOST_CONNECTION`).
- The state is on the task row (`connectionRetryCount`, `connectionRetryAt`,
  `connectionLostAt`, `connectionLostDetail`, `connectionRetryPending`), so it
  survives a restart and the session's error state being cleared. An attempt is
  claimed with a compare-and-swap before typing, so two ticks cannot send it
  twice and a Reject, Retry or Cancel stops it. The count belongs to the spell
  since `claimedAt`, and returns to 0 once a continued turn ends normally. It is
  separate from `nudgeCount`.
- Nothing is typed while something runs in the session (the CLI continued by
  itself).
- With the attempts used up, or a session that cannot be typed into, the
  reviewing gate decides as usual. A failure then reads `lost the connection to
the model provider (<detail>) after <n> attempts to continue`, with a note
  that the work is saved on the branch when the WIP commit succeeded.

## The agent's contract

Every Task Master spawn is prompted with a standing preamble ahead of the
issue text, built in one place (`task-prompt.ts`) and shared by every
worker spawn site — claim, retry, the reject re-seed, and the reconciler's
automated re-seeds (red CI, PR review comments, review feedback, rebase);
the review agent gets its own shorter preamble instead (below). Before it, a
worker received literally the issue title and body and nothing else, which
left it to guess a completion contract it can't see from inside the
worktree. The rules it states, and why each is unguessable:

- **Ending your turn is the completion signal.** It's purely observed — the
  agent's `Stop` hook maps to a `done` progress message, which is what makes
  the session read as `finished`, which is what advances `in_progress →
reviewing`. There is no marker to write, tool to call, or endpoint to hit.
- **But do not exit the process.** A session that dies before the task
  reaches `reviewing` fails the task unconditionally (see
  [`tasks.md`](tasks.md#lifecycle)). "Stop talking" and "quit" are
  indistinguishable from inside the agent and as different as possible from
  outside it.
- **Drain background jobs before ending the turn.** See "Shell-tail
  handoff" above for the one bounded exception.
- **Review your own diff before committing.** The worker cannot see from
  inside the worktree that its diff goes to a separately spawned reviewer
  (see [Review agent mechanics](#review-agent-mechanics) below) that cannot
  edit files there and draws on a small, never-reset round budget shared
  with CI and PR-comment auto-returns — a defect the worker catches itself
  costs nothing, and the same defect caught downstream spends one of very
  few automatic chances to fix it. Deliberately CLI-neutral (no named
  command or subagent): it has to hold on whatever CLI and target repo Task
  Master is running against, the same reasoning `buildTaskMasterPreamble`'s
  own doc comment gives for naming no verification commands either.
- **Commit, and leave the worktree clean.** Untracked files block approval
  exactly as hard as uncommitted edits — promotion refuses a dirty tree, and
  `git status --porcelain` counts untracked as dirty. Uncommitted work also
  reports as "nothing changed" in the `→ reviewing` diff-stat.
- **Don't push, open the PR, or touch the issue.** Mullion does all of that
  on human approve.
- **Budget**, when one is configured, stated explicitly.
- **Never block on a question or a permission prompt.** This used to be
  conditional on an `auto` flag — a claim a human made was assumed to have
  someone watching to answer. It doesn't anymore (issue #964): the
  `in_progress → reviewing` gate's "no commits ahead of base" failure
  doesn't care how the task was claimed, so a manually-claimed worker that
  stops to ask dies exactly the same death as an autonomously-claimed one,
  and every re-seed (retry, reject, red CI, review feedback, rebase) hands a
  fresh session to nobody regardless of who made the original claim.
  branchdam-mobile tasks #66/#67 are the concrete case this closed: an
  opencode worker invoked the superpowers `brainstorming` skill, asked a
  clarifying question nobody answered, and failed with no commits.
- **Delegate sizeable, independent parts to a cheaper model — when one is
  configured.** A CLI-specific clause, rendered only when (1) the worker's
  command resolves to an agent that has a subagent primitive, (2) the install
  set a **Delegate model** for that CLI (Settings → Models, the `delegateModel`
  field next to each CLI's default and reviewer model; empty means no
  delegation guidance at all), and (3) that model is cheaper than the one the
  worker actually runs (`getAdapterDelegationHint` in
  `hook-adapters/index.ts`; a plain shell gets nothing). Claim, retry, and follow-up
  prompts (reject, red CI, review feedback, suggestions, rebase, PR comments)
  all resolve and carry the same delegation context, so a worker re-seeded
  into a fresh agent session receives the guidance too. The clause names the
  configured model, tells the worker a subagent adds its own cost so only
  independent, sizeable parts are worth handing off, and tells it to brief the
  subagent fully because it sees nothing else.

  "Cheaper" is decided by each adapter's `modelTier` (`hook-adapters/
delegation.ts`): Claude `haiku < sonnet < opus < fable`, Codex `luna <
terra < sol < astra` (from the descriptions `codex debug models` prints). **`opusplan` ranks as Sonnet** — it is Opus only while
  planning, and a Task Master worker is never in plan mode, so it effectively
  runs Sonnet and is not told to delegate to Sonnet. A model an adapter cannot
  rank (the CLI's own default, an opencode/agy/mcode id) shows the clause unless
  the two names are identical: the operator chose the delegate on purpose. The
  one exception is a Claude delegate outside the four `Task`-tool aliases below,
  which shows no clause at all. The
  worker's model is resolved exactly as the spawn resolves `--model`
  (`task-delegation.ts`), so a task's `Model:` line is honoured.

  The clause names each CLI's own delegation primitive and its own way of
  choosing the child's model — Claude Code's `Task` tool takes a
  `subagent_type` and an optional per-call `model` that takes precedence over
  that subagent's own definition's `model:` frontmatter (ignored for
  `subagent_type: "fork"`, which always inherits the parent model, and
  ignored outright when the tool reports that the model parameter is ignored
  on this session), Codex's `spawn_agent` takes a per-child model and
  reasoning effort where the install exposes them, opencode's subagent tool
  takes an `agent` (the subagent type; 1.x calls it `subagent_type`) and, on
  2.x, an optional per-call `model` written as `providerID/modelID` or
  `providerID/modelID#variant` — Mullion only WARNS below 2.0.29 rather than
  refusing the agent, so a 1.x install still launches and the row hedges with
  "where the tool offers it" — agy's `invoke_subagent` takes a spec with a
  model and a `modelTier`.

  This is **advisory**, not an obligation to delegate: the agent decides
  whether a split is worth it. Why it is opt-in now: before the setting
  existed the hint was unconditional ("route the mechanical parts to a cheaper
  model") and named no model, and across ~930 Claude Code worker transcripts
  none made a subagent call. Claude Code's `Task` tool accepts only the four
  aliases `sonnet | opus | haiku | fable` for its `model`, so the clause maps a
  stored full id or `[1m]` variant to one of those, shows no clause for a
  delegate that belongs to none of the four families, and the Claude Delegate
  picker offers only them.

  Every variant of the clause ends by keeping the worker responsible for the
  final commit on the branch. That is load-bearing, not boilerplate: a
  delegated implementation must not be able to satisfy the "no commits
  ahead of base" gate on its own, or the reviewer would judge a diff the
  worker never read.

- **Don't end your turn with work still owed; stay inside the Scope; run a
  real check.** Three lines drawn from Anthropic's model prompting guides for
  unattended agents. Ending a turn is final here, so the worker is told not to
  end it with a summary that announces the next step instead of taking it, an
  offer to continue, or a list of non-blocking decisions, and to work through
  ordinary obstacles (errors, timeouts, failing tools) while leaving a
  deliberate blocker alone and recording it on a `Decision:` line. Scope: do
  only what the issue's Scope (or the follow-up round's own instructions)
  asks, put extras on a `Decision:` line instead. Verification: a fresh
  worktree has no dependencies, so install them with the repo's own package
  manager and lockfile (never sudo), a syntax-only check or a command that
  failed to start is not a check, and a check that cannot run goes on a
  `Not run locally:` line. Where the project has a setup recipe, the worker is
  told instead that Mullion is installing them: not to start an install while
  it runs, to run `mullion project setup --wait` before the first command that
  needs them, and to install them itself only if the wait did not answer `ok`
  and they are missing.

The review agent gets its own shorter preamble instead — it keeps the
advisory "you are not expected to make changes" framing and adds the hazard
that it runs in the worker's _own_ worktree, so any file it writes there
blocks the human's approve.

The preamble is prose in the prompt, not a parsed protocol; nothing reads it
back. Editing the wording is safe as long as no line becomes a whole-line
`Manual:`/`Agent:`/`ReviewAgent:` directive — there's a test guarding that.

The bundle's `task-worker` skill (`src/bundle/skills/task-worker/`, shipped
to every CLI the same way `host`/`browser`/etc. are — see
[`agent-guide.md`](agent-guide.md)'s "Where your skills actually come from")
elaborates on the last bullet: what to actually do instead of asking, and
how to split a worker's own self-review pass from the separate reviewer's.
It gates itself on the opening line of the worker's own prompt rather than
an env var, since nothing marks a Task Master session in the process
environment, and explicitly excludes the review agent's own prompt shape.
It deliberately does not restate anything already in this preamble.

The review agent's own counterpart, `task-reviewer`
(`src/bundle/skills/task-reviewer/`, issue #955, same delivery mechanism),
elaborates on `buildReviewPrompt` the same way: what actually earns a
`findings` entry (a finding's severity decides the verdict: only a
`critical` or `warning` sends the task back and earns another review, while
an all-`suggestion` review is _approved_ and its suggestions are applied once
with no re-review — or, all `docs`/`nit`, collected instead (see tasks.md,
"Collected nits") — though one tagged `kind: "defect"` counts as a
`warning`), how a follow-up round is a delta review of the range
since the last reviewed commit (`reviewCoveredHeadSha`, written only when a
verdict is ingested — not `lastReviewedHeadSha`, which a human-push re-arm
stamps with a head nobody has read; with none recorded the review is a full
one), what an `approved` verdict should mean, and the constraint of verifying
a diff from inside the worker's own live worktree without dirtying it. It
gates on the review prompt's own opening line, excludes the worker's prompt
shape, and is deliberately self-contained: it does not depend on or
reference a project's own custom reviewer subagent (`project_tooling.
reviewerAgent`) or any externally-installed review-methodology skill,
since neither is guaranteed present on an arbitrary target repo or CLI —
those remain separate, optional layers on top, not something this skill
leans on.

## Review agent mechanics

**Review phase of a `reviewing` task with no live review.** `deriveReviewPhase`
(`task-approval-state.ts`) names what the board shows while no reviewer runs:
`rebasing`, `rebase-rate-limited`, `head-diverged`, `no-reviewer`,
`push-failed` or `awaiting-review`. `push-failed` is a task with no `prNumber`
and a non-null `githubSyncError`: GitHub has no pull request for the branch (the push was refused, or the
push worked but opening the PR failed), so no review can start until the
recorded GitHub error is fixed; the text points to it rather than naming a cause.
It outranks `awaiting-review` but not a live review session/run, the `rebasing`
hold or the rate-limit hold. A task that has a PR is never `push-failed`, so a
stale sync error cannot trigger it.

**The review agent is not purely advisory — it can drive one bounded round
back to the worker.** It runs once per `reviewing` entry, in the worker's own
worktree (the worker's turn is already over, so there's no concurrent-write
race), seeded with the task's title/body and pointed at the diff ("Review
this task's diff. You are not expected to make changes."). It has **no**
path to approve, reject, or send a task to `done`/`failed` — approve and
reject stay a human's call, via the buttons in the task detail panel
(unless `autoApprove` removes that human step — see
[Auto-approve](#auto-approve) below). What it CAN do:

- **Wait for CI before it even starts.** The spawn is decoupled from the `→
reviewing` transition itself — `task-reconciler.ts`'s
  `processPendingReviewSpawns` is a separate pass, run every reconcile tick
  (gated on `settings.taskMaster.enabled`, same as the transition it used to
  ride along inside — a review-agent spawn is new autonomous work, not the
  "already claimed/in_progress" progression the reconcile tick stays ungated
  for), that spawns the review agent for any `reviewing` task with no
  `reviewSessionId` yet. This exists because the transition and the draft PR
  open aren't atomic: a reviewer spawned inline at the transition would run
  before the PR — and therefore CI — exists at all. If the task has a PR,
  this pass resolves CI on its head commit (`github.ts`'s
  `fetchRunsForHead`/`computeCiStatus`) and holds — on `in_progress`, on
  `null` (no runs registered yet, indistinguishable at lookup time from
  "this repo has no CI at all"), **and** on the lookup itself throwing (a
  transient network blip, or GitHub not yet consistent on the brand-new
  PR) — up to `settings.taskMaster.reviewCiWaitMinutes` (default 15; `0`
  disables waiting — no env-var counterpart, since this is the one knob a
  stranded task on a repo with no CI needs live rather than a restart). All
  three share the same root cause: the very first lookup happens within
  moments of the push that created the head commit, before GitHub has
  necessarily registered the Actions run or even become fully consistent on
  the PR itself, so treating any of them as "proceed" on the very first
  check reproduces the #213782 incident this whole change exists to fix.
  Past the deadline — or immediately, for the genuinely nothing-to-check
  cases (no repo configured, no token, no PR yet) — it spawns anyway rather
  than let CI awareness become the reason a task never gets reviewed; a
  missing/failed check just means the reviewer sees no CI context instead
  of real pass/fail results. Waiting on `null`/throws too means a repo with
  no CI configured at all now costs up to `reviewCiWaitMinutes` worth of
  polling (two GitHub calls per tick) before its first review spawns,
  instead of spawning instantly — a deliberate tradeoff (Hermes review, PR
  #742) given this pass has no per-task backoff, acceptable at this tool's
  scale.

  **Review during CI (`taskMaster.reviewDuringCi`, default on).** The wait
  above on `in_progress` and `null` applies only with the setting off. With it
  on, `resolveReviewCi` returns the head's CI as it stands, with a note that it
  was unfinished, and the review dispatches at once. A thrown lookup and an
  uncomputed mergeability still wait, as above. CI still gates the merge: the
  auto-approve gate holds until it is green, and the red-CI return takes a
  head that fails. Any auto-return that finds the review still in
  flight (red CI, a PR comment) discards it: a session reviewer is terminated
  before the worker is re-seeded (they would share the worktree; a failed
  terminate abandons the return for a later tick), and a Hermes run is stopped
  once the round has started. A red-CI return carries an earlier approval.

  **A conflicting PR is not reviewed (#3339).** The same lookup reads the PR's
  `mergeableState`. GitHub runs no `pull_request` workflows on a PR it cannot
  merge, so a `dirty` PR has no CI to wait for and a review of its stale head
  is wasted; this holds past the CI deadline too. Both dispatch passes (the
  session spawn and `processHermesDispatch`) then call `holdConflictingReview`
  instead of spawning: while the project auto-rebases (`autoApprove`) and
  `rebaseAttempts < MAX_REBASE_ATTEMPTS` it calls `attemptAutoRebase`, which
  owns the attempt counter. The dispatch queries already skip a task whose
  rebase worker is in flight (`rebaseStartedAt` within
  `REBASE_ATTEMPT_STALE_MS`) or in rapid-exit backoff, so a running rebase is
  never stranded or doubled. Once the attempts are spent, the rebase declines
  (it cannot run: no worktree, no seed-capable agent, a failed spawn) or the
  project does not auto-rebase, `returnConflictingPrToWorker` sends the task back to its
  worker through `autoReturnTask` with `reason: "conflict"` and a prompt
  (`buildRepairPrompt`, conflict point) to rebase onto `origin/<base>`, resolve the conflicts
  and finish its turn (Mullion pushes as for any auto-return). That return spends
  no `autoReturnRounds` round, carries no approval and does not touch
  `inconclusiveReviewRearmCount`. It has no cap of its own, so it happens at most
  once in a row: if `lastAutoReturnReason` is already `conflict`, that return made
  no progress (below) and the PR still conflicts, the task is parked for a human (`needsHumanReason: "rebase-exhausted"`,
  or the review-loop reason it already carried, which is preserved).
  The same park happens, once and without a retry on later ticks, when
  `attemptAutoRebase` returns `blocked` (a session that had to stop first could
  not be stopped), when the task has no worktree or agent command to send back
  to, when the worker's agent cannot take a seed prompt, or when the return
  itself fails (the reseed could not spawn). A park is recognised by the
  ` (Mullion will not retry automatically)` suffix on `mergeError` together
  with a non-null `needsHumanReason`, not by the reason alone: a human reject or
  a re-arm clears the reason, which lifts the park even though `mergeError` is
  left alone.
  A `null`/`unknown` mergeability (GitHub still computing) waits a tick like an
  unfinished CI run, bounded by the same `reviewCiWaitMinutes` deadline, then
  dispatches as before. Once the PR reads mergeable again, the `Conflicts with`
  note the rebase flow left in `mergeError` is cleared.

  **A worktree off the task's branch (#4523).** The hold below compares the
  _branch_ with the PR head, so a commit made on a detached HEAD is invisible to
  it. `reattachTaskBranch` (`src/services/git-reattach-task-branch.ts`, run on
  the worker's host; `/internal/git-reattach-task-branch` for a remote one) runs
  when a worker's round ends (`handoffInProgressWorker`, before the no-commits
  gate and any push) and before a worker starts again in a kept worktree
  (re-seed, Send back, retry, auto-rebase), and before approve and re-review. It
  writes only in the task's own linked worktree. A detached HEAD at or ahead of
  the branch tip is reattached: `git update-ref <ref> <new> <old>`, then
  `git symbolic-ref HEAD`, leaving index and files alone. Another branch,
  diverged, behind, checked out elsewhere, or an unfinished
  rebase/merge/cherry-pick/revert/bisect is refused: nothing is pushed, reviewed
  or started, no round is used, and the task waits with
  `needsHumanReason: "off-branch"` (the note is in `tasks.ciHoldNote`). An
  unfinished operation in a conflict or rebase round keeps that round's own
  handling. `clearStaleNeedsHumanReasons` lifts the hold once the worktree is
  back on the branch. An answer git or the host cannot give, including an agent
  too old for the route (logged once per host), changes nothing.

  **A broken task worktree (#4379).** Task worktrees live inside the project
  checkout, so git run in a folder that lost its `.git` answers for the main
  checkout. Every start of a worker, reviewer or rebase agent in an existing
  task worktree (re-seed, auto-return, Send back, retry, review spawn,
  auto-rebase) first goes through `ensureTaskWorktree`
  (`src/services/task-worktree-repair.ts`; auto-rebase skips it for a worktree
  it has just found usable). The check runs on the worker's host
  (`checkTaskWorktree` in `git-task-worktree.ts`;
  `/internal/git-task-worktree/check` for a remote one) and answers:

  - **usable**: the folder has its own `.git`, `git rev-parse --show-toplevel`
    is that folder, and it is a linked worktree, not the main checkout. Dirty
    or mid-rebase is usable, and nothing touches it.
  - **broken**: the folder is missing, empty, or has files and no working
    `.git`.
  - **could not tell** (host unreachable or busy, git timeout): nothing starts,
    nothing is failed or spent, and a later tick tries again. A human's reject
    is refused, except that a live worker on a silent host is left alone.
  - **no repository**: the project folder is in no git checkout, so there is
    nothing to fall into or cut from; the start goes ahead as before.

  A broken one is repaired first. The task's sessions running in the folder are
  ended (a next prompt never goes to them); if one cannot be, nothing is
  renamed. A folder with files is renamed to `broken-<timestamp>-<name>` beside
  it, never deleted (the name is outside the `mullion-task-` prefix the orphan
  sweeps remove; delete it by hand once nothing in it is wanted). Its `.git` file becomes `.git.broken`, so git there cannot act on the new worktree's registration. The branch is
  then checked out again with `resumeTaskWorktree`, keeping unpushed commits.
  If that fails, no agent starts and no round is spent. The reason names the
  folder and git's own error: Send back, review spawn and auto-return hold the
  task with `needsHumanReason: "off-branch"` and a `ciHoldNote`, a retry fails
  the task again with it as `failureReason`, and auto-rebase records it in
  `mergeError`. An agent too old for the routes starts as before (logged
  once per host).

  `recreateDoneTaskWorktree` (Send back, post-approve CI fix) uses the same
  repair and now leaves a usable leftover worktree, with its uncommitted work,
  as it is. When auto-rebase's removal leaves files behind, `mergeError` says
  `could not remove the old worktree: …` and the leftovers take the same repair.

  **A removal that stops halfway, and a folder still in use (#4643).**
  `git worktree remove --force` has its own limit
  (`WORKTREE_REMOVE_TIMEOUT_MS`, 120 s), and the primary's request limits for
  the routes that remove a worktree are derived from it. When git fails or times
  out with the folder still there, `removeWorktree` deletes the rest with
  `fs.rm` and prunes, only inside the project's `.mullion-worktrees/`
  (`git-worktree-leftover.ts`; a link there is removed, not followed, and a
  locked worktree is left alone). The repair's rename is retried for about 10 s
  on `EPERM`, `EBUSY` and `EACCES`; a folder that becomes missing or empty
  meanwhile needs no rename. When it is still held, the answer is **could not
  tell**: auto-rebase and the conflict return try again on a later tick and
  spend nothing. After 30 minutes of that for one task (in memory, so a restart
  starts it again) it is parked with the usual note. Any other rename error
  parks at once. `clearStaleNeedsHumanReasons` also lifts a park for an
  unusable worktree once the folder is missing or empty and the task's branch is
  on the host, along with the `Conflicts with …` note in `mergeError`; the same note
  is lifted only once, so a cause the folder does not show cannot cycle. A park
  for a worktree on the wrong branch keeps the rules above.

  **Review dispatch waits for unpublished commits (#3382, #3639, #3808).**
  A Hermes run reviews a clone of the PR head, and a session reviewer reads
  the worktree. Both dispatch passes release their spawn claim and hold while
  the worktree tip carries commits the PR lacks (`holdForUnpushedHead`).
  The draft-PR backoff retries pushes when the PR head is an ancestor of the
  tip or the diverged commits resolve to the exact same Git tree, as with a
  commit-message amend. For a same-tree retry, the force-with-lease expects
  the PR SHA from the comparison and pushes that comparison's worktree SHA,
  so a concurrent human push wins and a newer local commit cannot slip in.
  A diverged tip whose tree differs or cannot be read stays held and shows
  `needsHumanReason: "head-diverged"`. When divergence is detected,
  `inspectHeadDivergence` (`src/services/git-adopt-remote.ts`) compares local
  commits against the PR head by patch identity (`git cherry`), failing closed
  for merge commits, commits `git cherry` omits (such as empty commits), dirty
  worktrees, detached HEADs, or in-progress git operations, and records the
  result in `tasks.headDivergence`. Unmatched commits already on
  `origin/<PR base branch>` are counted in `baseCommits`, not listed, which
  changes only the report: they still block adoption. An older agent, or a base
  ref that does not resolve, lists them all. When the worktree is clean and every local
  commit is patch-equivalent to one on the remote, the detail drawer offers
  **Adopt remote head** (`POST /api/tasks/:id/adopt-remote-head`), which
  re-verifies patch equivalence and cleanliness before running
  `git reset --hard <prHeadSha>` and clearing the hold so the next reconcile
  tick re-evaluates CI and review from the new head. With
  `settings.taskMaster.autoAdoptRebasedRemote` enabled, `holdForUnpushedHead`
  performs the same safe adoption automatically. A tip that is behind the PR, an
  unreadable tip, or a PR commit absent from the checkout still reviews the
  PR head. Older agents retain their existing HEAD-log comparison.
  After `UNPUSHED_HEAD_MAX_PUSHES` (3) refused pushes for a tip, the card
  records a sync error. Ahead-tip retries continue on backoff, while
  same-tree retries stop for that tip and surface `head-diverged` if no
  other needs-human reason is set. Workflow approval refusals do not
  count, and approving resets the backoff. Once the heads
  match, the next dispatch clears any stale head-hold text and reviews that
  commit. `clearStaleNeedsHumanReasons` (`task-stale-needs-human.ts`, called
  from `processReviewingPrState`) also clears a stale `head-diverged` reason
  when the local tip matches the PR head.

  **Commits made after the handoff (#4570).** Every push for a task stores the
  pushed commit and the time (`tasks.lastPushedHeadSha`/`lastPushedAt`,
  `task-push-record.ts`; an agent too old to report the commit clears both).
  Each tick, after review ingest and before auto-approve, `pushLateCommits`
  (`task-late-commits.ts`) pushes a `reviewing` task's branch when its tip is
  no longer that commit and all of this holds: the worker ended a turn since the
  push and is not in one, no background command runs, the worktree is clean, on
  the task's branch and in no rebase or merge, no review is running, no rebase
  attempt is in flight, and the pull request head is still the recorded commit.
  The push is `openDraftPRForTask` leased on that commit, so a push by somebody
  else is never overwritten; any other head keeps the hold above. Afterwards the
  review handle and carried approval are cleared, so the new head is checked and
  reviewed like any other; a parked review round is re-armed as a human push
  re-arms it (`tasks.humanPushRearmed` included, so the next verdict is not
  judged against the parked round). A `rebase-exhausted` or
  `head-diverged` park is lifted, but no rebase attempt is given back, so a new
  conflict parks the task again. While such commits are waiting, auto-approve
  holds with `unpushed-commits` (a dirty tree is left to approval's own
  refusal). A worker whose session has ended will never finish a turn, so its
  task is parked as `head-diverged` for a person. A row with no recorded push behaves as before
  until its next push.

  **Other pushes that move the head (#4631).** An approval is for the head the
  reviewer saw. A `task-push` for a `reviewing` task with an ingested verdict
  and no rebase attempt on record clears the review handle and carried approval
  the same way (`task-pushed-head-review.ts`), unless the recorded head did not
  move; an auto-rebase worker's push keeps them. The push of an approved
  workflow change (`retryUnpushedExistingPrs`) waits while the worker is in a
  turn or has a background command running, and also clears an ingested
  session verdict unless the worker's last turn is known to have ended before
  it.

  Model resolution for the reviewer follows the same per-CLI split as the
  worker's own (see [`tasks.md`](tasks.md#agent-selection)) — `commandIsOpencode`/
  `commandModelCli` pick opencode's `Reviewer-Model:`/`Model:` fallback chain
  or a claude-code/codex/agy reviewer's own `--model` flag, resolved
  independently of whatever the worker command used. The top tier is the
  task's own `reviewer_model` (set in the detail panel), above the
  `Reviewer-Model:` directive; the user's `small_model_override` is passed to
  the reviewer only when worker and reviewer share a CLI family.

  A CAS on `tasks.reviewSpawnClaimedAt`, claimed immediately before the
  spawn's own I/O, keeps a concurrent Reject/Give-up/Approve from racing a
  reviewer into existence for a task that's already moved on — but only for
  the claim _write_ itself; `createSessionRecord` is real async work after
  that (possibly a network round-trip to a remote host), so the _final_
  write that records the new `reviewSessionId` re-checks `status =
"reviewing"` too, and kills (`killSession`, not a bare backend
  `terminate` — the row must flip to `"killed"` or the exited-session
  reconciler surfaces it later as an unexplained crash) the session outright
  if the task moved on while it was spawning. A failed spawn clears its own
  claim so the next tick retries; a claim abandoned mid-flight by a process
  crash/redeploy (nothing else ever clears it) is reclaimed once it's older
  than 10 minutes.

- **Write an explicit verdict, atomically.** The reviewer is told to ALWAYS
  write a round-suffixed file outside the worktree (`task-prompt.ts`'s
  `taskReviewFindingsPath` — writing inside the worktree would dirty it and
  block approve's own clean-tree check), as JSON:
  `{verdict: "approved" | "approved-with-suggestions" | "changes-requested",
summary, findings: [{path, line, side, severity, kind?, body}], previous?, scope?,
verified?, notes?, looksGood?}` — `summary` is one verdict sentence;
  `severity` is `critical | warning | suggestion` (the old `blocker`/`major`/
  `minor`/`nit` and a `clean` verdict are accepted as aliases); `kind` is
  `defect | test | docs | nit` (`task-review-kind.ts`; missing or unknown is
  `null`), and a `suggestion` of kind `defect` counts as a `warning`, rendered
  as `[suggestion → warning · defect]`; `previous` is,
  on a follow-up round, a disposition `{ref, status: addressed | still-open |
re-broken, evidence}` for each earlier finding; `scope` is `[{item, status:
met | partial | missing | deviated, evidence}]`, one entry per Scope checkbox
  of the issue (see "Scope check" below); `focus` is `[{item, status: clear |
finding | not-checked, evidence}]`, one per bullet of the issue's `## Review
focus` section (`task-review-focus.ts`; a `not-checked` entry becomes a note
  and no entry changes the verdict); `verified`/`notes`/
  `looksGood` are optional string arrays for what was checked, cross-cutting
  observations that don't anchor to a line, and what's solid about the
  change, respectively. **The verdict is derived, not trusted**
  (`deriveVerdict`, `task-prompt.ts`): any `still-open`/`re-broken` earlier
  finding, any `missing`/`partial` scope item (or a `deviated` one that cites
  no declared decision, which counts as `missing`), or any
  `critical`/`warning`/severity-less finding or `suggestion` of kind `defect`,
  makes it
  `changes-requested`; only other `suggestion` findings make it
  `approved-with-suggestions`; none make it `approved`. The reviewer's own
  `verdict` field is only cross-checked — a disagreement is logged into
  `notes`. (One fail-safe: a bare `changes-requested` with no findings stays
  `changes-requested`, since there is nothing to derive from.)
  Written to a
  temp file and moved into place as the last step, not written directly, so
  a reconcile tick can never observe a torn/partial write.
  `parseReviewFindings` tolerantly falls back to `changes-requested` (the
  whole file as `summary`, no anchored findings, no `verified`/`notes`/
  `looksGood`) for anything that isn't valid JSON in that shape — an agent
  that ignores the contract must never silently read as an approval.
  `renderReviewFindingsMarkdown` renders the parsed verdict into the
  Hermes-style sectioned body actually posted: `**Verdict:**` line, then
  `### Critical` (severity `critical`), `### Warnings`
  (`warning`/unset, or a `defect` suggestion), `### Suggestions` (other
  `suggestion`s) — each with `- None`
  when empty — preceded by `### Earlier findings` on a follow-up round and
  followed by `### Verified`/`### Notes`/`### Scope check`/`### Looks Good` when
  non-empty. A freeform (non-JSON) review renders verbatim instead, since
  its `summary` holds the whole file, not one sentence. So does a structured
  review whose `summary` is over 300 characters _and_ whose `findings`,
  `verified`, `notes`, `looksGood`, `scope` and `previous` are all empty (the old
  whole-review-in-`summary` shape); a long `summary` beside any of those
  still gets the sections.

  **Scope check and declared decisions (#2599).** `REVIEW_METHOD_LINES` tells
  the reviewer to find, for every Scope checkbox, the code or test that
  satisfies it and to check that nothing under Out of scope was done. The
  result is the `scope` array, normalized as tolerantly as the others (not an
  array → `[]`; entries without an `item` or with an unknown `status` are
  dropped). `deviated` is only valid for a departure the worker declared: the
  worker prompt asks it to put each departure, skip, deferral and unrun check
  in a commit-body line starting `Decision:`, `Skipped:`, `Deferred:` or
  `Not run locally:`, and a `deviated` entry whose `evidence` quotes none of
  those prefixes is rewritten to `missing` at parse time. The section renders
  in the PR review body and the comment (one line per item and status), and
  its unmet items reach the worker in the review-feedback prompt. A follow-up
  round re-checks only the items earlier reported `missing`/`partial`, but
  still confirms the branch's final state. `task-decisions.ts` collects the
  worker's lines from `git log <base>..HEAD` (a remote host is read through its
  history routes): line-start prefixes only, subject lines skipped, at most 20
  lines of 300 characters, redacted with `redactSecrets` before the cut. They
  go into the review prompt under "Declared by the worker (judge them, do not
  take them as given)" and, under `### Worker decisions`, into the PR
  description. The external review relay's prompt is out of scope and does not
  carry them.

  **A skip must name its issue (#2724).** The worker prompt also tells the
  worker to file a follow-up issue for each Scope item it skips or defers
  (never as a sub-issue of the task's own issue, which would park the task) and to
  name it on the line:
  `Deferred: <what> (#<number>)`. If it cannot file one (issues disabled, no
  permission) it says so on a `Decision:` line instead, which the reviewer is told
  to check rather than take on the worker's word. At parse time each
  declaration in a `deviated` entry's evidence is judged on its own text, up to
  the next declaration: a `Skipped:` or `Deferred:` one with no `#<number>`
  rewrites the entry to `partial`, so it sends the task back like any unfinished
  item, whatever the other declarations say (a tracked skip cannot carry an
  untracked one, and a `Decision:` or `Not run locally:` line covers only
  itself). The parser cannot tell which issue a number names; the reviewer
  judges that. `deriveVerdict` applies the same rule to a raw scope list. `REVIEW_METHOD_LINES` also asks the reviewer
  for two suggestion-level checks: a new exported symbol, option, field or flag
  with no producer or no consumer, and a change meant to apply to "every place
  that does X" with matches the diff left untouched. Both ride the existing
  `suggestion` severity, so neither blocks by itself.
  It also tells the reviewer to judge the diff and commits, not the PR's own
  metadata: the worker cannot edit the PR description or its draft state, so a
  missing PR-description section or an unrun draft-only check is at most a
  suggestion, even when the issue or the repo's AGENTS.md asks for it.

  The "Prompt repository" and "Prompt path" settings (Settings → Review relay)
  configure the GitHub-side relay's prompt only. Task Master reviews, including
  Hermes as the review agent, always use `buildReviewPrompt`.

  A structured verdict (the file parses as the JSON above, not the freeform
  fallback) is normally read once the review session is `finished` or `exited`.
  A lost or broken agent hook sends neither, so it is also used when the session
  is quiet (#4652): not `busy` (and with no tool, subagent, compaction or
  background task still in flight, whatever the status reads), not waiting for a permission, plan decision,
  answer or gate, and both the file's content and the session's last output time
  unchanged since a tick at least `QUIET_VERDICT_MS` (2 minutes,
  `task-quiet-verdict.ts`) ago. The last output time is only compared with
  itself, so a remote host's clock does not matter, and what was seen is kept in
  memory, so a backend restart starts the wait again. Such a verdict counts as a
  finished review (auto-return, suggestions round, auto-approve), and one warning
  with the task, session, host and agent is logged so the broken hooks can be
  found. A freeform or half-written file still needs `finished` or an exit. Since
  no finished turn then proves the file is this reviewer's own, a review is not
  spawned while the round's old findings file cannot be removed.

  A missing file is treated as **inconclusive**, not "no findings" and not
  "approved" — but not on the very first tick that observes it missing.
  `task-reconciler-review-ingest.ts`'s `processReviewingTasks` only accepts a missing file
  as genuinely absent once the review session has either `exited` (nothing
  more can ever be written) or been alive past `REVIEW_FINDINGS_GRACE_MS`
  (30 minutes — a real review commonly runs the repo's own verification
  gate before writing anything, so several minutes of silence with no file
  yet is normal, not evidence of a crash; `buildReviewPrompt` itself never
  instructs this, deliberately — see the `task-reviewer` skill above).
  Before this fix
  (Task Master trial 220921 / PR #743's incident), a `finished` turn-end
  with no file yet was ingested as inconclusive immediately, and durably —
  `reviewFindingsIngestedSessionId` latched permanently, so a real verdict
  file that landed moments later could never be read. The findings file is
  also unlinked at spawn time (`spawnReviewAgentNow`), not only once
  ingested, so a leftover from a prior same-round attempt is never
  re-ingested as this attempt's fresh output.

- **Post as an actual GitHub PR review**, not a plain conversation comment.
  Once the review session's turn ends, `task-reconciler.ts`'s
  `processReviewingTasks` reads the verdict back and
  `task-github-sync.ts`'s `postReviewFindingsComment` posts it via
  `createPullRequestReview` (`github-write.ts`) — each anchored finding
  becomes an inline comment on its own `path`/`line`, with the round header
  and summary as the review's own body. Falls back to a plain issue comment
  only when the task has no PR yet. **#737 — the verdict maps onto a gating
  review event**: `approved` and `approved-with-suggestions` →
  `event: "APPROVE"` (`isApprovingVerdict`), `changes-requested` →
  `event: "REQUEST_CHANGES"`, missing/inconclusive → `event: "COMMENT"`
  (unchanged). A gating event is only ever posted from a second, separately
  configured **reviewer App** identity (`resolveReviewerToken`,
  `github-integration.ts`; see
  [GitHub integration's Reviewer App section](github-integration.md#reviewer-app-opt-in-a-second-identity--737)
  for how to configure one) — the primary identity that opened the PR
  (`task-promote.ts`'s `openDraftPRForTask`) still can only ever post
  `COMMENT`, since GitHub 422s both `APPROVE` and `REQUEST_CHANGES` from a
  PR's own author. No reviewer App configured, not installed on this repo,
  or a mint failure all quietly downgrade that round's review to `COMMENT`
  from the primary identity — logged at `debug`, never a `githubSyncError`,
  the expected steady state for a repo the reviewer App doesn't cover. A 422
  on an anchored gating attempt (typically a stale anchor: a finding on a
  file that left the PR diff) first retries as the reviewer App with the same
  verdict and no anchors, findings folded into the body, so the verdict keeps
  its identity. Only if that also 422s (or an anchor-less gating attempt 422s
  on its own) does it drop back to a plain `COMMENT` from the primary
  identity, so the round's findings still land either way.
  Either way, the rendered text is also appended to `tasks.reviewFindings` —
  durable across the worktree's own eventual removal, and rendered in the
  task detail's Review card.

- **A lost post is retried, and holds auto-approve (`#2749`).** The ingest
  write in `processReviewingTasks` also stores a retry payload (the rendered
  body, summary, findings and verdict, plus a key) as JSON in
  `tasks.reviewPostPending` — a dedicated column, not `githubSyncError`, which
  unrelated GitHub writes overwrite and clear. The post and (for an approving
  verdict) `resolveMullionOwnThreadsIfClean` then run through
  `attemptPendingReviewPost`; success clears the marker. A transient failure
  (a rate limit, a 5xx/408/429, a network error) leaves it set, and
  `retryPendingReviewPosts` — right after `processReviewingTasks` and before
  `processAutoApprovals` in each tick — retries with a process-local backoff
  (1 min, doubling per failed attempt — 1m, 2m, 4m … — to a 15 min cap), so a post that lands releases auto-approve in the
  same tick. While the marker is set on an approving verdict,
  `processAutoApprovals` and `processMergeRequests` skip the task (GitHub may
  still hold an older `CHANGES_REQUESTED`), and the card reads "Review waiting
  to be posted to GitHub". The marker cannot outlive its cause: a permanent
  failure (a 4xx other than 429, a token without write scope) clears it and is
  recorded in `githubSyncError`. On an **approving** verdict that same
  permanent failure holds the task for a human instead, because clearing the
  marker alone would release auto-approve against GitHub's standing
  `CHANGES_REQUESTED`: `clearMarkerAndHold` swaps `tasks.reviewPostPending` for
  the terminal marker `review-post-failed` (`REVIEW_POST_FAILED_MARKER`) and, in
  the same statement, sets `tasks.needsHumanReason = "review-post-failed"` only
  when no other reason is parked there (it never overwrites `cap`,
  `no-progress`, `rebase-exhausted`, ...). The **marker, not the reason column,
  is the hold**: `processAutoApprovals` and `processMergeRequests` keep skipping
  the task (`holdsForReviewPost`, which also honours a legacy row whose reason
  alone is `review-post-failed`) whatever other reason it carries, and the card
  and task detail show the `githubSyncError` text. The retry sweep never posts the
  terminal marker; it keeps it while a human can still act (unmerged, and
  `reviewing` or `done`) and drops it otherwise, including on a merged task. A human exit clears it: approve
  or `POST /api/tasks/:id/merge` (`clearedFor`), or the next review ingest
  overwriting the column; **every path that records a merge** clears it too
  (the webhook, `markTaskMerged`, the reviewing-task ending, archive-merged, the
  closing-PR backfill and the claimed/in_progress branch). They all build their
  `.set()` through `mergeRecordedSet` (`task-merge-human.ts`), which pairs
  `mergedAt` with the reason release and the marker clear, since a merged PR has
  nothing left to hold; a test fails a site that assigns `mergedAt` without it. `deriveApprovalState` reports `awaiting-human` for
  such a task even on an auto-approving project. The same hold is set by two
  other ways an approving post can be lost for good:
  - **Stale-head drop (#2774).** The payload carries `reviewedHeadSha`, and a
    retry posts against that commit (`commitId`), never the current head. When
    the retry runs after the task has left `reviewing` (an auto-return, a worker
    push) and the PR head has moved past the reviewed commit
    (`dropIfHeadMoved`), the post is dropped rather than put on a head nobody
    reviewed: `githubSyncError` says so, and an approving verdict takes the
    hold above while a non-approving one just clears the marker. The hold
    survives the drop — that is the point of #2799.
  - **24 h give-up.** A pending marker older than `REVIEW_POST_MAX_AGE_MS` (24 h
    from `createdAt`) stops being retried: `githubSyncError` records "Gave up
    posting … after 24h of transient failures", and an approving verdict that
    never posted (`posted: false`) takes the same hold. A marker with
    `posted: true` (the review landed; only own-thread resolution kept
    failing) is just cleared, with the unresolved thread work recorded in
    `githubSyncError` — nothing is held.

  A non-approving verdict just clears the marker in each case. A marker on a task that is merged (`mergedAt` set, whatever its
  status) or no longer claimed/in-progress/reviewing/done is dropped, so a
  late 24 h give-up can never re-set the hold on a merged task. A thread-resolution failure
  (rate limit) keeps the marker with `posted: true`, so only the resolution is
  retried; a project on another host whose repo ref can't be resolved
  (`busy`/`unreachable`/`outcome-unknown`) counts as transient too — it is read
  through `resolveRepoRefResult`, not the null-collapsing `resolveRepoRef`, and
  only a genuine "no GitHub remote" counts as posted; it never marks the round finished. The review body carries a hidden
  `<!-- mullion-review-post:<key> -->` marker, and a retry first looks for it
  among the PR's reviews, so a post whose response was lost is not duplicated
  (a task with no PR, whose round goes to an issue comment, has no such check).
  The issue-comment fallback is tried on the first attempt only.

- **Trigger an automatic `reviewing → in_progress` round.** If the verdict
  is `changes-requested`, this task hasn't already spent its round budget,
  and `taskMaster.enabled`: the task flips back to `in_progress` and the
  worker is re-seeded with the findings as its prompt — via `autoReturnTask`
  (`task-reconciler.ts`), the mechanism shared by every automatic
  "reviewing → in_progress" trigger (`#756`; a red CI check and an
  unresolved PR review comment are later triggers on the same model — see
  `AUTO_RETURN_VIA`'s three `via` tags: `review-feedback`, `ci-feedback`,
  `pr-comment-feedback` — and [Auto-approve](#auto-approve) below). That
  helper wraps `task-reseed.ts`'s `reseedTaskIfSessionExited`, called with
  `force: true`. That force flag matters: unlike Reject's own re-seed (which
  leaves a still-alive session alone, since a human is expected to type
  into it themselves), the worker's own prompt tells it to "End your turn
  and stay running" — so the common case here is a still-`active` but
  genuinely idle session with nobody watching to feed it anything. `force`
  terminates that survivor first, then always spawns fresh via the same
  argv-prompt mechanism every other Task Master spawn uses — it never
  injects keystrokes into a live, possibly mid-tool-call TUI. An `approved`
  verdict never auto-returns — nor does an inconclusive (missing-file) one.
- **A return whose restart failed is spaced, counted and capped** (`#4327`,
  `#4488`). When `reseedTaskIfSessionExited` fails (a terminate or spawn error),
  `autoReturnTask`'s rollback — the write that restores `reviewing` — also stores
  `tasks.pendingReviewReturn`, for **every** reason but `conflict` (below): the reason, the seed prompt,
  `roundStartHeadSha`, the ingested review's session or run id, the first
  failure's time, the failure counts and the next attempt's time. `autoReturnTask`
  reads it before anything else: until the attempt is due, or once the attempts
  have stopped, it returns `{ ok: false, skipped: true }` with no write, no transition and no
  request to the host (callers pass the prompt as a function, so it is not built
  either), and so no comment is marked as handled. An attempt is due one minute
  after the first failure, doubling up to 15 minutes, or at once when a remote
  host that was seen down answers the heartbeat again. A failed attempt spends no
  round. An unreachable or busy host, or an unknown outcome, is retried without
  limit; five failures with the host reachable stop the attempts and set
  `needsHumanReason: "review-return-failed"`. The count is the task's, not one
  reason's.
  Who makes the next attempt depends on the trigger:
  - A return from a review's ingest (`review`, and the ingest's `suggestions`)
    is edge-triggered, so `processPendingReviewReturns` (`task-review-return.ts`,
    each reconciler tick) calls `autoReturnTask` again with the stored prompt. A
    later failure of another trigger keeps that prompt. The auto-approve sweep
    does not approve while such suggestions wait. These records are dropped when
    the review they name is no longer the current ingested one (Re-review, a
    newly armed review), and the retry's forward write also requires that review,
    so a newer one armed mid-attempt wins. At the round cap a `review` retry
    parks the task as `cap` instead.
  - `ci`, `pr-comment` and a PR's approval comments stay true on a later tick, so
    the auto-approve sweep makes the attempt and builds a fresh prompt (new
    comments included). The pass only clears the sweep's backoff when an attempt
    falls due.
  - `conflict` has no retry: the gate that raises it parks the task
    (`rebase-exhausted`) when the restart really fails, so the failure leaves no
    record of its own, and another trigger's record is not counted against.
    Parking drops such a waiting record unless it is a replayed one (still
    retried by its own pass) or a stopped one. A skipped conflict return (another
    record not due, stopped, or held) parks nothing; the gate asks again on a
    later tick.

  A record is dropped when a return succeeds and when the task leaves
  `reviewing`; Approve, Reject (Send back), Give up, Re-review, Retry and every
  recorded merge clear it in their own write. An attempt made while a record
  exists yields to an Approve or Reject still at work. A recorded merge or
  archive also blocks any auto-return, and a replayed retry reads the PR first,
  so a merge or close not recorded yet starts no worker. The task payload
  carries only `since`, `hostId`, `hostUnreachable` and a non-review `reason`
  (`returnFailedHostId` and `returnFailedReason` once stopped); the column's `toJSON` drops the prompt
  from raw rows too. A row written before `#4488` has no `reason` and reads as
  `review`.

- **An approval with suggestions gets one more round, and no re-review.** On
  `approved-with-suggestions` (unless every suggestion is `docs`/`nit`, which are
  collected and start no round: tasks.md, "Collected nits"),
  `processReviewingTasks` calls `autoReturnTask`
  with `reason: "suggestions"` and `buildRepairPrompt`'s suggestions point: the worker is told
  the work was approved, to apply what it agrees with, skip (and explain) the
  rest, and that nobody reviews the result. This round **spends no budget**
  (`autoReturnRounds` is not incremented, and it's allowed on a task that
  has used every round it had) and is the only auto-return that sets
  `tasks.approvalCarriedAt`. When the worker finishes, the
  `in_progress → reviewing` transition (`task-reconciler.ts`) sees that marker
  and an approving `lastReviewVerdict` and **keeps the review pointers instead
  of nulling them**: no review agent is respawned, and
  `reviewFindingsIngestedSessionId` still equals `reviewSessionId`, which is
  exactly what the auto-approve gate reads — so the task proceeds to the CI /
  auto-approve gates on the carried verdict. A suggestions round whose turn
  ended in a rate limit (`#3807`) and whose worktree head did not move past
  `roundStartHeadSha` (the head the spell was seeded against — auto-return, Reject or Retry — not
  `lastReviewedHeadSha`) does not take that transition: it stays in `in_progress`
  (parked until a known reset, otherwise until grace elapses and the gate
  fails it with the rate-limit reason). The
  signal is the rate limit, not elapsed time — the 60 s rapid-exit guard does
  not cover a quota-limited CLI that takes longer to wind down. A round that
  committed, or that finished without a rate limit (the worker agreed with
  nothing), still completes on the carried verdict. A fresh review's ingest, a human
  Reject, and Retry all clear the marker; a rate-limit park's resume keeps it (`#3809`, below). **Escape hatch:** the suggestions
  prompt names a file (`taskRereviewRequestPath`, keyed by the ingested verdict's
  timestamp, outside the worktree) the worker writes a reason to when its fix
  outgrew a small suggestion; the transition reads it through the same
  backend → `/internal/task-rereview-request` path as the PR-title file, and its
  presence makes the return a normal review **and spends a round**, so a
  worker that asks every time still ends at the cap. (A sibling channel,
  `taskCiUnfixablePath`, carries a worker's "this red CI check cannot be fixed
  from this PR" declaration; see "A red check on a head the worker was already
  returned for" below.) An unreadable request
  (an older peer build, a 5xx) is read as "no request" and the approval is
  carried; a host that is merely unreachable is retried next tick, without
  holding up the host's other tasks.
- **Auto-return and Reject rounds keep their seeds for a park resume** (`#3809`, `#3841`).
  `autoReturnTask` writes the round's prompt to `resumeSeedPrompt` for every
  reason, not only suggestions (whose rapid-exit re-seed still reads
  `suggestionsSeedPrompt`; the two columns are separate so that path is
  unchanged), and its failed-re-seed rollback restores the previous value.
  Reject replaces any previous seed with the full prompt for a fresh worker.
  The column is the one marker of "a round is running" that a rate-limit
  park and the next claim leave alone: `claimTask`'s reservation of a kept
  branch clears `failureReason` and `rateLimitUntil`, so by dispatch those
  can no longer tell a park resume from a failed-task Retry. It is cleared
  when the round ends (`handoffInProgressWorker`, the suggestions-budget
  hand-off), if Reject fails to re-seed, and by `enqueueRetry`, "Start fresh",
  and a claim that cuts a fresh branch. The seed survives the resume, so a
  round parked twice resumes twice. See
  [Rate-limit grace](#rate-limit-grace) for the consumer.
- **The round budget** (`tasks.autoReturnRounds`, renamed from
  `reviewRounds` — the TS property only; the SQL column stays
  `review_rounds`, since every other migration in this repo is a purely
  additive `ALTER TABLE ... ADD` and a genuine column rename risks
  drizzle-kit treating it as a drop-and-add against a live DB) is a counter
  that's incremented but **never reset** — not by Retry, not by a human
  Reject, so a task's auto-return budget is spent once per lifecycle no
  matter how many times a human sends it back around by hand. It's bounded
  by a resolved cap (`resolveMaxAutoReturnRounds`): the project's own
  `projects.maxAutoReturnRounds` if set, otherwise the install-wide
  `taskMaster.maxAutoReturnRounds` setting (Settings → Task Master, default
  10), where `0` at either level means **unlimited** and resolves to
  `Infinity` — before `#756` this was hardcoded to a single round for every
  project, and until the approve-with-suggestions change the default was 2.
  The cap is a backstop, not the thing that ends the loop: an approval ends
  it, and a **stall guard** stops it earlier when it isn't converging.
  `tasks.lastAutoReturnReason` records which trigger most recently spent a
  round. A task that wants another round but has none left gets one extra
  sentence folded into its posted review comment, naming the cap, so it's
  distinguishable from a task that was never going to auto-return in the
  first place — and stays in `reviewing` for a human either way. Only a
  `changes-requested` review (and the CI / PR-comment triggers) spends a
  round; the `suggestions` return above never does, and neither does the
  `conflict` return (see review dispatch gating, #3339).
- **A loop that stops converging asks a human.** When a `changes-requested`
  review would otherwise send the task back again, `detectReviewStall`
  (`task-review-stall.ts`) checks two signals, and either one parks the task
  exactly like reaching the cap — `autoReturnCapAnnouncedAt` is stamped, a note
  is added to the review comment, and `tasks.needsHumanReason` records why
  (the board card and task detail show it): `finding-persisted` when an earlier
  finding this round marks `still-open`/`re-broken` was already still open in
  the previous round's rendered review (matched on the reviewer's `ref`), and
  `no-progress` when the last return was a review fix-up yet the PR's live head
  is still the commit that review covered AND the worktree head carries no
  commit beyond it or could not be read (a GitHub read that fails open — an
  unreadable head is never a stall; a worktree with commits the PR lacks is not
  `no-progress` either, #3639, while one that is only behind is, #4468). `cap` is the third reason. Both checks only run when a worker
  was actually sent back after the last verdict (`claimedAt` newer than
  `lastReviewVerdictAt`). A human push re-arms the task through
  `reannounceCappedTasksAfterHumanPush`, which clears the reason with the stamp
  and sets `tasks.humanPushRearmed`. While that is set the next verdict is about
  the human's own commit, so it is not judged as a stall, nor held back for a
  rate-limited round before the push: a `changes-requested` goes back to the
  worker, or parks as `cap`. This holds even when the round before the push was
  what parked the task (it added no commit). The next conclusive verdict clears
  it (an inconclusive one does not), and so does the handoff of a worker round
  that runs first.
- **A round that adds no commit is not reviewed again.** A round started by a
  `changes-requested` verdict or by a human's **Send back** sets
  `tasks.roundOwesCommit`. When it ends with the worktree HEAD still at
  `roundStartHeadSha`, the `in_progress -> reviewing` handoff
  (`task-unchanged-round.ts`) parks it at once: `no-progress`, or
  `dirty-worktree` when files are uncommitted (after the commit nudge). No
  review is dispatched, the last verdict and findings stay, and an approved task
  that was sent back is not auto-approved. The worker's last message is kept in
  `tasks.workerLastMessage` (2,000 characters), shown only in Mullion, and
  cleared when the next round starts. **Re-review**, **Send back** or a human
  push ends the hold. A worktree or start commit that cannot be read, and a
  round that ended in a rate limit, are handled as before. A suggestions round
  keeps its carried approval, and CI and rebase rounds keep their own handling.
- **A review that stays inconclusive asks a human.** `reannounceInconclusiveReviewsAfterGrace`
  re-arms an inconclusive review once (`MAX_AUTOMATIC_INCONCLUSIVE_REARMS`).
  When the re-arm count has reached that bound and the latest round (a session
  or an external run) has been ingested as `inconclusive` again,
  `flagExhaustedInconclusiveReviews` (`task-late-findings.ts`, run right after
  the re-arm sweep each tick) parks the task like the cap: it stamps
  `autoReturnCapAnnouncedAt`, sets `needsHumanReason: "review-inconclusive"` and
  posts one PR comment. The stamp is the compare-and-set guard, so it fires once,
  and it keeps the re-arm sweep (which skips announced rows) off the row. The
  flag also records the reviewed head in `lastReviewedHeadSha` (from the poller
  cache), so only a genuine later push re-arms it; with a cold cache the
  baseline stays null and `reannounceCappedTasksAfterHumanPush` skips this
  reason rather than treating null as "unknown". It is cleared by Retry review
  (`POST /api/tasks/:id/re-review`), by a human push
  (`reannounceCappedTasksAfterHumanPush`, baseline known), by the next
  ingested verdict, or when the review relay (`mullion review` or `request_review`)
  dispatches a Hermes run for the parked task's PR. The task adopts that run
  without spending another re-arm. Retry review spends the re-arm count, so a
  retried round that comes back inconclusive is flagged again on the next tick:
  the retry is a single-shot escape. The banner renders without an auto-return
  round.
- **Worker never started.** An alive `in_progress` worker with no hook-independent
  turn evidence after `taskMaster.workerStartTimeoutMinutes` (default 10 minutes;
  0 disables) gets `needsHumanReason: "worker-not-started"`. The reconciler
  notifies once and records a task activity note with the last 12 rendered screen
  lines. It leaves the session running so a human can answer a startup prompt.
  Local Codex rollout discovery uses session metadata for the worker's launch cwd
  and spawn time; Claude transcript discovery looks for a user turn, before any
  assistant output is required. Remote hosts use their transcript API. Unsupported,
  unreadable or inconclusive sources fail open. The flag clears when a turn is
  observed or the task leaves `in_progress` for anything but `failed`; on a
  failed row it stays, so the failure can name it, and the transition out of
  `failed` (a retry) clears it. The stall nudge skips a flagged worker
  (Continuation nudge, above), so it fails on its budget. When it does, the
  shared budget/stall fail path (`failActiveTaskWithDiagnostics`,
  `task-active-failure.ts`) calls
  `workerNotStartedFailure` (`task-worker-start.ts`): it re-reads the startup
  screen before the kill and fails with `worker never started a turn
(<budget/stall reason>): <excerpt>`. The excerpt is the screen's last
  error-looking line, or its JSON `message`, as Codex prints its API errors.
  It is redacted (`sanitizeDiagnosticText`), capped at 200 characters and
  neutralised for the issue comment (no `@` mentions, no `#123`/`GH-123` or URL links, no
  backticks or angle brackets). The redacted screen (its tail, capped at
  1500 characters) follows the structured snapshot in `failureDiagnostics`,
  so neither cuts the other. The 10-minute activity note carries the same
  redacted screen. An unreadable or empty screen keeps the generic reason.
- **Merge-tied reasons.** `tasks.needsHumanReason` also takes
  `rebase-exhausted` (the merge path's `recordMergeError` in
  `task-reconciler.ts` hit `MAX_REBASE_ATTEMPTS` with the PR still dirty;
  `clearStaleNeedsHumanReasons` in `task-stale-needs-human.ts` clears it once
  the PR is mergeable and no longer dirty/computing) and
  `blocked-threads` (the merge is blocked on unresolved conversations whose
  authors are not Mullion's reviewer logins, i.e. not what
  `resolveMullionOwnThreadsIfClean` can resolve). It also records
  `tasks.mergeBlockedThreads`, a JSON `MergeBlockedThreads`
  (`task-merge-human.ts`): the foreign open threads (`foreignOpenThreads`),
  summarised by `summarizeBlockedThreads` to at most three entries with
  author, `path:line`, a one-line excerpt, the comment URL and, for a
  code-scanning thread, the alert number and URL. `recordMergeError` rewrites it
  on every call (null unless the reason is `blocked-threads` and the thread list
  was complete), the clear helpers null it, and the frontend reads it only
  while the reason is set (`MergeBlockedThreadsDetail`), so a missing detail
  falls back to the generic text. `GET /api/tasks/:id/blocking-alerts`
  (#2998, `routes/tasks.ts`, `services/code-scanning.ts`) is the read-only
  detail behind it: 404 unless the reason is `blocked-threads` and the stored
  detail holds an alert number, and it only ever fetches those stored numbers.
  Per alert it returns the trimmed alert, a snippet (flagged lines ±3, max 30,
  read at the alert's own `most_recent_instance.commit_sha`, as the task row
  stores no commit of its own), prior same-rule dismissals (client-side
  filtered over at most five pages, cached five minutes per repo) and
  `canDismiss`, computed from the human account token (`getToken`) and its
  stored classic scopes only, never an App token (no `security_events`
  permission); a fine-grained PAT stores no scopes and counts as unknown/ok. A
  failure on one alert degrades that entry to `{error}`. The GET makes only
  GETs, and also returns the task's audit lines (`dismissals`; it answers 200
  with `alerts: []` while only audit lines remain, so one survives a reload).
  `BlockingAlertDetail` renders it in `TaskDetail`.

  **Dismiss (#2999)** is `POST /api/tasks/:id/blocking-alerts/:alertNumber/dismiss`
  (`routes/task-blocking-alert-dismiss.ts`), body `{reason, comment}` (comment
  trimmed, required, at most 280). Preconditions: Task Master enabled, task
  `done` with a `prNumber`, `needsHumanReason === "blocked-threads"`, and a
  connected human account. It **re-checks before writing**, never trusting the
  stored snapshot: `fetchPullRequestReviewThreads` + `foreignOpenThreads`, and
  `:alertNumber` must match (`ALERT_URL_RE`) the first comment of an open foreign
  thread on this task's PR, and the alert GET must say `open`; otherwise 409
  `alert-not-blocking` and no PATCH. Then `PATCH /code-scanning/alerts/{n}` with
  the human token only (`getToken`; no GitHub App fallback, an App has no
  `security_events` write), errors mapped through `replyWriteError` (a 403 gives
  the permission message). Then `replyToReviewThread` and `resolveReviewThread`
  on that thread; a failure there (a failed reply skips the resolve) answers 200
  with `threadResolved: false` and a `warning`, the dismissal standing. The audit
  row goes into `code_scanning_dismissals` (the only audit table tasks have;
  `fetchPriorDismissals` merges its rows in as prior art), and the merge is
  reopened as `POST /api/tasks/:id/merge` does (`mergeRequestedAt`,
  `clearedFor`, `resetMergeBackoff`). If another thread still blocks, the next
  attempt sets `blocked-threads` again. **Human-only by construction:** dashboard
  REST only, no control-socket op, MCP tool or CLI command; a test fails if any
  of them mentions `blocking-alerts`. A third, `ci-status-stalled`
  (#2904), is set when a non-Actions status stayed pending past
  `COVERAGE_STATUS_STALL_MS` on a green head and the coverage re-uploads ran
  out of budget — see "A stuck non-Actions status gets its coverage re-uploaded"
  above. A fourth, `review-comments-incomplete`, is set when not all of the
  PR's review comments could be read (`task-review-comments-gate.ts`). A fifth,
  `workflow-merge`, is set when the base changed a workflow file the PR changes
  and Mullion may not merge it (`task-merge-workflow.ts`; see "Merging an approved
  workflow change" below). A sixth,
  `merge-check-cancelled`, is set when a cancelled check holds an approved task's
  merge and re-running it did not help or could not be done: the merge sweep
  (`holdCancelledMergeChecks`, `task-merge-cancelled.ts`, both the `unstable`
  and `blocked` states) shares the re-run, its per-head limit and settle window
  with the review hold (`task-ci-rerun.ts`), and `requestFailedJobsRerun`
  accepts such a `done` task at the PR's current head. Unlike the
  review-loop reasons they are set together with `mergeError`,
  on `reviewing` and `done` tasks alike, and do not touch
  `autoReturnCapAnnouncedAt`; never over an existing review-loop reason, except
  that `merge-check-cancelled` replaces whatever a `done` task still carries from
  before its approval.
  `recordMergeError` clears them whenever it records a different error, and
  `clearMergeNeedsHumanReason` (`task-merge-human.ts`) clears them wherever
  `mergeError` is cleared and when a merge is recorded. Reject also resets
  `rebaseAttempts` to 0, so a worker that failed to rebase can be followed by
  a fresh auto-rebase.

- **Round headings.** Each stored round is `## Round N`, with a parenthetical
  of notes (`retry N`, `re-review after suggestions`, `late verdict — …`) from
  `reviewRoundLabel` (`task-round-label.ts`). A human re-review of a concluded
  round spends no round, so when the stored findings already hold that heading
  it gets a `re-review N` note (N from 2) to keep headings unique (#2776).
- An inconclusive verdict (or a review agent whose adapter can't receive a
  seed at all — see [Seed delivery](#seed-delivery) below) simply stays in
  `reviewing`; the review still posts, so a finished review is never silently
  invisible, but nothing auto-transitions. The ingest latch does not make an
  inconclusive verdict final: while the task is `reviewing`, the verdict is
  still `inconclusive`, and `reviewFindingsIngestedSessionId` equals the current
  `reviewSessionId` (never for a Hermes run), each tick re-reads that session's
  findings file through the same `readTaskReviewFindings` (so a remote host
  works). The read is skipped while the reviewer is mid-turn, and after a turn
  that ended more than `CLOCK_SKEW_TOLERANCE_MS` (5 s, for a remote host's
  clock) before the verdict. Reads are also deduped per task: the key is the
  review session, its derived status, the turn end (finished reviewers only;
  an exited one writes nothing more, so one read per session) and the verdict
  time, and it is recorded only once the read has been dealt with — after a
  successful ingest, or after a read that found no file or an unstructured one —
  so an unchanged key is not read again. A failed read, or an ingest that throws
  (a transient post failure), leaves the key unset and the next tick retries; a
  throw is contained to its task. The first `MAX_LATE_INGEST_ATTEMPTS` (3)
  failures for the same key retry on the next tick; after that the retry waits
  a doubling interval (1 min, capped at 15 min) and each attempt logs an error.
  The key is never recorded for a failure, so the file is never dropped, even
  for an exited reviewer; a new turn end or verdict time also moves the key and
  clears the wait. Once the reviewer has finished its
  turn (or exited), the file is ingested through the normal path and replaces
  the inconclusive verdict (a human re-prompting the reviewer after its quota
  recovered is the motivating case); the round is labelled "late verdict".
  Every ingest unlinks the round's file, so a file present now was written
  after it; the backend exposes no mtime. A freeform (unstructured) late
  file is not ingested: the verdict stays `inconclusive`, nothing is posted, and
  its content hash is remembered per task in memory so a read of the same
  content does not parse it again. A rewrite without a new turn end never
  reaches that point: the read-dedupe key is unchanged, so the file is not read
  again. These per-task caches (`task-late-findings-cache.ts`) are in memory
  only: `processReviewingTasks` prunes the entries of every task whose
  inconclusive verdict is no longer latched (it left `reviewing`, or a verdict
  replaced it), and the test setup resets them between tests. The write is a CAS on the verdict still
  being `inconclusive` for that
  session, so the re-arm sweep's fresh review cannot be ingested twice. An approving verdict with nothing
  to apply likewise stays put until the CI / auto-approve gates move it.

`processReviewingTasks` is a genuinely separate poll from the
claimed/in_progress reconcile loop: it never touches session liveness or the
time budget, and it must run even on a tick with zero claimed/in_progress
tasks.

**The reconcile loop contains errors** (`#4442`). The tick runs its sweeps in
sequence, so an error that escapes one would skip every later one for all
projects and hosts. `runTaskStep` logs a task's failure with the sweep's name
and the task id, and the sweep goes on to its next task; it does not throw, so
a caller that must act on an error catches it inside the step.
`reconcileTasksSweep` runs each sweep through `sweep()`, which does the same for
a failure outside a per-task step. A new sweep needs both. `runTaskWork` still
throws to its caller.

### Hermes as the review agent

`ReviewAgent: hermes` (or the task, project or install-wide default set to
`hermes`) sends the review to Hermes instead of spawning a CLI session. It is
opt-in twice: **Settings → Review relay → "Task Master
reviews"** (`reviewRelay.taskMasterReviewer`) plus a stored Hermes URL and
key. `reviewRelay.taskMasterReviewer` is off by default (its default is `false`
in `frontend/src/api/settings.ts` and in the `reviewRelay` defaults of
`src/services/settings.ts`).
It does **not** depend on `reviewRelay.provider`, which only switches the
GitHub-side relay. `hermesTaskReviewerUsable` (`hermes-integration.ts`) is the
one predicate; the write routes refuse `hermes` with a 400 while it is false,
and the resolver (`resolveReviewer`, `task-agent-resolve.ts`) answers "no
reviewer" with a warning rather than falling through to a different CLI.
`hermes` is deliberately not in `KNOWN_AGENTS`: it is not a CLI to detect or
place a worker on.

A review there is an HTTP run, stored on the task: `reviewRunId`,
`reviewRunDispatchedAt`, `reviewRunHeadSha` and the ingest marker
`reviewRunIngestedId`. They are always cleared together, at every site that
resets a review (`CLEARED_REVIEW_RUN`, `task-review-handle.ts`), because a run
has no fresh id per round the way a session does. Two reconcile passes drive it:

- `processHermesDispatch` (after `processPendingReviewSpawns`) starts the run
  for a `reviewing` task with a PR and no review handle: same CI wait, same
  auto-rebase hold-back, same rapid-exit backoff hold (`rapidExitRetryAfter`,
  see [the rapid-exit guard](#auto-rebase-758)) and same claim slot
  (`reviewSpawnClaimedAt`) as the session spawn. The prompt is `buildReviewPrompt` in `reply` mode with a
  `clone` workspace, so Hermes checks out the PR head itself and replies with
  the findings JSON; Mullion posts the review. An unreachable Hermes is retried
  every tick; 30 minutes after the round's first failed dispatch attempt
  (an in-memory clock tied to `reviewingAt`, so a re-review after a rebase gets
  the full window; a Mullion restart restarts it) the round is recorded as inconclusive against a stand-in id (`unsent:<task>:r<round>:x<n>`),
  and the one automatic inconclusive re-arm retries it. A `GitHubRateLimitError`
  (reading the PR head) is not an outage: the claim is released and the next
  tick retries, with nothing recorded and no re-arm spent. The held interval is
  excluded from the give-up window, while outage time already accrued in the
  round is kept. There is no CLI fallback.
- `processHermesRuns` (before `processReviewingTasks`) polls each in-flight run
  by id, so a Mullion restart resumes it. A completed run's reply goes through
  `extractFindingsJson` and `parseReviewFindings`; a reply that is not the
  findings JSON is **inconclusive**, never a freeform changes-requested. A
  **failed** run with a non-empty reply gets the same parse (a run that hit the
  bot's turn cap has often already written the JSON); a structured result is
  ingested as a normal verdict, but with `finished: false`, so it never
  auto-returns. When nothing parses, the inconclusive note keeps the last 2000
  characters of the reply after the "failed" line. A failed run with an empty
  reply, or a cancelled one, is inconclusive; a run Hermes no longer knows is
  inconclusive after three consecutive polls; a run still going 60 minutes
  after dispatch is stopped and recorded inconclusive. The outcome finishes
  through the same `ingestReviewOutcome` a session review ends in (round
  comment, posted PR review, auto-return, suggestions round, auto-approve).
- **A provider rate limit is an outage, not a review** (#4096). A run that ends
  `failed` with no parseable findings and whose own `error` (never the reply —
  a review of a rate-limit fix quotes the words) carries an explicit marker
  (`HTTP 429`, "usage limit reached/exceeded", "rate limit", "too many
  requests"; `classifyProviderLimit`, `review-provider-limit.ts`) is **held**, not
  ingested: `reviewProviderLimitedRunId` records the run (the hold is active
  while it equals `reviewRunId`), `reviewProviderResetAt` the reset time the
  message names ("resets in 10h 47m" is preferred, else "resets at 01:00" in the
  server's timezone; null when there is none). No verdict, round comment or PR
  review is written, `autoReturnRounds` and `inconclusiveReviewRearmCount` are
  untouched, and the worker is not woken. `processHermesRuns` no longer polls
  the held run. The API derives `reviewProviderLimit: { resetAt } | null`, which
  the card shows as "Review provider rate-limited, resets 01:00" and in place of
  "review in flight". A human **Retry review** (`POST /api/tasks/:id/re-review`)
  clears the held run for a fresh dispatch. With
  `settings.taskMaster.reviewProviderAutoRetry` on (default off),
  `retryProviderLimitedReviews` (the top of `processHermesDispatch`) does the
  same once the reset time plus two minutes has passed, **at most once per reset
  window**: `reviewProviderRetriedResetAt` records the window spent, and a later
  429 only earns another attempt with a strictly later reset time. A limit with
  no reset time is never retried automatically. The retry only clears the held
  run (compare-and-set on it still being the task's current one) and stamps a
  fresh `reviewingAt` — part of the dispatch idempotency key, so Hermes does not
  replay the failed run; the dispatch itself goes through the normal claim slot,
  so it cannot queue a second run behind one in flight. `review_status` on the
  relay still reports such a run as `stuck: dead_run`.

- **A reviewer session at its usage limit is held the same way** (#4610,
  `task-review-session-hold.ts`), for every CLI reviewer on every host. The
  condition: the current review session stopped on a rate limit, wrote no
  findings file, and `readSessionRateLimitReset` names a future reset. Then
  `reviewProviderLimitedSessionId` names that session and
  `reviewProviderResetAt` the reset. No verdict, round comment, round or
  inconclusive re-arm is spent. A limit with no known reset, and a reviewer
  that stops for any other reason, take the ordinary path.
  With `reviewProviderAutoRetry` on, `retryHeldReviewSessions` (the top of
  `processPendingReviewSpawns`) ends the held session once the reset plus two
  minutes has passed, at most once per reset window, and the normal spawn path
  starts a fresh one. The session is terminated before the handle is cleared, so
  two reviewers never share a worktree, and the clear is a compare-and-set on the
  held session still being the task's review. While a review is held, another
  task with the same reviewer agent on the same host starts none: it waits with
  the same card line (the marker set, no review handle) and starts by itself
  after the reset, whatever the setting. A reset further out than
  `rateLimitMaxParkHours` is not waited for: the task stays `reviewing` with
  `needsHumanReason: "rate-limited"`. A findings file written during the hold is
  ingested as usual, and **Re-review** starts a new review at once, also after
  changing the task's reviewer. The card and task detail read "Codex at its usage
  limit, review resumes 14:42".

The UI never reads the id: a run has no session to open, so the card and task detail
show a "Hermes review" badge (running while `reviewRunIngestedId` differs from
`reviewRunId`, finished once equal), and the Review section (findings, approval
text) shows for a run as it does for a session. The `unsent:` stand-in is
surfaced as the derived boolean `reviewRunUnsent` on the task payload
(`withApprovalState`, `routes/tasks.ts`) and rendered as "could not be sent" —
never pattern-matched client-side. `Hermes` is offered in the pickers only
while `hermesReviewerAvailable` (`settings/agentOptions.ts`) holds.

A run is stopped (`stopHermesRunQuietly`, fire-and-forget) wherever a review
session would be killed: re-entering `reviewing`, auto-rebase, the inconclusive
re-arm, approve / give-up / merge cleanup (`cleanupTaskSessions`) and the
abandon teardown. Task Master never uses the GitHub relay's
`stopHermesReview` / `getHermesReviewStatus` for these runs.

**Turn budget.** The review bot has a tool-turn limit (`hermes_review_bot_max_turns`
in ansible-playbooks) that Mullion cannot read, so `buildReviewPrompt`'s `reply`
mode states `HERMES_REVIEW_TURN_BUDGET` (`task-prompt.ts`, keep it equal to that
setting): lean on the PR's CI result (that sentence is dropped when the prompt
carries no CI summary), review in priority order, and emit the
findings JSON before the budget runs out, marking unreviewed areas `not-checked`. A failed run's structured verdict is
ingested with `finished: false` (never auto-returns) and its round comment
ends with a note that the review ran out of turns.

**What Hermes must do.** Nothing is installed on the Hermes host for this: the
run message (`buildTaskReviewMessage` plus `buildReviewPrompt` in `reply`
mode) carries the whole contract. Hermes checks out the PR head, reviews, and
answers with only the findings JSON. Unlike the GitHub relay's message
(`buildRelayMessage`), it contains no instruction to post, and says not to
push, post or comment anywhere, so a Hermes skill's posting how-to is never
triggered. Mullion posts the one review, as `mullion-reviewer[bot]`. A reply
that is not the findings JSON is **inconclusive** (see above), never a verdict.
A re-armed round gets a **fresh Hermes session** (`mullion-task-<id>-r<round>-x<rearms>`; the first
attempt keeps `…-r<round>`), so it does not replay the old conversation. When the previous round
ended because the reply did not parse, the re-dispatch also carries a `Correction:` line naming
the parser message (≤200 chars) and asking for escaped inner double quotes; it is derived from the
stored inconclusive reason, and omitted after a timeout or a gone run. The prompt's output contract
always asks for one JSON object with inner double quotes escaped.
Observed against the review-bot profile with no extra skill: first and
follow-up (changes-requested) rounds both ran, each 1-8 minutes and within the
profile's 75-call turn budget (the worst observed was 67 calls, on a four-round
task), and nothing was posted under a Hermes identity. If a run ever does post, or stops answering in JSON, the fix belongs
in the Hermes host's own configuration (a contract skill delivered by its
Ansible role), not in this repo.

## Token usage per session (`#4176`)

`session_usage` has one row per Task Master session: `createSessionRecord` inserts
it in the same transaction as the session, with the task, the role and the
`roundReason` the spawn site passed (`claim`, `retry`, `rebase`, `review`, or the
auto-return reason). The token columns are summed from the CLI's own transcript by
`services/session-usage.ts`, on the host that holds the file
(`POST /internal/sessions/:id/usage` for a remote one), from a stored byte offset.
Claude repeats one call's `usage` on every line of its message, so it is counted
per `message.id`; codex reports a running total, so the latest one wins.

`plugins/task-usage.ts` refreshes a row when a turn ends or the session exits, and
the teardown paths (kill, reseed, rebase, the exited-session reconciler) read once
more before `terminate()` drops the transcript's path. A read that fails leaves the
row alone and logs at debug. `updatedAt: null` means never read, not "cost nothing":
agy, opencode and mcode are not read yet, and subagent transcripts (separate files)
are not counted. `GET /api/tasks/:id/usage` returns the rows and totals per
`roundReason`, each row with `startedAt` (the session's `createdAt`) and
`endedAt`, plus `externalReviews`: the task's latest Hermes run, if one was sent.

`ended_at` is kept by two triggers on `sessions.status` (`#4177`). `active` →
`killed` stamps it, and a return to `active` clears it. A flip to `exited` never
stamps it: the reconciler only finds a session gone after the fact, possibly long
after (host reboot, Mullion down). `deleteHost` clears it for the sessions it
marks killed.

## Seed delivery

**A claim/retry/review spawn delivers its prompt as the agent's own
initial-turn argv** (e.g. `claude -- '<prompt>'`, `agy -i='<prompt>'`,
`opencode --prompt '<prompt>'`), appended to the spawned command line at
launch time — **not** via stashing a seed for the `SessionStart` hook to
return as `additionalContext`, the mechanism this used before.
`additionalContext` injects context into the agent's conversation but
never submits a turn, so an unattended agent spawned that way sat at an
empty prompt forever (never observed as anything other than `idle`, so the
reconciler could never advance it past `claimed`) — this is what "seed"
means throughout this doc and the API's `seedDelivered`/
`reviewSeedDelivered` fields: the initial prompt, however it's actually
delivered, not literally a stashed SessionStart seed. (The
promote-to-worktree flow — a human present, but idle just the same until
someone notices and types — had this exact bug too; it now prefers the
same argv delivery whenever the adapter supports it, and only falls back
to the stashed-seed mechanism for an adapter with none — and also
whenever an opencode promote's full-context transfer succeeds (see
`routes/sessions.ts`'s promote handler and `docs/agent-hooks.md`): there
the argv `--prompt` seed is skipped entirely, since the whole
conversation history carries over into the resumed `--session <id>` and
no auto-submitted turn is possible on a resume, but a supplied seed still
rides the stashed channel as static context alongside it.) The leading
`--` form (rather than
a bare
`claude '<prompt>'`/`codex '<prompt>'`) matters: a task title starting with
`-` would otherwise be parsed as an unrecognized option by claude's or
codex's own CLI, and the agent would exit before its first turn — verified
live against both. agy uses `-i=<value>` rather than a space-separated
`-i <value>` for the same reason in principle, though Task Master's actual
(interactive, no `-p`) spawn shape accepts a leading-hyphen value fine
either way — the equals form only matters for a print-mode invocation Task
Master doesn't use today; kept anyway since it's strictly more robust.

A park resume (`#3809`, `#3841`) delivers the interrupted round's stored prompt
(`resumeSeedPrompt`) verbatim through this same argv channel. A resume
re-placed onto another host gets the retry prompt if the seed names the old
worktree.

Not every agent can receive an initial prompt this way (only adapters that
declare an `initialPromptArgs` argv form — Claude Code, Codex, agy, and
OpenCode today; no `KNOWN_AGENTS` entry with no adapter at all has one,
currently `gemini`/`pi`). For an **autonomous claim** (the worker
agent only), a resolved agent with no such form is refused outright rather
than spawning a blind agent with no instructions. A **manual** human claim
still proceeds — a person is present to paste the prompt in — with the
response's `seedDelivered: false` reflecting that; the task row's own
`seedDelivered` field also records it, so it stays visible on a later view
of the task, not just at the moment of the claim/retry HTTP response.
**The review agent has no such refusal**: it's always spawned once a task
enters `reviewing` (when one is configured), since refusing outright would
remove the one artifact (the empty session) that lets a human notice
something's wrong — but the prompt being skipped for an unseedable adapter
is no longer silent: the task row's `reviewSeedDelivered` field records it,
a warning is logged, and the task detail's review card surfaces it
directly.

**A remote-hosted spawn's `seedDelivered` is never trusted from local
capability alone.** An agent build too old to know about the spawn body's
`initialPrompt` field silently strips it (Fastify's default
`removeAdditional` behavior applies even when the route's own schema
declares `additionalProperties: false`) — the session spawns promptless
and idle, the exact bug this mechanism exists to fix, while a naive
"this agent's adapter supports it, so it must have worked" guess would
still report success. `POST /internal/sessions` instead echoes back
`initialPromptApplied`, computed fresh by that agent's own build from the
request it actually received; its **absence** from an old build's response
(not a `false` value) is the version-skew signal — an old build's route
handler has no idea the field exists and simply never includes it. A
local-hosted spawn skips this uncertainty entirely (same process/build as
the primary, so there's nothing to skew).

**An adopted re-seed session (#2726).** When a re-seed's spawn request is lost
after it was sent, `createSessionRecord` keeps the row and the task adopts it
with `seedDelivered: false` (`reseedTaskIfSessionExited`, `task-reseed.ts`),
remembering the prompt, the session and whether the agent is seed-capable in
memory (`pendingAdoptedSeeds`; a restart forgets it and the ordinary dead or
idle-session handling takes over). Every reconcile tick `recheckAdoptedSeeds`
looks at each such session once its 30 s boot grace has passed and it is quiet:
it checks the rendered screen for the seed (a majority of up to three short
fragments, compared as letters and digits only, so wrapping, borders and
indentation do not matter) and then the session's transcript (user turns only).
Typing the seed again is the dangerous move (the worker would do the task
twice), so where the spawn **certainly** carried the seed (a seed-capable agent
on the local host, where this build attached it as argv; a remote agent build too
old for `initialPrompt` strips it silently, and after an unknown outcome there is
no applied-echo to tell) it needs positive evidence of absence: a transcript that
answered, about a seed it can measure, and holds no matching user turn. A screen
that does not show the seed (a collapsed "pasted text" placeholder, a line that
scrolled off), a transcript that cannot answer, or a seed too terse to yield a
fragment to look for is "cannot say": the seed is marked `seedDelivered: true`
without typing. Where delivery was not certain (a remote host, an agent whose
spawn carried no seed), "cannot say" falls back to the screen's verdict, so the
seed is typed; a 404/501 transcript on a remote host is the same old build that
may have dropped the argv. The check gives up after 30 minutes.

## GitHub sync

**Issue import is per repo, not per project (#2233).** `pollOnce` resolves
every project's repo once per tick (`resolveRepoKeys`, `repo-key.ts`) and
builds repoKey → owner project id from rows ordered by `createdAt`, `id`.
`resolveRepoKeys` returns each project's resolved ref too, and
`syncProjectTasks` reuses it (one resolution per project per tick). It puts
a non-owner in `githubContext` (so claim and blocker passes keep working for
its existing tasks), skips `listLabeledIssues`/`upsertIssueTask`, logs once
at info, and runs the close/unlabel read-back against the owner's per-tick
`repoKey → Set<issueNumber>` (both sync helpers re-confirm with
`getIssueState`; no set, because the owner failed, means no read-back). The startup
stagger and the webhook `issues` handler apply the same rule. An unreachable
host keeps the project's last resolved key (process-lifetime cache), so it
never counts as "no repo" and never moves ownership. A project with no
remembered key that cannot be resolved defers every younger repo (owner 0)
for `MAX_UNRESOLVED_MS` (30 min, warn per attempt), then counts as having no
repo until its host answers.

Best-effort with respect to the local transition: **the local row is the
hub and is never blocked by GitHub being unreachable.** A sync failure is
logged and, since #485, also recorded on the task's `githubSyncError`
field — but there is still **no persistent retry queue**. A transient
GitHub outage means that one transition's label/comment is simply never
posted; the next transition's sync still fires normally, it just doesn't
go back and catch up the missed one. This is a stated, accepted gap (a
real retry would need genuinely tracking per-write retry state, or
accepting duplicate comments on every process restart) — not silently
dropped, but not automatically recovered either. `githubSyncError` is
scoped to write/scope failures only and cleared the next time a GitHub
**write** for that task succeeds, so it always reflects the current
write-scope state, not history.

Read-back runs the other direction too: the watcher also notices when a
linked issue **closes on GitHub**, and syncs that to the local task as
`done` — the table below is the local→GitHub half, not the whole
picture. A read-back failure (a transient rate limit, a 5xx) is logged
but deliberately **not** recorded into `githubSyncError` (Hermes review,
PR #495, second pass): that field's only clearing path is a successful
write, so a transient read hiccup recorded there would linger on the
banner until some unrelated write happened to fire, long after the
read-back problem itself resolved.

### GitHub issue status

GitHub's issue statuses (a preview: Backlog, Todo, In progress, In review,
then Done / Not planned / Duplicate once closed) are kept in step with the
task by `src/services/task-issue-status.ts`, next to the labels and comments
above, which are unchanged.

| Task                      | Issue status                   |
| ------------------------- | ------------------------------ |
| `backlog`                 | Backlog                        |
| `ready`                   | Todo                           |
| `claimed`, `in_progress`  | In progress                    |
| `reviewing`               | In review                      |
| `done`, PR awaiting merge | In review (left as it was)     |
| `done`, issue closed      | Done (GitHub sets it on close) |
| `failed`                  | left as it was                 |

- **Mullion → GitHub** is a `registerTaskTransitionListener` listener, so
  every path that moves a task is covered, with no call per call site. Writes
  for one task run one at a time and use the task's status when they run, not
  the transition that queued them. Each write is one GraphQL lookup (the
  repo's `planningStatuses` and the issue's current status; ids differ per
  repo) plus a `setIssueStatus` mutation when the status differs. A closed
  issue is never written: GitHub would reopen it, and a task whose issue a
  human closed mid-work is left alone, the same as the close read-back.
- **GitHub → Mullion** is poll-only (the REST issue list carries `status`)
  and narrow: moving an issue between Backlog and Todo moves its task between
  `backlog` and `ready`, like a board drag (`via: "github-issue-status"`),
  but only while no session has touched it, only for a trusted author's
  issue, and never for a proposal still waiting for Approve. Any other change made on GitHub is left standing and only
  remembered; the task's next transition writes Mullion's status again.
- **`tasks.githubStatusSeen`** is the echo guard: the status Mullion last
  wrote or saw. Only a status that differs from it counts as a human's move,
  so GitHub's default Backlog on a freshly imported issue never demotes its
  `ready` task, and Mullion's own write is not read back as a move. When it
  is null (never synced), or the issue has no status at all (GitHub doesn't
  give every issue one), Mullion writes its own.
- **A stale snapshot is not a move.** The poll passes when it fetched the
  issue list; a status Mullion wrote after that, or a write still in flight,
  makes the snapshot older than Mullion's own state, so a board drag isn't
  undone by the list fetched just before it. The check allows two minutes for
  GitHub's REST list to catch up with a GraphQL write; a human's move inside
  that window lands on a later poll.
- **Projects sharing a repo (#2233):** only the oldest project's task writes
  an issue's status, the same project that imports the repo's issues; a
  younger project's leftover task for the same issue stays silent.
- **Cost and failures.** Each write is up to two GraphQL calls from the shared
  budget. Right after this shipped, every open task starts unsynced, so the
  first poll writes once per task. Best effort: a failure is logged, never
  recorded in `githubSyncError`, and the poll leaves that task alone for 15
  minutes (a transition still tries at once). A repo whose schema has no
  issue statuses is skipped for an hour; any other error doesn't switch the
  repo off. Queued writes stop when their app closes.

A third, narrower read-back exists purely for dependency freshness
(`#667`): closing a labeled issue that has dependents (`issues`/`closed`,
webhook or poll-driven) re-checks each dependent's blockers immediately via
`GET .../dependencies/blocking`, rather than waiting for that dependent's
own next poll tick. Best-effort and fire-and-forget, same posture as
everything else in this section — a failure here just leaves the dependent
`unresolved` until its own next check.

An `issue_dependencies`/`blocked_by_added`/`blocked_by_removed` delivery
drives the same kind of immediate re-check on the blocked task itself. For
`blocked_by_removed` specifically, the delivery's own known count (the
stored `dependencyCount` minus the one blocker this delivery proves was
just removed) is passed to the refresh instead of the raw stored value —
GitHub's `total_blocked_by` summary can still report the pre-removal count
for a few seconds even on an immediate re-fetch (verified live during
review), and passing it straight through would otherwise manufacture a
false "blocker(s) not visible to this token" entry on the common
single-blocker case.

### GitHub rate limiting (`#759`)

Every GitHub call in the process — REST or GraphQL, read or write, task
sync or task-reconciler.ts's own sweeps — observes one budget: a module-scope
"this credential is rate-limited until T" (`github-fetch.ts`, one pause per
credential and, for a primary limit, per resource; see
[`github-integration.md`](github-integration.md#request-budget-and-reserve-4238)),
set whenever
any response classifies as a rate limit (`429` unconditionally, or `403`
carrying `Retry-After` or `X-RateLimit-Remaining: 0` alongside a
not-yet-passed `X-RateLimit-Reset`), and observed by both transports —
`githubApiFetch` (the shared chokepoint most reads and `githubGraphQL` go
through) and `github-request.ts`'s own `githubRequest` (which deliberately
bypasses `githubApiFetch` — see that file's header comment — so it checks
and records independently). A call made while its credential is paused
fails fast and locally with `GitHubRateLimitError`, without spending a
request (or its 5s timeout) proving what the budget already knows.

**This is enforced at the transport, not threaded into
the sweeps' independent backoff ledgers** (`draftPrRetryBackoff`/
`releaseRetryBackoff`/`autoApproveRetryBackoff` in `task-reconciler.ts`,
`mergeRetryBackoff` in `task-merge-backoff.ts`). Those ledgers record an
attempt optimistically,
before the network call even happens —
there's no single catch site to hook a server-provided resume time into
without a deeper refactor of the discriminated-result types the sweeps
already use to swallow errors (`ApproveOutcome`/`PromoteOutcome`-style
shapes). The transport-level budget gets the same practical protection —
nothing anywhere in the process makes a GitHub call with a paused credential —
without that refactor, and it covers call sites this feature doesn't
enumerate too (`task-watcher.ts`'s dependency/readback/parent-title
passes). The reconciler sweeps also check each task's (or project's) own
credential before starting on it (`isProjectGitHubPaused`,
`github-project-pause.ts`), so a paused repository spends none of a sweep's
attempts and the others carry on.

**Deliberately not gated at `task-watcher.ts`'s poll-tick level.**
`autoClaimReadyTasks` and `dispatchQueuedTasks` work with no GitHub
connection at all (a locally-created task can reach `ready` and claim with
zero GitHub calls) — skipping the whole tick whenever GitHub is
rate-limited would silently stop local-only auto-claim from working too,
which is exactly the GitHub-availability coupling this codebase's
local-board-works-regardless-of-GitHub decision rejects. Its GitHub-only
sub-passes (`syncProjectTasks`, `resolveStaleTaskBlockers`,
`fillParentIssueTitles`) still fail fast per-call via the transport check
above.

The **misdiagnosis** this also fixes: `githubRequest` used to classify
_any_ 403 as `GitHubWriteScopeError` ("the token likely lacks write
access"). GitHub returns 403 for a secondary rate limit and for an
exhausted primary limit too — before this, a rate-limited write was
reported to the user as a broken token. The rate-limit classification now
runs **before** that scope-error branch in both `githubRequest` and
`githubGraphQL`.

The budget is process-local, not persisted — same posture as the three
backoff maps above — so a restart just means one more live check against
GitHub, not a correctness problem.

| Transition      | GitHub side effect                                                                                                                                                                                                                                                                                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `→ claimed`     | Add `mullion-claimed`, comment "Task claimed — agent starting…"                                                                                                                                                                                                                                                                                                                                  |
| `→ in_progress` | Progress comment, throttled (see [`tasks.md`](tasks.md#safety-envelope))                                                                                                                                                                                                                                                                                                                         |
| `→ reviewing`   | Swap `mullion-claimed` → `mullion-reviewing`, comment "Task ready for review." plus a diff-stat summary when available (`#491`); also opens a **draft** pull request (see [Task → PR promotion](#task--pr-promotion) below) — a separate, best-effort write, not part of this label/comment sync and not blocked by its failure or vice versa                                                    |
| `→ done`        | Swap `mullion-reviewing` → `mullion-done`, comment with the PR link. The issue is closed **only if no PR is waiting to merge**: `done` means approved, so while the PR is open the issue stays open and closes on merge (the PR body's `Closes #N`, backed up by `closeIssueOnMerge` from `markTaskMerged`), which keeps `blocked_by` dependents blocked until the code is on the default branch |
| `reopened`      | Swap `mullion-done` → `mullion-reviewing` and comment which check sent it back. `done → reviewing` for a non-required check that first ran after approve (`task-post-approve-ci-fix.ts`); the plain `→ reviewing` row never takes the done label back                                                                                                                                            |
| `→ failed`      | Comment with the failure summary, remove active labels, leave the issue open                                                                                                                                                                                                                                                                                                                     |
| `→ cancelled`   | Comment with the reason, remove active labels, as for `→ failed`                                                                                                                                                                                                                                                                                                                                 |
| reject          | Comment with the human's feedback text                                                                                                                                                                                                                                                                                                                                                           |

`→ done`'s label swap and comment happen synchronously at approve, but the
issue-close does not when a PR is waiting to merge: it stays open until the
merge lands (the PR body's `Closes #N`, backed up by `closeIssueOnMerge` from
`markTaskMerged` and the `pull_request` webhook), so `blocked_by` dependents
stay blocked until then. A task with no PR to wait for still closes at approve.
Whether the PR merges is a separate, asynchronous concern; see
[Merge on approve](#merge-on-approve) below. A PR closed without merging
leaves the issue open ([#2865](https://github.com/s3ntin3l8/mullion-session-manager/issues/2865)).
A task that ends superseded is the exception: see
[Superseded tasks and their issue](#superseded-tasks-and-their-issue-4338).

A task can require a platform or host (`#1954`): `Platform:` / `Host:` lines in
the issue body, parsed by `task-placement-resolve.ts` (same matching rules as
the other directives) and resolved at dispatch, in `dispatchClaimedTask`. With
a requirement the placement goes through `resolveTargetHost` — the explicit
spawn's filter (`#1951`), so "eligible" means exactly what it means for
automatic placement — instead of `resolvePlacement`, and works for a `pinned`
project. No match is never a fallback. When **nothing could ever match** (no host of
that platform, or none with a `hostCwds` path for the project or able to clone
it) the task goes
`claimed → failed` (`via: placement-refusal`, synced to the issue) with the reason in
`failureReason`, and its claim-time `branchName`/`worktreePath` are cleared,
since nothing was cut (Retry has nothing to resume, so it resets the task
`failed → ready`). The resolved requirement is stored as JSON on
`tasks.placementRequirement`, beside `agentCommand`, so a past placement can be
explained; a re-claim re-parses the body like every other directive. The
reviewer, the rebase worker, reseed and Retry already follow the worker's host
(`resolveTaskWorkerHost`), so a task pinned to a Mac reviews and retries there.

When a matching host **exists but is not eligible right now** (`#2006`:
`resolveTargetHost`'s refusal carries `transient: true` — a candidate matches
the target and has the project's path or can clone it, but is offline, parked or has no
capacity reading, or the fleet could not be read), `holdClaim` keeps the task
`claimed` instead: it writes the reason, the requirement and
`dispatchFailingSince`, records **no transition**, and returns
`placement-held`. The reason text is stable, so an unchanged hold writes
nothing on later ticks; when it does change, a `{ kind: "dispatch" }` doorbell
is broadcast on `/ws/tasks` so the board refetches. The sweep
(`task-dispatch.ts`) `continue`s past a held task — never `return`, so it does
not block the queue behind it — and records **no backoff** for it: the check is
an in-memory placement read with no I/O and no transition, so it cannot feed the
opportunistic-sweep loop the backoff exists to stop, and a backed-off hold
would start up to an hour late. `resolveTargetHost`'s `detail` is unchanged
(it names only the target, so a session-scoped caller cannot enumerate the
fleet); the "registered but not eligible" wording exists only in the task's
`failureReason`.

**Codex `/hooks` trust hold** (`#3341`): `dispatchClaimedTask` and
`dispatchQueuedRetry` also hold a task in `claimed` (`codex-trust-held`) when
the resolved worker agent is `codex` on the local host and
`getCodexHookTrust()` (`hook-adapters/codex-trust.ts`) returns `"pending"`.
It follows the `blocked-held` pattern: it writes `"Codex is waiting for /hooks
trust — open codex once and approve Mullion's hooks"` to `failureReason`,
sets `dispatchHeld: true` (so a held task does not consume an auto-claim slot
in `countOccupiedSlots`), and nulls `dispatchFailingSince` (so a prior placement
wait's 6h clock cannot survive the codex wait) only when changed, broadcasts
`{ kind: "dispatch" }` on `/ws/tasks`, and `task-dispatch.ts` `continue`s past
it with no backoff and no give-up clock. `"trusted"` and `"not-installed"`
dispatch as usual, and a throwing lookup fails open (logs a warning and
dispatches). Remote placements are not gated because a remote host's
`~/.codex` cannot be read locally. Once trust becomes `"trusted"`, the next
sweep clears `failureReason`, `dispatchHeld`, and `dispatchFailingSince` and
dispatches.

**A first start and a retry share their steps** (`#4694`).
`dispatchClaimedTask` (`task-claim-dispatch.ts`) and `dispatchQueuedRetry`
(`task-claim-retry.ts`) stay two flows: how the host is chosen, what a wait
writes on the row, the worktree and the release differ. The rest is in
`task-claim-steps.ts`: the holds on the task itself, the file-overlap check,
`readyHost` (overload, host update, checkout, Codex trust, project path),
`reserveStart` (the one transaction that takes a slot), `startPrompt`,
`startWorkerSession` (spawn, adoption of a kept session, row update) and
`releaseStart`. Only a first start checks blockers and the review limit; only a
retry needs a recorded branch. When a start fails the row keeps the real cause:
a first start goes back to `claimed`, a retry ends as `failed`. A retry's
reservation also drops any wait text, hold and failure clock left on the row.

**A dispatch the server stopped in is re-queued** (`#4408`). Both
reservations (`dispatchClaimedTask`, `dispatchQueuedRetry`) commit
`claimed → in_progress` before the worktree and spawn work, so the row has no
`sessionId` until that finishes, and only the in-process `release()` undoes it.
`recoverStrandedDispatches` (`task-stranded-dispatch.ts`) runs once at startup,
before the first dispatch sweep: it lists the unarchived `in_progress` rows with
no `sessionId` and only ever touches those, so a dispatch in flight in this
process is safe. A fresh claim goes back to `claimed` with `release()`'s own
column changes. A retry or park resume (`tasks.dispatchReservation = "retry"`,
written by the reservation and cleared by the final write and `release()`) goes
back with `resumeQueued: true`, so its branch is resumed and never cut again. A
row from before that column has no marker: the host a retry would resume on
(`resolveTaskWorkerHost`, not the reservation's `workerHostId`) is asked whether
`branchName` exists there, an existing branch is resumed, and the row waits
while the host cannot answer. First, any `active` session
of the task that no task links is ended (and gives up ownership of the worktree,
so the kill does not reclaim it). While its host has not confirmed the stop
(`sessions.stop_pending_since`), the row stays as it is and each reconcile tick
asks again. The transition is recorded as `via: stranded-dispatch`.

**Queued-task failures are bounded** (`#1997`). `release()` (a failed dispatch)
and `holdClaim` stamp `tasks.dispatchFailingSince` — the start of the current
run of failures, kept by later attempts (`task.dispatchFailingSince ?? now`),
cleared when a worker spawns, by `enqueueTask`, and by the codex `/hooks` trust
hold (both when it takes over and when it clears). It is a column, not the
in-memory backoff map, so a redeploy does not restart the clock. While the task
is `claimed`, `failureReason` is therefore "why it is not dispatching yet" (the
board renders it as such), and `enqueueTask` / a successful dispatch null it.
`giveUpIfOverdue` (`task-dispatch.ts`, `DISPATCH_GIVE_UP_AFTER_MS`, 6 hours —
deliberately longer than the 1h backoff cap) fails an overdue task through
`failQueuedTask` (`via: dispatch-give-up`, the same `claimed → failed` write
the placement refusal uses) with the last reason, clearing `branchName` /
`worktreePath` — but only when the task merely waited for its host (`tasks.dispatchHeld`, the flag `holdClaim` sets and every other write clears; nothing infers a hold from the reason's wording) (a failed
attempt may have left a partial worktree, so those fields stay and Retry can
still find it). A hold also stops counting once placement succeeds again (the
stale reason and clock are dropped, so waiting for a worker slot is not charged
to the 6 hours), and auto-claim pacing (`countOccupiedSlots`, task-watcher.ts)
does not count a held task as occupying a slot — one sleeping Mac must not
stall every unrelated `ready` task. A host that has not reported a platform yet
counts as a possible match for a `Platform:` target, so it holds rather than
refuses.

The `→ reviewing` diff-stat (`#491`) is computed from `tasks.baseSha`, a
commit SHA `task-claim.ts` resolves and pins **before** creating the
worktree — the worktree is branched from that exact SHA, not a symbolic ref
like `origin/main` that could move between resolution and branch creation.
Works for a remote-hosted project too (#484/#1959: base-ref/SHA resolution
runs on the **placement host** — the one that cuts the worktree, which may not
be the project's own — and the diff-stat computation proxies to the worker's
host). If the placement host cannot answer — unreachable, or an agent too
old to resolve a base ref — the claim does not fall back to a bare `HEAD`: the
task is released back to `claimed` with the reason recorded
(`tasks.failureReason`, and the dispatch warning in the server log), and the
dispatch backoff retries it, so it recovers by itself once the host is back or
upgraded. A clone that answers but has no resolvable origin default still
resolves to its own `HEAD` (`resolveDefaultBaseRef`'s documented worst case,
the same for a local project), so `baseSha` can still be null there. A worktree that cannot be cut records git's own
reason on the task rather than a generic one. Preserved unchanged across Retry, since retry resumes
the same branch from the same original base. When `baseSha` is null, or the
diff itself can't be computed, the comment is posted with no number rather
than a guessed one.

This requires **write** access on Issues, Pull requests, and Contents —
broader than the read-only scope the base GitHub integration needs for its
Dock widget/panel. See
[`github-integration.md`](github-integration.md#task-master-additional-scope)
for exactly what to (re-)provision. A read-only token 403s on the first
write — every write in the table above (including the very first one, on
claim), plus a promotion failure (approve), is logged server-side **and**
recorded on the task's `githubSyncError` field, rendered in the task
detail regardless of the task's status (see
[`tasks.md`](tasks.md#the-task-board)). If claiming a task never actually
labels/comments on its GitHub issue, the task itself will now say why —
`githubSyncError` is not `failureReason`: the latter is rendered for a
`failed` task (and, as the last dispatch error, for a `claimed` one — see
`dispatchFailingSince` above) and also carries reject feedback, so a sync problem
never overwrites it.

## Task → PR promotion

**Works for remote-hosted projects too (#484).** Claim, the worktree
lifecycle, and promotion all proxy status/push/base-ref resolution to the
owning host (`src/services/host-git.ts`) the way worktree create/remove/
prune already did. The one remaining gap is version skew: a remote host
running an agent build that predates these proxy routes gets a draft-PR
skip (logged, not recorded as a sync error — this isn't a broken
connection) and approving it 501s with `remote-not-supported`, telling the
human to update that host's agent build — rather than silently misreading
"the route doesn't exist yet" as "not a repo" or "nothing to push."

**A PR is opened as a draft as soon as the task enters `reviewing`**, not
only at approve (`openDraftPRForTask`, `src/services/task-promote.ts`,
called best-effort from the reconciler's `→ reviewing` transition — a
failure here is logged and never blocks the transition that already
committed, same posture as the review-agent spawn next to it). This exists
so CI (`ci-cd.yml`/`codeql.yml` both trigger on plain `pull_request:`,
drafts included) and a human — or the optional review agent, see
[`tasks.md`](tasks.md#agent-selection) — have a real diff and real check
results to look at before a human commits to approving it. A dirty tree, an
unreachable host, an old agent build, or an undeterminable default branch
just means no draft opens yet; none of those block the `→ reviewing`
transition itself, and approve's own checks below still apply regardless of
whether a draft exists.

**The PR stays draft through all of `reviewing` and is undrafted only at
approve** (`promoteTaskToPR`'s own mark-ready call, `src/services/
task-promote.ts`) — the same timing that let branchdam-mobile task 348423 /
PR #83's external reviewer (Hermes) take its first look at the diff on (or
after) the exact instant the task flipped to "done", with nowhere for its
findings to land (`done` has no outgoing edge). That's safe today not
because the timing changed, but because such a workflow now structurally
cannot fire on a Task Master PR at all — see [External review workflows](#external-review-workflows)
below. An earlier design (PR #989) instead moved the undraft earlier, to
the moment Task Master's own review converged, to sequence around an
external reviewer; retired once the branch exclusion made that sequencing
unnecessary.

**A stranded `reviewing` task with no PR is retried, not left for dead**
(`retryStrandedDraftPRs`, `src/services/task-reconciler.ts`, its own sweep
inside `reconcileTasks`, separate from `processReviewingTasks` — that one is
joined on the _review_ session and can't see a task with no review agent
configured). Every reconcile tick, any `reviewing` task with `prNumber IS
NULL` gets another `openDraftPRForTask` attempt — starting at 5 minutes after
the last one and doubling on every further consecutive failure, capped at 1
hour, so a permanently-stuck reason doesn't retry forever at full frequency
(process-local, in-memory backoff — not durable, and deliberately so: losing
it on a restart just costs one harmless extra attempt; deliberately not a
give-up cap either — see the constant's own comment). This is
what makes "the worker cleaned up its worktree and ended its turn again,
trusting Mullion to push and open the PR" (task-prompt.ts's own framing)
actually work when the first, inline attempt at `→ reviewing` failed —
before this existed, that inline attempt was the task's only chance, ever.

The push itself (`pushBranch`, `src/services/git-push.ts`) always passes
**`--no-verify`** — it deliberately skips the _target_ repo's own local
`pre-push` hook. A promotion push is a machine action on a commit whose
pre-**commit** hooks already ran in the agent's own worktree; CI on the
resulting PR is the real gate, and an arbitrary repo's pre-push suite (which
can run a full test suite, install tooling, etc.) is not something this
synchronous push can afford to wait on.

**A worktree that is only behind.** GitHub can move a PR branch without the
worktree following ("Update branch", the blocker sweep). A `mullion/task-*`
branch that is a strict ancestor of the fetched remote one, and whose reflog
never had the remote sha as its tip, is not pushed; `pushBranch` returns
`behindRemote` and promotion carries on. A commit the worker dropped on purpose
is still force-pushed. Before a session reviewer reads such a worktree,
`holdForBehindWorktree` (`task-behind-worktree.ts`) fast-forwards it to the PR
head, and holds the review with a `githubSyncError` while that is refused (for
example uncommitted changes). If the head moves during the review, the
worktree's own commit is recorded as `lastReviewedHeadSha`.

**Commits someone else pushed (#4409).** People push to a task's PR branch,
and nothing brings such a commit into the worker's worktree. So before an
unpinned push of a `mullion/task-*` branch, `pushBranch` lists the fetched
remote commits the local branch never had (`git-push-foreign.ts`). A remote
commit is accounted for when the local branch's reflog reaches it (the worker
amended, rebased or reset it away), when it is patch-equivalent to a local one,
when it is on the default branch, or when it is a merge of the default branch
whose tree is the automatic merge of its parents ("Update branch"; needs git
2.38 on the host, otherwise such a merge blocks too). Anything else, and any
comparison that fails, stops the push with `foreignRemoteCommits`; the lease
otherwise names the sha that was examined. A failed fetch, or a branch not on
the remote yet, pushes as before, and an older agent's reply has no such field.

Promotion then fails with `push-failed`, naming the commits, which is what
approve and `task-push` return. A `reviewing` task is also marked
`needsHumanReason: "head-diverged"` with the `headDivergence` details, and the
review hold above keeps any review from starting on the old head. The prompts
that return a worker (review findings, rejection, red CI, PR comments) tell it
to fetch and rebase onto `origin/<branch>` first; the next successful push
clears the mark. Pushes that pass `compared` already lease against a known sha
and are not checked.

**An approval of an older head.** When a session review approves (either
approving verdict) and the recorded commit differs from the PR head, the ingest
write also clears the review handle, so a fresh review of the new head starts
and auto-approve never acts on this verdict. No round is spent and no
suggestions round is sent. The head is read live for this (`livePrHead`): the
poller's cache can lag the push. On an auto-approve project, while the live head
or the worktree comparison is unknown (no token or repository, a failed read, an
unreachable host), that task's verdict is left unrecorded with a warning and
read again on a later tick; other tasks are not affected. A push after ingest, a
review by an external run, and a carried approval are not covered.

**Stale-worktree resync.** A branch moved from outside its worktree (a rebase
done in another checkout) leaves HEAD following the ref while the index and
files stay at the old tip, so `git status` shows the reversed rebase delta as
staged changes, `git diff` is empty and every agent reports "clean". When the
dirty-tree check trips, `promoteTaskToPR` first asks the worktree's host
(`resyncHostStaleWorktree` → `resyncStaleWorktree`, or the agent's
`/internal/git-resync-stale` for a remote host) to resync it with `git reset
--hard HEAD`, then re-reads the status and carries on if it is clean. The reset
runs only when the state provably equals an earlier tip of the branch: HEAD is
on the task branch, there are no unmerged paths, no unstaged modifications and
no untracked files, and the index tree equals the tree of a commit in
`git reflog <branch>` other than the current tip. Otherwise nothing is touched
and the ordinary "uncommitted changes" refusal stands. The old tree and matched
commit are logged at info level. If the reset itself fails, approve refuses with
"Worktree is out of date with its branch and could not be resynced: <git
error>". A host whose agent predates the route keeps the plain refusal.

On approve (`reviewing → done`): the worktree's tree must be clean (a dirty
tree 409s the approve request rather than silently excluding uncommitted
work from the PR; exception: a stale worktree, below), the branch is pushed if it has unpushed commits or no
upstream yet (idempotent either way — a plain `git push`, not `--force`),
and then: if a draft PR is already open (`tasks.prNumber` set — the common
case now), it's marked ready for review; otherwise a PR is opened directly,
non-draft, the same fallback behavior this had before drafts existed (title
from the task title, body from the task body plus a `Closes #N` line when a
GitHub issue is linked — a local-only task still gets a PR, it just has no
issue to close). When the worker declared decisions in its commit bodies, the
body also carries a `### Worker decisions` section, written between
`<!-- mullion:worker-decisions -->` markers when the draft PR is opened and
re-synced (only that section; a human-edited rest of the description is kept)
on every later push to the draft and at approve. Decision lines written to the
PR description (and those quoted under `Scope check` in review comments) are
neutralised (`neutraliseDecisionLine` in `task-decisions.ts`): `@` mentions have
a zero-width space inserted after the `@` so GitHub users are not notified,
`<!--` and `-->` markers are escaped alongside HTML tags so lines cannot close
the section early or render raw HTML, and markdown link/image brackets are
escaped to render as plain text. CI-hold and CI-round-cap PR comments go through
`neutraliseCiHoldCommentText` (also in `task-decisions.ts`), which additionally
inserts a zero-width space after `#` before digits so bare `#N` and
`owner/repo#N` in check names or worker reasons do not auto-link or emit
cross-reference events. The reviewer agent receives the raw (redacted)
decisions, so it can judge exactly what the worker wrote.
`applyWorkerDecisionsSection` matches in passes, and the last complete block
wins (the issue body is prepended, so ours is last): first the start marker
plus `### Worker decisions`; then the start marker plus any heading line, so a
renamed heading is still replaced rather than duplicated; then, when the
heading was deleted or turned into non-heading text, the last line-start start
marker with an end marker after it. Every pass replaces only a block that
ends the body or sits directly above the `---` footer (a pair quoted in the
issue body, with or without a heading line, is followed by more issue text, so
it is left alone and a new section is appended above the footer instead; the
next sync then replaces that one). Lookalike markers in the issue body that
are mid-line or unclosed match none of these, so they do not corrupt
replacement. Do not simplify the passes away. Review-focus items are
neutralised in review comments only; the worker prompt keeps them raw. These steps are ordered so that any failure leaves the
task in `reviewing`, untouched and safely retryable — never half-promoted.

On reject (`reviewing → in_progress`): the feedback is typed into the
task's still-running worker (`promptLiveTaskWorker`, `task-reseed.ts`), so it
keeps its context; its next turn end sends the task back to review. A worker
that is blocked on a dialog is refused up front with a 409 — nothing changes
and nothing is killed, and the human answers the dialog and rejects again. A
merely busy worker (a stale background shell job never settles) still takes
the prompt, so Reject stays the escape hatch out of a stranded review. A worker whose host does not answer is left as it was. If the live session's recorded `sessions.model` and the task's current resolved model are both known and differ, live typing is skipped so the old-model worker is terminated and re-seeded (`force: true`) on the right model (a `null` `sessions.model` is treated as unknown and keeps live typing). If the worker's
agent takes no typed prompt (or the prompt fails after the check passed), it
is terminated and re-seeded (`force: true`, as the review-feedback
auto-return does); if its session had already exited, a fresh one is
re-seeded the same way. Either re-seed is in the **same** worktree (never a
new one) with the feedback as its prompt. A draft PR, if
one is open, is left as-is — the next `→ reviewing` (whether from this
same round or a later one) pushes the new commits to it, no new PR.

On give-up (`reviewing → failed`): a still-open draft PR is closed
(`closeDraftPRForTask`) — the only path that resolves `reviewing → failed`,
since a budget/session-death failure never reaches `reviewing` in the first
place and so never has a draft to close.

### Session-death hook guards (#2602)

The session reconciler (`session-reconciler.ts`) is what fails a task whose
session exits before `reviewing`. It can read "dead" for a session whose scope
does not exist _yet_ (the row is inserted before the spawn creates the scope,
and the scope listing is cached for 400 ms), so two guards sit in front of the
flip: a row younger than 20 s (`NEW_SESSION_GRACE_MS`) is never flipped, and a
"dead" reading is re-verified once with the scope cache dropped — only a second
"dead" flips; "alive"/"unknown" leaves the row `active`. As a backstop, the
in-progress sweep in `task-reconciler.ts` repairs a row that still ended up
`exited` while its scope is `alive`: it sets it back to `active`
(compare-and-set on `status = 'exited'`, at most once per session, never for
"dead"/"unknown") and lets the normal sweep handle the task next pass.

### Orphaned task sessions (#2804)

A task session is hidden from the sidebar and ended through the task's current
`sessionId`/`reviewSessionId` (or its own `sessions.task_id`), with
`sweepTaskSessions` as the safety net for whatever those paths miss. A spawn path that replaces or unlinks a session without killing it,
and every archive/merge path, leaves a live, promptable session behind. `sessions.task_id` records the
spawning task (written by `createSessionRecord` when its caller passes `taskId`;
`NULL` for every manual session, so a human's session in a task worktree is
never touched), and `sweepTaskSessions` (`task-orphan-sessions.ts`, one
fire-and-forget call per `reconcileTasks` tick) ends two kinds:

- **unlinked** — `task_id` set, `active` or `exited`, older than 10 minutes
  (`TASK_ORPHAN_GRACE_MS`, so a spawn still in flight is never swept) and
  referenced by no task. An `exited` one (a stop whose answer never arrived, or
  a worker that ended by itself before its task replaced it) is only marked
  `killed`: nothing is terminated, and no transcript or worktree is removed. A
  linked `exited` session is left alone, since its task may resume it;
- **archived-task** — still linked, but the task is archived: merged, done and
  cleared, or a superseded copy archived while still `in_progress`
  (`project-merge.ts`), whose worker is ended mid-turn on purpose (two workers on
  one issue is worse). The same 10-minute grace applies, so a spawn racing an
  archive is safe.

Each candidate is re-read right before its kill, so an unarchive or relink that
lands during the host round trip keeps its session. A host that can't be reached is skipped and retried next tick (`killSession`
marks the row `killed` even when the terminate failed, which would leave an
untracked process). Sessions created before the column existed have no
`task_id`, so only the archived-task pass sees them. Ending a live session is
logged at `warn` with its reason: a recurring `unlinked` line means a spawn path
is still leaking, and the fix belongs there, not in the sweep. Dismissing an
`exited` one is logged at `info`.

### Leftover task worktrees (#2220)

The cleanup a task's end triggers (`task-cleanup.ts`) tries to remove its
worktree once. It is refused for a dirty tree and fails on a host that is
offline or slow. `task-worktree-sweep.ts` tries again: two minutes after boot,
then every 30 minutes, one pass at a time, only while Task Master is enabled.

It lists the `mullion-task-*` folders under `.mullion-worktrees/` of every
checkout of every project: on the project's own host, and on each registered
host in `hostCwds`, at that host's path. A folder is **kept** when:

- the task id in its name, or a task recording exactly that path, still needs
  it: `claimed`, `in_progress`, `reviewing`, a queued retry in `ready`, or a
  `done` task inside its rebase window. The id matters because a task placed on
  another host has the project's own path on its row until its dispatch ends.
- its task is held as `off-branch`: the folder may hold the only reference to a
  commit a person has to recover.
- a session on that host still uses it, or may (`sessionsUsingWorktree`).
- it is dirty or conflicted, with the one exception below.

The exception is a removal that was cut off halfway, which leaves a tree that
reads as dirty for good. For a `done` task whose pull request is merged, the
owning host removes the folder when `git status` reports nothing but deleted
tracked files: nothing modified, staged, untracked or conflicted. The primary
asks for this with `finishRemovalPaths` on `/internal/git-worktree/prune`; an
agent that predates the field ignores it and keeps the folder. The branch is
never deleted.

A folder being removed is marked (`task-worktree-busy.ts`), so a dispatch or an
auto-rebase of that task waits for the next tick, and reopening it (Send back,
a CI or conflict fix) is refused meanwhile. A folder whose rebase is running, or
whose task was just reopened, is left alone. A host held for an update takes no step. An unreachable,
busy or too old host ends the pass for that host alone; any other error skips
one project. A pass logs at `info` when it removed something or the set of kept
folders changed, else at `debug`.

### Reviewing tasks whose PR ends (#2103, #2140)

A `reviewing` task whose PR ends on GitHub is ended by `endReviewingOnPrState`
(`task-review-end.ts`), from three observers: the auto-approve sweep (every
tick, `autoApprove` projects), the slow sweep `processReviewingPrState` (every
10 minutes per task, the other projects) and the `pull_request` `closed`
webhook. A **merged** PR ends `done` and a closed PR whose branch holds nothing
beyond the base ends `done` (superseded), both at once (the diff is read when
a window opens and when it expires, not in between, so a branch that empties
mid-window ends `done` at expiry). See
[Superseded tasks and their issue](#superseded-tasks-and-their-issue-4338) for
what happens to the issue then. A PR **closed without
merging** ends `failed` ("PR closed without merging") only after a **10-minute
grace window** (`CLOSED_PR_GRACE_MS`, #2140), because ending the task cleans up
its worktree and sessions and cannot be undone. A PR closed by mistake, or
closed to be reopened after a rebase, must survive that:

- The first observation of the closed PR records its time in an in-memory
  map and leaves the task `reviewing`. A `closed` webhook (re)starts the
  window, even over an older entry: the event proves the PR was open just
  before. A redelivery of the same close (the entry is not older than the
  payload's `closed_at`) leaves the window alone. A webhook never ends the task
  by itself: its payload is the close as it happened, not the PR's state now.
- A later poll at least 10 minutes after the first sighting ends the task. The
  slow sweep reads every task with an open window whatever its project's
  `autoApprove`, because the per-tick sweep skips some tasks (a held review
  post). With the slow sweep's interval that is up to 20 minutes after the
  close. While Task Master is disabled no sweep runs, so a window opened then
  is finished once it is re-enabled.
- A PR seen open or merged again clears the entry, and so does the task ending.
  Each reconciler tick also drops the entries of tasks that left `reviewing`
  (approve, reject, give-up, auto-return), so a task that comes back to
  `reviewing` starts a fresh window.
- The map is capped (`MAX_CLOSED_PR_ENTRIES`). At the cap the oldest entry is
  evicted, which restarts that task's window and never ends a task early. A
  restart of Mullion restarts every window, which is also the safe direction.
- While a task waits out its window, the auto-approve sweep stops right after
  the PR-state check: nothing after it (red-CI return, PR-comment return,
  approve, merge) acts on a closed PR.

The `reopened` webhook action is not handled. A task ended after its window
stays ended.

A task ended as superseded carries `endedSupersededAt` (persisted on the row).
The closed-PR flag and the merge re-poll of approved tasks, below, treat it
differently from other `done` tasks.

### Blocked pull requests nobody would merge (#4636)

With auto-approve and merge-on-approve both off, neither the auto-approve sweep
nor the merge sweep reads a task's checks. `processBlockedPrs`
(`task-pr-blocked.ts`) covers exactly what they do not select: a task with a PR,
no `mergedAt` and no `endedSupersededAt` that is `reviewing` in a project whose
`autoApprove` is false or null, or `done` with `mergeRequestedAt` null. It is
display only: it writes nothing to GitHub and never touches a task's status,
worker, `mergeError` or `needsHumanReason` (the merge sweep and the board read
those as a requested merge that failed).

It stores two columns, set and cleared together, which the API task row returns:

- `prBlockedNote`: one line, flattened, redacted and capped like `ciHoldNote`,
  naming the first of these that applies: the red checks (latest run per name; a
  code-scanning check with its output title), a merge conflict, or unresolved
  review conversations when GitHub reports `blocked`.
- `prBlockedKind`: `checks`, `code-scanning` (only when every red check is a
  code-scanning one), `conflict` or `threads`.

A read that finds none of these clears both, as does a merged or closed PR.
Every tick also clears them, without a request, from tasks that left the covered
states. Running checks are not a block. A lookup that did not answer (the PR,
the check runs, the threads, or a `mergeable` GitHub is still computing) leaves
them as they are. A task is read at most once every 5 minutes, at most 10 tasks
per tick (longest unread first), and not while its project's GitHub credential
is paused or Task Master is off. `reconcileTasks` calls it after
every other sweep of the tick, so a display read never goes ahead of a sweep
that acts.

### Superseded tasks and their issue (#4338)

A task that ends `done` (superseded), by either route (a closed PR, or
`endIfRebaseEmptied`), has no merge coming to close its issue, so
`syncSupersededIssue` (`task-superseded-close.ts`) settles it instead of the
ordinary `done` sync. The labels move as for any `done`. An empty branch alone
proves nothing (a bad reset or rebase empties it too), so the issue is closed
as completed only when `tasks.last_reviewed_head_sha` is set and:

1. GitHub lists a merged PR into the default branch, other than the task's
   own, for that commit (`GET /repos/{owner}/{repo}/commits/{sha}/pulls`); or
2. `git merge-tree --write-tree <default branch> <sha>`, after a fresh fetch,
   exits 0 and yields the default branch's own tree
   (`readCommitContainment`, or `/internal/git-contained` for a worktree on a
   remote host).

The comment names the proof and asks to reopen if that is wrong. With no proof
(including a failed lookup, an unfetchable origin, or an agent that predates
the route) the issue stays open with a "could not confirm" comment. A tracking
epic with open sub-issues stays open too, and an already-closed issue gets the
labels only. A GitHub failure is recorded on the task and never retried.
Changes made after the last review (conflict fixes) are not covered by the
proof.

### Approved tasks whose PR ends without Mullion's merge (#2865)

The `→ done` sync leaves the issue open until the PR merges, so a PR that ends
some other way must be noticed:

- **Closed without merging.** The merge sweep's `already-done` arm (and the
  re-poll below) calls `flagClosedUnmergedDoneTask` (`task-pr-closed.ts`): a
  compare-and-set on `needsHumanReason != 'pr-closed'` writes `pr-closed` and a
  `mergeError`, then removes `mullion-done` and comments on the issue. The
  compare-and-set makes it announce once even when a human re-arms the merge and
  the PR is still closed; `pr-closed` is not in `clearMergeNeedsHumanReason`,
  so clearing `mergeError` does not reset it, and only a recorded merge (`mergeRecordedSet`)
  does. A superseded task (`endedSupersededAt` set) is never flagged: nothing
  was lost.
- **Superseded rows.** The re-poll below does not run its merged-or-closed check
  on a superseded task. It selects one only while `supersededLeftoverFiles` is
  null or not 0 (its PR is not yet settled), and hands it to `settleLeftoverPr`
  (`task-leftover-pr.ts`).
- **Merged by hand, no webhook.** A hand-merge never sets `mergeRequestedAt`, so
  `processMergeRequests` never sees it. `repollUnmergedDoneTasks`
  (`task-merge-repoll.ts`, right after that sweep) reads the PR of every `done`
  task with a `prNumber`, no `mergedAt` and no `mergeRequestedAt`; a merged PR
  goes through `finishMergedDoneTask` (which closes the issue), a closed one
  through the flag above. Bounded: a task is polled only after 30 minutes in
  `done`, oldest first, at most once per hour (in memory; once every six hours
  after it is flagged `pr-closed`, where the only thing left to find is a human
  reopening and hand-merging the PR), 10 per tick, never while rate-limited, and
  never once archived. An issue a human already closed is not commented on. The
  flag re-asserts its `mergeError` when "Merge now" on a still-closed PR blanked
  it, without announcing again.
- **Rows left by the pre-#2503 issue-closed settle.** Before #2503, an issue
  closed by a hand-merged PR moved its never-claimed task straight to `done`
  with `prNumber` set and no `mergedAt` (no branch, worktree, session or claim),
  so the board kept showing "PR open — needs merge". That is exactly the shape
  the re-poll above reads, so it is also the heal for those rows: the first poll
  after the grace records `mergedAt` and archives the task, which clears the
  badge. There is no separate heal sweep (#2504);
  `test/services/task-merged-heal.test.ts` pins the legacy row.

### Approving over open review findings (#4647)

A human may approve a task whose last review asked for changes. Where the
repository requires resolved conversations, Mullion's own open threads would
then hold the merge for good, since the sweep resolves them only after an
approving verdict.

- `POST /api/tasks/:id/approve` takes an optional `openThreads: "resolve" |
"leave"`. Without it, when `lastReviewVerdict` is not approving and the PR has
  unresolved threads Mullion may resolve, the route approves nothing and answers
  409 `open-review-threads` with `openThreads: { own, others }`. A thread with
  any comment by someone else counts as `others`. Threads that cannot be read
  (or are truncated) do not stop the approval.
- `"resolve"` sets `tasks.openThreadsAccepted` in the same write that sets
  `done`. Auto-approve never sets it; send-back, reject, a post-approve reopen
  and an ingested review clear it.
- With the column set, `resolveAcceptedOpenThreads`
  (`task-accepted-threads.ts`) posts one PR comment (deduplicated by a hidden
  marker) and resolves Mullion's own threads: once right after the approval when
  `mergeOnApprove` is off, and from the merge sweep's `blocked` arm while any are
  left. Nothing is resolved until the comment is on the PR.
- When GitHub's review decision is "changes requested", the `blocked` arm also
  reads the threads and reports "N review conversations are still open; changes
  were requested on the PR". Mullion's own threads count unless its last verdict
  is approving.

### Merge on approve

By default, approving a task does everything above and stops — the PR is
open, ready for review, non-draft, and nobody merges it. A per-project
setting, **`mergeOnApprove`** (Project Settings; a column on `projects`, no
install-wide equivalent — same "opt-in per project" posture as
`defaultReviewAgent`), changes that: approving a task also requests a merge
for its PR. A related setting, **`autoApprove`**, has a `reviewing` task
approve itself once its review agent's last verdict was approving (`approved` or `approved-with-suggestions`) and CI is
green — see [Auto-approve](#auto-approve) below.

Both default off. `mergeOnApprove` alone still requires a human to click
Approve; combined with `autoApprove`, the pair gives a fully automatic
issue-to-merged-`main` pipeline for that project.

**Why merging isn't synchronous.** A merge can't happen inside the approve
request itself — a branch that was just pushed almost never has its required
checks green yet. `main`'s branch protection does **not** require the branch
to be up to date (`strict` is off, #1907), so a green branch that is merely
behind `main` merges as it is; GitHub reports `mergeable_state: "behind"` only
under a `strict` rule, which makes the `behind` row below dormant.
Approving instead sets
`tasks.mergeRequestedAt` (the durable _intent_), and a reconciler sweep
(`processMergeRequests`, task-reconciler-merge.ts) lands the merge asynchronously,
once GitHub allows it:

| PR state (`mergeable_state`)     | Sweep action                                                                                                                      |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `clean`                          | Checks for a stale base (below), then squash-merges (explicit commit title — see the caveat below) and deletes the remote branch  |
| `behind`                         | Updates the branch, waits for the next tick (checks must re-run first)                                                            |
| `unstable`                       | Backs off and retries — does **not** merge (a non-required check, e.g. this repo's own `test-e2e`, is failing/pending; see below) |
| `blocked`                        | Backs off and retries — see the review-decision breakdown and re-assert behavior below                                            |
| `dirty`                          | Spawns a worker to auto-rebase (bounded, opt-in — see "Auto-rebase" below); backs off and retries otherwise                       |
| `unknown` (`mergeable === null`) | Backs off and retries — GitHub is still computing mergeability                                                                    |
| merged/closed (out of band)      | Clears the merge flag — idempotent no-op                                                                                          |

**Stale base.** A `clean` PR can still break the base branch: with `strict` off,
nothing tests it together with what merged since its checks ran. So before each
merge the sweep makes by itself (the `clean` row, and the approved workflow
change), `holdForStaleBase` (`task-merge-stale-base.ts`) asks GitHub
(`task-pr-base-changes.ts`) whether the base has commits since the checks ran
that change a file the PR also changes:

- "Since the checks ran" is the `created_at` of the oldest workflow run behind a
  required check of the head (a re-run keeps it, and tests the same old merge
  commit). If it cannot be read, every base commit since the merge base counts.
  Only GitHub's timestamps are compared.
- Paths match exactly, both names of a renamed file count, Markdown does not.
- Stale: the branch is refreshed as in the `behind` row, the task stays `done`
  and approved, and the merge note says why. A conflict goes to the auto-rebase.
  After two refreshes (`tasks.stale_base_refreshes`, cleared by a merge or a
  return to the worker) the PR merges as it is, with a log line.
- No answer (a failed request, or a file list cut at 300 with no match) or a
  failed refresh waits with the usual backoff; the third in a row merges.
- A conflict the auto-rebase does not take on (auto-approve off, attempts used
  up, no seed-capable agent, a session that cannot be stopped) is not a failed
  refresh: the PR stays held for a human, like a `dirty` one.
- A human's "Merge anyway" on that head, and a merge from the GitHub panel, skip
  the check.

**Empty refresh.** A refresh (this one or the `behind` row) can leave nothing:
the base already holds the branch's change. The host that ran the rebase reports
it (`git-rebase-empty.ts`) when the rebased tree equals the base's and merging
the original head would change nothing either; a failed comparison, or an agent
too old to report it, pushes as usual. Nothing is pushed: the task ends as
superseded at once (`task-merge-emptied.ts`), naming the one merged PR among the
base commits that touched its files, its PR is closed with a comment, and its
issue is settled. The issue is closed when the rebase dropped every commit, it
started from the reviewed head (or from what the sweep's own rebases made of it,
`tasks.rebased_head_sha`), and the base is the default branch.

**Sent back meanwhile.** The sweep selects its candidates once and visits them
one after another, and a person can send a task back at any point of that. So a
visit re-reads the row when it starts, after it reads the PR, before each other
GitHub or worktree write, and again directly before either merge call
(`readPendingMerge`, task-merged.ts). It goes on only while the task is `done`
with a merge pending and not yet merged; a merge call also needs the "Merge
anyway" override to be unchanged. While a merge call is in flight, until its
outcome is recorded, sending the task back answers 409. That marker is in
memory only.

The sweep never gives up on a retryable state — `behind`/`unstable`/`blocked`/
`unknown` all become resolvable on their own (a check goes green, GitHub
finishes computing mergeability), and a give-up cap would just strand the
task the same way an unbounded-wait bug would. A **"Merge now"/"Retry
merge"** button in the task detail (`POST /api/tasks/:id/merge`) re-arms the
sweep immediately, for cases that need a human to actually go fix something
first.

**Approve on a tracking epic (`#1020`).** When the task's underlying issue
is a tracking epic (open sub-issues remain — see [Task hierarchy](#task-hierarchy-sub-issues-701)
above) and still has open children
(`subIssueTotal - subIssueCompleted > 0`), Approve is **advisory, not
blocked**. The handler at `src/routes/tasks.ts` posts a GitHub comment
naming the open sub-issue count and returns `409
{ code: "tracking-epic-with-open-sub-issues", subIssueStatus }`; the
board's `TrackingEpicApprovalConfirm` component surfaces a two-stage
confirmation, and on "Close anyway" the frontend re-POSTs with
`?force=true` to bypass the warning and execute the close. Advisory was
chosen over blocking because #1016 already auto-parks ingested epics in
`backlog`, so a human clicking Approve on a `backlog`-parked epic is doing
it deliberately — a hard block would strand legitimate deprioritization
cases.

**`blocked` isn't one state (`#737`).** GitHub collapses several distinct
reasons a PR can't merge into this one `mergeable_state` value — a required
CHECK red or still pending, or a required APPROVING REVIEW missing or
dismissed. `attemptMerge`'s `blocked` arm (`task-merge-blocked.ts`, split
out of `task-reconciler.ts` because that file is at its file-size ceiling)
reads the PR's aggregate
`reviewDecision` (`getPullRequestReviewDecision`, `github-write.ts`,
GraphQL-only — REST has no equivalent) to tell them apart and records a
`tasks.mergeError` that actually names the cause:

| `reviewDecision`    | `mergeError`                             |
| ------------------- | ---------------------------------------- |
| `CHANGES_REQUESTED` | "Changes were requested on the PR"       |
| `REVIEW_REQUIRED`   | "Waiting on a required approving review" |
| `APPROVED` / `null` | the checks fallback below                |
| `undefined`         | the checks fallback below                |

The checks fallback names the red, pending and cancelled checks ("Waiting for 2
checks: …"). With none, or with a check list GitHub did not return, it says that
GitHub blocks the merge without giving a reason.

`null` means "asked, and this repo has no review requirement configured at
all" — the checks fallback is correct then. A read that FAILED is a different
answer again: the decision is `undefined` ("couldn't ask"), and the fallback
stands too — but the coverage hold below is skipped, because a
required APPROVAL may still be what holds the PR and a message naming a
stuck status would hide that. The next tick reads the decision again.

The `APPROVED` / `null` row is also where the coverage stall lands
(#2971): a stuck non-Actions status that is what is actually holding the
PR replaces that fallback with one that names the stuck status —
see "The same recovery on a `blocked` PR" below. The `CHANGES_REQUESTED`
and `REVIEW_REQUIRED` rows keep their message: a missing approval or a
requested change is not a CI stall, and saying so is more actionable than
naming a check.

A hold that ends on the fallback is also logged at `warn` (#4270):
task id, PR number, head SHA, `mergeableState` and `mergeable`, the review
decision (`APPROVED`, `no-requirement` or `read-failed`), whether the check
run lookup answered, the red, pending and cancelled check names, and the
credential source (`app` or `pat`, never the token). Each distinct
combination is logged once; that memory is in process, so a restart logs a
still-held PR again. For this log, check runs are read even when the review
decision read failed.

**Re-asserting a dismissed approval.** A task only ever reaches `attemptMerge`
once it's `done` — a human clicked Approve, or auto-approve's own gate
fired — so an `APPROVED` review going missing here can only mean something
_dismissed_ it after the fact. The obvious cause is Mullion's own later
pushes: `"behind"`'s `updatePullRequestBranch` above, or an auto-rebase
worker's commits, both of which a repo with "Dismiss stale pull request
approvals when new commits are pushed" enabled will dismiss automatically.
When `reviewDecision` is specifically `REVIEW_REQUIRED` — no active review
objects, but the required-approval count isn't met, exactly what a
push-dismissed approval produces — the sweep resolves the reviewer
identity's token (`resolveReviewerToken`) and posts a fresh `APPROVE`
before falling back to recording an error. **Deliberately excludes
`CHANGES_REQUESTED`** (Hermes review, PR #827): a `done` task only ever got
there via the clean-gate or a human Approve, so a `CHANGES_REQUESTED`
decision at that point can only be a review posted _after_ — a human on
GitHub, or a later round — and re-asserting `APPROVE` over that would
silently override an explicit rejection instead of re-affirming a decision
that was already made. `CHANGES_REQUESTED` just gets the "Changes were
requested on the PR" message above, same as `REVIEW_REQUIRED` with no
reviewer App available. A successful re-assert normally flips
`reviewDecision` back to `APPROVED` immediately, closing the condition, so
the number of re-asserts is bounded by pushes to the head branch, not by how
long the sweep has been retrying — **except** when the reviewer App's
`APPROVE` doesn't actually satisfy branch protection at all (it isn't an
eligible approver — the CODEOWNERS limitation below), in which case
`reviewDecision` never flips and that argument breaks on its own (Hermes
review, PR #827, round 2). Guarded separately: the sweep memoizes the head
SHA a re-assert was last attempted for (alongside the rest of this task's
merge backoff state) and only tries again once `pr.headSha` actually
changes — bounding it to once per push regardless of whether any given
re-assert counts, rather than relying on `reviewDecision` flipping as the
only thing stopping it. A human's explicit "Merge now"/"Retry merge" click
resets this along with the rest of the backoff, so it isn't stuck waiting
for a push either. No reviewer App configured (or the re-assert attempt
itself failing) just falls through to recording the review-decision-aware
message above, same as before this existed.

**What this needs in branch protection to actually gate anything.** None of
this does anything unless the repo's branch protection has "Require a pull
request before merging" with at least **1** required approving review, and
a [reviewer App configured](github-integration.md#reviewer-app-opt-in-a-second-identity--737).
Turning that on has consequences worth knowing before you do it:

- Every human-authored PR in that repo now needs an approval too — this
  isn't scoped to Task Master's own PRs.
- A task with **no review agent configured** will sit at `blocked` /
  "Waiting on a required approving review" until a human approves it on
  GitHub — Mullion deliberately does not rubber-stamp a review requirement
  it has no verdict to back.
- "Dismiss stale approvals on push" is supported, not worked around: expect
  to see the reviewer App's review reappear after every rebase/branch-update
  push on a task that required one. That's the re-assert behavior above
  working as intended, not a bug.

#### Auto-rebase (`#758`)

`dirty` is different from the rest of that table: a
real conflict with the base branch never resolves on its own. `attemptAutoRebase`
(task-reconciler.ts) has **three call sites**, not one: the merge sweep's
`dirty` row above (a `done` task, already approved, whose worktree
`approveTask` already removed at approve time), and — separately —
[Auto-approve](#auto-approve)'s own gate below, for a still-`reviewing` task
whose PR is already `dirty`/unmergeable before it has ever been approved,
and the review dispatch gate (`holdConflictingReview`, #3339), which attempts it
before a review is spawned for a `dirty` PR and, once `attemptAutoRebase`
declines (cap spent, or it cannot run: no worktree, no seed-capable agent, a
failed spawn) or `autoApprove` is off, auto-returns the task to its worker with
the `conflict` reason (no review round spent). All share the exact same function and the exact same opt-in: with
`projects.autoApprove` on (the same "nobody is watching" opt-in `#755`'s
red-CI-return and `#757`'s PR-comment-ingest use), it spawns a worker into
the task's branch to fix the conflict instead of just backing off:

- Recreates the worktree with `resumeTaskWorktree` (the same primitive Retry
  uses) at a deterministic path, **force-removing whatever's already there
  first** — this is not just cleanup of a stale prior attempt: on the
  `reviewing`-path call site, the task's worktree is very much still
  present (approve hasn't run yet), and possibly still holds an **active
  review session**. Before touching the worktree, `attemptAutoRebase`
  terminates any still-`active` session it knows about at that point — the
  rebase worker's own prior attempt (if `rebaseStartedAt` is stale) AND, for
  the first attempt on a `reviewing` task, the review session
  (`task.reviewSessionId`) itself — clearing `reviewSessionId` in the DB
  too if the worktree can't be recreated afterward. Force-removing a
  worktree with a live process still attached to it would yank the
  directory out from under a running agent, not just leak one.
- A removal that git does not finish is completed by hand, and a folder that is
  still in use makes the attempt wait without counting it: see "A removal that
  stops halfway" above (#4643).
- The seed prompt (`buildRebasePrompt`) asks the worker to rebase onto the
  current base, resolve conflicts, re-run the repo's own verification gate,
  and — unlike every other Task Master spawn — pushes the result inside its
  own turn, but through Mullion (`mullion task push` / the `push_task_branch`
  tool, #2102), never with `git push`: Mullion's own automatic push only ever
  happens once, at the `-> reviewing` transition, and no call site
  revisits it through the ordinary path. The push goes through the workflow-
  change approval gate with the bot's identity, as a force-with-lease, and any
  failure (a stale lease, a held workflow change, refused credentials) comes
  back to the agent in the same turn. A task session's plain `git push` is
  refused (its `remote.origin.pushurl` is overridden in its environment).
  The gate holds a push whose branch changes `.github/workflows/` until an
  operator approves its head. The task panel shows that commit's
  `.github/workflows/` patch first (`GET /api/tasks/:id/workflow-diff`, strict
  reads, no external or textconv diff drivers; `/internal/git-workflow-diff` on
  a remote host, where an agent build without it shows an error and approving
  still works). A later head keeps the approval while the
  branch's workflow change against base is verifiably the approved one
  (`git-workflow-approval.ts`, strict history reads: no replace refs, grafts,
  commit-graph or shallow history). On a remote host the agent runs that
  check behind `/internal/git-workflow-covers` (#3717), and the gate trusts a
  host's workflow listing only when `/internal/git-diff` reports
  `strictHistory: true`; an agent build without it leaves every workflow
  check `unverified` ("update the host agent") — never clear, never approved.
  The gate first fetches `origin` (on a remote host, `/internal/git-diff`
  with `fetch=1`; a failed fetch is logged and the cached ref is used). A
  branch with no workflow edit of its own that is behind a default branch
  which changed `.github/workflows/` since their merge-base would be refused by
  GitHub (it compares a new branch's tip with the default branch), so the gate
  answers `behind-workflows` and `preparePromotion` rebases it mechanically
  (`rebaseBranch`) and re-reads the gate, but only a branch with no PR yet and
  not yet on `origin` (the gate asks the remote for that one branch, `branch=` on
  the agent route; an agent that cannot say proposes nothing). A failed fetch or a
  failed branch lookup proposes nothing either: the gate reads the cached ref as before. A conflicting rebase is the
  `rebase-needed` outcome (nothing pushed, no approval hold; a project with
  `autoApprove` also hands off to `attemptAutoRebase`). A branch behind only by
  other files is never rebased.
- **Merging an approved workflow change when the base changed the same file.**
  A squash merge then writes a new version of the workflow file, which needs
  `workflows: write`, so GitHub reads the PR `blocked` to the ordinary token
  and gives no reason. Once the merge sweep has ruled out every other cause
  (review decision, conversations, red, pending, cancelled or stuck checks) and
  the credential is the App's, `task-merge-workflow.ts` reads the workflow trees
  through the API (the worktree is gone by then). The case is a workflow file the
  PR changes that also differs between the merge base and the base branch's tip.
  A failed read is "unknown": nothing is merged and the fallback message stands.
  `tasks.workflow_approved_sha` covers the merge when the head is that commit, or
  when the PR changes the same workflow files at both with the same content.
  Then an elevated token (`resolveWorkflowWriteToken`, never a PAT) is minted,
  the PR is read once more with it, and it is merged, pinned to the checked head
  SHA, only if that reads `clean` (so no required check or review is bypassed).
  Otherwise `mergeError` names the file and the ways out (or the App's missing
  permission), with the `workflow-merge` needs-human reason.
- **The rebased branch is checked against the current base** (#4352). The
  base can move while the worker runs the verification gate, so before the
  head goes anywhere Mullion fetches the default branch on the worker's host
  and runs `git merge-tree --write-tree --name-only` on the branch tip
  (`git-merge-check.ts`; index and worktree are untouched; a remote host
  answers on `/internal/git-base-ref?merge=1`). The answer is `clean`,
  `conflicts` with the paths, or `unknown`. `unknown` (failed fetch, a git
  without `--write-tree`, an unreachable host, an older agent) never blocks.
  Two places ask (`task-base-conflict.ts`):
  - `POST /api/sessions/:id/task-push` while an attempt is open
    (`rebaseSpawnHeadSha` set, task not `in_progress`): `conflicts` answers 409
    `base-conflict` without pushing, naming the paths.
  - The `in_progress` → `reviewing` handoff of a conflict round (the `conflict`
    auto-return below, not a later reject or retry): `conflicts` keeps the task
    `in_progress` and types a follow-up into the live worker. The turn that
    follow-up answered is not answered again (if it still reads as finished after
    `NUDGE_TURN_GRACE_MS`, the task is handed off). A follow-up that starts no
    turn at all is left to the stall nudge and the budget, as an
    uncommitted-work nudge is. A session that cannot be typed into (dialog,
    gone, API error, rate limit) is handed off.

  At most `MAX_BASE_CONFLICT_REPEATS` (2) per attempt or round, counted in
  `tasks.baseConflictRepeats` before the answer is sent and cleared when a new
  attempt or auto-return round starts; after that the push and handoff go ahead.
  The repeats spend no rebase attempt, review round or worker nudge. The
  [rebase push sweep](#auto-rebase-758) for a worker that already ended its
  turn does not check.

- **A conflict return that made progress gives the attempts back** (#4353,
  `task-conflict-return.ts`). Once its round has ended and the worktree's head is
  the PR's, the base is fetched on the worker's host and the return is judged,
  once: it made progress when the merge base of the pushed head and the default
  branch is a strict descendant of the merge base of the round's start head
  (`tasks.roundStartHeadSha`) and that branch. Then `rebaseAttempts` is set to 0,
  `rebaseOutrunCount` goes up by one and `tasks.conflictReturnProgress` records
  it, so a later conflict counts as a new one (`lastAutoReturnReason` stays
  `conflict`: the round label and the in-progress grace read it). The next
  conflict return clears the record. It happens only while
  `rebaseOutrunCount` is below `MAX_REBASE_OUTRUNS` (5), the cap it shares with
  the rebase refunds; past that the task is parked, and the message says the
  base kept moving ahead of the rebases. A return that pushed nothing, whose
  head has no newer base, or where anything is unreadable changes neither limit;
  one whose commits are not on the PR yet is judged on a later tick. The sweep
  runs before the reviewing-task pass in the reconcile tick, and the conflict
  gate asks again for a round
  handed off in that same tick. A remote host answers on
  `/internal/git-base-ref?since=`; an older agent reads as no progress.
- The task's status never changes as a _direct_ result of this function —
  a `done` task stays `done` throughout its own call site; a `reviewing`
  task stays `reviewing` throughout its own (the rebase worker's eventual
  commits still have to clear the ordinary `in_progress → reviewing` gate
  if the task ever gets re-seeded back through the normal pipeline — in
  practice a rebase worker is told to push directly and keep running, the
  same "stay running" contract every other re-seed uses). This is a sibling
  to the merge sweep's own retry loop, not an `autoReturnTask` round:
  `tasks.rebaseAttempts` is a separate, dedicated counter (default cap: **2**,
  no per-project override yet, shared across all three call sites), and
  `tasks.rebaseStartedAt` tracks whether an attempt is still in its window
  (30 minutes) so consecutive sweep ticks don't spawn a second worker into
  the same worktree — deliberately NOT session-exit detection, since a Task
  Master worker is told to keep the session running after it finishes.
  The fresh reviewer of a `reviewing` task waits out that window too, but the
  wait ends earlier: once the PR is mergeable again and the rebase worker's
  `workFinishedAt` (#1735) is newer than `rebaseStartedAt` with a derived
  `finished` status (or a stuck shell tail), the reviewing sweep clears
  `rebaseStartedAt`. No signal (host unreachable, no `workFinishedAt`) keeps
  the 30-minute fallback.
- If `resumeTaskWorktree` can't recreate the worktree (branch deleted or
  checked out elsewhere), or the attempt cap is spent, the sweep falls back to
  today's plain `dirty` backoff — surfaced in `tasks.mergeError` for a human,
  same as `mergeOnApprove` without `autoApprove`. The review dispatch gate
  instead sends the task back to its worker (the function returns `declined`).
- **A rebase waits for other work in the worktree.** `attemptAutoRebase` does
  not spawn while another worker round could push into the same worktree: the
  task is neither `reviewing` nor `done` (a worker round is in flight), a
  suggestions round is running (`approvalCarriedAt` set on a `reviewing` task
  and its worker's `workFinishedAt` still null), or a review post is pending
  (`tasks.reviewPostPending`, which may still change the verdict). It returns
  before anything is terminated or counted, records the reason in
  `tasks.mergeError`, and tries again on a later tick. The wait is bounded by
  `REBASE_HOLD_MAX_MS` (30 minutes, tracked in memory from the first held
  tick, so a restart only restarts the clock): after that the rebase proceeds
  and logs a `warn` naming the task and the blocker. Proceeding first
  terminates the still-live worker round's session (killing an in-flight
  suggestions or review-fix turn) and only then recreates the worktree; if the
  terminate fails nothing is touched and the failure is recorded in
  `tasks.mergeError`. An unreadable worker
  status fails open. "A suggestions round is in flight" means the worker's
  `workFinishedAt` is null, so a round that finished through the `api_error`
  admission (which sets `errorAt` but never `workFinishedAt`) is held too, up
  to the same `REBASE_HOLD_MAX_MS`; it is bounded, not released early. It does not wait for CI: a conflicting PR runs none.
- **An attempt an outage interrupted is not counted** (#4285,
  `task-rebase-outage.ts`). An outage is `HostUnreachableError` for the
  worker's host or `GitHubRateLimitError`; no other error counts. While an
  attempt's 30-minute window is open, the push sweep and the attempt judge
  record the one they hit in `tasks.rebaseInterruptedBy` (`host-unreachable` or
  `github-rate-limit`), so it survives a restart. A finished or expired attempt
  with that record, whose PR head is still `rebaseSpawnHeadSha`, is given back
  before the attempt cap is applied, the last attempt included. An unreadable PR
  head leaves it to a later tick, and a moved head leaves it to the other rules
  here. Each give-back counts in `rebaseAbortedAttempts` against
  `MAX_RAPID_REBASE_ABORTS` (3), shared with the two cases below; the third
  leaves the task parked, with the outage named in the message. No new attempt
  is spawned while the worker's host is unreachable or GitHub's rate limit is in
  effect: the function returns `waiting` with the reason in `tasks.mergeError`.
  A finished rebase that was never pushed stays on record and is pushed first.
- **A worker that exits within seconds is not an attempt.** An agent CLI that
  dies at once (agy on an exhausted quota, #1363) still reads as a finished
  worker. `src/services/worker-rapid-exit.ts` holds the one predicate for it:
  the session ended under `RAPID_EXIT_MS` (60 s) after the spawn and the PR
  head is still the one read at spawn (the same `getPullRequestByNumber` read
  the review-stall detector uses; an unreadable head fails open, so the attempt
  is counted as before). "Ended" is `sessionEndedAt`: `workFinishedAt`, else
  `lastTurnEndedAt`, else `errorAt`, so a shell-tail death with no turn-end
  hook (#2772) and an `api_error` death are covered (a rebase worker sitting in
  `api_error` is judged rapid like an exited one, #2797); a gap within the 5 s clock
  skew tolerance before the spawn still counts. For the rebase worker,
  such an attempt is refunded from `rebaseAttempts`, counted in
  `rebaseAbortedAttempts`, and the next one waits 10 minutes
  (`rapidExitRetryAfter`). During that backoff neither reviewer starts: the
  reviewing sweep spawns no CLI reviewer (#2773) and `processHermesDispatch`
  starts no Hermes run (#2797), since the retry's pre-removal cleanup would
  terminate a session and stop a run. The third aborted attempt
  (`MAX_RAPID_REBASE_ABORTS`) is not refunded and sets **no** backoff: the task
  needs a human and the normal give-up applies, so holding a reviewer for a
  retry that will not come would only delay it. The same check protects a suggestions round (an
  approved review's nits): a worker that ends that fast with the head
  unchanged does not complete the round. It is re-seeded once after the same
  backoff with the stored prompt (`suggestionsSeedPrompt`); a second rapid
  exit lets the task return to `reviewing` with the approval still carried and
  `needsHumanReason: "no-progress"` set. The backoff stamp is shared by both
  consumers, so it is cleared when a suggestions round is seeded and on every
  `in_progress` → `reviewing` write, and cannot delay a later rebase. Each
  rapid exit logs one `warn` with the task id, session id, agent and elapsed
  seconds.
- **A rebase worker its provider rate-limited is not an attempt either.** It is
  held until the quota's reset, like the worker stage's park (#2940).
  `settleRapidRebaseExit` first reads the session's latest `stop_failure`
  event (`readSessionRateLimitReset`, `src/services/rate-limit-reset.ts`).
  If that event was raised after `rebaseStartedAt` and a reset is still
  ahead, the attempt is refunded from `rebaseAttempts` without waiting for
  the worker to look finished, and its session is stopped. The reset is
  Codex's "try again at …", anchored to the event's own time, or agy's
  "Resets in …". For a MiniMax Token Plan quota on mcode or opencode, which
  states none, it is the end of the plan's exhausted window, asked of MiniMax
  (#3726, `src/services/minimax-plan-reset.ts`); a quota raised before
  `rebaseStartedAt` is never sent there. The next attempt waits for the reset in
  `rapidExitRetryAfter`, with the provider's text in `rateLimitMessage`. The
  card reads "the auto-rebase worker hit its provider's rate limit, retrying
  after <UTC>". The read is durable on purpose. Once `staleErrorSeconds`
  clears the in-memory `api_error`, a Codex worker stuck at its limit reads
  as `working` again (its last phase was `generating`), so nothing else would
  ever judge it. That is how two quota-stopped workers spent a task's whole
  rebase budget. A live `rate_limit` `api_error` that states no reset waits
  `RATE_LIMIT_UNKNOWN_RESET_BACKOFF_MS` (30 min). A worker that already moved
  the PR head is not held (the outrun refund judges it). A stated reset that
  has already passed by the first check (the merge sweep's backoff outlived it)
  is refunded with no wait, and the next tick retries. Every hold counts in
  `rebaseAbortedAttempts`, shared with rapid exits. The hold is not taken, and
  the rebase budget is spent at once, when that count reaches
  `MAX_RAPID_REBASE_ABORTS` or when the reset is beyond
  `rateLimitMaxParkHours`; both reviewer gates honour `rapidExitRetryAfter`, so
  a days-long hold would starve them. The give-up then names the provider's
  rate limit.
- **A finished rebase is pushed even after its window (#4260).**
  `pushFinishedRebases` (`src/services/task-rebase-push.ts`) covers every
  unmerged `reviewing`/`done` task with `tasks.rebaseSpawnHeadSha` set, whatever
  the age of `rebaseStartedAt`. The rebase counts as finished when the worktree
  `HEAD` is the task branch tip, no rebase or merge is stopped mid-way, the tree
  is clean and the tip has left the starting head. Past the window the push also
  needs an open PR still on that starting head, a branch that contains the base
  commit recorded at spawn (`tasks.rebaseSpawnBaseSha`, the PR base branch's
  tip on GitHub; without one, that branch's current tip), and a worker that is
  not running a turn (an exited one counts). An attempt spawned while the PR head cannot be read keeps the earlier record, or takes the branch tip; with neither readable, `attemptAutoRebase` waits and spawns nothing. Every push from the sweep is leased against the compared head, so a
  head someone else moved is never overwritten. A skip or failure is logged once
  per change of reason. While such a rebase is unpushed the record is kept:
  `settleRapidRebaseExit` reads undetermined instead of judging, an aborted or
  rate-limited attempt, a send-back and a post-approve CI fix leave the head in
  place, and `attemptAutoRebase` pushes it before it would spawn another worker.
- **A rebase that landed on the default branch's tip is refunded when main outruns it.**
  On a busy repo each rebase can make the PR mergeable only for the next merge
  to `main` to re-conflict it, and two such attempts would otherwise exhaust
  `MAX_REBASE_ATTEMPTS`. When a rebase worker's branch is pushed
  (`POST /api/sessions/:id/task-push`, and `pushFinishedRebases` when the sweep
  pushes for a worker that did not), Mullion fetches the default branch on the
  worker's host and records whether that pushed head contained the tip
  (`tasks.rebasePushContainedBaseTip`, `src/services/task-rebase-ancestry.ts`).
  A fetch or ancestry check that cannot run records unknown (`null`), never
  true. A push that left conflicts unresolved, or whose base moved before the
  push, records false, and that attempt is counted: it does not fall through
  to the mergeable read. For a finished, non-rapid attempt whose recorded fact
  is true, `settleRapidRebaseExit` refunds the attempt (`rebaseAttempts - 1`,
  `rebaseOutrunCount + 1`) even when the PR now reads conflicting. While the PR
  head cannot be read at all the attempt is not judged yet, so the refund waits
  for a readable one. The refund is capped at `MAX_REBASE_OUTRUNS` (5) per task and
  happens once per attempt: the same write clears `rebaseSpawnHeadSha` and the
  fact. A push the server did not record (fact unknown, including every row
  from before the column) keeps the older check: the PR head must have moved
  off `rebaseSpawnHeadSha` and GitHub must report it `mergeable` and not
  `dirty`. A head that is still `dirty` with an unknown fact leaves the
  attempt counted. An unreadable or still-computing (`mergeable === null`)
  read of an unknown fact is undetermined: the attempt marker is kept and a
  later tick reads again, so a flaky GET never costs that refund. The fact is
  cleared when a new attempt is spawned and wherever `rebaseAttempts` is
  reset. On a `reviewing` task the auto-rebase hold-back (`rebaseStartedAt`)
  is kept too when the read is undetermined, since every later judge is gated
  on it (`settleRapidRebaseExit` returns `"undetermined"` and the caller skips
  `clearRebaseHoldIfWorkerFinished`). It is judged on the merge sweep (a
  `done` task, including a tick whose PR read fails or comes back conflicting)
  and the auto-approve tick (a `reviewing` task).

**A red non-required check that first ran after approve.** A task's PR stays
draft until approve, so a check that skips draft PRs (a visual or screenshot
check) runs for the first time on the un-draft, after the task is `done`, and
no worker has seen it. When the `unstable` arm finds red checks, it first calls
`reopenForPostApproveRedCheck` (`task-post-approve-ci-fix.ts`). On an
auto-approve project it recreates the worktree (approve removed it) and moves
the task `done -> reviewing` (`via: "post-approve-ci"`, the one edge out of
`done`). That move clears `completedAt` and `mergeRequestedAt`, restamps
`reviewingAt` (every path into `reviewing` does), and syncs the linked issue
with the `reopened` event (see the table below). From there the
ordinary red-CI return (`attemptReturnRedCiToWorker`) owns it, exactly as for a
check that ran before approve: one worker round with the approval carried
(`approvalCarriedAt`; the worker can ask for a re-review), the rerun arm for a
flake, and the park for a check no change can fix. Auto-approve then approves
the fixed head, which re-arms the merge. The reopen is skipped, and the hold
recorded as before, in each of these cases:

- the head was already reopened (`postApproveCiFixHeadSha`);
- the task has spent `MAX_POST_APPROVE_CI_FIXES` (2) reopens
  (`postApproveCiFixAttempts`);
- the task has spent its auto-return rounds (`resolveMaxAutoReturnRounds`): the
  red-CI return only posts a cap notice at the cap, so a reopen would strand the
  task in `reviewing` with no worker and no "Merge anyway" (which needs `done`);
- a human chose "Merge anyway" on this head (`mergeOverrideHeadSha`);
- the worker already had a CI round for this head while reviewing
  (`ciReturnHeadSha`), so a human approved past that park;
- an auto-rebase attempt is live;
- the worktree cannot be recreated.

A reopen that loses its CAS removes the worktree it recreated only when the row
did not end up in `reviewing`: a merge or archive leaves the checkout orphaned,
but a concurrent reopen of the same task won with the same path and its worker
is using it.

**Why `unstable` doesn't merge.** `unstable` means a _non-required_ check is
failing or still running — and this repo deliberately does not require
`test-e2e` or `codecov/patch` (see [`ci-cd.md`](ci-cd.md)). Merging on
`unstable` would silently skip whatever that check was verifying, right after
a fresh push while e2e is still queued. A human clicking Squash-and-merge on
GitHub at least sees the red X first; **"Merge anyway"** is the equivalent
override here. A plain "Merge now" only re-arms the sweep (and so reads the same
`unstable` state again); "Merge anyway" is `POST /api/tasks/:id/merge?overrideNonRequiredChecks=true`,
offered only while `mergeError` names the red checks (`isMergeOverridable`, derived
as `mergeOverridable` on the task row). The route reads the PR head from GitHub at
click time (`resolveMergeOverrideHead`; it refuses unless GitHub still reports
`unstable`) and stores it in `mergeOverrideHeadSha`; `classifyMergeReadiness(pr,
task.mergeOverrideHeadSha)` then reads `unstable` as `clean` while the PR's head
still equals it, and `mergePullRequest` is called with that head as its `sha`
guard. The route also refuses (409) unless the recorded hold names exactly the checks red on
that head (`holdNamesChecks`; `isMergeOverridable` reflects the LAST sweep, which can
describe an older head). Names must match whole entries with the same count, so a newly
red `test-node` never passes as the `test-node / lint-and-test` the hold named, while a
check that rewrote its own summary (a coverage re-upload) still matches; a human never
overrides a check they were not shown. A newly recorded hold clears an
armed override too (`recordMergeError`).
The override covers that commit: it also merges past a non-required check still
running on it, as `unstable` includes pending ones. A push voids the override,
every human merge request replaces it, and `CLEARED_MERGE_ERROR` and approval
clear it; `blocked` (a required check) is never overridable. The flip side: a non-required check that never reports at all leaves a
PR `unstable` — and therefore never auto-merging — forever.

**A stuck non-Actions status gets its coverage re-uploaded (`#2904`).**
`codecov/patch` is posted by Codecov's app, not by GitHub Actions: it is a check
run of its own, so no workflow run of this repository stands behind it — the
red-check path (below) cannot re-run anything for it, and it is _pending_, not
red, so that path does not even look at it. When Codecov never resolves it, the
PR stays `unstable` and the task never merges (the flip side above). The merge
sweep's `unstable` arm now notices: a status posted by an app other than GitHub
Actions that has been pending for more than 30 minutes
(`COVERAGE_STATUS_STALL_MS`) on a head whose Actions checks are all green (every
one of them completed and PASSING — `success`, `skipped` or `neutral`) is
treated as stalled, and the Actions job that uploaded the coverage is re-run
(`POST /actions/jobs/:id/rerun`) — Codecov reprocesses the commit and posts the
status it never did, which is what unblocked PRs #2894 and #2897 by hand on
2026-11-10. Two guards keep it honest: the head's own workflow runs must all
have completed first (a status pending because its job is still running is the
normal state of a CI that has not reported yet, not a stall), and the budget is
two re-uploads per head, at least 20 minutes apart
(`tasks.coverageReuploadCount` / `coverageReuploadHeadSha` /
`coverageReuploadAt`; a new head starts the budget over). After the budget is
spent and the status is still pending, the task is flagged
`needsHumanReason: "ci-status-stalled"` — a merge-tied reason, so the card reads
"needs a human" instead of "still reviewing" — and the merge error names the
stuck status and says it is a Codecov-side stall. A job GitHub refuses to
re-run (403/422 "cannot be rerun") is skipped, not an error: the next candidate
job is tried, and one accepted re-run is enough. Only a definite answer
spends an attempt — GitHub accepting the re-run, refusing every candidate, the
head having no coverage job, or the token lacking Actions write (the last two are
what a permanent misconfiguration keeps producing, so they must reach the cap and
escalate). An ask that never landed (a rate limit, a 5xx, a job listing that
could not be read) is not charged, so two blips
cannot exhaust the cap and park the task with a false "provider stall"; it still
stamps `coverageReuploadAt`, so the 20-minute spacing holds. A PR that also has a
red non-required check keeps the red-check message and gets no re-upload — that
one needs a fix, not a re-run.

**The same recovery on a `blocked` PR (`#2971`).** The `unstable` arm above is
where a NON-REQUIRED pending check holds a PR. A repository whose branch
protection REQUIRES the provider's status never reaches that arm: the PR reads
`mergeable_state: "blocked"` instead, and the `blocked` arm handled the review
requirements without reading the PR's check runs at all — so the same stuck
status held such a task indefinitely, with no re-upload, no
`ci-status-stalled` flag and no message naming the stuck status. The `blocked`
arm (`task-merge-blocked.ts`) therefore runs the same mechanism, with the
same budget, spacing, cap and `ci-status-stalled` reason, and the same
merge-error text apart from how it names the check — here "the check", not
"the non-required check": a status that holds a PR at `blocked` is normally a
REQUIRED one, and Mullion cannot read branch protection to tell which it is —
it reads the PR's check runs through the shared `readPrCheckRuns` lookup, so
"no checks" and "couldn't ask" stay different answers and only a list that was
actually read can name a stuck status. The two guards are the same ones: every
Actions check on the head — the latest run of each check name, see below —
must be completed and PASSING (`success`, `skipped`
or `neutral`), and the head's own workflow runs must all have completed — a
status pending because its own Actions job is still running is not a provider
stall. The `blocked` arm's own explanations keep their meaning: a PR blocked on
a required approving review, on unresolved review conversations, or on a red
check keeps the message it already had, and the coverage message replaces the
generic "Required checks are red or still pending" only when a stuck non-Actions
status is what is actually holding the PR. A review decision that could not be
READ is "couldn't ask", not "no approval required", so it does not license the
coverage message either — the next tick reads it again.

**A CANCELLED check is not a provider stall (`#3546`).** "Green" above means
PASSING, not "not red": a `cancelled` check is not red — nothing about it needs
a fix, so the red-check path must not send a worker back for it — but it does
not satisfy GitHub's merge gate either (a required check must be successful,
skipped or neutral), so the head is NOT green and a pending provider status
next to it says nothing about the provider. This repo cancels its own
superseded runs (`cancel-in-progress` in `.github/workflows/ci-cd.yml` and
`visual.yml`), so a cancelled check on a head is an ordinary state, not an
exotic one. Both arms therefore re-run nothing, spend no budget
(`coverageReuploadCount` stays 0) and keep their OWN message — the `unstable`
arm's "A non-required check is failing or still running", or the `blocked` arm's
explanation, either one replaced by "Waiting for N checks: …" when the shared
`waitingChecksMessage` finds pending, red or cancelled checks to name (the text
does not imply `mergeWaiting`) — instead of naming a stuck status
and telling the human to re-upload the coverage by hand, which is the wrong
lever for a cancelled check. The two questions have two predicates:
`isPassingCheckConclusion` (`github.ts`) asks whether a check satisfies the
merge gate, `isRedCheckConclusion` asks whether it is red.

**A hold that only waits is flagged (`tasks.merge_waiting`, `#4565`).**
`recordMergeError` stores it with the message, and every write of `mergeError`
sets or clears it; the frontend reads it as `mergeWaiting` rather than parsing
the message. It is true only when the check list was read, something is still
queued or running, nothing is red or cancelled and nothing else holds the merge,
or while an automatic rebase works on a conflict.

Only the LATEST run of each check name counts towards "green"
(`latestCheckRunsByName`, `github.ts`): a head can carry several runs of one
name — a re-run of the same workflow on the same SHA, a second trigger on it —
and the superseded one stays on the head next to the newer one (a cancelled
attempt next to a passing one). GitHub returns a commit's check runs
most-recent-first and its merge gate reads the NEWEST run of each name, so a
superseded cancelled run must not hold the head forever: the head is green
again as soon as the newer run of that name passed, and a pending provider
status next to it is a stall again.

**Exception — PR-title lint self-heals (`#1035`).** A failing **PR-title
lint** check (e.g. `wagoid/commitlint-github-action` on repos that adopted
it after #761/#1037) is now self-healed rather than left `unstable`. The
shape — a check name like `lint-pr-title` / `commitlint` / `pr-title` / etc.
failing on a task's PR — is recognized by
`task-pr-title-heal.ts`'s `attemptSelfHealPrTitle` at **two** call sites, not
one: the auto-approve gate's own red-required-check return path (ahead of
the ordinary "return to worker" flow, so a title-lint failure doesn't burn
an auto-return round) and the merge sweep's `unstable` handling above.
`resolvePrTitle` re-derives a Conventional Commits title from the task and
`updatePullRequestTitle` PATCHes the PR. No auto-return round is consumed
either way (the worker is forbidden by `buildTaskMasterPreamble` from
editing the PR, so re-seeding it for a title fix would burn rounds for
nothing). A check that isn't in the small curated set, or one where the
title can't be re-derived, falls through to the original `unstable`/
red-required-check path respectively.

**Commit title caveat, and the opt-in fix (`#761`).** This repo's squash-merge
uses the PR title as the `main` commit message, and an unprefixed title (no
`feat:`/`fix:`/...) silently drops out of release-please's changelog. By
default a task's PR title is still the raw task title, with no Conventional
Commits enforcement — matters more with `mergeOnApprove`/`autoApprove` on,
since nobody is reading the title before it becomes a permanent commit
message.

With `projects.conventionalCommitTitles` on, the worker is asked (via
`buildTaskMasterPreamble`) to write a `type(scope)?: description` title to a
`sessionsDir`-relative file (`taskCommitTitlePath`, task-prompt.ts — same
outside-the-worktree convention `taskReviewFindingsPath` already uses, and
for the same reason: a file written inside the worktree would dirty the tree
and block approval). `task-reconciler.ts` reads and validates it
(`parseCommitTitle`) at the exact "-> reviewing" transition, right before
`openDraftPRForTask`'s first PR-create call, and stores it on `tasks.prTitle`
— **not round-suffixed**, unlike the review-findings file: a worker
re-seeded for a later round only needs to rewrite it if the type should
change, and a round that doesn't touches nothing (`?? task.prTitle` on the
write). `task-promote.ts`'s `createOrRecoverPR` then uses `resolvePrTitle`
(task-prompt.ts), not a bare `task.prTitle ?? task.title` — see below for why
that distinction matters.

**Detection and auto-enable (`project-release-please.ts`).** The branchdam-
mobile incident: a target repo's issue titles used task-label prefixes
(`[T2-7b] ...`) rather than Conventional Commits ones, `conventionalCommitTitles`
was off (the default), and every squash-merged commit onto `main` was
unparseable to release-please — 16 of 21 commits since the last release,
completely silently, since `release-please-action` exits 0 on "no release
needed." Mullion now detects release-please itself — `release-please-config.json`
or `.release-please-manifest.json` committed at the repo root, via the
GitHub contents API (`detectReleasePleaseConfig`, github.ts) — and turns the
flag on automatically:

- **At project create** (`routes/projects.ts`'s POST handler) and, for
  projects that already existed before this shipped, **once per project in
  the reconciler tick** (`processConventionalTitlesAutoEnable`,
  task-reconciler.ts), gated on `projects.conventionalCommitTitlesResolvedAt
IS NULL` so each project costs at most one real detection attempt, ever.
- **One-shot, and permanent once a human decides.**
  `conventionalCommitTitlesResolvedAt` is stamped by the sweep on ANY
  definite outcome (detected or not) — and, independently, by a human PATCH
  of `conventionalCommitTitles` itself (`routes/projects.ts`), even if that
  PATCH happens before the sweep ever ran for that project. Without the
  PATCH-side stamp, an explicit "off" set before the sweep's first pass would
  look identical to "never decided," and the next tick would silently flip
  it back on.
- **Writes over a stored `false`, not just `null`** — the whole point, since
  a project that predates this feature is an explicit `0`, not `null`.
- **Standing warning, not just a one-time default.** `GET
/api/projects/:id/release` computes `conventionalTitlesWarning` — true when
  the repo has release-please config present and the flag is off — and the
  GitHub panel renders it as a sibling of the Release section (which itself
  returns nothing for `detection.kind === "not-configured"`, precisely this
  incident's own shape; see `RELEASE_WORKFLOW_FILENAMES`'s own doc comment,
  github-release.ts, for why a real release-please repo routinely fails that
  narrower, filename-based detection). Short-circuits to no probe at all
  once the flag is already on.

**`resolvePrTitle` — why auto-enabling a stored `false` is safe.**
Overriding a project's existing setting could regress a repo whose issue
titles were already hand-written and conventional (this repo's own `fix:`/
`chore:`/`fix(tasks):` titles, for instance) by letting a worker's own guess
replace them. `resolvePrTitle` (task-prompt.ts) prevents that: an issue title
that already parses as Conventional Commits wins over `tasks.prTitle`, in
every one of its four read sites (`task-promote.ts`'s create, its 422-adopt
re-sync, `openDraftPRForTask`'s re-sync, and `promoteTaskToPR`'s approve-time
re-sync). This makes auto-enable a strict no-op for a repo that was already
fine.

**The second silent layer this doesn't close on its own.** Even with the
flag on, a worker that skips writing the title file, or writes something
`parseCommitTitle` rejects, still falls back — previously visible only via
one `app.log.warn` in `task-reconciler.ts`. `withPrTitleFallback`
(`routes/tasks.ts`) computes the actual "did this fall back to a
non-conventional title" signal (not the same as raw `prTitle === null` — an
already-conventional issue title also leaves `prTitle` null but needs no
worker title at all) and TaskDetail.tsx renders it in the task detail.

### Autorelease after tasks land (`#744`)

The manual half of `#744` (see `docs/github-integration.md`'s Release
section) gives a human a Run/Merge pair for a repo's own release-please PR.
**`autoTagRelease`** (Project Settings; a column on `projects`, same
per-project-only, default-off posture as `mergeOnApprove`/`autoApprove`
above) closes the last step: once a task's own PR merges (the `clean` branch
of the merge-on-approve sweep's table above — nothing else, notably not
`already-done`, which also covers a PR **closed without merging**), it arms
`tasks.releaseRequestedAt`. **`autoTagRelease` does nothing on its own** — it
only ever fires downstream of a task PR actually merging, so it requires
`mergeOnApprove` too; with `mergeOnApprove` off, no task PR ever merges
through Mullion and this setting is a no-op.

A second reconciler sweep, `processReleaseRequests` (task-reconciler-release.ts, runs
every tick right after `processMergeRequests`), groups every task with
`releaseRequestedAt` set **by project** and, once no task on that project has
landed for **10 minutes** (`RELEASE_QUIET_MS` — a quiet window, not a "wait
for release-please" timer specifically; it just needs to comfortably outlast
both release-please's own run and GitHub's async `mergeable_state`
recompute), merges the repo's open release-please PR — using the exact same
decision logic (`resolveReleaseMerge`, `services/release-merge.ts`) as the
manual Merge button, so "behind"/"dirty" refuse and back off rather than
update-branch/auto-rebase, for the same reasons that route's own doc comment
gives. A burst of several task merges on the same project inside one quiet
window coalesces into **one** release, not one per task — every armed task
in the group clears together on success.

The sweep only ever merges, never dispatches: the task PR's own merge is
already the `on: push` that regenerates the release PR, so nothing here
needs an `actions: write` token. A repo whose release workflow is
`workflow_dispatch`-only (no `on: push` trigger at all) never gets a release
PR out of a task landing — autorelease waits indefinitely in that
configuration; a human still needs the manual Run button there.

Failures are recorded per-task on `tasks.releaseError` (rendered in the task
detail, same posture as `mergeError`) and retried indefinitely — same
never-give-up reasoning as the merge sweep's own table — with one exception:
if the repo turns out to have no release-please workflow at all, the sweep
gives up and clears the intent (retrying forever against a misconfigured
toggle is pointless noise), but leaves the explanatory message in place so
the failure stays visible instead of just going quiet.

Absent (feature off) or malformed (didn't match the pattern, or exceeded the
length bound) both fall back identically to the raw task title, one
`app.log.warn` — this never blocks promotion. Both the SEED path (telling a
worker where to write the file — `task-claim.ts`'s claim/retry spawns,
`task-reconciler.ts`'s rebase/CI-return/PR-comment-return/review-round
re-seeds, and `routes/tasks.ts`'s reject re-seed) and the READ path
(`task-reconciler.ts`'s `-> reviewing` ingest) are routed through
`SessionBackend` (`resolveSessionsDirWithFallback`/`readTaskCommitTitle`,
`#778`), so a remote-hosted task's worker writes to — and the primary reads
from — the OWNING host's own `sessionsDir`, not the primary's. A failure to
resolve the remote sessionsDir (host unreachable, version skew) falls back
to the primary's local path with a warn rather than blocking the spawn; a
failure to read the title file falls back to the raw task title, same as a
malformed one. The merge sweep passes the commit title explicitly so the
result is deterministic regardless of the repo's own squash-title setting,
but neither this nor the sweep gates the merge on a prefix check — that's
this repo's own policy, not
a Mullion-wide one.

**The title is re-synced to GitHub on every push, not just at creation
(`#782`).** `tasks.prTitle` updates correctly on every round (the
round-persistence design above), and all three places that can land an
already-existing PR number now sync it to the live PR: `promoteTaskToPR`'s
already-open branch (approve) already fetches the PR via
`getPullRequestByNumber`, so it compares against `pr.title` and PATCHes
only when they differ — zero extra API calls in the common (unchanged)
case. `openDraftPRForTask`'s already-open branch (every `-> reviewing`
after the first) makes no other GitHub call, so it takes a bare, idempotent
PATCH instead of fetching just to compare. `createOrRecoverPR`'s 422-adopt
branch (a `createPullRequest` collision — a human's out-of-band PR for the
same branch, or a duplicate-create race) picks up whatever title the
adopted PR already has, so it gets the same compare-then-PATCH as the
approve branch. A worker that legitimately changes the Conventional
Commits type between rounds (round 1 seeds a `docs:` fix, review feedback
turns it into `feat:` work) now reaches the live GitHub title — and
therefore the eventual squash-merge commit message (`attemptMerge` reads
`pr.title` from GitHub) — instead of staying frozen at whichever round
first opened the PR. A title-sync failure never
blocks promotion, same "never gate promotion on the title" posture `#761`
established for the read side.

### Auto-approve

With `autoApprove` on, a `reviewing` task approves itself — no human click —
once **all** of the following hold:

1. Task Master is enabled.
2. The task's current review round has actually been ingested
   (`reviewFindingsIngestedSessionId === reviewSessionId` — the _latest_
   round's verdict, not a stale one from an earlier round).
   A suggestions round that carried its approval (see above) keeps both
   pointers, so it passes this gate on the verdict it already earned —
   unless the suggestions turn ended in a rate limit without moving the
   worktree head (`#3807`), in which case it never returns to `reviewing`
   and this gate does not run on an unapplied approval.
3. That round's verdict (`tasks.lastReviewVerdict`, written alongside
   ingestion by `processReviewingTasks`) is approving (`isApprovingVerdict`),
   **and its review has landed on GitHub** (`tasks.reviewPostPending` is
   null, `#2749`): `processAutoApprovals` skips an approving verdict whose
   post is still pending, so it never runs into an older `CHANGES_REQUESTED`.
   **And the review finished (`#3348`).** A Hermes run that hit its turn cap
   is ingested like a completed one (`#3340`), so the verdict can read
   approving while areas were `not-checked` (`deriveVerdict` ignores
   `focus`). `tasks.lastReviewUnfinished` is written on that same ingest,
   and only for a Hermes run that did not complete. The sweep holds the
   merge when it is `true`. A session review that exits after writing
   findings is a supported completion and is not this flag — auto-return
   already refuses to act on `exited` on its own, and marking it unfinished
   would stop auto-approve for every agent that ends its process at the end
   of the turn. The check is the last one before `approveTask`, after the
   dirty/rebase branch, so a conflicted PR is still auto-rebased and only
   the merge is held.
4. CI on the PR head reads an explicit `success` — via the same
   PR-plus-Actions-runs lookup the review-agent spawn already uses to wait
   for CI (`fetchCurrentCiStatus`, factored out of `resolveReviewCi`).
   **Unlike** that caller, there is no deadline after which auto-approve
   gives up and proceeds anyway: `in_progress`, no CI found at all, and a
   thrown lookup all simply mean "not yet," forever. A repo with no CI
   configured therefore never auto-approves — the right default for a gate
   whose whole job is to be a gate, not a formality that eventually
   rubber-stamps itself. The aggregate comes from the head's _workflow runs_,
   but GitHub's own merge gate reads _check runs_, and the two can disagree in
   BOTH directions, so `ciAllowsAutoApproval` (`task-ci-approval-gate.ts`)
   verifies the check runs on _both_ paths:
   - a `success` aggregate is not enough on its own (`#3591`).
     `computeCiStatus` EXCLUDES a cancelled run from its aggregate, so a
     cancelled required check (CI/CD cancelled, the other workflows green)
     leaves the aggregate green while GitHub's merge gate still refuses the
     head — approving it approves a merge GitHub rejects. The latest run of
     EVERY check name must therefore satisfy the merge gate (`success`,
     `skipped` or `neutral`);
   - a `failure` is only overridden when every failed workflow is one of
     the known lost-run workflows (`LOST_RUN_WORKFLOWS`: CodeQL, Dependency
     Review) AND a check run on the head backs the green: GitHub answered,
     there are check runs, and the latest run of each check name satisfies the
     merge gate (`success`, `skipped` or `neutral`).

   A superseded cancelled run does not block a newer passing run of the same
   name. Anything else — any other failed workflow, a red, running or cancelled
   latest check run, an unreadable list, no token, no check runs — still holds
   approval. A failed workflow outside the known lost-run list can fail before
   GitHub creates a check run. Once the check-run lookup answers, the red-CI
   return handles that failure before auto-approve, sending the worker back or
   parking the task for a human (`#3805`). `computeCiStatus` gives a `null`
   aggregate when there are no workflow runs or every run was cancelled or skipped
   (`#3609`). That is never an approval, even when every latest check is
   green. When the lookup answered (`runsAnswered !== false`) and a latest
   check is cancelled, the refusal is `check-run-cancelled` (with
   `cancelledChecks`) instead of `no-workflow-runs`, so the recovery below
   runs; no checks, an unreadable list, or a red or green list stay
   `no-workflow-runs`. A lookup that did not answer stays
   `workflow-runs-lookup-failed` and does not read check runs. Without this, a task could sit approved and green forever with nothing
   in the log (a run GitHub lost), or be approved on a head GitHub refuses to
   merge (a cancelled required check), or sit in `reviewing` forever when the
   only workflow on the head was cancelled. The gate also logs why it is waiting,
   with the actual reason (once per task per hour), instead of returning
   silently: `check-run-cancelled` (a cancelled required check — it needs a
   CI/CD re-run, not a fix), `check-run-red`, `check-run-still-running`,
   `no-check-runs`, `check-runs-unreadable` and `no-token-to-read-check-runs`.

   **A cancelled job can fail its workflow run (`#4290`).** When GitHub finds no
   runner for a job it cancels the job (its check run reads `cancelled`) and
   ends the workflow run as `failure`. So a failed workflow run with no red
   check run, whose latest check runs include a cancelled one, never returns the
   worker: `attemptReturnRedCiToWorker` (`splitCancelledWorkflows`) hands the
   head's cancelled checks straight to `holdCancelledCi`, whatever the review
   verdict. If another failed workflow run has neither a red nor a cancelled
   check run, the worker is returned for that one, and the same-head re-run
   covers both. A red check beside a cancelled one returns the worker as usual.

   **A cancelled check has a recovery path (`#3604`).** Nothing else in the
   loop would ever clear `check-run-cancelled`: a cancelled check is not red
   (`isRedCheckConclusion` excludes it), so the red-CI return never sends the
   worker back for it and `holdRedCiWithoutProgress` never re-runs it, and the
   task sat in `reviewing` with a clean verdict and only the throttled log line.
   So the reconciler calls the gate as `ciAllowsAutoApprovalOrRecover`, which
   hands a `check-run-cancelled` refusal — a green or lost-run aggregate, or a
   null one whose latest check was cancelled (`#3609`) — to `holdCancelledCi`
   (`task-ci-return-hold.ts`):
   - it re-runs the Actions run that OWNS each cancelled latest check (read
     from the check's `details_url`, `rerunFailedJobs` with the `dispatch`
     token — the same call the red-CI hold makes), at most
     `MAX_CI_RERUNS_PER_HEAD` times per head, spaced `CI_RERUN_SETTLE_MS`
     apart. The budget lives in its own columns, `ciCancelledRerunHeadSha` /
     `ciCancelledRerunCount` (a different head reads as 0): `ciRerunCount` is
     only reset when a worker is returned, which never happens here, and
     stamping `ciReturnHeadSha` would stop a later red check on the same head
     from returning the worker;
   - when GitHub refuses the rerun, the budget is spent, or no cancelled check
     is an Actions run of this repository, it parks the task through
     `parkRedCiForHuman`: `needsHumanReason: "ci-cancelled"` plus
     `autoReturnCapAnnouncedAt`, the check names in `ciHoldNote`,
     `lastReviewedHeadSha` set to the head, and one PR comment naming the
     cancelled checks (and, from `mergeable_state`, whether one is required);
   - a rerun request that itself fails (rate limit, network) holds the tick
     without parking.

   A human push moves the head and `reannounceCappedTasksAfterHumanPush`
   re-arms the task, exactly as for `ci-still-red`. A human who re-runs the
   check by hand instead needs no push: the sweep still evaluates the parked
   task, and once the latest check passes the gate approves it, lifting the
   park first (`clearStaleNeedsHumanReasons` or `releaseCancelledCiPark`), since
   approving does not clear a review-loop reason.

5. **The PR's `mergeable` field reads exactly `true` (`#1334`)** —
   `mergeable === null` ("unknown," GitHub still computing after a push) is
   neither confirmed-clean nor confirmed-dirty, and this gate mirrors the
   strictness of the dirty-clearing check next to it rather than falling
   through on merely `!== false`, so an unconfirmed state can't get
   auto-approved. `attemptAutoApprove` (`task-reconciler.ts`) evaluates these
   in a specific order, not the 1–5 numbering above: CI is fetched first
   (feeding the CI-return and PR-comment-return auto-return checks below),
   then steps 2 and 3 (round ingestion, approving verdict), then the
   dirty/mergeable check right below, then step 5 (`mergeable === true`),
   then step 4 (`ciAllowsAutoApproval`: `status === "success"` with
   every latest check passing, or the lost-run exception above), and only
   then the unfinished-review hold (`#3348`, `lastReviewUnfinished`) as the
   last check before `approveTask`. That hold does not sit above the
   dirty/rebase branch: a conflicted PR whose approving review was a
   turn-capped Hermes run is still auto-rebased, and only the merge is held.
   If the PR is `dirty` or `mergeable === false` once
   steps 2/3 pass, `project.autoApprove` + an unspent `rebaseAttempts`
   budget triggers [Auto-rebase](#auto-rebase-758) right there — on the
   still-`reviewing` task, before it has ever been approved — instead of
   recording a merge error and waiting; only once the rebase paths are
   exhausted (attempts spent, or the worktree can't be recreated) does this
   record `mergeError` and hold.

Anything else — no review agent configured on the project (so no verdict is
ever ingested), `changes-requested`, `inconclusive`, an unfinished Hermes
review (`lastReviewUnfinished`), CI red or still
running, or an unresolved `mergeable` state — leaves the task in `reviewing`
for a human... with one exception below (`#755`). Auto-approving records
the transition with `via: "auto-approve"`, distinct from a human's `via:
"approve"` in the task timeline and on `/ws/tasks`.

**A review changed mid-visit (#4443).** A re-review leaves the status
`reviewing`, so auto-approve also requires `lastReviewVerdict`,
`lastReviewVerdictAt`, `reviewSessionId`, `reviewRunId` and `reviewingAt` to
still equal the evaluated row's: once directly before the promotion and again
in the final write. A lost comparison is `cas-lost`, and the task is not
completed. One made during the promotion itself leaves the PR marked ready. A
person's Approve checks only the status.

**Retry backoff.** `processAutoApprovals` retries a failed or held attempt
with a process-local exponential backoff (1 min doubling to a 30 min cap). The
backoff is per review round: it resets whenever a new verdict is ingested and
whenever the task returns to the worker (`autoReturnTask`), so a fresh verdict
gets an immediate attempt. Only repeated failures within one round (unreadable
check runs, failed push, dirty tree, and so on) keep backing off. A **pure
wait** (workflow or check runs still running, `mergeable` not yet computed, or
a review that is in flight or configured but not yet ingested) is retried after
a fixed 90 s and does not count as an attempt (#4279).

This gate is Mullion's own, enforced before a merge is ever requested — a
GitHub required-review is a separate, independent gate. **#737 — now
shipped**: when a reviewer App is configured, the same approving verdict
that drives auto-approve here is what `postReviewFindingsComment`
(`task-github-sync.ts`) maps onto an actual `event: "APPROVE"` on GitHub,
so both gates can be satisfied by the same review round rather than needing
a human to separately approve on GitHub too. See "Post as an actual GitHub
PR review" in [Review agent mechanics](#review-agent-mechanics) and
`blocked`'s review-decision breakdown above for the mechanism.

**A red CI check returns the task to the worker (`#755`).** The CI lookup
(step 4 above) is fetched _before_ steps 2/3, not after: a project with no
review agent configured never writes a verdict at all (step 2 never
passes), and an `inconclusive` verdict never satisfies step 3 either — so a
red check on either of those would otherwise stall in `reviewing` forever.

**Optional checks count too.** A red check is work to fix whether or not
branch protection requires it: the merge sweep holds on an `unstable` PR
(see "Why `unstable` doesn't merge" above), so an unfixed optional check
(`codecov/patch`, this repo's `test-e2e`) strands the task exactly like a
required one. Branch protection is therefore **not read** by this gate, and an
unreadable required-checks list can no longer stall it. (`#2327`'s "CI gating
unavailable" flag is no longer set; a value left by an earlier version is
cleared on the next tick.) The trigger is a red Actions run (the coarse
`fetchRunsForHead` status) **or** GitHub's `unstable` merge state — the cheap
signal for a red check from another app, which never turns the Actions status
red — **or** a finished green aggregate (`success`, or an answered `null`: no
workflow runs) beside a red check (`#4001`, below). In each case the task's
check runs are then read
(`fetchCheckRunsForHead`, `github.ts`, `GET /commits/{sha}/check-runs`) and
the worker is returned if one has a red conclusion
(`isRedCheckConclusion`: anything other than `success`, `skipped`,
`cancelled` or `neutral`, so `timed_out`, `action_required`, `stale` and
`startup_failure` count too). If GitHub answers with no red check run and the
Actions aggregate is `failure`, a failed workflow outside the known lost-run
list also triggers a return (`#3805`), unless a cancelled job explains it
(`#4290`, see "A cancelled job can fail its workflow run" above). The worker's
prompt names the failed workflow runs and gives the worker the same
`ci-unfixable` declaration path. When the worker returns on the same head and CI
still has no red check run, Mullion re-runs the failed workflow runs themselves,
and parks the task as `ci-still-red` once that is refused or spent, or as
`ci-unfixable` if the worker declared the failure unfixable. The round cap applies to workflow
failures too. An unreadable check-run list leaves CI unknown until GitHub
answers.

"Red" is not the same question as "does this check satisfy GitHub's merge
gate" — a `cancelled` check is not red but does
not satisfy the gate either, which is what `isPassingCheckConclusion`
(`success`, `skipped`, `neutral`) answers; see "A CANCELLED check is not a
provider stall" above. An `unstable` PR
with only _pending_ checks is left alone, and the `unstable` trigger also waits
for the head's Actions runs to finish (`unstable` means "failing or still
running", and a push mid-run would cancel and restart them). The gate is
name-agnostic, so a red check no commit can fix (a CLA gate, say) spends rounds
until the cap and then parks the task with a comment naming it; "Merge anyway"
is the override when only non-required checks are red. A red check whose shape matches the PR-title-lint pattern above is
self-healed instead of returned to the worker — see "Exception — PR-title
lint self-heals" above. The failing checks, with each check's own one-line
summary (e.g. codecov's "66.66% of diff hit (target 75.00%)"), are listed in
the worker's prompt (`buildRepairPrompt`'s CI point) and in the sidebar's hand-off
prompt (`buildHandoffPrompt`), which also reads the non-Actions checks from
the PR detail's `otherChecks`, and lists a merge conflict with the base branch
(`hasMergeConflict`, the same `mergeable === "CONFLICTING"` predicate the PR phase
badge uses, so the prompt and the action bar cannot disagree) as its own
section: GitHub runs no workflows on a conflicting PR, so an empty checks list
there is a symptom of the conflict, not a green CI. A task that is already `done` and waiting on a
merge cannot be returned; its `mergeError` names the red checks instead.

**`mergeableState === "blocked"` is still not a trigger**, for the reason the
original #755 design doc ruled it out: this repo (like most with
`required_conversation_resolution` on) can read `"blocked"` with perfectly green
CI whenever Mullion's own review agent has left an unresolved inline PR comment
thread. But a red **required** check from another app also reads `blocked` (and
`draft` on a draft PR), never `unstable`, so such a task sat approved in
`reviewing` with nothing acting on it (`#4001`). The check runs are the trigger
instead, whatever the merge state: with a green aggregate, a red **latest** run
of any check name (`latestCheckRunsByName`) opens the path. An `in_progress`
aggregate, an unanswered runs lookup and an unanswered check-run lookup still
stand it down.

**Code-scanning checks go to a human, not the worker (`#4001`).** A check run
posted by `github-advanced-security` (GitHub's `CodeQL` check and one per other
SARIF tool; `github-code-scanning` is accepted too — the `Analyze` jobs of a
CodeQL workflow are ordinary `github-actions` checks) is left out of every CI
return: a worker cannot dismiss alerts, and alerts already open on the base
branch cannot be fixed from the PR. When such checks are all that is red,
`holdCodeScanningAlerts` parks the task at once (no round spent, no seedable
worker needed): `needsHumanReason: "code-scanning-alerts"`, `ciHoldNote` as
`<check names> — <output titles>` (flattened, redacted, capped), and one PR
comment linking `/security/code-scanning?query=pr%3A<n>+is%3Aopen`. With another
red check or failed workflow beside it, the worker is returned for that one
only, and the alerts park once they are all that is left (a `ci-still-red` park
on such a head names both). A code-scanning check never reopens a `done` task
for a post-approve CI fix either. Unlike the same-head hold, this park takes only the tick
that sets it: later ticks fall through, so a conflicted head is still
auto-rebased and a new PR comment still reaches the worker. It replaces an
approved task's round-cap stamp (the board hides that text behind the
approval), and a cancelled check beside the alerts is still re-run
(`holdCancelledCi`), so the park can lift. Any other red
non-Actions check takes the ordinary path: one return for the head, then
`ci-still-red`, since there is no Actions run to re-run.

Shares `tasks.autoReturnRounds`/`maxAutoReturnRounds` — the same counter and
cap every other auto-return trigger uses (`reason: "ci"`). Once the cap is
spent, one PR comment names it and the red checks (the same `postReviewFindingsComment`
mechanism the review-feedback loop's own cap-reached note uses) and the
task stays in `reviewing` — deduped per round (`ciCapCommentedRounds`,
`task-reconciler.ts`) so a task stuck red-and-capped gets exactly one
comment, not a fresh one on every sweep tick indefinitely; unlike the
review-feedback loop's own cap comment, which is naturally single-shot
(tied to a findings-ingestion CAS write), this path runs unconditionally
every tick a candidate row still matches, with no equivalent state
transition to hang a "have I already said this" check on. The worker is
re-seeded with a rendering of the same `ReviewCiInfo` the review agent
itself would see (`renderCiSummary`/`buildRepairPrompt`,
`task-repair-prompt.ts`) — Mullion does not fetch or summarize Actions logs
itself; the worker has a shell and the real worktree, and can run
`gh run view --log-failed` far more precisely.

**A remote-hosted task can now auto-approve (`#760`).** Review-findings
ingestion (step 2 above) used to be local-only — this process could only
read the findings file off its own filesystem, so a remote-hosted review
agent's file (written on the REMOTE host) was invisible, and
`lastReviewVerdict` never got written for one regardless of what its
review agent actually found. `SessionBackend` gained a narrow,
identifier-only pair —
`readTaskReviewFindings(taskId, round)`/`deleteTaskReviewFindings(taskId,
round)` — that reads/deletes from whichever host actually ran the review,
mirroring the git-worktree proxy methods already on that interface
(`resumeTaskWorktree`, `listTaskWorktreeDirs`, ...). The remote agent-side
route (`/internal/task-review-findings`) derives the path entirely from
its own `hookSocketPath` plus the two numeric identifiers — no
caller-supplied path fragment at all, the same "target never a
caller-supplied path" safety `/internal/agent-rules` already relies on for
its own global-scope targets.

**The seed-side gap this left is now closed too (`#778`).** A remote-hosted
review agent's _seed prompt_ (`buildReviewPrompt`, telling it where to
write) used to be computed from THIS process's own local `sessionsDir`
unconditionally — a real (not merely theoretical) risk for a remote host
whose `sessionsDir` differs from the primary's: the read side would see a
genuinely-absent file (`null`, not an error) and, once
`REVIEW_FINDINGS_GRACE_MS` elapses, that reads identically to "the agent
never wrote anything," ingesting the task as **inconclusive** with a posted
PR comment — a confident wrong answer, worse than the honest stall this
gap produced before `#760`. Fixed via `SessionBackend.resolveSessionsDir()`
— `LocalBackend` returns `path.dirname(app.pty.hookSocketPath)` as before;
`RemoteBackend` asks the peer's own `/internal/config` route (already
existed, issue #247/roadmap 7.4) for its `sessionsDir`. Deliberately
uncached (a spawn happens once per round, not once per sweep tick, and
caching risks staleness across a remote host redeploy the primary never
restarts for); a resolution failure falls back to the primary's local path
with a warn rather than blocking the spawn. The same primitive fixes the
identical gap in the Conventional Commits title's seed path (`#761`'s
`commitTitlePath`, at every worker/re-seed spawn site) and adds a matching
`readTaskCommitTitle`/`/internal/task-commit-title` pair for its READ side
— see the Commit title section above.

**A red-CI fix keeps the approval.** When the task's verdict is approving and
current (`hasCurrentApproval`: an approving verdict ingested for the current
review session), the red-CI return passes `carryApproval`, so the worker's
return sets `approvalCarriedAt` and skips the re-review — as when a human fixes
CI by hand on the PR, a head that moves for a CI fix does not re-open an
approval. The round is still spent (the cap bounds a CI loop), and the CI prompt
names the same re-review request file a suggestions round offers, for a fix
that grew into a real change. Auto-rebase is unchanged on purpose: it only
ever runs for a genuine merge conflict, which rewrites code the reviewer saw,
so it re-reviews; a clean "update branch" merge does not touch the review
fields at all.

**A red check on a head the worker was already returned for is not returned
again.** `attemptReturnRedCiToWorker` stamps `ciReturnHeadSha` with the PR head
each CI return was for. If the next sweep finds a red check on that same head,
the worker came back without pushing — typically because nothing in the code is
wrong (a lost runner, an abandoned shard, a run GitHub never created jobs for;
tasks 1031536, 1031838 and 1031834 looped on exactly that, one reseed per
~90 s, which an unlimited round cap does not stop). `holdRedCiWithoutProgress`
first reads the worker's own declaration, then re-runs the failed Actions jobs
itself — in the run that OWNS each red check, read
from the check's `details_url`, not the latest run of the same workflow name, which can be a
newer green one; with no red check run, the failed workflow runs (`rerunFailedJobs`, at most
`MAX_CI_RERUNS_PER_HEAD` per head, spaced `CI_RERUN_SETTLE_MS` apart, counted in
`ciRerunCount`). When GitHub refuses the rerun (it does for CodeQL and
dependency-review runs and for runs without jobs), the budget is spent, or the
red check is not an Actions run at all, it parks the task through
`parkRedCiForHuman`: `needsHumanReason: "ci-still-red"` plus
`autoReturnCapAnnouncedAt`, the check names in `ciHoldNote`, and one PR comment
naming the checks (with how many re-runs were accepted, `ciRerunCount`, which
the card's text names too; and, from GitHub's `mergeable_state`, whether any is required:
`unstable` means none is, `blocked` means one is). Parking also reads
the failed job's last 200 log lines (`ci-failure-diagnosis.ts`, classified by
`ci-failure-classifier.ts`; at most three checks per park) and stores
`ciFailureKind` (`timeout` | `infrastructure`) and `ciFailureCause` on the task;
a real failure leaves both null. A kind set offers the human **Re-run failed
jobs** (`POST /api/tasks/:id/rerun-failed-jobs`, `task-ci-manual-rerun.ts`): the
head is claimed in `ciManualRerunHeadSha` by a CAS before the GitHub call, so
each head is re-run at most once, and the claim is given back only when GitHub
could not be asked. It never runs automatically and leaves the park in place. A
human push moves the head,
and `reannounceCappedTasksAfterHumanPush` re-arms the task. A re-run that passes
lifts the park instead: `releaseGreenRedCiPark` (called in `attemptAutoApprove`,
ahead of the verdict gates) and `clearStaleNeedsHumanReasons`
(`task-stale-needs-human.ts`, covering `ci-unfixable`, `ci-still-red`,
`ci-cancelled` and `code-scanning-alerts` across projects) clear a park once
the Actions aggregate is `success` (or an answered `null`) and the latest run
of every check name on the parked head (`lastReviewedHeadSha`) has finished
passing (`isPassingCheckConclusion`; pending or cancelled is not an answer
yet). It resets `ciRerunCount`, since the green
head disproves the "re-runs did not clear it" premise, and the inconclusive-review
re-arm and auto-approve see the task again. Legacy commit statuses are invisible
here, as they are to the whole red-CI path; a red one then holds the merge on
GitHub's `unstable`/`blocked` with "Merge anyway" available. A rerun request that
itself fails (rate limit, network) holds the tick without parking. A new head
that is still red is a real round and returns the worker as before.

**A worker can declare a red check unfixable from this PR.** Some failures no
commit can fix: an upstream advisory with no patched release, an outside service
that is down, a check that is red on the base branch too. The CI-return prompt
(`buildRepairPrompt`'s CI point) names a file, `taskCiUnfixablePath(sessionsDir, taskId,
headSha)` (`task-<id>.ci-unfixable.<head>`, outside the worktree, keyed by the
head the worker was returned for so a stale declaration never matches a later
push), where the worker writes one short paragraph naming the check and why, and
tells it not to push a workaround or disable the check. It also tells it that a
runner flake (empty output, a lost runner, console errors, in code the diff does
not touch) is not unfixable: the worker finishes without a change, and the rerun
arm below re-runs the jobs. On the next sweep
`holdRedCiWithoutProgress` reads it (`SessionBackend.readTaskCiUnfixable`, the
same backend → `/internal/task-ci-unfixable` path as the re-review request; the
route validates `headSha` as a 40-char lowercase hex SHA) BEFORE any rerun and
parks at once with `needsHumanReason: "ci-unfixable"`. The worker's text is
flattened to one line, run through `redactSecrets`, and capped at 500 characters
before it is stored in `ciHoldNote` (kept raw: the board card shows only the
check's name or a check count and puts the full note in its tooltip, the task
drawer shows it whole), and
check names plus the reason are neutralised (`neutraliseCiHoldCommentText`,
including breaking `#<digits>` auto-links) when building the PR comment. A host
that is unreachable or busy holds the tick; any other read error
(an older peer build with no route) reads as "no declaration" and the rerun path
runs. The park is shown on the card and the drawer even while the task holds an
approval (a CI fix keeps it), which the round-cap line never was.

**An unfixable check gets a tracked root cause, and the task resumes when it
lands.** When the cause is outside the PR, the prompt tells the worker to search
the open issues (`gh issue list --search`), cite a match or file one with
`gh issue create` (Issue Blueprint, not a sub-issue of the task's own issue), and
end its paragraph with `Tracked in #N`. The park (`parkRedCiForHuman`) takes
the first `#N` after `Tracked in` from the sanitised declaration
(`parseTrackedIssue`) and confirms through the API (`resolveCiBlocker`) that it is
an OPEN issue, not a pull request and not the task's own issue, in the task's own
repository; anything else (unknown, closed, `owner/repo#N`) is ignored and the
park is the plain one above. A confirmed `#N` goes in the nullable
`tasks.ciBlockerIssue` (cleared with `ciHoldNote`, by `CLEARED_NEEDS_HUMAN`),
the note and the PR comment say the task resumes when it closes, a GitHub
`blocked_by` edge from the task's issue to `#N` is added best effort
(`linkCiBlocker`), and the board card reads "Waiting for #N". "Merge anyway" stays
available. Several tasks can cite one issue; each records it.

`resumeCiBlockedTasks` (`task-ci-blocker.ts`) is the other half. Each reconcile
tick (each distinct issue read at most once a minute) and the `issues` `closed`
webhook (which does not wait for the poll, and does not depend on the `blocked_by`
edge having been added) look at every `reviewing` task parked `ci-unfixable` with
a `ciBlockerIssue`. An issue closed as `completed` resumes it: when the PR head is
still the parked one, `updatePullRequestBranch` is called with that head as the
expected SHA. A conflict or any other refusal falls back to `attemptAutoRebase`
(#758), under its own `autoApprove` opt-in and attempt cap; a head that moved
between the read and the call just waits for the next tick. The new head re-arms
the task through `reannounceCappedTasksAfterHumanPush`, CI re-runs, and a check
that is still red follows the normal red-CI loop with no special case. An issue
closed as "not planned" (or a duplicate) does not resume the task: nothing was
fixed, so it stays parked for a human. The fix issue itself is a proposal when the
bot filed it, so it still needs a human Approve (see "Proposed tasks" below) and
is never auto-approved.

**New PR review comments return the task to the worker (`#757`).** A human
leaving inline review comments directly on GitHub — not through Mullion's
own review agent — is a second real feedback channel Task Master used to
ignore entirely once a task reached `reviewing`. Hoisted the same way
`#755`'s CI check is, above steps 2/3, for the identical reason: a project
with no review agent never writes a verdict, and an `inconclusive` verdict
never satisfies step 3, so PR comments plus either would otherwise stall
forever. Resolved-vs-unresolved thread state has no REST equivalent —
`fetchPullRequestReviewThreads` (`github-write.ts`) is this repo's second
GraphQL call (after `markPullRequestReadyForReview`), reading
`reviewThreads { isResolved, comments { author, createdAt, path, line,
body, pullRequestReview { state } } }` for the task's PR. Only **unresolved** threads with at least one
comment newer than `tasks.lastPrReviewCommentAt` trigger a round — GitHub
leaves a thread unresolved until a human clicks Resolve, so without that
cursor the same thread would re-trigger a round on every reconcile tick
forever. The cursor only advances once `autoReturnTask` actually confirms
the round started, never on a lost CAS race, so a losing attempt can't
cause a later, successful one to skip comments.

Mullion's own review posts (`postReviewFindingsComment`) are filtered out
by comparing each comment's author against `viewerLogin` — the identity
`token` itself authenticates as (an App's `<slug>[bot]` for an installation
token, a human login for a PAT fallback) — read from the same GraphQL
response rather than hardcoded, so this can't feed on its own output
regardless of which auth mode is configured.

**Comments inside an approving review are suggestions, not a request for
changes.** A comment's `pullRequestReview.state` is the state of the review it
was posted as part of. When _every_ new comment in a round belongs to an
`APPROVED` review **and the task's own verdict is currently approving**
(`hasCurrentApproval`), the round is a suggestions round instead of a
`pr-comment` one: `reason: "suggestions"` with `buildRepairPrompt`'s suggestions point
(comments rendered as the suggestions), no round spent, allowed on a task at
its cap, and the approval carried (see
[Review agent mechanics](#review-agent-mechanics)) so the worker's return does
not trigger a re-review. A return that ended in a rate limit without moving
the worktree head does not complete that carry (`#3807`); it is held, and
parked when a reset is known, on the rate-limit signal rather than the 60 s
rapid-exit guard. When every one of those comments opens with a `docs`/`nit` tag,
no round starts and they are collected instead (tasks.md, "Collected nits").
Requiring Task Master's own approval keeps an external
`APPROVED` review from resuming a changes-requested task past its cap. A reply
under such a review is its own `COMMENTED` review, so it — and any batch that
mixes the two — takes the ordinary `pr-comment` path below.

Shares `tasks.autoReturnRounds`/`maxAutoReturnRounds` with every other
auto-return trigger (`reason: "pr-comment"`). Once the cap is spent, one PR
comment names it, deduped per round (`prCommentCapCommentedRounds`,
`task-reconciler.ts`) — same posture as `#755`'s own cap-reached comment,
kept in a separate map since the two triggers can each hit the cap for a
task independently and post different text.

#### Next-step decision (shadow, `#4511`)

`decideNextStep` (`task-next-step.ts`) turns the facts about a pull request into
one `step` (`wait`, `repair`, `review`, `merge`, `human`) and one `reason`.
**Nothing acts on it yet**: the flow above is unchanged, and the decision is only
logged next to it.

Open points: a conflict, failed CI, a `changes-requested` review and unanswered PR
comments are blocking; a `suggestion` is not. The first matching rule wins:

| Rule | When                                                                | Step     | Reason                   |
| ---- | ------------------------------------------------------------------- | -------- | ------------------------ |
| 1    | a hold only a person can clear                                      | `human`  | `operator`               |
| 3a   | a blocking point, and the auto-return rounds are used up            | `human`  | `round-limit`            |
| 3b   | only PR comments block, the last one younger than 5 min             | `wait`   | `comments-settling`      |
| 3c   | a conflict, and no review of this head                              | `repair` | `conflict-before-review` |
| 3d   | something pending (below), first blocking point younger than 15 min | `wait`   | `collecting`             |
| 3e   | any other blocking point                                            | `repair` | `open-points`            |
| 4a   | no blocking point, mergeability still unknown                       | `wait`   | `mergeability-pending`   |
| 4b   | no review of this head                                              | `review` | `needs-review`           |
| 4b   | review running                                                      | `wait`   | `review-running`         |
| 4c   | CI pending or unknown                                               | `wait`   | `ci-pending`             |
| 4d   | a suggestion is open                                                | `repair` | `suggestions`            |
| 4e   | the PR comments could not all be read                               | `wait`   | `pr-comments-unknown`    |
| 4f   | otherwise                                                           | `merge`  | `ready`                  |

Pending in 3d is a running review, and, unless the PR conflicts, also CI (a check
or an Actions run without a conclusion) or unknown mergeability. GitHub starts no
`pull_request` workflow for a conflicting PR.

The facts, from what the visit read before any path acts (one check-runs call and
one review-threads call):

- **CI** is `failed` only for what would return the worker (`workerCiFailures`,
  `task-ci-failures.ts`, shared with the red-CI return). A check list that was
  not read or not answered is never `passed`. The check list is read once the
  Actions runs are answered and finished, so while one is running only a failed
  workflow run is seen.
- **PR comments** come from `readNewPrComments` (`task-pr-comments.ts`), shared
  with the PR-comment return. A batch entirely inside an approving review is a
  `suggestion`, unless it would be collected as nits.
- **Review suggestions** are open while `tasks.open_review_points` is set: written
  with the verdict (not for collected nits), cleared when a `review` or
  `suggestions` round starts. The column is stripped from responses.
- **Holds.** `SELF_CLEARING_HOLDS` (`task-next-step-facts.ts`) lists the
  `needsHumanReason` values the flow lifts or re-checks itself; only the others
  are a `human` step. A CI park still counts while the head it was set on is not
  green.

`review` means a review is due; when it starts stays with the dispatch gate.

The decision is computed only for tasks the sweep visits (`autoApprove` projects,
at the sweep's backoff cadence). What it remembers per task is in memory and is
dropped by the next sweep after the task leaves `reviewing`. An `inconclusive`
verdict reads as no review. An error in the shadow is logged once as a warning
and never reaches the flow.

Two log lines, both at info:

- `task next-step (shadow): decision`, from `attemptAutoApprove` before any path
  acts, when the head, step, reason or sources changed: `taskId`, `headSha`,
  `step`, `reason`, `sources`, `sinceFirstBlockingMs`.
- `task next-step (shadow): actual`, when the flow returns a worker
  (`return:<reason>`), spawns a rebase worker (`rebase`) or auto-approves
  (`approve`): `taskId`, `actual`, `shadowStep`, `shadowReason`, `shadowSources`,
  `shadowAgeMs` (nulls when no decision was computed).

### External review workflows

Some repos configure their own PR-triggered review automation, separate
from Task Master's own review agent — this repo's is Hermes
(`.github/workflows/hermes.yml`, invoking the org's reusable
`hermes-review.yml` on a self-hosted runner). Task Master does not depend
on that workflow, use it, or wait for it: **Task Master's own review agent**
(`defaultReviewAgent`, resolved per task by `resolveReviewer`) **is the
terminal review for every task it manages** — see
[Auto-approve](#auto-approve) above. That agent can itself be Hermes — a
direct run Mullion dispatches and ingests, not the workflow; see
[Hermes as the review agent](#hermes-as-the-review-agent).

**Task Master's own PRs are deliberately excluded from such workflows'
automatic triggers.** `hermes.yml`'s `auto-review` job gates on
`!startsWith(github.event.pull_request.head.ref, 'mullion/task-')` —
`mullion/task-` is a closed namespace exclusive to Task Master
(`deriveTaskBranchName`, `git-worktree.ts`; the worker preamble forbids
pushing anything else there), so this is a complete exclusion, not a
heuristic. An earlier design (PR #989) instead made Task Master _wait_ for
an external reviewer like this before finalizing a task — it both raced (a
human's Approve could finalize before the external run even started; see
issue history on #981/#982/#991, closed as superseded) and duplicated work
Task Master's own review agent already does more reliably (a directly-
spawned, directly-tracked session, vs. guessing whether a GitHub Actions
run will happen and polling for its result asynchronously afterward).
Retired in favor of this simpler exclusion.

Manual/on-demand review requests (e.g. `@s3ntin3l8-hermes Review`) are
**not** gated — a human can still explicitly ask for a second opinion on a
Task Master PR; only the automatic trigger is excluded.

**If your project relies on a similar auto-triggered review workflow,** add
the same `mullion/task-` branch exclusion to its automatic trigger, or Task
Master's own PRs will race it.

## Rate-limit grace

`settings.taskMaster.rateLimitGraceMinutes` (env default
`MULLION_TASK_RATE_LIMIT_GRACE_MINUTES`, `5`) is the Settings-surfaced
control — see [`tasks.md`](tasks.md#safety-envelope). This is the mechanism
behind it.

When the agent fires a `rate_limit` `stop_failure` (subscription quota
exhaustion — Claude Code's weekly limit, opencode go's quota, and — since
issue `#1356` — agy's own `RESOURCE_EXHAUSTED` gRPC status from a
GCP/Antigravity backend, mapped onto the same `errorType: "rate_limit"`
classification `mapClaudeCodeStopFailure` already used, since agy has no
`error_type` enum of its own the way Claude Code does), the reconciler
holds the task alive for `rateLimitGraceMinutes` before falling through to
the normal fail path. opencode joined that set with issue `#1700`: v2 has no
`error_type` field either (its turn failures carry a `StructuredError`
`{type, message}`), so its plugin classifies a rate limit from a narrow
message-token list (the HTTP status `429`, "rate limit", "too many
requests", `insufficient_quota`) and reports `errorType: "rate_limit"` the
same way. The worker path gates `in_progress → reviewing` on
`checkReviewingGate` (no-commits → fail) — without this grace, a worker
that hit a subscription quota before committing anything would be failed
immediately. The review-agent path gates `isUsableSignal` for review
sessions with no findings file — without it, a review agent stuck on a
quota gets an inconclusive verdict and strands the task in `reviewing`
(auto-return requires `derived.status === "finished"`, never true for
`api_error`).

The grace state lives on the task row (`tasks.lastRateLimitAt`, captured by
`recordRateLimitEvent` in `task-rate-limit-grace.ts`) so it survives the
session's in-memory `errorState` TTL clearing at
`settings.sessions.staleErrorSeconds` (default 30 min) — this is the only
way the multi-day cooldown case (Claude Code's weekly limit, opencode go's
monthly cap) actually works, since the session's hook-driven `errorDetail`
is gone by then. The outer reconciler gate widens to include `finished` OR
`api_error` OR `in_grace` so a post-TTL-cleared session whose
`lastRateLimitAt` is still recent keeps getting re-checked (a `stop_failure`
never sets `lastTurnEndedAt`, so the cleared session would otherwise derive
to a non-`api_error`/non-`finished` status and strand the task).

Max 1440 minutes (24h): quotas can be weekly/monthly. `0` opts out (fail
immediately, the pre-grace behavior). While `lastRateLimitAt` is still
inside this window, the per-task time budget does not force-fail the
worker (#2930); the budget is the backstop again once grace has elapsed,
not during it.

**How each CLI's limit is detected.** Every source runs on the host that owns
the session, so all of them work the same on the primary and on an agent host
(#4609). The `stop_failure` event then reaches the primary over the host's event
stream.

| CLI         | Source of the `stop_failure`                                                                                                              | Where it runs                                           |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Claude Code | Hard limit: the `StopFailure` hook (`forwarder-core.mjs`). Soft limit, which fires no hook: the transcript line (`claude-usage-limit.ts`) | Hook on any host; the transcript read by the host sweep |
| Codex       | No hook for a failed turn: the rollout file (`codex-rate-limit.ts`)                                                                       | Host sweep                                              |
| agy         | The `Stop` hook's `RESOURCE_EXHAUSTED` text (`forwarder-core.mjs`)                                                                        | Hook on any host                                        |
| opencode    | Its plugin's turn-failure event (`opencode-plugin.js`)                                                                                    | Plugin on any host                                      |
| mcode       | The terminal title and painted error (`mcode-rate-limit.ts`)                                                                              | The session's own PTY output, on any host               |

The host sweep is `runHostSessionSweeps` (`host-session-sweeps.ts`), called by
the primary's reconcile timer and by an agent host's own 30-second timer. It also
runs the stale-error and stale-state sweeps; an agent host uses the default
`sessions.staleErrorSeconds` and `sessions.staleBusySeconds`, the primary the
stored ones. A new file-based check belongs there. The reported turn is latched
in the session's state file, so a restart does not report it twice.

Codex prints the reset as a wall-clock time without a zone, so the host that
read it resolves it and sends `resetAt` (ISO 8601) with the message.
`parseStopFailureReset` prefers that over the text; an older agent host sends
none and the text is read in the primary's zone. Asking MiniMax for a plan's
reset still works for local sessions only.

Parking until the provider's reset is `parkRateLimitedTask`
(`task-rate-limit-park.ts`): when the latest `stop_failure` that states a reset
names a future one, the worker is killed and the task goes `ready` with
`rateLimitUntil` set. Those `stop_failure` rows are stored even when
`sessions.eventPersistence` is off (the default); every other kind is not.
The reset text comes from that event's human-readable
field — for Claude Code that is `errorDetails`, not the `"rate_limit"`
classification token in `error`. Codex's "try again at …", agy's "Resets in …",
and Claude Code's "resets 1:40pm (Europe/Berlin)" are each parsed relative to
the event's own timestamp (a time-only reset read later would roll a day
forward), and a missing/unparseable/expired reset leaves the task on the
grace-only path rather than inventing a time. The read walks the recent
`stop_failure` rows newest-first for the newest one that states a reset, so a
later reset-less event — the synthesized soft-limit signal below — cannot hide
the hard limit's park time; `expired` still describes only the latest event, so
an older passed reset cannot make a newer reset-less failure look expired. A
soft Claude Code usage limit states no reset, so it records `lastRateLimitAt`
and gets grace, never a park.

The park leaves the branch with `resumeQueued`, so the claim after the reset
resumes it through `dispatchQueuedRetry`. The auto-claim sweep makes that
claim even while auto-claim is paused (`#4184`): it takes a `ready` row whose
`failureReason` is `RATE_LIMIT_PARK_REASON` and whose `rateLimitUntil` has
passed, and no other. A project with auto-claim off (`projects.autoClaim`) is
skipped even then. When the park interrupted an
auto-return round, the row still holds that round's `resumeSeedPrompt` (see
[Review agent mechanics](#review-agent-mechanics)), and the dispatch spawns
with it instead of the retry prompt and keeps `approvalCarriedAt`, so a
suggestions round resumes with its carried approval (`#3809`, task 1833007).
The Reject route stores the fresh-worker prompt in the same column as it
returns the task to `in_progress`. A park can replay the human's feedback,
the task spec, and the worker preamble after `failureReason` is cleared
(`#3841`). A Retry, "Start fresh", a fresh claim and a normal round end clear
the stored prompt. With no marker, the dispatch builds the retry prompt and
clears `approvalCarriedAt`. A resume re-placed onto another host takes that
path if the stored prompt names the old worktree, as the Reject preamble does.

Independent of `staleErrorSeconds` —
the durable task-row anchor decouples the grace window from the session's
TTL.

The project setting `pushTaskBranchOnFailure` defaults to off. When enabled,
Mullion attempts to commit any uncommitted changes as WIP and push the task
branch to origin from the worker's host before stopping the worker on a budget
failure or a resumable rate-limit park. A reset beyond `rateLimitMaxParkHours`
falls outside this push path. If branch preservation fails, Mullion records the
reason on the task and proceeds with the budget failure or park.

A turn that ends right after a `stop_failure` reads as `finished`: a
following `progress: done` clears `errorState` and latches
`lastTurnEndedAt`, and `api_error` no longer outranks it. `decideInProgressRateLimit`
used to return fallthrough for every `finished` status before the grace
check, so that turn was handed to review with no new commit (`#3807`, task
1833223). It no longer does, when the rate limit belongs to this round
(`lastRateLimitAt` postdates `claimedAt`, or the session is still a live
`api_error` / `rate_limit`) and the worktree has no commits since the round
started — the same comparison as the no-commits gate above. It parks when a
reset is known; otherwise it stays in `in_progress` until the window
elapses, and the gate then fails it with the rate-limit reason instead of
advancing a fix-up on an older commit. A stale `lastRateLimitAt` from an
earlier round does not block a genuinely finished turn. A worker that
committed since the round started — before the limit or after it — still
advances.

If a rate-limited round still reaches `reviewing`, an auto-return is
suppressed only when that round added no commits since it started — the
same worktree comparison against `roundStartHeadSha`, not the stamp and
not `lastReviewedHeadSha`. A later ingest of the same head (an inconclusive
pass that records the worker's commit, then late findings) must not make
that committed round look empty. A worker that committed and whose turn
then ended in a rate limit advances, and a changes-requested review of
that head auto-returns exactly as today; the stamp-vs-`reviewingAt` test
by itself also matches that round and would leave it in `reviewing` with
ingested findings, no auto-return and no reason for a human.
`detectReviewStall` skips the same empty round, so it is not labelled
`no-progress`. A stamp after `reviewingAt` is the review agent's, written
to the same column, and does not suppress anything. A live `api_error` /
`rate_limit` still holds even when the worker already committed: the turn
has not ended, and that commit advances once the turn reads as finished.
