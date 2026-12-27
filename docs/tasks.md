# Task Master

Task Master turns a GitHub issue — or a task created directly in the
dashboard — into an autonomously-worked, reviewed, and promoted pull
request: an agent claims the task into an isolated worktree (which, unlike a
human's, never gets the project's `.worktreeinclude` files such as a `.env`:
see [`sessions.md`](sessions.md#files-a-new-worktree-gets-worktreeinclude)), works it, an
optional review agent looks at the diff, and a human decides whether to
approve or send it back — the review agent itself can only trigger up to a
bounded number of automatic rounds of rework (10 by default, unlimited if
you set it to 0, per install or per project; a loop that stops converging
stops sooner and asks you) before that human decision,
and only a finding that must be fixed (critical or warning) earns another
review: an approval that leaves just suggestions has them applied once and
is not reviewed again — and if they are all docs or nits, they are collected
instead of applied ([Collected nits](#collected-nits)) (and even that human step can be removed — see "Auto-approve" in
[`tasks-internals.md`](tasks-internals.md#auto-approve)), never
approve/reject on its own.

**See also: [`tasks-internals.md`](tasks-internals.md)** for reconciler
mechanics — the gates, auto-return, auto-approve, auto-rebase, rate-limit
grace, GitHub sync, and review-agent internals behind everything summarized
here.

**Gate:** whether Task Master is enabled — deploy-time default
`MULLION_TASK_MASTER_ENABLED` (`false`), overridable at runtime from
Settings → Task Master without a restart (see Configuring Task Master
below). This only gates _autonomous_ behavior — the background watcher's
GitHub ingest and auto-claim, and the claim/approve/retry endpoints. It
does **not** gate `reject`/give-up/re-review (the escape hatches for a task
already in review), an already-claimed task's own budget enforcement and
status sync to GitHub, or the local task board itself (create/edit/drag/
delete a locally-created task) — those all work regardless. See the Safety
envelope section below for the full breakdown. Once a task can exist with no
linked GitHub issue at all, "the task list is empty when the gate is off" is
no longer a property this gate can promise. See [`roadmap.md`](roadmap.md)'s
Phase 6 section and Task Model & Task Board section for the design
rationale.

## Task model

A task is a row in Mullion's own `tasks` table — that row, not the GitHub
issue, is authoritative for workflow status, board order, and runtime state
(worktree path, branch, linked session). A GitHub issue, when one is
linked, is authoritative for the durable subset it actually closes over:
title, spec (issue body), and the final PR link.

- **GitHub-linked task**: created by the background watcher polling for
  open issues carrying the `mullion-task` label (configurable via
  `MULLION_TASK_LABEL`) on any connected project's repo — local or
  remote-hosted (#484). Every poll re-syncs the durable subset (title/body/
  `htmlUrl`) from the issue without touching status, board order, or any
  runtime field — a retitled issue is picked up on the next sweep instead
  of staying stale forever. When webhooks are enabled (see
  [`github-integration.md`](github-integration.md#webhook-delivery)), a
  `labeled`/`opened` delivery ingests the same way immediately instead of
  waiting for the next poll tick.

  **One project per repo imports.** If several projects resolve to the same
  `owner/repo` (compared case-insensitively), only the oldest (`createdAt`,
  then id) imports the repo's issues, on the poll and on webhook delivery
  alike; the others skip ingest and log one info line per tick. Their
  existing tasks stay and keep being reconciled, including the close/unlabel
  read-back, which reuses the owner's issue list from the same tick. A remote project whose
  host is unreachable keeps the repo it last resolved to, so a host outage
  never hands the repo to another project.

  An issue that loses the `mullion-task` label (or closes) while its task
  is still `backlog`/`ready` is **not** left untouched: the task is
  **cancelled** (not failed: it was never claimed, a human withdrew it, and
  no work was lost) rather than sitting in `ready` forever eligible for auto-claim on an
  issue that's no longer trackable. The recorded `failureReason`
  distinguishes the two triggers — `"GitHub issue lost its tracking
label"` vs. `"GitHub issue was closed"` — even though both route
  through the same shared function (`syncUnlabeledIssueToLocal`,
  `task-github-sync.ts`), so a closed issue doesn't misreport as a label
  problem. The one exception is an issue closed by a **merged pull
  request** (a human did the work by hand — typically a `Manual: true`
  issue): the task completes as `done` with `prNumber` set to the closing PR,
  recorded as merged and archived (no "needs merge" badge)
  (transition `via: "github-sync-closed-manually"`), with no GitHub comment
  or label write-back. A closing-PR lookup that finds nothing or errors
  falls back to `cancelled`. A task that's already `claimed`/`in_progress`/`reviewing` —
  real work behind it, a worktree, maybe a branch — is left strictly
  alone either way; silently failing it out from under a label removal
  would be destructive. Both the webhook `unlabeled`/`closed` handlers (for `backlog`/`ready` tasks)
  and the poll loop's own read-back apply this identically, via one
  shared function, so the two can't produce different outcomes for the
  same issue.

  A task cancelled this way usually has no preserved branch — Retry has
  nothing to resume, so it resets the task to `ready` instead. The exception
  is a rate-limit-parked `ready` task, which keeps its branch: Retry resumes
  it, and `DELETE` refuses it (Abandon still works), like a failed task with
  a branch. Before that, such a task was left permanently orphaned: not local
  (so the delete route refused it), and past `backlog`/`ready` (so did the
  delete route's other guard). `DELETE /api/tasks/:id` (#729) carves out
  exactly this case: a `cancelled` (or older `failed`) GitHub-linked task with **no preserved
  branch** (`branchName === null`) can be deleted once a fresh read of the
  linked issue confirms it's genuinely no longer trackable (closed, or open
  but missing the label) — the same check the read-back above uses, so
  deleting it can't race the watcher into re-creating the row on its next
  sweep. The `branchName === null` condition matters on its own, separately
  from the issue check: a task that WAS claimed carries a real
  worktree/branch Retry CAN resume from, and its linked issue can
  independently end up closed/unlabeled later (at promote time, a
  maintainer tidying labels, ...) — deleting that row would silently
  discard recoverable work, since nothing cascades to clean up
  `worktreePath`/`branchName` on a task delete. That task keeps the
  original refusal regardless of what its issue is doing; so does a
  never-claimed `failed` task whose issue is **still** tracked (a genuine
  lost-label failure with the label put back, say) — use Retry for the
  claimed case, or re-fix the label/issue for the never-claimed one.

  **Done tasks are deletable too (`#746`)**, for both local and
  GitHub-linked rows, since the board otherwise accumulates finished tasks
  forever. Local: no extra check — `done` has no Retry (its only way out is the
  automatic `done → reviewing` below), and the row itself carries no live state. GitHub-linked: reuses the
  same fresh-`isIssueStillTrackable` round-trip the `failed` case above
  uses, rather than trusting local status alone — the linked issue's own
  closed-and-relabeled-`mullion-done` state usually confirms it, but a
  maintainer could have reopened and relabeled it back to `mullion-task`
  since the task finished, and that check is what catches it. Deliberately
  does **not** extend the `branchName === null` guard to `done` — that
  guard exists so Retry can still resume a `failed` task, and `done` has no
  Retry to protect: every done task from the normal pipeline has a branch,
  so requiring one to be absent would make this exception dead on arrival.
  Deleting a done task removes Mullion's record and attempts to delete its
  `mullion/task-*` branch on origin after confirming the branch has no open PR.
  The closed issue and its PR stay on GitHub. The PR may still be open because
  `approveTask` sets `prNumber`/`prUrl` unconditionally and only requests a
  merge when the project has `mergeOnApprove` on (default off), and even
  then the merge sweep is async/best-effort. The local branch stays in place
  after approval removes the worktree directory (see the Worktree lifecycle
  section below). `failed` task cleanup beyond
  the `#729` case above is deliberately out of scope here — a separate
  effort, since Retry must still be able to resume an ordinary
  claimed-then-failed task.

  **A "Hide Done & Failed" board setting (`#746`)** complements deletion for anyone
  who wants finished tasks kept as reference rather than deleted: it
  collapses the Done and Failed columns to header-only (title + count),
  rather than filtering them out of `tasks` — collapsing keeps the count
  visible; filtering would hide it too. Persisted client-side
  (`crs.taskHideDone`, `frontend/src/lib/persistedState.ts`), alongside the
  board's other filters (project, quick view, epic; see "Board filters"
  under "The task board") — not through `AppSettings`/the Settings panel, a
  deliberate deviation from how the sidebar's own `hideEndedSessions`/
  `showTaskSessions` toggles work, since this is a board filter sitting
  next to others that already use this mechanism. It lives in the board's
  Display menu and is always available — there's no "nothing qualifies"
  state to gate on. In the Awaiting merge quick view it does not collapse
  Done, which would hide exactly what that view asks for.

  **Bulk "Clear done" (`#746`)** — `POST /api/tasks/clear-done`, an optional
  `{ projectIds?, deleteBranches? }` body — deletes every `done` task the
  same deletability check above allows, in one request, via the "Clear done"
  entry in the board's Display menu. Shares `checkTaskDeletable` with the
  single-row `DELETE` route so a row's fate is decided in exactly one
  place; no existing route in this codebase returned a per-row ok/failed
  shape before this one, so the response (`{ deleted, failed, branches,
remaining }`) is modeled on `git-worktree.ts`'s own
  `cleanupOrphanWorktrees` (`{ removed, skipped }`). Capped at 20 rows per
  call — the same `MAX_READBACK_CHECKS_PER_SWEEP` precedent
  `task-watcher.ts` already uses, since a GitHub-linked done task costs one
  `isIssueStillTrackable` round-trip and 50+ of those in one request is
  exactly the call-volume pattern `#759`/`#777` exist to prevent — with the
  remainder reported (`remaining > 0`), not silently dropped; the toolbar
  button calls again itself until the sweep finishes. A GitHub-linked
  candidate whose repository's credential is paused
  (`isProjectGitHubPaused`, `github-project-pause.ts`) is reported failed
  with a rate-limit reason rather than opening a call the transport layer
  already knows will fail; other repositories' candidates and local (no
  linked issue) ones are unaffected.

  Clearing a task also attempts to delete its `mullion/task-*` branch on
  origin after confirming the branch has no open PR. Local branch deletion
  remains opt-in via `deleteBranches: true`. This repo squash-merges, so a
  merged task branch's commits are not literally in
  `main`'s history: a non-force `git branch -d` would return `"unmerged"`
  for practically every done task, but blind `force: true` is not
  acceptable either. Resolved explicitly, per row: only force-deletes once
  a fresh `getPullRequestByNumber` read confirms the task's PR actually
  merged; otherwise the branch is reported skipped with its reason
  (`no-pr`/`not-merged`/`merge-check-failed`/`rate-limited`/`no-host-path`/the
  `DeleteBranchReason` a local `git branch -D` itself can fail with) and
  **left alone**. A placed task's branch is deleted in the worker's clone
  (that host's mapped project path), not the primary's; `no-host-path` means
  that host has no mapped path, so the branch is left alone rather than
  deleted against a guessed one. A branch failure never blocks the row deletion, which
  already committed by the time the branch check runs. Branch deletes run
  strictly serially (never `Promise.all`), the same posture every other
  bulk git operation in this codebase takes — concurrent git operations
  across this repo's own developer worktrees have twice corrupted shared
  objects.

  A label-lost cancellation — never a close — also self-heals on its own,
  without needing the delete-and-recreate path above: if the same issue
  is re-sighted still open and labeled again, and the task never had a
  branch or worktree (i.e. it was cancelled while still `backlog`/`ready`),
  `upsertIssueTask` (`task-watcher.ts`) springs it back to
  `ready`/`backlog` automatically on the next poll tick or `labeled`
  webhook delivery — no separate trigger needed, since it lands on the
  same shared ingest path every re-sighting already goes through.
  Deliberately local-only: no comment is posted and nothing is restored
  on the issue itself, so its last comment still reads "Task cancelled:
  GitHub issue lost its tracking label" after recovery. Retry on a
  `cancelled` task resets it to `ready`, or resumes its branch if it kept one. Rows
  that were failed with these two reasons before `cancelled` existed stay
  `failed`; there is no data migration.

- **Local task**: created directly on the board (`POST /api/tasks`), no
  GitHub issue at all. Works with the flag off. Local-board editing has
  three independent rules, not one: `boardOrder` is always editable
  regardless of status or issue linkage; `title`/`body` are only editable
  while there's **no linked issue** (the issue is where those get edited
  once one exists — a local edit would just be overwritten by the next
  sync, per the read-back rule above); `status` is only settable via the
  plain PATCH endpoint while the task's **current** status is `backlog` or
  `ready` (linkage isn't checked here — a linked task still sitting in
  `ready` can be dragged back to `backlog`). Deleting a task outright is
  normally gated on both conditions together: still `backlog`/`ready`
  **and** no linked issue — with two deliberate exceptions: a `failed`
  GitHub-linked task whose issue is confirmed no longer trackable (see the
  lost-label paragraph above), and force-deleting via Abandon (see "Board
  actions" below), which additionally allows a local `failed` task and a
  GitHub-linked `failed`/`done` task regardless of what its issue reports.
  Once a task is claimed, or once it reaches a status past `ready` (outside
  those exceptions), the state machine below drives it instead.

## Lifecycle

Eight states:

```
backlog     → ready, failed, cancelled
ready       → claimed, backlog, failed, cancelled
claimed     → in_progress, reviewing, failed, ready (unclaim)
in_progress → reviewing, failed
reviewing   → done, in_progress, failed
done        → reviewing   (only for a check that first went red after approve)
failed      → backlog, ready
cancelled   → backlog, ready, claimed   (Retry, or the label coming back)
```

`claimed` is the **queue** state (task-claim queueing, rate-limit-storm
fix) — a task a human clicked Claim on, or auto-claim picked up, that is
waiting for a free concurrency slot. It never holds a session; see the
`claimed → in_progress` bullet below and Concurrency (the Safety envelope's
"Max concurrent autonomous workers" row) for the full design.

- **A locally-created task** starts in `backlog`; dragging it to `ready` on
  the board is the interactive "make this claimable" trigger.
- **A watcher-ingested issue** is inserted directly into `ready` — i.e.
  auto-claim-eligible — **unless** its body contains a line reading
  `Manual: true`, or it carries **open** GitHub sub-issues (`#1016` — it's a
  tracking epic, not leaf work: dispatching it produces a zero-commit
  turn), in either of which cases it lands in `backlog` instead. This is
  the opt-out: an ingested issue is autonomous by default, matching the
  "make this production-grade and auto-claimable" goal. Deleting the
  `Manual: true` line from the issue body later is the one edit that
  promotes: the sync that sees the directive disappear moves a task still
  parked in `backlog` (no session, not an epic with open sub-issues) to
  `ready`, and the transition is recorded as `github-sync-manual-removed`.
  Conversely, _adding_ `Manual: true` to an issue already ingested `ready`
  demotes it to `backlog` on the sync that sees the directive appear (only
  while untouched: `ready`, no session), recorded as
  `github-sync-manual-added`; a human who drags it back to `ready` keeps
  that choice. Any other `backlog` → `ready` move is a human action. An issue that
  _gains_ open sub-issues after already being ingested `ready` is demoted
  back to `backlog` the same way, but only while it's still untouched
  (`ready`, no session ever attached) — a task already claimed or further
  along keeps going regardless of what GitHub reports about its children
  afterward, and once all of an epic's children close it stops being
  demoted on its next re-sighting, but that's not automatic **promotion**
  back to `ready` either — a human still drags it there. See
  [`tasks-internals.md`](tasks-internals.md#task-hierarchy-sub-issues-701)
  for exactly how "open sub-issues" is computed.
- **GitHub's issue status mirrors the task** (Backlog, Todo, In progress,
  In review, Done), and moving an issue that no worker has picked up between
  **Backlog and Todo** on GitHub moves the task between `backlog` and `ready`
  on the next poll, like a board drag. That's a third control next to
  `Manual: true` and the board. Details:
  [`tasks-internals.md`](tasks-internals.md#github-issue-status).
- **Feature mode** builds a whole epic as one task, for an epic that describes
  one feature (not one that collects issues of an area). See
  [Feature builds](#feature-builds).
- **Ready tasks are claimed, and queued ones dispatched, in this order**
  (`shared/task-queue-order.ts`, which the board uses too):
  1. tasks marked **Do next**, the earliest mark first, each with the tasks it
     waits for ahead of it (see "Do next" below);
  2. the issue body's `Priority:` directive: `high`, then `normal` (also what a
     body without the line means), then `low`;
  3. the project's priority: `high`, `normal` (the default), `low`. So a
     `Priority: high` task of a low project starts before a normal task of a
     high project;
  4. tasks placed by hand (a card dropped in Ready or among the queued ones), in
     the order they were put;
  5. the others by how many open tasks (not `done`, `failed`, `cancelled` or
     archived) are `blocked_by` this task's issue, most first, as last read from
     GitHub;
  6. their position at the end of the column (`boardOrder`), then task id.

  `Priority:` is matched like the other directives: key and value
  case-insensitive, alone on its line, ignored inside a fenced code block,
  first match wins. Any other value counts as `normal` and is logged once per
  task and value per process; after 1000 such warnings, one line says the rest
  are suppressed. A card with `high` or `low` shows it as a badge.

- **When to use `Priority: high`** (#4490): security fixes, data loss, and
  something that is broken for users now. It goes ahead of every project, so it
  is not for ordinary work. A proposal with it is listed first among the
  proposals, sends a push notification that says so, and still needs a human
  Approve: it is never approved automatically as a follow-up.

- **Project priority** (#4490) is `high`, `normal` or `low`, set in Edit project
  or Settings → Task Master. It orders tasks within one `Priority:` level. It
  lifts no limit or hold and stops no running task. A board grouped by project
  shows a priority other than normal in the lane's header.

- **Do next for an epic** (#4490) marks an epic: in its lane header when the
  board is grouped by epic, at the epic link in a task's detail, and in the
  epic's own view in the right sidebar (`POST`/`DELETE /api/epic-marks`). The
  mark is stored per repository and issue number. Every Ready or queued task of
  the epic, tasks added later included, ranks as marked at that time, and so do
  the tasks they wait for; among themselves they keep the normal order, and a
  task marked by itself keeps its own time. While the slots are full they are
  queued like other marked tasks, but no more tasks wait in the queue for one
  epic than there are worker slots in total (`maxConcurrent`). Only the epic's
  direct tasks count, not those of sub-epics. Backlog tasks are not moved; the
  marker says how many are left there. The mark is removed by hand, or when the
  epic is closed. Its cards read "Do next", name the epic in the tooltip and
  point there instead of offering removal.

- **Undo** (#4490): after a drop, "Do next" (task or epic), "Bottom of queue" and
  a move between Backlog and Ready, a message offers **Undo** for 10 seconds; it
  stays while focused or hovered. Undo restores the earlier status, position,
  hand-placed flag and mark in one transaction. A task that has changed since (a
  worker started, a sweep or another browser moved it) is left alone, and the
  message says how many could not be restored (and, separately, an epic's mark
  that changed since). A task the claim pass queued
  because of the mark, and that has not started, goes back too. A second action
  replaces the message. Claiming, retrying and archiving have no undo. The
  record is in memory, so a restart ends it.

- **Do next** (#4228) puts a task above all others, together with what it waits
  for, directly or through other tasks. It is in a card's ⋯ menu, the task
  detail and the actions for selected cards, for Ready and queued tasks and for
  a Backlog task that may move to Ready (which it then does);
  `POST`/`DELETE /api/tasks/:id/do-next`. Marking again keeps the first time.
  The pulled-up tasks are worked out from the blockers, not stored: removing the
  mark undoes it, and their cards read "Needed for #N". Auto-claim queues a
  marked Ready task, and the Ready tasks it waits for, even while every slot is
  full, so dispatch takes it when the next one is free; marking runs that claim
  at once rather than at the next poll. It never starts a task
  beyond a limit, and every other hold stays (paused auto-claim, a project with
  auto-claim off or at its limit, the review limit, open blockers, file overlap,
  a usage limit). A task it waits for in Backlog is not moved; the card names it.
  The mark survives a failed dispatch and a wait for a usage limit, and is
  cleared when the task goes to `reviewing`, `done`, `failed`, `cancelled` or
  `backlog`.

- **Claiming a blocked task queues it, and can queue what it waits for**
  (#4218). The task stays `claimed` until its GitHub blockers close. When some of
  them would not start by themselves (or cannot be queued), Claim first opens
  "#N is waiting for K other tasks": the prerequisites in run order, with the
  `ready` ones ticked, along with any Backlog one they need. **Queue all** queues the ticked
  ones ahead of the task; **Only #N** claims just the task, which then waits.
  A task whose blockers cannot be read from GitHub is held too, not started (a
  project without a repository or token is the exception).

- **`claimed` is the queue, not a reconciler-observed transient state**
  (task-claim queueing, rate-limit-storm fix — see the Safety envelope
  below for the full design). A manual claim or an auto-claim candidate
  always enters `claimed` unconditionally (`task-claim.ts`'s
  `enqueueTask`), with no session yet. **`claimed → in_progress`** fires
  the moment `dispatchClaimedTask` reserves a free concurrency slot —
  inside the same transaction that flips the status, before the
  worktree/session are created — either off `task-dispatch.ts`'s
  opportunistic hook (any transition that just freed a slot or just queued
  a task) or its periodic sweep on the watcher's own poll tick. There is no
  longer a window where a `claimed` row has a live session: dispatch
  commits the status flip first.

  **Retry goes through the same queue.** `POST /api/tasks/:id/retry`
  (`failed → claimed`, then `claimed → in_progress`, below) calls
  `enqueueRetry` (`task-retry.ts`): it kills the failed task's old session,
  then in one transaction moves the row to `claimed` with `resumeQueued`
  set, and answers `202`. The same dispatch sweep then picks it up and calls
  `dispatchQueuedRetry` (`task-claim.ts`) instead of `dispatchClaimedTask`:
  the same cap-checked `claimed → in_progress` reservation, then it resumes
  the preserved worktree and spawns the session. A full cap therefore
  delays a retry, it does not refuse it. One that wins its slot but fails to
  resume the worktree or spawn a session ends `failed` with the reason (`via:
"retry-release"`), never stuck at `claimed` with nothing behind it.

  **A rate-limit park's resume is not a Retry** (`#3809`, `#3841`). A park
  (`in_progress → ready`; see the "Longest rate-limit park" setting) keeps
  the branch with `resumeQueued`, so its next claim also comes through
  `dispatchQueuedRetry`. When the park interrupted an automatic round
  (review feedback, a red CI check, PR comments, an approved review's
  suggestions, a merge conflict), that dispatch replays the round's own
  prompt, and a suggestions round keeps its carried approval, so the worker
  finishes the suggestions without a fresh review. A park during a Reject
  spell replays the human's feedback with the task spec and worker
  instructions. A move to another host uses the retry prompt if the stored
  prompt names the old worktree, as the Reject prompt does. A park during the
  first spell (before any round) still gets the retry prompt. A **Retry** of
  a `failed` task always gets the retry prompt and drops the carried approval.
  A Retry, "Start fresh", a fresh claim and a normal round end clear the stored
  prompt. The reset itself is read from the worker's `stop_failure` events,
  which are stored even when `sessions.eventPersistence` is off (the default).
  Every other event kind stays unstored, and the retention sweep still applies.
  That includes a worker on another host: the primary keeps its event
  subscription up so the limit event still arrives.

- **`in_progress → reviewing`** fires once the worker's turn has genuinely
  ended and the branch has commits past its base — see
  [`tasks-internals.md`](tasks-internals.md#the-no-commits-gate-and-turn-finished-check)
  for the exact gate (`checkReviewingGate`), why a `stop_failure` alone
  isn't enough, how `claimedAt` resets across a claim/Retry/Reject/
  auto-return spell, and the shell-tail and remote-host WIP-salvage
  exceptions.
- **`reviewing → in_progress`** has two triggers, one human and one
  automatic. The human one is Reject (see "Board actions" below). The
  automatic one is the review-findings loop's own auto-return (a
  `changes-requested` review, or an approval that left suggestions for the
  worker to apply — the latter spends no round and is not re-reviewed; docs and
  nit suggestions are [collected](#collected-nits) instead and return nothing), and a
  red CI check (required or not) or an unresolved PR review comment can trigger the
  same transition too — see
  [`tasks-internals.md`](tasks-internals.md#review-agent-mechanics) and
  [`tasks-internals.md`](tasks-internals.md#auto-approve). Both land on the
  same target status; `recordTaskTransition`'s `via` tag (`"reject"` vs.
  `"review-feedback"`/`"suggestions-feedback"`/`"ci-feedback"`/`"pr-comment-feedback"`) is what tells
  them apart in the transition log and the `/ws/tasks` stream.
- **`* → failed`** fires automatically on session exit (a `claimed`/
  `in_progress` task whose session dies is failed, not left pointing at a
  dead session forever), on exceeding the per-task time budget (see Safety
  envelope below), on a mid-turn stall (`worker stalled: no output for <N> minutes`
  when a live worker produces no output for 45 minutes and stays silent 10 minutes
  after a stall nudge — [`tasks-internals.md`](tasks-internals.md#continuation-nudge);
  a worker flagged `worker-not-started` is never nudged and fails on its budget
  instead, with its startup screen as the reason),
  or on the no-commits case the `* → reviewing` bullet
  above describes — `failureReason: "agent ended its turn with no commits on
<branch>"`. Before that failure, a live, idle worker gets up to two
  continuation nudges — one short message typed into its session saying
  nothing is committed yet and to carry on or state the blocker
  ([`tasks-internals.md`](tasks-internals.md#continuation-nudge)); only a
  worker that cannot be typed into, that ends its turn empty after both
  nudges, or whose nudged turn never starts, fails. That failure first attempts a machine-made salvage commit
  (`commitWipChanges`/`commitHostWipChanges`, `git-worktree.ts`/
  `host-git.ts` — both local and remote-hosted hosts, since `#1100`) so the
  branch isn't left truly empty and Retry (below) can actually resume the
  work; the worktree is then removed if (now) clean, same as every other
  automatic failure.
  A worker whose turn ended because its CLI lost the model provider
  (`server_error`, `overloaded`, `unknown` and the like) is not failed at once:
  while its session is alive, Mullion types "continue where you stopped" 30
  seconds, 2 minutes and 5 minutes after each such error, at most three times,
  whether or not the branch already has commits
  ([`tasks-internals.md`](tasks-internals.md#lost-model-connection)). Login,
  billing and invalid-request errors fail as before, and usage limits keep
  their own grace window.
  `reviewing → failed` is **not** automatic on session
  exit — the worker's turn is already over and the work is committed on
  its branch, still promotable regardless of whether that session is still
  alive.
- **`failed → in_progress`** (`#483`) — **Retry**, on a `failed` task,
  resumes work rather than restarting it: it checks out the task's
  preserved `mullion/task-<id>-<slug>` branch (see Worktree lifecycle below for
  why that branch survives a failure) into a fresh worktree and spawns a
  new session there, so committed-but-unfinished work isn't lost. See the
  `claimed → in_progress` bullet above for how Retry's own reservation
  differs from a fresh claim's. This is a dedicated route
  (`POST /api/tasks/:id/retry`), not the `failed → backlog`/`ready` table
  edges — those two remain legal but have their own separate, automatic
  trigger too (relabel-resurrection, see "Task model" above), since retry
  supersedes the two-step "flip to ready, then claim" flow they would
  otherwise have required for a task Retry can actually resume. Gated on
  Task Master being enabled, same as Claim, since it also spawns a session.
  Retry is **queued**, like a claim: the route answers `202` with the task
  row and the task waits in `claimed` (`resumeQueued`) until the dispatch
  sweep finds a free concurrency slot, so a full cap delays a retry instead
  of refusing it. The budget clock starts at dispatch, not while queued. A
  task copy that a
  project merge superseded is refused with a 409 instead of retried
  (`#2292` — see "Merging two projects" below).
- **Where a retry runs** (`#3194`) — the preserved branch normally lives on
  the host the task's worker ran on, so that is where the retry resumes it.
  When that host is **offline** (or parked), the retry cannot start there —
  and the branch is usually only there (a budget failure or a rate-limit
  park happens before the worker's commits are pushed). The retry then
  decides, in this order:
  1. **the original host**, if it is up and still satisfies the task's
     `Platform:` / `Host:` / `Capability:` requirement — the preserved branch
     is resumed there, exactly as before;
  2. **another eligible host** that satisfies the requirement — but **only if
     the task's branch is on `origin`**, confirmed through the project's
     GitHub helpers and never assumed. The replacement host checks the
     branch out from `origin` (it needs the project mapped there, or a
     checkout cloned for it — the same `needsCheckout` placement computes),
     the agent CLI and the required capability, the task's `worktreePath`
     moves to that host, and the new worker session decides the host from
     then on (the reviewer and the rebase worker follow it). The checkout is
     taken at **`origin`'s tip**, not at whatever the host happens to hold: a
     branch ref outlives the worktree it was checked out in, so the host
     fetches the branch first (after pruning any stale worktree registration
     it left behind, which would otherwise refuse the fetch on its own) and
     refuses the resume when it cannot take `origin`'s tip — it may no
     longer be on `origin`, this host may hold commits `origin` does not
     have, or it may already have a checkout of that branch. It never
     continues the task from an older commit;

     a checkout that cannot be prepared on the replacement host (the clone
     fails) leaves the retry **queued**, with the reason on the card, and
     the clone is tried again until the ordinary 6-hour give-up ends it
     (see [A queued task that cannot
     dispatch](#a-queued-task-that-cannot-dispatch)). Nothing is stranded
     on the original host in that wait — the branch is on `origin`, which
     is the only reason the retry may leave it — so failing the task frees
     something, and the wait offers no **Start fresh**: the retry is not
     waiting for a host, and the branch it resumes is the one on `origin`;

  3. **otherwise the retry waits** for its original host: the card and the
     task sidebar show the reason (naming the host and its real state —
     offline, parked, or no longer eligible for the task's requirement — and
     whether the branch is on `origin`). When the branch is **confirmed to
     be only on that host**, the task is **not** failed after 6 hours: the
     branch is there, so failing it would free nothing. A wait whose branch
     is safely on `origin` — or whose `origin` state could not be confirmed
     at all (no repository, no token, a rate limit) — is an ordinary
     placement wait and keeps the 6-hour give-up (see
     [A queued task that cannot dispatch](#a-queued-task-that-cannot-dispatch)).
     A task with no placement requirement follows the same order.

     **The confirmation outlives a degraded lookup** (`#3232`). A wait that
     was confirmed stranded stays exempt for as long as it waits: a later
     check whose lookup could not be made (a 502, a rate limit, a token that
     went missing) says nothing about the branch, so it does not withdraw
     the confirmation — otherwise the give-up would fire on the _lookup's_
     failure instead of on the wait's own clock, and the task would be failed
     the moment GitHub had a bad minute. The card says so too: it names the
     branch as confirmed missing from `origin` **and** says the latest check
     could not confirm it, and it never claims the work is stranded there on
     a check that never happened. The exemption ends with the wait: the retry
     starts (on the original host or on a replacement one), or the operator
     starts the task fresh. It also ends early when a later check positively
     confirms the branch **is** on `origin`: the work is on `origin` then, so
     failing the task would no longer throw it away, and the wait becomes an
     ordinary placement wait again (the 6-hour give-up applies to it).

     **Start fresh** (`POST /api/tasks/:id/start-fresh`, offered on the card
     and in the task sidebar) is the operator's way out of a wait that never
     ends: it abandons the preserved branch — it stays on that host, with its
     commits — and re-queues the task as a new claim that starts from
     scratch. It is offered for **every** wait of this kind, whatever the
     `origin` state is: a project whose `origin` can never be confirmed (a
     local-only repository, a project with no GitHub token) is exactly the
     one whose wait would otherwise never end, and the give-up would fail it
     without the branch ever being abandoned. Only the **give-up
     exemption** is narrower — it applies to a wait whose branch is
     _confirmed_ to be on that host and nowhere else.

     The abandoned branch is recorded on the task row (`abandonedBranches`:
     the branch name and the host it was abandoned on, oldest first), and
     the new claim never reuses that name — it gets one of its own
     (`mullion/task-<id>-<slug>-attempt-<n>`). The branch names are
     deterministic, so a claim that reused the abandoned one would delete it
     (the only copy of the worker's commits) or refuse to start at all. The
     orphan-clear refuses to delete any branch the row records as abandoned,
     and the board card and the task sidebar name the branch and its host so
     the operator can find (or clear) it by hand.
- **`reviewing → failed`** (`#483`) — **Give up**, the other resolver of a
  `reviewing` task alongside Approve/Reject, for when the answer is "give
  up entirely" rather than "try again." Not automatic on session exit, same
  as Reject — always a deliberate human action. Ungated, the same escape
  hatch reasoning as Reject (see Safety envelope below).

- **`done → reviewing`** — the one edge out of `done`, and automatic. A task's
  pull request stays a draft until approve, so a check that skips drafts (a
  visual or screenshot check) runs for the first time after the task is
  already done. If such a check is red, the PR can't merge.
  - **What happens:** on an auto-approve project, Mullion recreates the
    worktree and puts the task back into review. The usual red-CI return then
    sends the worker to fix it, with the approval carried as in any CI round,
    and auto-approve approves and merges the fixed commit.
  - **When it doesn't:** once per commit and at most twice per task. Never on
    a commit you already chose **Merge anyway** for, or one the worker already
    had a CI round for while reviewing. Never once the task has used all its
    automatic rounds. Never without auto-approve. In each of these cases the PR
    stays held, and **Merge anyway** is the way past it.
  - The linked issue moves back from `mullion-done` to `mullion-reviewing`,
    with a comment naming the check.

Every transition is logged and broadcast on the live `/ws/tasks` channel
(`#488`, see The task board below) through a single chokepoint,
`recordTaskTransition` (`task-state.ts`) — every status write in this
section calls through it rather than logging/broadcasting independently, so
the two can't drift out of sync.

Auto-claim also respects GitHub's native issue dependencies, so a
fully-ordered roadmap can be labeled `ready` end to end without hand-gating
each issue — see
[`tasks-internals.md`](tasks-internals.md#dependency-aware-claiming-667)
for the mechanism, its GitHub-call budget, and its fail-closed posture on an
unresolved dependency state.

### Collected nits

A suggestions round costs a fresh worker session and a CI run, so an approval
whose suggestions are **all** of kind `docs` or `nit` starts none. The task
proceeds like an approval with no suggestions, and each one is stored in the
`collected_nits` table (project, task, PR, file, line, kind, text) for a later
sweep; `sweep_issue_number` stays empty until a sweep covers it. The task's
review history says how many were collected, and the event is logged with the
task's transitions (`via: "nits-collected"`).

One `test` suggestion, or one with no kind, keeps the round, and all of the
suggestions are applied in it. A suggestion tagged `defect` counts as a warning
and sends the task back, as before. Comments inside an approving GitHub review
follow the same rule: a comment counts as `docs` or `nit` only if its body
opens with that tag (`[nit]`, `[suggestion · docs]`).

Nothing is collected from a review run that did not finish. Turn it off with
`settings.taskMaster.collectNits` (default on; set it through
`PATCH /api/settings`): every suggestion is then applied in a round.

#### The nit sweep

On each tick, the Task Master watcher seals a batch for a project once it has
`taskMaster.nitSweep.minItems` unsealed nits (default 10), or the oldest one is
`taskMaster.nitSweep.maxAgeDays` days old (default 7). Sealing files one GitHub
issue with the tracking label and records its number on the rows, so a nit is
never filed twice.

- **Title:** `chore(<scope>): apply <n> collected review nits`, with the scope
  most source tasks' titles share, or none.
- **Body:** `Priority: low`, a `visual-expect` marker of `none`, one Scope
  checkbox per nit (PR, `file:line`, kind, the reviewer's text quoted), and an
  instruction to check each item against the current default branch and skip a
  stale one on a `Skipped:` line. A batch too long for one issue body carries
  its remainder into the next.

The issue waits as a **proposal**, whichever credential filed it. With
`taskMaster.nitSweep.autoApprove` (default off) it is approved at once, as the
Approve button would, and goes to `ready`.

Nothing is filed while Task Master is off, or for a project with no usable
GitHub token. While an older project's repository cannot be resolved, no
project can be named as the importer of a younger one's repository, so those
nits wait unsealed. After a failed filing, that project is retried an hour later.
Projects that share a repository batch their nits separately, and the task
lands on the project that imports the repository's issues.

## Feature builds

A feature build turns one epic into one task. Its worker, the **orchestrator**,
splits the epic into parts and gives each part to a child session. The task's
branch is the **feature branch**: every part is a small pull request into it,
and at the end one pull request brings the whole feature to the default branch,
where it can be previewed before it goes live. It is only for an epic that
describes one feature. It needs an agent that can receive a message when a child
finishes.

### Start

A person starts it with **Build as one feature**, beside "Do next" (the epic's
lane header, the epic link in a task's detail and the epic's view in the right
sidebar), which calls `POST /api/epics/feature-mode`
(`{ "repo": "owner/name", "number": N }`; there is no control-socket op for
sessions). It labels the epic and creates its task if
there is none (the epic's author must be trusted), sets `featureMode` on the
task and queues it like a manual claim. It is refused (409, with the reason)
when the epic is closed, has no open sub-issue, is already in feature mode, has
a task outside `backlog`/`ready`, or has a sub-issue whose task is `claimed`,
`in_progress` or `reviewing`.

- While the build is unfinished, the epic's **direct** sub-issues (later
  additions included) are not claimed or dispatched: auto-claim, "Do next",
  Claim and Retry refuse them with "Part of the feature build of #N". A failed
  build still holds them, so that it can be retried. So does an approved one
  until its pull request has merged and its sub-issues are closed.
- Cancelling the epic's task ends the build. So does **Stop feature build**
  (`DELETE /api/epics/feature-mode?repo=owner/name&number=N`), refused while the
  task is running; an unstarted epic task goes back to `backlog`.

The orchestrator's first prompt holds the epic with its trusted comments and
every open sub-issue in full (a sub-issue by an untrusted author by number
only), with all issue text quoted so that it reads as data. A retry also gets
the stored parts with their state. It names the bundled `task-orchestrator`
skill, which describes the steps below. Its model is the **Feature build** entry
under Settings → Models → Task Master rounds, else the implementer's model.

### On the board

The epic's card reads "Feature build" with its progress ("6 of 9 parts") and,
while it waits, "Waiting for parts", "Plan ready", "Preview ready" or "Question
for you"; the last three count as needing you. The task's detail lists the parts
(state, sub-issue, pull request, child session). At a stop it also shows the
orchestrator's note, a feedback field and **Continue** (with or without text),
so no terminal is needed. A held sub-issue reads "Part of the feature build of
#N" and offers neither Claim nor "Do next".

### Plan, parts and preview

1. **Plan.** The orchestrator reads the epic and the code, commits what several
   parts share, stores the plan (`mullion task parts set`) and stops for a
   person (`mullion task stop --kind plan`).
2. **Parts.** Each part gets a child with its own worktree, cut from the feature
   branch. The child builds it, runs the checks, pushes it with
   `mullion task part-push` (which opens the part's pull request), asks for a
   review, fixes the findings and ends its turn. Children run on the configured
   **Delegate** model of their CLI, or the implementer's default without one.
3. **Merge.** The orchestrator merges a reviewed part into the feature branch,
   resolves conflicts, runs the checks, pushes (`mullion task push`) and tells
   the open parts what changed. It merges the default branch in between parts
   and never rebases the feature branch.
4. **Preview.** For an epic with visible changes it stops with kind `preview`
   after the first visible part and again when all are merged, else once at the
   end, with the project's dev server switched to the feature branch.
5. **End.** It checks the feature against the epic and every sub-issue and calls
   `mullion task done`. The task then goes to review like any other. The review
   is told the parts and their pull requests, and that each was reviewed
   already: it checks how they fit together and whether the epic is complete.

The orchestrator ends a turn to wait for its children (Mullion wakes it) or for
a person, so an ended turn alone does not finish the task. Its time limit is
**Settings → Task Master → Feature build budget** (24 hours by default; waiting
is not counted). Details:
[`tasks-internals.md`](tasks-internals.md#task-hierarchy-sub-issues-701).

### Merge

A person approves the pull request: auto-approve never does, also in a project
that has it on. Its description only refers to the epic (`Refs #N`), so the
merge closes nothing by itself. After the merge Mullion:

- closes every sub-issue whose part merged, with a comment that links the pull
  request, and sets its task to `done`;
- closes the epic only if nothing is missing: no part was dropped or left
  unmerged and no sub-issue is still open. A part that was dropped and planned
  again under a new key, for the same sub-issue, does not count as missing;
- leaves the other sub-issues open. They are no longer held and can be claimed.

Each step can run again after an error or a restart, and is retried until it
succeeds; the task's card shows the last error meanwhile.

## The task board

The task board and the session board (originally two separate surfaces —
issue #211's session-only Kanban view and this section's own dockview
panel) have merged into one unified Kanban view (`frontend/src/
UnifiedBoard.tsx`). It is the app's **Tasks mode**; the grid is
**Workspace mode** (`#3009`). From 700px wide the left rail's mode switch
(the Tasks entry shows how many tasks need you, as the board's "Needs me"
filter counts them), Ctrl/⌘ + Alt + **O** and Command Palette → Integrations →
**Tasks** all switch to it; the sidebar no longer has a Tasks row of its own
(#3072). Tasks mode
shows the board full size beside the right sidebar, without the left sidebar
or the Dock. It's an overlay over the dockview grid, not a panel, so switching
back to Workspace instantly restores whatever was tiled underneath. The last
mode is remembered per device. A task's worker or reviewer pill in the
sidebar's task detail opens that session in Workspace mode and keeps the task
open in the sidebar. The phone (`#3014`) has no drawer: a tab bar at the
bottom (Workspace, Tasks with the needs-you count, New, Inbox and More, `#3288`),
hidden while the on-screen keyboard is up, switches modes; in Tasks mode its
New opens the new-task form. Its board shows one lane at a time
(Backlog, Ready, Active, Done) under a strip naming each lane with its count;
swipe between lanes. "Needs you" is a filter chip there, a dot marks each lane
holding such a task, and the board opens on the first of them. A task opens
full screen with its actions at the bottom. More lists the right sidebar's
views, then Settings; a view, Settings and the Inbox each open above the tab bar,
which stays visible: tapping another entry closes what is open, and another
view from More replaces it. Settings is a page there like the views, with no
close button of its own. An empty board's note sits below the status headers,
which take one row each. The board's cards, the new-task form, the filter
sheet and a task's detail are drawn at touch size there: 14-15px for a card's
or a row's main line, nothing under 12px, and 44px buttons (an inline link or chip gets a hit area larger than it draws). The back gesture closes a
sheet, then the Inbox or Settings, then a detail inside a view, then the view; it switches mode only to
return to Tasks after a task's session pill took you to Workspace. Task
status columns are the board; a task with a linked
worker or review session renders that session's live status nested on its
own card, and any session not owned by a task collects in the **ad-hoc
sessions strip** beneath the columns (`#2845`,
`frontend/src/unified-board/AdhocLane.tsx`). Collapsed — the default — it is one
row: the title, a count, one status dot per session (needs-you first, then
running, idle, ended) and a one-line summary such as "9 running · 3 need you ·
8 idle". Expanded, it lists the sessions grouped by the same severity tiers the
original session board used (Needs Attention, Working, Finished, Idle,
Exited). A session whose project was deleted is neither counted nor drawn.
The strip is on every layout, phone included.

- **New task** (`frontend/src/unified-board/NewTaskForm.tsx`) has two modes.
  **Task** (the default) creates one task from a project and a title. **Plan**
  takes a project and a free-text brief ("What do you want?") and starts a
  session of the default agent in the project's own directory, seeded with that
  brief. The agent investigates, proposes its issues in the chat with its open
  questions, and files them only after your OK. Nothing is stored about the plan
  on the server, and filed issues wait under "Proposed by Mullion" like any
  other an agent files.
- **Board filters** (`#2840`, `frontend/src/unified-board/TaskFilterBar.tsx`):
  one row above the columns. A **project picker** (searchable, with per-project
  counts and, once the list is long, a Recent group; hidden with a single
  project; its last row, "Follow the sidebar's project" (`#2858`, off by
  default, `crs.taskFollowSidebar`), narrows the board to whichever project the
  right sidebar is showing and tracks it as it changes, ignoring the saved
  selection while it is narrowing; picking or unpicking any project turns it off
  and keeps the resulting selection. The row is only offered while there is a
  project to follow, and the saved selection applies whatever the setting says
  while there is none. On phone, which has no visible sidebar, it reads "Follow
  the active project" (`#2864`) and follows the project of the focused panel, the
  same one the shell resolves for the right sidebar on every layout, and is absent
  until a panel has had focus; **quick views** — All, Needs me, Can start now,
  Running, Blocked, Not blocked, Awaiting merge — each with a count taken over every
  other filter. **Each filter lists only the values found in the tasks that match
  every other filter** (`#4288`; `facetTasks` in `unified-board/taskFilters.ts`),
  with the number of those tasks. A filter's own selection never narrows it, "Hide
  Done & Failed" does not count, and a selected value stays listed, with 0 if need
  be. Every project stays listed, its count following the other filters; a
  **search box** over title, issue number and PR number, always in
  the row (on phone it is the first item of the filter sheet). Every word must
  match, in any order, case ignored: a word matches part of the title, or, as a
  number with or without `#`, the issue or PR number. Escape clears it. A
  **Filter** menu (`#4224`; the filter sections below) whose
  active choices show as removable tokens under the row; and a **Display** menu
  (Hide Done & Failed, Show archived, the facets panel setting, Clear done).
  "Needs me", "Running" and "Awaiting merge" use the same definitions as the
  Tasks sidebar (`needsYouReason` / `taskBucket` in `github/taskMasterSummary.ts`,
  `isAwaitingMerge`), so the board and the sidebar agree; "Not blocked" is the
  exact complement of "Blocked" (every task whose `blockedState` is not
  `"blocked"`, i.e. `"clear"` and `"unresolved"`). "Can start now" is narrower:
  `ready`, blockers checked and clear, not archived, not a proposal waiting for
  approval and not parked by a usage limit. Those are the Ready cards that show a
  queue number, except in a project with auto-claim off: its tasks are listed
  (they can be started by hand) but have no number. **Waiting for** filters on the server's `waitKind`
  (`services/task-wait-kind.ts`), listing the kinds that occur, each with a count: **Blocker** (a Ready or
  Claimed task with an open blocker), **Blocker check** (its blockers are not
  known yet), **Free slot** (Claimed and waiting for a global, host or project
  slot, or for the review limit), **Usage limit** (a provider quota or usage limit) and **Other** (any
  other hold or failed dispatch of a Claimed task). **Type** and **Area** come
  from a Conventional Commits title (`type(scope)!: summary`, case ignored): the
  types and scopes present, most used first, plus "None". **Unblocks others**
  keeps only the tasks that are a direct open blocker of another unfinished,
  unarchived task (matched by repository and issue number across projects, the
  same count as the card's "Unblocks N" chip; every status but Done and Cancelled counts as
  unfinished) and lists each column by that count instead of by queue order.
  While it is on, dragging cannot reorder a column; a drop on another column
  still moves the task, to the end of its queue order, and blocked cards are not
  stacked. Choices inside one group are OR, groups are AND. The **epic** filter
  was the "Phase" select (`#701`): the parent issue, shown as `#N title` with the
  matching task count, and the epic's own sub-issue progress in the option's tooltip
  and accessible description (`closed/total`, read from the epic issue itself —
  Task Master refreshes each distinct parent's state and `sub_issues_summary`
  about every 10 minutes; until the first fetch it shows done tasks / tasks),
  plus "No epic"; it is multi-select. A closed epic whose tasks are all done
  is left out of the list unless it is currently selected; any other epic is
  listed while at least one of its tasks matches the other filters.
  The **filter sections** (`#4289`, `unified-board/TaskFilterSections.tsx`) are
  the same in the Filter menu, the facets panel and the phone's filter sheet: the
  "Unblocks others" checkbox, then Waiting for, Type, Area, Epic, Agent and Host,
  leaving out one with no options (Host also needs a remote host). A section
  header names what is selected (one or two values, else "3 selected"); its open
  part has a "Clear" for that filter alone. Sections start closed. The menu and
  the sheet show one at a time; the facets panel allows several and remembers
  them (`crs.taskFacetSections`). Type is a row of toggle buttons, the others
  checkboxes. A section with more than 8 options shows the selected values first
  and then the most used, 8 rows in all (more if more are selected; "None" and
  its like rank last), with "Show all N" / "Show fewer" and a search box; rows keep their order
  while the section is open. Epics are listed by task count. An optional **facets
  panel** (the left-rail toggle, or Display → Facets panel: Off / On / Auto —
  Auto opens it from a 1440px window or with more than 8 projects) shows
  the quick views and projects above the filter sections; it edits the same filter
  state as the row. On phone the row collapses to the host status button (see
  "Worker slots"), the "Needs you" chip, Select and an icon-only Filter button
  carrying the active-filter count, and the same controls live in the filter
  sheet; New task is the tab bar's New entry. That row is the top of the screen
  there (`#4386`): in Tasks mode the phone has no top bar with the session
  picker, which Workspace mode keeps. The row never wraps, and while a sidebar
  view, the Inbox or Settings covers it, it is out of focus and the
  accessibility tree.
  All of these are client-side render filters over the full task list, so a
  drag-and-drop reorder stays correct under any combination of them
  (`dropIndex` turns a drop into a place next to a neighbouring card, `#610`). Filter state is saved per browser:
  `crs.taskProjectFilter`, `crs.taskQuickView`, `crs.taskEpicFilter`,
  `crs.taskAgentFilter`, `crs.taskHideDone`, `crs.taskShowArchived`,
  `crs.taskFacets`, `crs.taskHostFilter`, `crs.taskWaitFilter`,
  `crs.taskTypeFilter`, `crs.taskAreaFilter`, `crs.taskUnblocking`. The earlier "Blocked only", "Awaiting merge" and "Phase"
  keys (`crs.taskBlockedOnlyFilter`, `crs.taskAwaitingMergeOnly`,
  `crs.taskParentFilter`) are migrated into the quick view and the epic filter
  the first time the board loads, then removed.
  **A board under 900px** (`#4384`; an unfolded foldable or a tablet, measured
  like the stacked layout) gets a compact toolbar. While it shows lanes it is one
  row: quick view menu, search box, Filter button, Select, worker slots, New
  task. While it is stacked it is two: quick view menu, slots and New task ("+"),
  then the search box, Filter and Select. The quick view menu shows the current
  view and its count, and lists them all; it carries the attention dot while
  "Needs me" has tasks and another view is chosen. Filter opens the phone's
  filter sheet (saved views, projects, filter sections, display settings; the
  facets panel setting only while the board shows lanes), and its badge leaves
  out the search text and the quick view, which the toolbar shows. Active
  filters, the selected projects included, are removable tokens on one line that
  scrolls sideways. While tasks are being selected, "Done" and "Select all" take
  the place of the search box, Filter and Select. The stacked board shows its
  status strip only where the left rail is not listing the statuses.
- **Saved views** (`#4226`, the **Views** button before Filter): a view is a name
  for the whole filter state (search text and "Show archived" included), the
  grouping, the sort (see "Sort by") and "Hide Done & Failed". They are stored in the app settings
  (`settings.taskBoard.savedViews`, at most 30, names of 1 to 40 characters,
  unique ignoring case), so every device sees the same list; which one is chosen
  is remembered per browser (`crs.taskSavedView`). The menu saves the current
  view, renames, deletes (after a second click) and moves views up or down.
  Choosing one replaces the filters and the button shows its name; after a change
  it reads "(changed)" and the menu offers **Update view** and **Reset to view**.
  A saved view only changes through **Update view**. Deleting the chosen view
  leaves the filters as they are. A view that names a deleted project, host or
  epic keeps the value, shown as a removable token such as "Project no longer
  exists", rather than widening to everything. The command palette offers each
  view as **Tasks: name**, and on phone the views are at the top of the filter
  sheet.
- **Worker slots** (`frontend/src/unified-board/TaskSlotsControl.tsx`): the
  button before New task reads "5/9 slots": running tasks against the global
  limit (**Max concurrent claims**), counted over every project whatever the board
  is filtered to. It turns to the warning colour when every slot is in use or a
  task waits for a slot on a full host, adds "paused" while auto-claim is
  paused, and is absent while Task Master is off. A narrow board shortens it
  to "5/9"; the panel still says whether auto-claim is paused. Its panel lists each host
  (the local one as "This machine") with its used slots and its own limit
  ("no own limit" when it has none), its state (unreachable, parked, burst),
  its CPU usage and free memory, its cores for tasks, and its running tasks;
  then the claimed tasks under **Waiting**, each with the reason stored on it. A running task whose
  host is not recorded, or no longer registered, is listed under "Unknown
  host", so the rows always add up to the total. "CPU" is the busy cores over
  about the last minute divided by the core count. Below it, "Load" is the load
  average per core ("1.3 per core"), only for a host that has one (not Windows,
  not a Linux container); it also counts work waiting for the CPU or the disk.
  An older agent that reports no busy cores shows "CPU load" instead: the load
  per core, which may pass 100%. A host that sent no capacity report, or has no
  usable reading yet, reads "unknown", as does the CPU load of an older Windows
  agent reporting 0; a reading older than two minutes, or from a host that is
  not online, is marked stale.
  The cores line reads "Tasks use 14.2 of 25 cores (19 guaranteed, 6
  borrowed)": the use of all background sessions against what they may use now,
  with the parentheses only while something is borrowed, and "Tasks may use 25
  cores" where no session's use is known. Its "?" button explains guaranteed and
  borrowed and links to Settings → Hosts. Under each running task is its use and
  share with its number of test workers ("9.8 of 16 cores · 16 test workers";
  "share 16 cores · …" where its use is unknown), or "waiting" while it is not
  working. A task without a reading shows only its title, and a host that
  reports no resource decision (an older agent, or no background session) has no
  cores line. These values go stale with the rest of the host's reading.
  Clicking a host
  sets the board's host filter to it, clicking a task opens it. The hosts are
  refreshed when the panel opens and every 15 seconds while it is open.
- **Host status on the phone** (`frontend/src/unified-board/PhoneHostStatus.tsx`,
  `#4386`): in place of the slots button, the first control of the board's row
  shows one dot per host in the panel's order, then "5/9 slots" with its bar, and
  opens the same panel in a sheet. A dot is grey for a host that is offline or
  parked; amber for a degraded connection, a needed re-pair, CPU usage of 95%
  or more, a load of 1 per core or more where the host has a load average (for
  an older agent, a CPU load of 100%), or a stale reading; green otherwise, a host with no CPU
  reading included. With more than 5 hosts it shows the 5 that most need
  attention, and "+N". When something is wrong a text replaces "slots" and the
  bar, the first of: "<host> offline" (or "2 hosts offline"; a burst host never
  causes it), "Auto-claim paused", "Waiting for a host", "<host> overloaded" (or
  "2 hosts overloaded"). The accessible name says the slots and every host that
  is not green, with why. Short of room the bar goes first, then the text gets an
  ellipsis. While Task Master is off (or its settings have not loaded) it shows
  only the dots and "Hosts" and is not a button. While the board is on screen
  the hosts are refreshed when it appears and every 60 seconds, not in a hidden
  page, not while the sheet is open (which has its own 15-second refresh) and
  not under a covering view.
- **Queue order** (`#4148`): top is next. A Ready or Claimed (queued) card
  carries its place in line, "Next up" then "Queue #2" and so on. Claimed tasks
  come first, then Ready ones, each in the order above ("Ready tasks are
  claimed"), which the board and the server share; "Do next" tasks, queued or
  Ready, lead both. Dragging a card within Ready, or among the queued cards in In
  progress, puts it exactly there: it and the cards above it in its group (same
  `Priority:`, not "Do next") are stored as placed by hand
  (`POST /api/tasks/:id/place`, by neighbouring card, so cards a filter hides
  keep their order). The group is also limited to projects of the same
  priority. A drop outside that group lands at the nearest place inside
  it, and the board says why; "Do next" cards keep the order they were marked in.
  Claiming (by hand, by auto-claim or by Retry)
  puts a task at the back of the Claimed queue with an automatic position, and
  any change of status drops a hand-placed one. **Bottom of queue** drops it too
  and puts the task last in its group.
  A new task, typed in or ingested from an issue, lands at
  the bottom of its column. Running tasks have no place in the queue and cannot
  be reordered; a claimed card dropped on the "Queued" divider goes to the front.
  A Ready card claimed by dropping it on In progress takes the place it was
  dropped at instead (see "Drag rules").
  Blocked, rate-limit-parked, held and dispatch-failing tasks (and Ready ones whose
  blockers are not checked yet) are
  skipped: they show no number and do not hold a place. The exception is a
  task waiting only for a worker slot on a full host: it keeps its number,
  though a later task that fits another host can start before it. The number
  is the queue's order only: it does not account for free slots, a paused
  auto-claim or Task Master being off.
- **Columns** (`#2841`): Backlog, Ready, In progress, Reviewing, Done, Failed.
  `claimed` (the queue state) is **not** a column: a queued task is listed in
  In progress after the running ones, with its "Queued — waiting for a free
  slot" hint, so the column holds everything a worker has been given. This is
  display only — the status, the drag rules and every server transition are
  unchanged. A queued task's actions include **Back to Ready** (task detail, and
  the GitHub sidebar's row actions). A column with no tasks shrinks to a narrow rail (its name and a
  zero count) and opens again while a card that can land there is dragged. Cards
  that are blocked by the same task(s) collapse into one "N blocked by #B"
  summary once there are three of them; the summary links to the blocker, expands
  in place, and a card dropped on it lands before the stack's first card. A stack
  sits where its first member was, so blocked cards that were not adjacent are
  gathered together and the on-screen order can differ slightly from the saved
  order around a stack; dragging still reorders the saved order correctly.
- **Groups inside a column** (`#4495`, `unified-board/taskGroups.ts`): every
  task of a column is in exactly one group, the first that matches. Groups are
  presentation only: they change neither the queue, nor which task is claimed
  next, nor any task.

  | Column    | Group, in the order shown | Tasks                                                                                                    |
  | --------- | ------------------------- | -------------------------------------------------------------------------------------------------------- |
  | Reviewing | Needs you                 | those the "Needs me" quick view shows                                                                    |
  |           | In review                 | all the rest                                                                                             |
  |           | Changes or rebase         | findings on their way to the worker, a rebase, or a hold for red CI, a conflict, a rebase or PR comments |
  |           | Waiting for CI or merge   | approved and waiting for auto-approve, with any other hold or none                                       |
  | Ready     | Can start                 | those the "Can start now" quick view shows                                                               |
  |           | On hold                   | all the rest: file overlap, a usage limit, blockers not checked yet                                      |
  |           | Blocked                   | waiting for a blocker (blocked stacks stay here)                                                         |
  | Done      | Merge failed or needs you | a failed merge, or a task "Needs me" shows (an unconfirmed merge counts, as it does there)               |
  |           | Waiting for merge         | those the "Awaiting merge" quick view shows, a merge that only waits for running checks or a rebase too  |
  |           | Done                      | all the rest                                                                                             |

  Changes or rebase is matched before Waiting for CI or merge. Backlog
  ("Proposed by Mullion", "Backlog") and In progress (running, then "Queued")
  have their groups too (In progress drops its groups, and the "Queued"
  heading, under "Sort by" and "Unblocks others", where the cards are not in
  queue order); Failed and Cancelled have none. A heading shows the
  count after filters and folds its group. A group without tasks is not shown,
  and a column with one group has no heading (except "Needs you", "Merge failed
  or needs you" and "Proposed by Mullion"), so its cards always show. "Waiting
  for CI or merge", "On hold" and "Blocked" start folded; "Needs you" and
  "Merge failed or needs you" cannot fold. The choice is saved per browser and
  group (`crs.taskGroupFolds`), shared by every lane. A folded group also opens
  for a task opened from elsewhere (sidebar, notification, link) and while a
  search or quick view is active, without changing the saved choice. A card that
  changes group keeps the focus, or hands it to the heading of a folded group.
  Inside a group the order is the board's (queue order or "Sort by"), and a
  card can be reordered only within its group; a drop from another column works
  as before. "Select all" takes folded cards too, and the action bar says how
  many selected tasks are hidden; a Shift range covers visible cards only.

- **PR blocked** (`#4637`): in a project with auto-approve and merge on approve
  both off, Mullion reads the PR of a task in Reviewing or Done and records what
  blocks it: red checks, a merge conflict or unresolved review conversations. Its
  card then shows **PR blocked** (in Done, instead of "PR open — needs merge"),
  with that line as the hover text. The task's detail writes it out, beside
  "Approve task" in Reviewing and as the reason a merge is waiting after
  approval, and links the PR's open alerts when only code scanning is red.
  Approve stays enabled. A recorded merge error is shown instead of the line, and
  a merged or superseded task never shows it.

- **Sort by** (Display menu, `#4387`, `crs.taskSort`): **Queue order** (the
  default), **Issue number** or **Time in status** (the age on the card). The last
  two take a direction, **Newest first** (the default; for issues, the highest
  number) or **Oldest first**. It changes what the board shows only: the stored
  order is untouched, so it **never changes which task is claimed next**, and
  cards keep their queue number. It sorts inside each status in every column,
  lane, stacked section and phone tab. Proposals still lead the backlog, running
  tasks still come before queued ones, and blocked stacks stay. A task with no
  issue number (or no timestamp) comes last in either direction, and equal values
  stay in queue order. It replaces the "Unblocks others" order while chosen.
  While the board is sorted, a token next to the filter tokens ("Sorted: issue
  number, newest first") removes it (no token on phone: use the filter sheet);
  "Clear all" leaves it. A drag cannot reorder a column or pick a place in the
  queue: the "Queued" divider is hidden, a claim dropped on a queued card goes to
  the back (on a running card, still to the front), and a move to another status
  appends the card there. A saved view from before this option means Queue order.
- **Group by** (Display menu, `crs.taskGroupBy`): None, **Epic** or **Project**.
  Grouped, the board becomes swimlanes, each with its own columns. An epic lane
  is titled `#N title` with a link to the issue and a progress bar — the epic's
  fetched `n/m closed` sub-issue counts (the same figure as the epic filter),
  else the epic task's own counts when that task is on the board, else the done
  share of its child tasks — and a final "No epic" lane. A
  card can be dragged as "Drag rules" says inside its lane, never into
  another lane (that would change its parent or project). The phone board stays
  flat. **Card density** (`crs.taskDensity`): Compact (default) or Comfortable.
- **Stacked when narrow** (`#3011`): when the board's own measured width has
  room for fewer than three lanes (under 540px: three 160px lanes, their gaps
  and padding), it lists one section per status instead: Reviewing, In
  progress, Ready, Failed (only while it holds a task), then Backlog and Done
  collapsed. Each header carries the count and a dot when a task in it needs
  you; a strip of the statuses on top jumps to one and opens it. The decision
  follows the board's width, not the device, so the fold's board stacks when a
  task opens beside it and goes back to lanes when the sidebar closes, and a
  narrow desktop window stacks too. The selected card stays in view across the
  switch (its section opens if it was folded) and travels to its new place;
  under reduced motion it fades in place. In stacked mode Group by is hidden
  (the sections are flat), so is the facets panel, Hide done leaves Done
  and Failed as headers only, and cards can still be dragged within a section
  and between Backlog and Ready while both are open.
- **Status list in the left rail** (`#3026`): in Tasks mode, from 700px, the
  rail's middle region lists the board's statuses (a count over a short label,
  a dot when a task there needs you), whichever layout the board shows,
  including lanes on a wide desktop. The board publishes the entries it
  derives from its filtered tasks (`boardStatuses` in the store), so the rail,
  the stacked sections and the strip agree under every filter. A tap, on the
  rail or on the stacked board's strip, raises the store's `statusJumpRequest`
  (status plus nonce): the stacked board opens that section and scrolls to it,
  the lanes scroll that lane into view. A request made before the board
  mounted is not replayed. The strip stays on the stacked board as well.
- **Phone** (`#2845`): the board is one lane at a time, picked
  from a strip under the board's own row (see "Board filters"): four joined segments —
  Backlog, Ready, **Active** (In progress, which holds the queued tasks, then
  Reviewing, stacked) and **Done** (Done, then Failed) — each with a count; it
  opens on the first segment holding a task that needs you (a dot marks each
  such segment, `#3014`), else on Active, then Ready, when they hold
  something; swipe between segments; and Hide Done & Failed removes the Done
  segment. From 700px the board is full size in Tasks mode (the old
  two-column variant in the tablet's navigator is gone, `#3016`). The phone keeps the same compact card, shows the
  filters in the filter sheet, ignores Group by (the board stays flat) and keeps
  empty columns as full columns rather than rails. Tapping a card opens its
  detail full-screen.
- Cards show the title; the linked **issue** number and the **PR** number as
  links to GitHub, the resolved agent name and the time in status; the owning
  **project** (always, since it is what tells one project's `#310` from
  another's); an `epic #N` tag, whose dot matches the colour of the card's left
  edge (a stable hash of the epic, one of `--lane-1…6`) and which links to the
  epic issue; and — nested directly on the card — its worker/review session's
  live status dot and label, which opens that session. A session whose
  id is still on the task but that's no longer live (killed or reaped)
  renders a muted "ended" chip instead. Status itself is the column a card
  sits in, not repeated on the card. The task the detail view is showing is
  ringed.
- A **host chip** on the card and in the task detail says where the task will run
  (`chosen · <host>` for a host picked in the task's Details, `needs <platform / host>`
  from its `Platform:` / `Host:` lines, `pinned · <host>` or `auto` from the
  project's placement mode, or `on <host>` / `on this machine` once a worker
  session exists). The card reads it from data already on the task, its worker
  session and its project, and it is absent on an install with no remote hosts.
  Before a claim, the Details panel's **Host** row also asks
  `GET /api/tasks/:id/placement-preview` where the worker would land right now
  (`→ <host>`, or "waits for a host" / "no eligible host", with the reason as
  its tooltip) — the same placement the claim runs, as a read, except for a
  failed task that still has a branch: that one is answered with the host its
  retry resumes on (see
  [Where a task runs](#where-a-task-runs-platform-host-and-capability)). It is
  a reading of the fleet _now_: load can move it before the claim happens.
- A `reviewing` task whose last review **approved** (and whose findings are
  ingested) shows a status strip — "Round N · approved, needs your approval",
  or why the sweep is holding it when the project auto-approves, the task has a
  PR and Task Master is on (the approve sweep's own gates; otherwise a human
  still has to approve) — instead of "returned to worker". The task row carries
  the derived `approvalState` (`awaiting-human` / `auto-pending` / `null`) and,
  for `auto-pending`, `autoApproveHold`: the reason code the sweep last recorded
  (`AUTO_APPROVE_HOLD_REASONS`, `src/shared/types.ts`; `null` before its first
  attempt), shown as one sentence. "once CI is green" appears only for
  `ci-pending`. Unreadable check runs or review comments also put the task on
  the needs-you list, and the sentence says it can be approved by hand. The
  code is cleared when the task's status or verdict changes, or once the PR
  poller reports a new head and a live read of the PR confirms it (the sweep
  checks every tick; the poller's cache can lag), and each attempt
  overwrites it. A new head's own reason appears at the next attempt (the
  sweep's backoff can delay that by up to 30 minutes). The task detail's
  Review section leads with the latest round (verdict and finding counts) and
  collapses earlier rounds.
- **Push notification when a human has to approve (#2252).** The same
  `awaiting-human` state sends one push, `Task #<id>: approved, needs your
approval` (generic on purpose, no title: a notification tray is outside the
  app's access control). It is sent once per verdict: the reconcile sweep
  `notifyApprovalsAwaitingHuman` records the announced `lastReviewVerdictAt`
  in `tasks.approvalNotifiedVerdictAt` before sending, so a restart or a
  carried approval stays silent and a new review of a new head commit
  notifies again. An `auto-pending` task never pushes (even if the auto-approve
  sweep keeps declining it, e.g. red CI; only the board shows that), and neither does a
  task on an install with Task Master off. At most 20 pushes per sweep.
- **Drag rules** (`#4217`): drag-and-drop uses its own
  `application/x-mullion-task` MIME type (not the session grid's
  `application/x-mullion-session`), so a task card can't be dropped into a
  terminal panel's dockview area. One rule (`dropAction` in
  `frontend/src/tasksBoard.ts`) decides both which columns highlight and what a
  drop does:

  | Card             | Dropped on              | Result                                  |
  | ---------------- | ----------------------- | --------------------------------------- |
  | Backlog or Ready | the other one           | Status change (to Ready: `…/place`)     |
  | Ready            | In progress             | Claim (`POST /api/tasks/:id/claim`)     |
  | Queued           | Ready                   | Unclaim (`POST /api/tasks/:id/unclaim`) |
  | Any but running  | its own column          | Reorder (`POST /api/tasks/:id/place`)   |
  | Anything else    | (running cards: always) | Refused                                 |

  **Where the card lands.** While a card is dragged over a list, a line marks the
  gap it will land in: above a card from its upper half, below it from its lower
  half. The card lands there whichever way it was dragged. When a filter hides
  cards, it lands next to the visible neighbour the line is drawn at: before the
  card under the line, or, below the last card shown, directly after that one.
  - No line shows directly above or below the dragged card, and a drop there
    asks the server nothing.
  - A closed blocked stack is one item. In an open stack each card counts, but a
    card from outside the stack shows above or below the whole stack at its
    ends; dropped between two members it takes that place in the order, while
    the stack stays together on screen.
  - In In progress the line appears only among queued cards. Above or on the
    running cards it sits at the "Queued" divider, which means the front of the
    whole queue.
  - In Backlog nothing lands among the proposals.
  - Where the board shows another order than the queue ("Sort by", "Unblocks
    others"), a move to another column highlights the column and shows no line.
    A refused drop shows neither.
  - A list scrolls while a card is held near its upper or lower edge.

  A claim by drag is the same claim as the button's, plus a place in the queue
  (`beforeTaskId`): the line's place; above or on the running cards (the column
  header included), or on the "Queued" divider, the front; in the empty space
  under the cards, after the last card shown. If the task it was to go before
  has started
  by then, it goes to the back. A refused claim leaves the card in Ready and
  shows the server's message. While Task Master is off, In progress takes no
  Ready card and the board says so during the drag. A blocked task can be
  dropped there: it waits in the queue with "Waiting for #N to close".

  Unclaim moves a queued task back to Ready, at the dropped position, unless it
  has started meanwhile (409, "This task has already started"). A queued retry
  keeps its branch, worktree and resume prompt, so claiming it again resumes the
  same work. The issue loses its `mullion-claimed` label. With auto-claim on, the
  board notes that auto-claim can queue the task again; move it to Backlog to
  keep it out.

  `boardOrder` has no GitHub representation, so it's editable regardless of
  status; for `ready` and `claimed` it is the queue order (see "Queue order"
  above). The phone shows one lane at a time, so a drag there moves a card within
  what is on screen; use the buttons to move it to another lane.

- Clicking a card opens its detail in the right sidebar's Tasks view (the
  board has no drawer of its own; see "The Tasks sidebar" below), and the
  board rings the selected card. The detail carries the worker session's
  embedded timeline and — when a review agent is configured — a distinct
  "Review" card with the review agent's own timeline, its captured findings
  text, and (once the task has auto-returned) a round indicator. From 700px
  every card, task chip and notification opens here (`#3011`). The phone shows
  this same detail full screen over the board, with its actions at the bottom
  (`#3014`); a task notification there still opens the full-screen docked task
  detail. Elsewhere a notification click opens the sidebar's detail, and the PR and issue
  chips in the GitHub and Git views show the task in the Tasks view too.
- Tapping an ad-hoc session in the strip under the board switches to
  Workspace mode and shows that session there (`#3011`).
- **The review checks the diff against the issue's Scope.** The reviewer
  reports each Scope checkbox as `met`, `partial`, `missing` or `deviated`,
  shown as a "Scope check" section in the review and on the PR. A `missing` or
  `partial` item sends the task back; a `deviated` one is accepted only when
  the worker declared the departure. The worker is asked to record each
  departure, skip, deferral and unrun check as a commit-body line starting
  `Decision:`, `Skipped:`, `Deferred:` or `Not run locally:`; Mullion lists
  those lines for the reviewer (to judge, not to trust) and in the PR
  description under "Worker decisions". Details:
  [`tasks-internals.md`](tasks-internals.md#review-agent-mechanics).
- **An issue can name a review focus.** An optional `## Review focus`
  section in the issue body (bullets until the next `##` heading, at most 12
  of 300 characters) is passed to the reviewer as "The issue author asks you
  to specifically examine", and the reviewer reports each bullet as `clear`,
  `finding` (backed by a finding) or `not-checked` in a "Review focus" section
  of the review and the PR comment. A `not-checked` entry is shown prominently
  in the notes but does not change the verdict; follow-up rounds re-check only
  `finding` and `not-checked` items. Use it for risky work — auth, transport,
  migrations, concurrency. Parsing lives in `src/services/task-review-focus.ts`.
- **Live updates (`#488`, ingest events added by `#490a`).** The board
  connects to `/ws/tasks` (`src/routes/ws-tasks.ts`) once on mount and
  refetches (debounced ~250ms) whenever an event arrives — a task moved
  by another tab or the reconciler, a webhook `closed` → `done` sync, or a
  genuinely new task appearing (whether ingested via webhook or the next
  poll sweep) all show up in ~1s instead of on the next poll tick.
  Deliberately a doorbell, not a data channel: every frame carries
  `taskId`/`projectId`/`kind`/`ts` (`TaskEvent`,
  `src/shared/ws-protocol.ts`), and only `transition` adds `from`/`to`. The
  other kinds are `ingested`, `blockers`, `hierarchy`, `dispatch`,
  `workflow-hold`, `nudge`, `setup` (sessions are refetched too), `project`
  (projects are refetched too) and `settings` (only the settings are
  refetched; `taskId` and `projectId` are 0 and no value is sent). The client
  also refetches the settings when the connection reopens after a drop and
  when a hidden page is shown again. It always refetches rather
  than patching a row from a payload, so the board can't drift from
  the server's own view. The board's existing ~60s poll (matching the
  watcher's own default sweep interval) stays as the fallback for whenever
  this channel is disconnected or reconnecting — it's additive, not a
  replacement. Unlike `/ws/github`, this channel has no subscribe
  handshake — a connection receives every task event install-wide the
  moment it opens, since the board is cross-project by design.

### Rounds

A task can run several rounds: the first implementation, then review fixes,
suggestions, CI fixes, PR comments, conflict fixes, a rebase or a retry. Each
round is a task session, and `session_usage` records what started it
(`frontend/src/lib/roundLabels.ts` holds the names).

- **Card.** The worker session strip names the round in place of "worker", for
  example "CI fix · Working". The status is cut first when space is short, and
  the tooltip adds the model. A session with no recorded round still reads
  "worker". The review strip is unchanged.
- **Task detail.** The **Rounds** section, above Timeline, has one row per task
  session, oldest first: round, agent, model, tokens, start time and how long
  the session ran, plus a total for the task. A row opens its session while
  that still exists. It reads `GET /api/tasks/:id/usage` when the section is
  open, and again when the task's sessions, status or Hermes run change.
- **Tokens** are new input (input plus cache writes), cache reads and output.
  They read "not recorded", never 0, when the transcript was never read or the
  agent is not Claude Code or Codex.
- **Duration** runs from the session's start to the moment Mullion ended it
  (`session_usage.ended_at`, set by a database trigger). It is left out when
  that moment is not known: a running session, a session from before this was
  stored, or one Mullion only later found gone (it exited by itself, the host
  rebooted, or its host was removed).
- **Hermes** reviews have no session. Only the task's latest run is stored, so
  at most that one appears, with no token count.

Sessions that no longer exist in the database take their rounds with them.

### Needs a human

A card is flagged "Needs a human" (card strip and task detail) when automation has
stopped and only you can move it. `tasks.needsHumanReason` says why:

- `cap`, `no-progress`, `finding-persisted` — the review loop stopped (round
  cap, a worker that came back unchanged, the same finding open twice).
  When a worker answering a review or **Send back** ends its round without a
  commit, no new review starts: the task waits for you with `no-progress`, and
  the task detail shows **The worker's last message**. **Re-review** reviews the
  same commit; **Send back** starts the worker again.
- `review-return-failed` — Mullion could not restart the worker for feedback
  waiting on it (review findings or suggestions, new PR comments, a failed
  check), five times with its host reachable. The card names the host. Use
  **Send back** to try again, or re-review or approve the task. While it is
  still retrying, the card says "retrying the worker", or that it is waiting for
  `<host>` while the host is unreachable (retried without limit). Retries are
  one minute after the first failure, doubling up to 15 minutes.
- `ci-unfixable`, `ci-still-red` — a CI check is red, re-running it did not clear
  it, and the card names the check. `ci-unfixable`: the worker was sent
  back for it and reported that no change to the PR can fix it (an upstream advisory
  with no patched release, an outside service down); its reason is on the card.
  `ci-still-red`: the worker pushed nothing and re-running the failed jobs did
  not clear it, or could not be done; the card says how many reruns there were. If the check is not required, **Approve** the task and use **Merge
  anyway** (it applies to that commit only; a new push voids it). If it is
  required, fix the cause on the base branch and update the PR's branch, which
  re-arms the task. The simplest way out of a flake: re-run the failed check on
  GitHub. Once every check on that commit passes, the park lifts on its own and
  the task carries on (re-review if its review was cut short, then auto-approve).
  When a red check's failed-job log (last 200 lines) reads as a timeout
  (`panic: test timed out`, a cancelled run) or an infrastructure failure
  (network, runner), the card says so ("CI timed out in internal/httpapi, likely a
  flake") instead of the generic text, and the task detail offers **Re-run failed
  jobs**. It calls GitHub's rerun-failed-jobs endpoint once per head commit and
  never runs on its own; a real test/lint/build failure keeps the generic text and
  no button. The cause is the park-time log's finding and is not re-read after a
  re-run.
- `code-scanning-alerts` — code scanning (the `CodeQL` check, or another SARIF
  tool's) is red on the PR, and nothing else is. The card names the check and the
  task detail links the PR's open alerts. The worker is not sent back: it cannot
  dismiss alerts, and alerts already open on the base branch cannot be fixed from
  the PR. Triage them on GitHub (fix, or dismiss as false positive), then re-run
  the check: once every check on that commit passes, the park lifts and the task
  auto-approves on the approval it already has. A new commit also re-arms the
  task.
- `ci-cancelled` — a CI check was cancelled (typically by a newer run
  in the same concurrency group) and never ran again (GitHub will not merge the
  commit while a cancelled check is required), and re-running its Actions run
  (up to twice) did not clear it, or GitHub refused the re-run, or the check is
  not an Actions run of the repository.
  Re-run the check on GitHub (or with **Re-run failed jobs** when the card names
  a timeout): the task approves itself once it passes. Pushing a
  new commit also re-arms the task.
- `merge-check-cancelled` — the same, after approval. The task stays `done` and
  no worker is started. While the merge waits, a cancelled check on the PR's
  current head, with no check red, is re-run by the merge sweep (both the
  `unstable` and the `blocked` merge state), with the same limit of two re-runs
  per head commit and the same three minutes between them as in review; a new
  head starts over. A workflow run that still has queued or running jobs is
  waited for, and a request GitHub could not be asked (rate limit, network)
  costs nothing. Meanwhile the task reads, for example, "Mobile CI was cancelled
  on GitHub; re-running it (1 of 2)". The task needs a person when the limit is
  used up, GitHub refuses the re-run, or the check is not an Actions run of the
  repository; the message names the check. **Re-run failed jobs** then asks once
  per head commit, on the PR's current head (which an automatic rebase may have
  moved past the reviewed one). The reason goes away with the merge error once
  the check passes, and the PR merges as usual.
- `review-inconclusive` — both review attempts (the first and the automatic
  re-run) ended without a verdict. Click **Retry review**, use `mullion review`
  or `request_review` from another session to dispatch a Hermes review for the
  task's PR, or review the PR by hand.
- `rebase-exhausted` — the PR conflicts with main and the auto-rebase budget
  (two attempts) is spent. Rebase it by hand, or **Reject** it: Reject resets
  the budget, so a fresh conflict can be auto-rebased again.
- `blocked-threads` — the merge is blocked on unresolved review conversations
  that Mullion did not open (a code-scanning bot, a reviewer). Mullion resolves
  only its own threads, so resolve these on GitHub. The card and the task
  detail name up to three of the open threads — author, `path:line`, the first
  line of the comment — and link each; a code-scanning annotation
  (`github-advanced-security`, or a comment linking `/security/code-scanning/<n>`)
  also shows its alert number and links the alert. When the thread list is
  unavailable (a fetch failure, or more threads than one page), only the generic
  line shows. The task detail (not the card, which makes no extra request)
  also loads, for an alert thread, the alert's rule id, severity and
  description, its `path:line` and CodeQL's message, the flagged code with
  three lines of context, and earlier dismissed alerts of the same rule (same
  path first, at most five, each linked, with reason, comment and who dismissed
  it) so a repeat false positive is recognisable without leaving Mullion. If
  the connected GitHub account could not later dismiss alerts (none connected,
  or a classic token without `repo`/`security_events`), a note says why.
  A **Dismiss…** button (shown while the account could dismiss; otherwise the
  note says why) opens an inline confirm that restates the rule and location and
  asks for a reason (`false positive`, `won't fix` or `used in tests`) and a
  required comment of at most 280 characters. Confirming re-reads the PR's
  threads and the alert on GitHub, dismisses only that alert (a different alert
  of the same rule is never touched), replies to and resolves its thread, records
  an audit line ("Dismissed #520 as false positive by <login>, <time>") and
  re-arms the merge. It is a human action in the dashboard only: no agent, CLI
  or MCP tool can dismiss an alert, and it uses your connected GitHub account,
  never the GitHub App. If the reply or resolve fails the dismissal still
  stands, and the audit line says the thread was left open.
- `pr-closed` — an approved task's PR was closed without merging, so nothing
  landed. The issue stays open (a comment says why, and `mullion-done` is
  removed). Reopen the PR and use **Merge now** (a hand-merge is noticed within
  hours even without a webhook), or, if the work is abandoned, close the issue and
  archive the task. Give up does not apply to a `done` task (Reject does: it sends the PR's task back to its worker, and clears the
  hold as it starts a new round). Landing the work still needs the PR reopened.
- `ci-status-stalled` — a check from another CI provider (Codecov's
  `codecov/patch`) stayed `pending` for over half an hour on a head whose own
  checks are all green, and Mullion's two attempts at re-uploading the coverage
  did not settle it. Nothing in the diff can fix it: the provider is the one
  that stopped reporting. Re-run the coverage upload by hand, or use **Merge
  now** to override the hold.
- `workflow-merge` — the base branch changed a workflow file the PR changes too,
  so GitHub lets Mullion merge it only with your approval of the workflow change
  and the App's Workflows: write permission, and one of those is missing. The
  merge error names the file. Merge it on GitHub, or send it back to rebase.

`rebase-exhausted`, `blocked-threads`, `ci-status-stalled` and `workflow-merge`
are merge holds that clear themselves when the cause goes away: the conflict or
the threads are gone, the status settles, the merge error changes, or the PR
merges. The first two are set whatever the task's status (`reviewing` or
`done`); the last two are set on a `done` task. `merge-check-cancelled` is one
too: it is set on a `done` task and clears once the check passes.

- `off-branch` — the task's worktree is not on the task's branch and could not
  be put back (another branch, diverged, behind, or an unfinished rebase or
  merge), so a commit there would not reach the pull request. Nothing is pushed,
  reviewed or started. The task detail names the commit and what to do; fix the
  worktree, then use **Retry** (a failed task) or **Send back**.
- `dirty-worktree` — the worker's changes are not committed: commit or discard
  them. A follow-up round already had commits past base, so it
  could leave `in_progress` with uncommitted edits still in the worktree. The
  worker is asked to commit its work and delete scratch files (twice, the same
  nudge budget as any other continuation). When those nudges are spent, or the
  session can no longer take one, the task moves to `reviewing` with this
  reason. Auto-approve sets the same reason after three consecutive dirty-tree
  refusals, and clears it once a later attempt finds the tree clean. Nothing
  is auto-committed.

### The Tasks sidebar

The right sidebar's **Tasks** view lists the followed project's active tasks
(running, needs you, reviewing, ready; backlog, done and archived tasks stay
on the board). Clicking a row opens that task's **detail inside the sidebar**,
status first, and the board rings the same task's card: the selection is
shared state (`selectedTaskId`), not something each surface keeps for itself.

A search box above the status chips narrows the list the way the board's search
does (`matchesText`), together with the selected chip. The chip counts follow it
(the header's count does not), and typing never changes the selected chip. The
text is the sidebar's own, not the board's, and is cleared when the project
changes.

The view has a rail button only while Task Master is on. With it off, a stored
or requested Tasks list opens the default view instead (`guardTasksView`, once
settings and server-info have loaded, so a cold start keeps the stored view); a
task's own detail still opens there, since Reject and Give up stay usable with
Task Master off. The fallback is not written back: the stored Tasks view comes
back on the next load once Task Master is on again.

The detail reads, top to bottom:

1. **Status**: the status badge, how long the task has been there, what waits
   on you, a step tracker (Backlog, Ready, In progress, Reviewing, Done;
   Claimed is shown as In progress) and one "Next:" sentence. A blocked task
   names its blocker there as a link.
2. **Review**: the latest verdict and finding counts, the round and
   auto-return count, the review phase, the approval mode, and the worker and
   reviewer sessions (each opens that session).
3. **Pull request**: the PR link and its CI, review and merge chips; they open
   the PR in the GitHub view.
4. **Actions**: the same per-status actions as under "Board actions" below.
5. **Details**: project, issue link, agent and the issue body (collapsed).
6. **Hierarchy**: the epic, sub-issue progress, and, for a blocked task, what
   blocks it and what else waits on the same task; for a blocker, what it
   blocks. Every task named there is a link that opens that task.
7. **Timeline**: the task's timeline, with the same Important / All / Custom
   filter as a session's.

Task, PR and issue detail share one layout (design record:
`docs/design/sidebar-boxes/mockup.html`, option B). The state blocks (status,
review, pull request, details; a PR's or issue's description) are cards, the
long lists (hierarchy, timeline, a PR's changes and conversation) are
rule-separated sections, and every title and body starts on the same left
edge, with the collapse chevron on the right.

The detail does not depend on the list: a backlog, done, archived or
other-project task opens too, and Back returns to the list with its filter and
scroll position. From 1100px the icon in the header pops the task out to a
docked panel; the rails bands below that do not offer it (`#3011`). **Approve** in the
sidebar (the task detail, and the task strip in a PR's or an issue's detail)
sits behind a confirm step: the first press arms it ("Confirm approve", with a
countdown), the second approves.

### Board actions

Every action below lives in the task detail (Claim/Approve/Reject/
Retry/Re-review/Give up), or is a delete/archive control reachable from the
same detail (Abandon, Archive/Unarchive). Claim, Approve, and Retry are
disabled (with an explanatory hint) whenever Task Master is off, since all
three spawn or promote autonomous work; Reject, Give up, Re-review, Abandon,
and Archive/Unarchive stay enabled regardless — see "Whether Task Master
runs at all" in the Safety envelope below for exactly which routes are
gated and why. The board and local CRUD (create/edit/drag/delete a
non-Abandon-path task) are not gated either way.

- **Claim** (`ready → claimed`) — a human clicking Claim, or auto-claim
  picking up a `ready` task, queues it; see "Lifecycle" above for how the
  queue and dispatch actually work.
- **Approve** (`reviewing → done`) — pushes the branch if needed, marks the
  draft PR ready for review (or opens one directly if no draft exists),
  closes the linked GitHub issue, and — with `mergeOnApprove` on — arms an
  async merge. See
  [`tasks-internals.md`](tasks-internals.md#task--pr-promotion) for the
  full promotion mechanics, and
  [`tasks-internals.md`](tasks-internals.md#merge-on-approve) for what
  happens after. A dirty worktree 409s the request rather than silently
  dropping uncommitted work. On a tracking epic with open sub-issues,
  Approve is advisory, not blocking — it 409s with a warning the task detail
  turns into a two-stage confirmation, and re-POSTing with `?force=true`
  closes it anyway. Approving over review findings asks too: when the last
  verdict is not an approving one and Mullion's own review conversations are
  still open, the task detail offers **Resolve them and approve**, **Approve and
  leave them open** and **Cancel**. Resolving posts one comment on the pull
  request saying a person approved with the findings open; other people's
  conversations are never touched. See
  [`tasks-internals.md`](tasks-internals.md#approving-over-open-review-findings-4647).
- **Superseded** (`reviewing → done`, automatic) — the task's PR was closed
  (or its auto-rebase ran) and the branch holds nothing beyond the base. The
  task is `done` with `endedSupersededAt` set: there is nothing to merge, so the
  card and task detail say "Superseded — PR closed, nothing to merge" with a
  link to the PR, offer no Merge now, Send back or Merge anyway, and
  `POST /api/tasks/:id/merge` is refused with a 409. The column is cleared if
  the task leaves `done` or records a merge. Tasks that ended this way before
  the column existed are not backfilled. No merge will close the issue, and an
  empty branch alone does not show the work landed, so Mullion closes it as
  completed only when the reviewed commit is in another merged PR into the
  default branch, or is already contained in that branch, and says which in a
  comment. Otherwise (or for a tracking epic with open sub-issues) the issue
  stays open with a comment saying why. Details:
  [`tasks-internals.md`](tasks-internals.md#superseded-tasks-and-their-issue-4338).
- **Done through another PR** (`done`) — an issue is often closed by a
  different pull request than its task's own: one stacked on it, or one whose
  review took the follow-up in. When another merged PR closed the issue and the
  task's PR is still open, the task gets `endedSupersededAt` and
  `supersededByPrNumber`, and the card and detail say "Done through #N" with a
  link. Its own PR is then compared with the current base branch. Merging it
  would change no file: Mullion closes it with a comment naming the PR that
  landed the work, and keeps the branch. It would still change files: it stays
  open, the text ends "#M still has changes to 1 file", and the task needs a
  person until that PR is merged or closed. A lookup or comparison that fails,
  or that GitHub cannot answer yet, closes nothing and is retried by a later
  sweep. An approved task whose own PR is closed with no change beyond its base
  ends the same way, without a needs-a-human flag; closed with changes left, it
  is flagged `pr-closed` as before. An issue closed by hand, with no merged PR,
  changes none of this. A `done`, `failed` or `cancelled` task shows an
  untaken external review run as "stopped", not "running".
- **Reject** (`reviewing → in_progress`) — sends the task back to the
  worker with the human's feedback text as its prompt. The worktree and
  session are left alone by default (the agent may still be watching); if
  the session already exited, a fresh one is re-seeded in the **same**
  worktree. Unlike an automatic auto-return round, Reject never spends
  `tasks.autoReturnRounds`. Reject also works on an **approved, unmerged** task
  (`done` with a PR that has not merged; the task detail calls it "Send back"):
  the merge request is dropped (`mergeRequestedAt`/`mergeError` cleared, and
  re-armed by the next approve), the worktree approve removed is recreated on
  the worker's host, and the task goes `done → reviewing → in_progress` with the
  feedback delivered to a fresh re-seed (the approving worker has usually
  exited). It is a human action: not gated on `project.autoApprove`, and it
  spends neither `autoReturnRounds` nor `postApproveCiFixAttempts`. It 409s,
  changing nothing, for a merged task, while a live auto-rebase owns the
  worktree, when the worktree cannot be recreated, or when the task's agent
  takes no seed prompt.
- **Retry** (`failed`/`cancelled → claimed → in_progress`) — queues a resume of a failed or cancelled task's preserved
  branch into a fresh worktree and spawns a new worker; see "Lifecycle"
  above for its own reservation mechanics. Only available when the task
  has a preserved branch (a task that failed before ever committing
  anything has nothing to resume — see "Known limitations" below). A task
  copy that a project merge superseded is refused with a **409** instead
  (issue #2292 — see "Merging two projects" below): another task owns the
  issue now, so retrying it would start a duplicate worker. A task the
  user merely archived is still retryable, and the retry un-hides it
  (issue #1015). A relabel that revives a label-lost task un-hides it too,
  and the watcher sync clears `archivedAt` on any archived `backlog`/`ready`
  task (Archive only accepts `done`/`failed`, so that state is a leftover);
  the task detail's actions show Unarchive for any archived task, and a manual Claim of an archived `ready` task un-archives it (auto-claim and merge-superseded copies still refuse).
- **Re-review** (`reviewing`, no status change) — `POST
/api/tasks/:id/re-review`, to run the review again on the current branch
  **without sending anything to the worker** — for a task stuck on
  `"inconclusive"` (a review agent that went idle with no reported error at
  all), a changes-requested verdict you disagree with, or a review made
  against a head that has since moved ("stale"). Any finished review (a
  non-null `lastReviewVerdict` whose findings were ingested) can be re-run.
  Kills the stale review session and clears the same four columns an
  automatic hourly re-arm sweep (`reannounceInconclusiveReviewsAfterGrace`,
  issue `#1345`/`#1346`) already uses, so a fresh review agent spawns on the
  next tick — as a follow-up round that reads the previous verdict, which
  stays until the new one overwrites it. No time grace and no rearm-count
  cap, since a human explicitly clicking this is a stronger signal than the
  sweep's own conservative heuristics; the rearm count only moves for an
  `inconclusive` verdict. **Deliberately not gated** on Task Master being
  enabled, the same reasoning as Reject/Give-up: a disabled install must
  not permanently strand a task stuck on `inconclusive`. Surfaced as a
  "Re-review" button in `TaskActions.tsx` (the task detail) whenever such a review exists; the PR card's Re-review enables on the same condition (`taskReReviewEligible`).
- **Give up** (`reviewing → failed`) — the other resolver of a `reviewing`
  task besides Approve/Reject, for "stop trying entirely." Closes a
  still-open draft PR. Not automatic on session exit, and ungated, the same
  as Reject.
- **Abandon** (delete, `?force=true`; issue `#1014`) — the escape hatch for
  a task Retry can't (or shouldn't) resume: a force-delete that additionally
  allows deleting a local `failed` task (previously not deletable at all)
  and a GitHub-linked `failed`/`done` task regardless of whether its issue
  is still tracked. For a GitHub-linked task, the `mullion-task` label is
  removed from the issue **before** the row is deleted — if that unlabel
  fails, the row is left untouched rather than risking the watcher
  re-ingesting the very issue the human just asked to get rid of. Once the
  row is gone, teardown is best-effort: any live worker/review session is
  killed, the worktree is force-removed (not the clean-check-gated removal
  every automatic cleanup path uses — the whole point of Abandon is to
  discard whatever's there), and the branch is force-deleted last. Both
  happen on the host the worker ran on, using that host's mapped project
  path. When that host has no mapped path, Abandon leaves the worktree and
  the branch in place (it does not guess a path) and still answers `204`;
  only a server-side warning records the skip. A
  leftover session/worktree/branch after a teardown failure is a cleanup
  gap, not a correctness problem, since the task row itself is already
  gone. Abandon also attempts to delete the `mullion/task-*` branch on
  origin after confirming the branch has no open PR. When the host's connection drops after the worktree removal or the
  branch delete was sent, that step may or may not have run: the response is
  then a `200` with `{ outcomeUnknown, message }` (instead of the usual `204`)
  and the UI shows the message as a toast. Only offered for `failed`/`done` tasks — never one with a live
  in-flight worker.
- **Archive / Unarchive** (issue `#1015`) — `POST`/`DELETE
/api/tasks/:id/archive`, orthogonal to `status`, not a transition: hides a
  finished (`done`/`failed`/`cancelled`) task from the board's default view without
  touching its status, its PR linkage, or anything that branches on
  `status === "done"`. A "Show archived" setting in the board's Display menu
  (persisted client-side, `crs.taskShowArchived`) reveals them again; an
  archived task is excluded from the column counts too, not just hidden —
  unlike "Hide done" above, which only collapses the column visually.
  Restricted to `done`/`failed`/`cancelled` for the same reason Abandon's force-delete
  is: archiving an in-flight task would hide it from the board while its
  worker keeps running (and holding a concurrency slot), or from the person
  whose approval it's waiting on. Unarchiving clears only `archivedAt`,
  never `mergedAt` — the latter is a fact about the PR, not something
  unarchiving undoes. `POST /api/tasks/archive-merged` is the bulk
  companion — an optional `{ projectIds? }` body, capped and rate-limit-
  aware the same way `clear-done` is — for backfilling tasks that merged
  before this feature existed, or that the reconciler never itself observed
  merging (`mergeOnApprove` off, so nothing armed `processMergeRequests`
  against them); it only archives a `done` task with a PR that GitHub
  confirms actually merged, gated on `mergedAt IS NULL` (not just
  `archivedAt IS NULL`) so a manual Unarchive of an already-merged task
  sticks instead of being silently re-archived on the next run.

### Selecting several tasks

**Select** in the board's filter row (on the phone too) turns on selection mode:
each card shows a checkbox, a click anywhere on a card toggles it instead of
opening it, and dragging is off. Ctrl/⌘-click on a card starts the mode with that
card.

**On a touch screen or with a pen**, hold a card for half a second without
moving and let go: the mode starts with that card, and tapping other cards adds
or removes them. The card is outlined (and the device vibrates, where the
browser can) once the hold is recognised. Moving more than 10 px drags the card
instead, and a drag that moved never ends in selecting. It works on running
cards and proposals too. Scrolling, swiping between the phone's lanes or a
second finger cancels it, and a hold on a link or button in the card keeps its
own behaviour. A mouse uses Ctrl/⌘-click.

Neither the hold nor the drop line has been tried on a real or emulated
**Android** or **iOS** device yet: both are covered by tests that replay the
events those browsers are documented to send.

Shift-click takes the range within one column, as shown. **Select all**
takes every task the current filters show, cards in closed blocked stacks and
folded sections included (not the columns "Hide done" folds); each column header
has the same for its column. A task a filter change hides, or one that leaves the
board, leaves the selection, so an action never touches a hidden task. The
phone's lane strip is navigation, not a filter: a selection spans its lanes.
**Escape** or **Done** ends the mode.

While something is selected, a bar under the board shows the count and the
actions: Claim, Back to Ready, Move to Backlog, Move to Ready, Do next,
Remove Do next, Bottom of queue, Set worker, Set reviewer, Set model, Set host, Retry and
Archive. Each names how many selected tasks it applies to ("Claim 8 of 10") and
is off at 0, by the same conditions as the single-task controls
(`frontend/src/taskActionRules.ts`). Set model needs the tasks to share one
worker agent; Set host needs more than one host. Archive, and any action on more
than 20 tasks, asks first.

Actions go through the single-task routes, so a batch gets the same answers one
task would: Claim one at a time (prerequisites before what needs them, then board
order), the rest at most four at once. **Stop** ends the run after the requests
in flight, and so does leaving the board (a notice says how far it got). A batch
that meets the server's rate limit waits and goes on. One failure stops nothing else; the bar then says "N done, M skipped,
K failed" with the server's message for each, and the failed (and not yet run)
tasks stay selected.

A claim that includes blocked tasks reads
`GET /api/tasks/prerequisites?taskIds=…` (at most 100 ids per request; the list
is merged, each entry once, without the requested tasks) and shows the
prerequisites dialog once. Ticked ones are queued first; a task whose ticked
prerequisite could not be queued is not claimed.

**Bottom of queue** sends `POST /api/tasks/move`
(`{ taskIds, to: "bottom" }`, 1 to 500 ids): in one transaction the tasks move to
the bottom of their own status, keeping their relative order. In `ready` and
`claimed` they lose a hand-placed position and go last within their group (see
"Queue order"). The queue is one over all projects, whatever the filters show.
Only `ready`, `backlog` and `claimed` tasks move; others come back as skipped.
**Do next** and **Remove Do next** send one `do-next` request per task, one at a
time in the shown order. None of these routes is gated on Task Master.

### Merging two projects

When a duplicate project is merged into its same-repo survivor (issue #2232, see
[`multi-host.md`](multi-host.md)), its tasks move with it and the `(projectId, issueNumber)`
unique index decides what happens on a clash:

- a **live** duplicate task (`claimed`, `in_progress`, `reviewing`) moves and **replaces** the
  survivor's copy of that issue; the survivor's copy is archived with its `issueNumber` cleared
  (NULLs do not collide, and its history survives), and `failureReason` notes the replacement;
- any other duplicate task whose issue the survivor already tracks is archived the same way;
- tasks with no clash (including local, issue-less ones) just move.

The task board is told with an `ingested` event per moved task, so it refetches.

**A superseded copy is off the board for good** (issue #2292). The losing copy is marked
`tasks.supersededAt` — a durable fact, not a view state: another task owns the issue now, so
this copy must never start a worker of its own. Three things follow:

- it is never **claimed** — a superseded copy is refused while archived (issue #2291; a manual Claim of any other archived `ready` task un-archives it), and the
  auto-claim sweep skips archived rows;
- it is never **retried** — `POST /api/tasks/:id/retry` answers **409** for it, because a retry
  resumes the copy's preserved branch and would spawn a second worker for work the surviving
  copy already owns. The refusal survives Unarchive (which clears only `archivedAt`): unhiding
  a row does not undo the fact that a merge superseded it;
- it is never **promoted** — `preparePromotion` (`task-promote.ts`, shared by `openDraftPRForTask` and the approve-time `promoteTaskToPR`) refuses a task with
  `supersededAt` set, so a superseded copy can never open a PR for an issue another task owns
  (its cleared issue number would leave the PR without a `Closes #N` line);
- a survivor's copy that was **live** when it was replaced (issue #2522) is stopped: it moves to
  `failed`, its worker and review sessions are killed (`killSession`), and its worktree is
  removed the way a failed task's is — `removeWorktreeIfClean`, clean-check-gated, leaving the
  **branch** alone so the committed work is not lost. The board gets the same `ingested` event;
- any non-`done` superseded copy (live, `ready` or `backlog`) ends as `failed`; one that was
  still `ready`/`backlog` simply leaves the queue. Installs that merged _before_ issue #2291 are normalized by a one-off migration
  (drizzle `0104`), which moves their superseded-but-still-queued copies to `failed` too — they
  were never claimable, but they did show up as claim-less "ready" rows in the archived view.
  The migration finds those copies by their **merge signature** rather than by their archived
  state: a row a merge superseded has no issue number left, and still carries the `html_url`
  only a GitHub-linked task has. That matters because Unarchive clears only `archivedAt` — an
  unarchived superseded copy is claimable, and must not be left sitting in `ready`.

## Factory stats

The **Stats** button on the board, next to the worker slots, opens a page that
adds up every merged task. Where the toolbar has no room for the button (a
narrow board) it is in the worker slots panel, and on the phone it is in the
**More** sheet. It offers 7 or 30 days and one project or all, starting with the
board's project when exactly one is filtered; no other board filter applies. It
loads when opened and when a choice changes, and does not poll. The numbers come
from `GET /api/tasks/stats?days=7|30&projectId=&timeZone=`.

A task belongs to the day its `merged_at` falls on in the reader's time zone,
archived tasks included. The period is the last 7 or 30 calendar days, today
included, so today is still filling up. The "previous" numbers cover the same
number of days just before it. A change is shown only when both periods have
data, and for a median only when each rests on at least 5 tasks. With fewer
than 5 tasks the page shows the task count instead of a median.

| Number                     | What it is                                                            | Left out                                                                                        |
| -------------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Merged per day             | Merged tasks, one value per day; the headline is the period's average | —                                                                                               |
| Waiting time               | `queued_at` to the task's first session (median, p90)                 | tasks with no session, never queued, or queued again (a retry) after the first session          |
| First start to merge       | First session to `merged_at`                                          | tasks with no session                                                                           |
| Last review start to merge | `reviewing_at` to `merged_at`                                         | tasks never reviewed                                                                            |
| Merged with no fix round   | Share whose automatic round counter is 0                              | —                                                                                               |
| Had a suggestions round    | Share with a session started for suggestions                          | tasks with no usage record                                                                      |
| Tokens per merged task     | Median of each task's sum over its sessions                           | tasks with no session, or with a session that has no usage record or whose usage was never read |

The first start is the earliest session of the task, because `claimed_at` is
set again every time a task goes back to a worker.

The fix round counter goes up when a task returns to a worker for review
findings, a red CI check or PR comments, and when a suggestions round asks for
another review. Conflict and rebase rounds, plain suggestions rounds (unless the
worker asks for a re-review), retries and a human's **Send back** do not raise
it.

Tokens keep **new input** (input plus cache writes), **cache reads** and
**output** apart. The shares by round type and agent are shares of new input
plus output, over the same tasks as the medians. Usage is recorded for
`claude` and `codex` only, so a task with a session of another agent counts as
unknown, not as zero. An external Hermes review has no session and no tokens.

## Agent selection

Two independent choices are resolved per task, most-specific tier wins:

**Worker agent** (which agent actually claims and works the task):

1. The issue body's own `Agent: <name>` line (e.g. `Agent: codex`).
2. The owning project's `defaultAgent` setting (Project Settings' Default
   Agent dropdown, or `projects.defaultAgent` directly).
3. The install-wide `settings.taskMaster.defaultAgent` (Task Master Settings'
   Default agent — independent of the terminal launcher's own default, which
   only drives the launcher).

**Review agent** (the optional reviewer — see
[`tasks-internals.md`](tasks-internals.md#review-agent-mechanics)):

1. The task's own `reviewAgent` (set when it is created or claimed).
2. The issue body's own `ReviewAgent: <name>` line.
3. The owning project's `defaultReviewAgent` setting.
4. The install-wide `settings.taskMaster.defaultReviewAgent` (Task Master
   Settings' Default review agent). When unset, or explicitly `"none"`/empty,
   no review agent is spawned and a human reviews directly — today's
   unchanged default behavior. **The issue body's own `ReviewAgent: none` or
   `ReviewAgent: false` (strict lowercase compare, in
   `task-agent-resolve.ts`'s `resolveReviewAgentCommand`) also disables
   review outright, independent of the settings tier.** A review agent remains an additive,
   advisory feature; both tiers just let an operator engage (or disengage)
   one for every task without configuring it per project.

   **`hermes`** is also accepted at every tier: the review then runs on Hermes
   instead of a CLI session (see
   [Hermes as the review agent](tasks-internals.md#hermes-as-the-review-agent)).
   It needs Settings → Review relay → "Task Master reviews"
   and a stored Hermes URL and key; until then the routes refuse it, and a
   stored `hermes` resolves to no reviewer (a human reviews) rather than to
   another agent. In the UI, `Hermes` appears in the three review-agent
   pickers (the task detail, the project modal, Settings → Task Master's
   Default review agent) only while that switch is on and the relay has a
   Hermes URL; a stored `hermes` still shows as "Hermes (Task Master reviews
   off)" after the switch is turned off. Hermes is not a model CLI, so
   Settings → Models never lists it: its model is Review relay → Review
   policy → Model.

   The task detail's Agent and Review agent pickers show the effective choice in
   resolution order: a task value, else the issue body's `Agent:` /
   `ReviewAgent:` directive (the unset entry then reads "<agent> (from
   issue)"; for ReviewAgent, `none`/`false` reads "None (disabled) (from
   issue)"), else
   "Project default (<x>)". The server computes this (`issueAgent`,
   `issueReviewAgent` on the task); an unknown name falls through to the
   project default. A directive `ReviewAgent: hermes` while Hermes is
   unusable resolves to no reviewer, so it reads "None (disabled) (from
   issue)", unlike a stored `hermes`, which shows as "Hermes (Task Master
   reviews off)".

   **Changing the reviewer after the claim.** A claim locks the task's worker
   agent, worker models and host, but not its reviewer: the reviewer is resolved
   again at every review start. While a task is `claimed`, `in_progress` or
   `reviewing`, `PATCH /api/tasks/:id` accepts `reviewAgent` and
   `reviewerModel` (a request that also names a locked choice is refused whole),
   the task detail's **Edit** opens the Reviewer part alone, and the board's
   "Set reviewer" batch action applies. While a review is running or starting
   the change is refused with a 409: wait for the review or stop it. A review
   held for its provider's usage limit does not count as running. Saving does
   not start a review: the next one uses the new reviewer, whether that is
   **Retry review** or the next automatic one. So a reviewer that cannot run
   (its CLI does not start on the task's host, its provider is at its limit)
   can be swapped for another, Hermes included, and then retried.

   This becomes load-bearing, not just advisory, once a project's
   `autoApprove` setting is on (see
   [`tasks-internals.md`](tasks-internals.md#auto-approve)): auto-approve's
   gate requires an ingested approving verdict (`approved` or `approved-with-suggestions`), which only exists if a review
   agent actually ran. No review agent configured on a project means that
   project's tasks can never auto-approve, by design — the same "opt-in, no
   global default" posture above, just with a consequence attached now.

Both directives are matched case-insensitively on their **key** on their own
line (a document that merely _mentions_ "Agent: claude" in prose isn't picked
up), but the **value** is compared case-sensitively against the `KNOWN_AGENTS`
allowlist (`agent-detect.ts`). `Agent: Claude` matches the
line, then fails the allow-list and falls through to the next tier with a
warning — easy to misread today's wording as "any casing works." An
unrecognized agent name at any tier is logged and falls through to the next
tier rather than failing the claim — a typo in an issue body shouldn't block
autonomous pickup, and neither should a stale project setting.

**Model directives.** A Task Master worker or review spawn accepts three
additional issue-body directives, all matched case-insensitively on the
**key** (same shape as `Agent:` above) but case-sensitively on the value
against an allowlist. **`Model:` works for every CLI** — claude-code, codex,
and agy resolve it as a bare `--model` value (`resolveCliModel`/
`validateCliModel`, `task-model-resolve.ts`, a strict charset allowlist with
no whitespace/quotes/`$`/backticks/leading `-`); opencode resolves it (along
with `Reviewer-Model:`/`SmallModel:`) as a `provider/model` string
(`resolveOpenCodeModel`/`validateModel`) instead. `Reviewer-Model:` also
works for every CLI (claude-code/codex/agy take a bare `--model` value;
install-wide, `settings.<cli>.reviewerModel` backs it). `SmallModel:` works
for opencode (`provider/model`) and claude-code (a **full model id**, e.g.
`claude-haiku-5-5`, exported as `ANTHROPIC_DEFAULT_HAIKU_MODEL`; install-wide
via `settings.claudeCode.smallModel`). A model _alias_ (`haiku`, `sonnet`,
`opus`, `opusplan`…) is ignored there — that variable is what the `haiku`
alias itself resolves to, so an alias would point it at itself and break every
haiku-backed Claude Code feature (issue #2032); an explicit alias in a session
request is rejected. Silently inert for codex/agy, which have no small-model
setting wired up.
`commandIsOpencode`/`commandModelCli` (`hook-adapters/index.ts`) are what
each spawn site checks to pick the right resolver.

1. `Model: <value>` — the primary model for the worker (and, independently,
   the review agent — see
   [`tasks-internals.md`](tasks-internals.md#review-agent-mechanics)).
   Falls back to the CLI's/opencode's own default if unset.
2. `Reviewer-Model: <value>` — the reviewer's model (`provider/model` for
   opencode, a bare name for the other CLIs). Falls back to `Model:` if
   unset, then to the install-wide reviewer model, then the implementer
   default. A task's recorded worker model (`tasks.model`) never overrides
   the reviewer's resolution.
3. `SmallModel: <value>` (opencode and claude-code) — the model used for
   small/fast operations (e.g. title derivation in #761). For claude-code it
   must be a full model id — an alias like `haiku` is ignored (see above).
   Falls back to the install-wide small model, then the CLI's own default, if
   unset.

**Models per round.** `taskMaster.roundModels` (Settings → Models, each agent's
"Task Master rounds" part) gives a follow-up round its own worker model per
agent, for the `suggestions`, `ci`, `conflict`, `rebase` and `pr-comment` rounds,
for example `{ "suggestions": { "claude": "sonnet" } }`. An empty value reads
"Same as implementer", for opencode too. It sits below the task's
model override and the issue's `Model:` line and above the install-wide
default. It is empty by default. A claim, a Retry, a Reject and a
review-feedback round use the usual model. The `feature` entry ("Feature build")
is different: it is the model of a [feature build](#feature-builds)'s
orchestrator, on its first round and on every later one, above that round's own
entry.

**Task-level choice (top tier).** The task detail panel's model controls
(implementer, reviewer, and — for opencode and claude workers — small model)
are stored on the task (`model_override`, `reviewer_model`,
`small_model_override`) and outrank every directive above, then the project
default, then the install-wide default. Picking "Default" clears the choice.
A choice is bound to an agent family: changing the agent (in the panel, or at
claim/retry time) to another family clears it. Picking a model also records
the agent that will run it (`agent` / `review_agent`, so the Agent dropdown
flips from "Default" to that agent): later changes to the issue body's
`Agent:` line, the project default or the install default no longer move the
task until the agent is reset. For the same reason an explicit `agent: null`
(or `reviewAgent: null`) sent in the same PATCH as a model is ignored. A retry runs with the chosen
model. A small-model choice only reaches the reviewer when worker and
reviewer run the same CLI family.

opencode's `<provider>/<model>` format accepts **more than one slash**, e.g.
`openrouter/anthropic/claude-sonnet-4-5` — the format check requires
non-whitespace content on either side of the first and last `/`, not exactly
one slash. Roughly 60% of the live catalog on the reference install has two
slashes (a routing prefix in front of the underlying provider/model pair).
An unrecognized model value at any tier is logged and falls through with a
warning — same posture as `Agent:`.

The resolved worker command is recorded once, at claim time, on the task's
own `agentCommand` field — so the task board can show which agent actually
ran a task without re-deriving precedence after the fact (the issue body,
project setting, or global default could all have changed since).

## A queued task that cannot dispatch

A claimed task waits in the queue (`claimed`) until a worker slot is free and a
dispatch attempt succeeds. When an attempt fails — the placement host is
unreachable (`could not resolve the base ref on host X: …`), git cannot cut the
worktree (`worktree creation failed on host X: …`), or a required host is not
eligible yet — the task stays queued and is retried with a growing delay (a
held task waiting for its required host is simply re-checked every poll tick).
The reason is not hidden:

A task also waits, without any of this, when its hosts have no room: every
eligible host is at its **Max task workers** limit, or is
[overloaded](multi-host.md#overloaded-hosts). It keeps its place in the queue,
the card shows `Waiting for a free worker slot on <host(s)>` (for an overloaded
host followed by why, such as
`(host desktop is overloaded: starting a program takes 4 s)`), and the wait
never counts toward the 6-hour give-up below.

- **Board card and task detail** show "Not dispatched yet (3h ago): …" in a
  warning tone with a clock icon — distinct from the red triangle a terminal
  `failed` task gets, because the task is still being retried. "(3h ago)" is
  how long the current run of failures has lasted.
- The notice disappears as soon as the task dispatches.
- **It does not retry forever.** After **6 hours** of continuous failure the
  task is failed (`via: dispatch-give-up`) with
  `gave up after 6h of failed dispatch attempts — last: <reason>`; the usual
  recovery (`failed → ready`) applies. Retry has nothing to resume at that
  point, since no worktree was ever cut, so it does exactly that: it resets
  the task to `ready`.
- **One more wait is exempt from the 6-hour give-up**, besides the wait for
  room on a host described above: a _retry_ waiting for its
  original host because the preserved branch is **confirmed to be on that
  host and not on `origin`** (`#3194` — there is nowhere else to run it).
  Failing it would throw the work away without freeing anything. Such a wait
  shows the same "Not dispatched yet: …" notice, names the host it waits for,
  and offers **Start fresh** (see the `failed → in_progress` bullet above).
  The exemption is narrower than that affordance: **Start fresh** is offered
  for every wait of that kind, but only a wait whose branch is _confirmed_ to
  be on that host is exempt from the give-up — a wait whose branch is safely
  on `origin`, or whose `origin` state could not be confirmed at all, is an
  ordinary placement wait: the 6-hour give-up applies to it, and it keeps the
  preserved branch (a later **Retry** resumes that branch instead of cutting
  a new one).
- **The exemption lasts as long as the wait does** (`#3232`). A later check
  whose lookup could not be made (a 502, a rate limit, a token that went
  missing, a repository that cannot be resolved) says nothing about the
  branch, so it does not withdraw the confirmation — the give-up would
  otherwise fire on the _lookup's_ failure, against the original clock, and
  the task would be failed the moment GitHub had a bad minute, throwing away
  a branch that is provably on the host the retry waits for. The card says
  both things while that lasts: the branch is confirmed missing from
  `origin`, **and** the latest check could not confirm it. The exemption ends
  with the wait — the retry starts (on the original host or on a replacement
  one), or the operator starts the task fresh — and it also ends early when a
  later check positively confirms the branch **is** on `origin`: the work is
  on `origin` then, so failing the task would no longer throw it away, and the
  wait is an ordinary placement wait again (the 6-hour give-up applies to it).

## Where a task runs: `Platform:`, `Host:` and `Capability:`

By default Task Master places each task's worker by load (see
[multi-host](multi-host.md#automatic-placement)): a `pinned` project runs on
its own host, an `auto` project on the least-loaded host that has a checkout.
A task that needs something host-specific — Xcode, the iOS Simulator, a
macOS-only spike — can require it in its issue body:

```
Platform: darwin
```

```
Host: 3f2a9c1e-…
```

- `Platform: <os>` — any eligible host of that platform (`darwin`, `linux`,
  `win32`; matched case-insensitively). `Host: <host id>` — exactly that host.
  Give both and both must hold ("this host, and it must be a Mac").
- `Capability: <name>[,<name>…]` — the host must report every named capability
  (`xcode`, `android-emulator`; lower-cased, no spaces after the comma). It adds
  to the project's own capability requirement (**Edit project → Placement**), so
  one iOS task in a mixed project can say "needs Xcode ready" without
  constraining the whole project. It combines with `Platform:`/`Host:` or stands
  alone (any host with the capability). A host that has not reported its
  capabilities yet is not excluded; a host known to lack one is. A name that is
  not a known capability is refused at claim time naming it.
- Matched like the other directives: key case-insensitive, alone on its line,
  one-word value, first match wins (so a `Host: localhost` line in plain prose
  _is_ read as the directive; the refusal names the line it came from,
  and a line behind a `- ` bullet or `> ` quote prefix is not matched). Lines
  inside a fenced code block (``` or ~~~) are ignored by every directive
  (`Host:`, `Platform:`, `Capability:`, `Agent:`, `Model:`, `Manual:`, `Priority:`, ...), so a quoted
  snippet or HTTP example is safe; an unterminated fence ignores the rest of
  the body. A value no host reports (`mac` instead of
  `darwin`) matches nothing and is refused naming it.
- **It is a hard requirement.** Only an _eligible_ host qualifies — online, not
  parked, reporting its capacity, and with a path for this project (the
  project's **Also lives on** setting, `hostCwds`) or, for a Git project, able
  to clone it (the host has projects roots; the task waits while Mullion clones
  it). It works for a `pinned` project too. A task with neither directive is placed exactly as before.
- **When no host qualifies, it depends on why.**
  - A host that _could_ match exists — it is registered and has the project's
    path (or can clone it), but is offline, parked, or has not reported its capacity yet (a Mac
    that is rebooting or asleep) — so the task **waits**: it stays queued
    (`claimed`), the card shows "Not dispatched yet: …" with the reason, and it
    starts within one poll tick of the host becoming eligible. If it has been
    waiting **6 hours** it is failed with that reason (see
    [A queued task that cannot dispatch](#a-queued-task-that-cannot-dispatch)).
  - Nothing could ever match — no host of that platform is registered, or none
    has a path for this project or can clone it — so the claim is **refused** at once: the task
    goes to `failed` with the reason on it (visible on the board and synced to
    the issue), and nothing is run on a host where it would just break. Fix the
    host (register it, add the project's path or a projects root on it), then move the task back to
    `ready`.
- **Choosing the host in the task's Details.** **Edit** on a task that has not
  been claimed yet (backlog, ready, failed — the same rule as its agents)
  offers a **Host** picker. A failed task that still has a branch is the
  exception: its Retry resumes that branch on the host it ran on, so it offers
  no picker (start it fresh to place it anew). The placement preview says the
  same: for that task it names the host the retry resumes on, not a fresh
  claim's host. A chosen host (`hostOverride`
  on the task, `PATCH /api/tasks/:id`) takes the place of the issue's `Host:`
  line; its
  `Platform:` and `Capability:` lines still apply, so a choice that cannot meet
  them is refused naming both. It is the same hard requirement as `Host:`: the
  host has to be eligible, and the task waits or is refused exactly as above.
  "Project default" clears it. Deleting the host clears it too.
- The chosen host runs the whole task: the worktree is cut and the base ref
  resolved there, and the reviewer, the rebase worker and Retry join the
  worker's host. The requirement is recorded on the task
  (`placementRequirement`, in `GET /api/tasks`) and the placement reason
  ("placed on platform darwin at the task's requirement — …") on its session, so
  a past placement can be explained.
- The target host needs an agent build new enough to serve the task routes
  (see [Known limitations](#known-limitations)).
- `Platform: darwin` only guarantees a darwin host, not a working iOS or
  Android toolchain on it — add `Capability: xcode` to require a host that
  reports Xcode ready; see
  [Preparing a Mac to build mobile tasks](../deploy/README.md#preparing-a-mac-to-build-mobile-tasks).

## Configuring Task Master

Every control in the safety envelope below except the runtime pause has two
layers: a **deploy-time env default** and an optional **Settings override**
that supersedes it at runtime, without a restart — the same
default-with-override contract `PROJECTS_ROOTS`/`settings.projectRoots`
already has for project discovery. Settings → Task Master shows and edits
the **effective** value directly; a "Reset to environment defaults" button
clears every override back to whatever `.env` says. An install that never
opens that section behaves exactly as it always has, driven entirely by env
vars.

Two exceptions stay env-only, shown read-only in the Settings section:
`MULLION_TASK_LABEL` (changing it mid-flight would orphan every
already-labeled GitHub issue, with no migration path — it's effectively
deploy identity, not a preference) and `MULLION_TASK_POLL_INTERVAL` (a
GitHub rate-limit tradeoff nobody tunes from a browser).

Even **whether Task Master runs at all** is now a runtime toggle:
`MULLION_TASK_MASTER_ENABLED` is only the deploy-time default for
Settings → Task Master's "Enable Task Master" switch — no restart
required. Each consumer picks it up on its own schedule: the claim/
approve/reject endpoints re-resolve it per request (immediate), the
watcher's GitHub ingest + auto-claim on its next poll tick (up to
`MULLION_TASK_POLL_INTERVAL` seconds), and the task reconciler on its next
tick of `settings.sessions.reconcileIntervalSeconds` (30s default) — though
the reconciler's own safety-net work (budget enforcement, progressing
already-claimed tasks) runs regardless of this toggle either way, see the
Safety envelope table below.

## Safety envelope

Each control below is a runtime Settings override on top of a deploy-time
env default; see [`configuration.md`](configuration.md) for the
authoritative description of each env var — this table's own job is
mapping each one to its Settings key and explaining what it actually gates.

| Control                               | Setting (overrides the env default)                                                                             | Env default                                                                          | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Whether Task Master runs at all       | `settings.taskMaster.enabled`                                                                                   | `MULLION_TASK_MASTER_ENABLED` (`false`)                                              | Gates every _new_ piece of autonomous work: the watcher's GitHub ingest + auto-claim, the claim/approve/retry endpoints (all refuse with 403/501 while off), and the reconciler's `in_progress` → `reviewing` transition itself (which includes spawning the review-agent session) — a finished session while disabled is left in `in_progress` instead, still reachable by the budget force-fail below, and transitions normally on the next tick once re-enabled. **`reject`/give-up/re-review are deliberately NOT gated** (Hermes review, PR #480, fourth pass; extended to give-up by `#483` and to re-review by `#1345`): they're the only routes that can act on an already-`reviewing` task, so a task that reached `reviewing` before the toggle flipped off — the one case the transition-gate above can't prevent — still has an escape hatch instead of being stranded until re-enabled; `approve`/`retry` stay gated since they create a real PR/spawn a real session. Does **not** gate an already-in-flight task's own budget enforcement or `in_progress` status sync to GitHub — that stays a safety net regardless. The local task board (create/edit/drag/delete) works regardless too, as does Abandon/Archive.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Max concurrent autonomous workers     | `settings.taskMaster.maxConcurrent`                                                                             | `MULLION_TASK_MAX_CONCURRENT` (`2`)                                                  | Only tasks in `in_progress` count against this cap (a feature build counts its working sessions instead, see "Worker slots of a feature build") (task-claim queueing, rate-limit-storm fix) — `claimed` is the queue, and `reviewing` never held it. `dispatchClaimedTask`'s own transactional reservation (count `in_progress` + flip `claimed → in_progress`) is the sole correctness authority for a fresh claim; a queued Retry reserves the same way in `dispatchQueuedRetry` (see "Lifecycle" above). A manual claim, auto-claim, and Retry are all cap-checked, so this is an actual ceiling on live workers, not a soft throttle — it's just no longer a ceiling on how many tasks may be QUEUED, which is unbounded by design (that's the whole point: a manual claim past capacity queues instead of 429ing). `reviewing` deliberately isn't counted either, even though it can hold a live review-agent session and an open draft PR.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Max task workers per host             | `hosts.maxConcurrentTasks` (Settings → Hosts → "Max task workers"; `PATCH /api/hosts/:id`)                      | — (no env equivalent; default none)                                                  | A second gate on top of "Max concurrent autonomous workers", for what one machine cannot share: CPU, RAM, disk and build parallelism. `NULL` (empty in Settings) means no per-host limit, which is every host until an operator sets one; otherwise a whole number `>= 1`, and the local host can be capped like any other. A task needs a free slot under the global cap, its project's limit (next row) and the host's; a fresh start also needs room under the review limit. The global cap covers what the whole fleet shares (the agent account's rate limits and the human's review load); the per-host cap covers the machine the worker runs on. Only `in_progress` counts, exactly like the global cap (a feature build is the exception, see "Worker slots of a feature build"): the task records the host it holds in `tasks.workerHostId`, written in the same transaction as the `claimed → in_progress` reservation and cleared when the task leaves `in_progress`. The checks run global (`cap`), then project (`project-cap`), then review (`review-cap`), then host (`host-cap`). Placement skips a full host (`host <name> is at its task worker limit (<used>/<limit>)`, also shown in the placement preview), but only the reservation is the authority. A task whose every eligible host is full — including one pinned by `Host:`, `Platform:` or the Task Details host choice — waits in `claimed` with `Waiting for a free worker slot on <host(s)>` and starts when a slot frees. This is a capacity wait, like the global cap: it never counts toward the 6-hour dispatch give-up and never fails a pinned task, and a full host does not hold up a later queued task that fits another host.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Guaranteed background CPU per host    | `hosts.backgroundCpuPercent` (Settings → Hosts → "Guaranteed for tasks"; `PATCH /api/hosts/:id`)                | — (no env equivalent; default `70`)                                                  | Share of a Linux host's cores that all its Task Master workers and child sessions always get together: a whole number from 10 to 100, or `NULL` (empty) for 70. Applies at once; see [`sessions.md`](sessions.md#the-shared-background-limit).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Borrowed background CPU per host      | `hosts.backgroundCpuBorrowPercent` (Settings → Hosts → "May borrow up to"; `PATCH /api/hosts/:id`)              | — (no env equivalent; default `90`)                                                  | The share they may use while the rest of the host is idle: a whole number from 10 to 100, or `NULL` (empty) for 90. Not settable below the guaranteed share; the same value turns borrowing off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Background memory per host            | `hosts.backgroundMemoryPercent` (Settings → Hosts → "Background memory"; `PATCH /api/hosts/:id`)                | — (no env equivalent; default `70`)                                                  | The same for memory: past this share of the host's memory the background sessions are throttled (`MemoryHigh`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Max tasks per project                 | `projects.maxConcurrentTasks` (Settings → Task Master → "Projects", or Edit project; `PATCH /api/projects/:id`) | — (no env equivalent; default none)                                                  | The most `in_progress` tasks of one project at once: a whole number `>= 1`, or `NULL` for no project limit. It does not add slots. A task needs room under the global, project and host limits, checked in the reservation transaction in this order: global (`cap`), project (`project-cap`), review (`review-cap`, "Max tasks in review", fresh starts only), host (`host-cap`). A task of a full project waits in `claimed` with `Waiting for a free task slot in this project`, a capacity wait like a full host: no 6-hour give-up, never failed, and it does not hold up another project's tasks. Auto-claim takes no more ready tasks of a project than it has free slots (running, plus claimed tasks that are not held or are held by the review limit). Lowering the limit stops new starts and leaves running tasks alone; raising or clearing it takes effect on the next sweep. Fix rounds and rejections return a task to its worker without a slot check, as with the other two limits.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Project priority                      | `projects.priority` (same places)                                                                               | — (no env equivalent; default `normal`)                                              | `high`, `normal` or `low`. It orders the queue within one `Priority:` level, so a `Priority: high` task of a low project still starts before a normal task of a high one. It lifts no limit or hold and stops no running task. See "Queue order".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Auto-claim per project                | `projects.autoClaim` (same places)                                                                              | — (no env equivalent; default on)                                                    | `false` keeps the auto-claim sweep off this project's ready tasks, rate-limit parks included (the card, the next-step line and the GitHub pause comment say so), and it makes no dependency check for them before claiming (the board's blocker badges are still refreshed). Claiming by hand, tasks already claimed or running, reviews and fix rounds are unchanged. "Pause auto-claim" is checked first and stops every project.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Max tasks in review                   | `settings.taskMaster.maxInReview`                                                                               | — (no env equivalent; default `0`)                                                   | A whole number from 0 to 100; `0` means no limit. While the tasks in review plus the running fresh workers (`in_progress` in their first worker round) reach this number, no fresh task starts, whether it was claimed by hand or by auto-claim (which also claims nothing new). The held task stays `claimed` with "Waiting for reviews to finish (8 of 8)": a capacity wait, with no backoff, no 6-hour give-up and no slot used. A task is in review when it is `reviewing`, not archived, and not waiting only for a human (needs your approval, has a needs-a-human reason, spent its review rounds and said so, has nothing that will start a review, or has a rate-limited review nothing will retry). The held text shows that sum. So each freed slot starts at most one fresh task. Queued retries, fix rounds, resumes and rebases are never held, and running workers are never stopped, so the number in review can still exceed the limit when they finish. The limits are checked in this order: the global cap, the project's limit, this one, then the host's.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Per-task time budget                  | `settings.taskMaster.budgetMinutes`                                                                             | `MULLION_TASK_BUDGET_MINUTES` (`120`)                                                | The reconciler force-fails and terminates the session of any `in_progress` task whose current spell has used more than this. The clock starts at dispatch, when the worker spell actually starts, not at enqueue, so time spent queued never counts. Time in which the host is asleep or unreachable does not count either: each reconcile tick on which the worker's host answered adds the time since the last such tick (`tasks.budgetUsedMs`), at most twice the reconcile interval, so a long sleep, a brief wake-up or a Mullion restart adds no more than that. When a task fails with more than five minutes uncounted, its diagnostics show both: `Runtime: 120 min (host away for another 95 min)`. One exception: a task past its deadline whose worker has already finished — cleanly, or stuck behind a stale background shell job past `SHELL_TAIL_GRACE_MS` (5 minutes) — with commits on the branch is handed to the normal `→ reviewing` gate instead of force-failed, so completed work isn't thrown away purely because the handoff was a few minutes late (a worker with no commits yet is never handed off behind a shell tail; it keeps running until the budget fires, if one is set); see [`tasks-internals.md`](tasks-internals.md#the-no-commits-gate-and-turn-finished-check). A second exception: a task still inside its rate-limit grace window (`lastRateLimitAt` within `rateLimitGraceMinutes`) is not force-failed for the budget; the budget applies again once that window has elapsed (#2930). A third exception: a suggestions round (`lastAutoReturnReason` is `suggestions` and the verdict is still `approved-with-suggestions`) on the local host is not failed when the budget expires. The session is killed, uncommitted or unpushed work is kept on a local `<branch>-suggestions-wip` branch that is never pushed, the worktree is reset to `origin/<branch>` (the approved head), and the task returns to `reviewing` with that verdict so auto-approve can merge it (`via: "suggestions-budget"`). A remote host, a first attempt, and any other auto-return still fail on budget. A fourth exception: a finished worker whose worktree cannot be read at the deadline (its host is briefly unreachable, so whether it committed cannot be verified) stays `in_progress` across the first two consecutive unreadable reconcile ticks and fails on the third, with `budget exceeded after N minutes — the worktree's commits could not be verified, so a Retry may recover work`; a readable answer on a later tick is handled as above (#2459). `0` = unlimited. |
| Runtime kill-switch                   | `settings.taskMaster.autoClaimPaused`                                                                           | — (no env equivalent; default `false`)                                               | Checked by the auto-claim sweep every poll. Stops the watcher picking new candidates off `ready`. A rate-limit-parked task is work that was already claimed, so the sweep still resumes it once its reset has passed, behind the same gates (concurrency cap, dependencies, agent refusals); Task Master being off still stops it, and so does auto-claim being off for its project. Pausing does **not** stop dispatch draining the queue — a task a human already queued (or that was auto-claimed before the pause) still dispatches once a slot is free, same as if the toggle were off. Surfaced in Settings → Task Master as "Pause auto-claim", disabled with a hint while Task Master itself is off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Avoid file overlap                    | `settings.taskMaster.avoidFileOverlap`                                                                          | — (no env equivalent; default `true`)                                                | Auto-claim skips a `ready` task whose issue names a file (a backticked repo path) that a claimed, in-progress or in-review task names or has changed (a fresh claim held for an open GitHub blocker, or while its blockers cannot be read, does not count); a small change (at most 30 lines) does not hold a task, unless that task's issue names the file, the file is deleted or binary, or it is a migration file. The card says which task holds which file. A claimed task, manual claims included, waits in the queue until no in-progress or in-review task holds its files; a queued retry or resume waits only for tasks started after it was queued. See [File-overlap hold](tasks-internals.md#file-overlap-hold-4158). Surfaced in Settings → Task Master.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Files that may overlap                | `settings.taskMaster.fileOverlapIgnore`                                                                         | — (no env equivalent; default `**/*.md`, `visual/scenes.json`, `visual/covers.json`) | Path patterns (`*` within a folder, `**` across folders) that never cause a file-overlap hold, so tasks sharing only these files run at the same time. An empty list counts every file. Surfaced in Settings → Task Master.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Progress-comment throttle             | `settings.taskMaster.progressCommentMinutes`                                                                    | `MULLION_TASK_PROGRESS_COMMENT_MINUTES` (`15`)                                       | Minimum minutes between two `in_progress` progress comments the GitHub sync posts to the same linked issue, so a chatty agent (or a reconciler tick observing "still working" repeatedly) can't spam one comment per poll. `0` = no throttle.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Skip permissions on unattended spawns | `settings.taskMaster.skipPermissions`                                                                           | `MULLION_TASK_SKIP_PERMISSIONS` (`false`)                                            | When on, a claim/auto-claim/retry/review-agent spawn passes the resolved agent's own skip-permissions flag (e.g. `--dangerously-skip-permissions`), so an unattended agent doesn't stall at a permission/trust prompt with no one to answer it. Off by default — an autonomous agent bypassing every tool-permission check is an explicit opt-in, not a safe default. Independent of `settings.launchers.skipPermissionsAgents`, which only drives the frontend's manual-launch CommandPalette and never reaches these spawns.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Task Master reviews (Hermes)          | `settings.reviewRelay.taskMasterReviewer`                                                                       | — (no env equivalent; default `false`)                                               | Settings → Review relay → Connection → "Task Master reviews". Allows `hermes` as a review agent at every tier (task, project, install-wide), run on the relay's Hermes connection (same URL and key; Test connection sits beside it). The board card and task drawer then show a "Hermes review · running / finished / could not be sent" badge in place of a review-session link. See [`tasks-internals.md`](tasks-internals.md#hermes-as-the-review-agent).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Review while CI runs                  | `settings.taskMaster.reviewDuringCi`                                                                            | — (no env equivalent; default on)                                                    | Start the review without waiting for CI that is still running or not yet registered; the reviewer is told CI was unfinished. CI still gates the merge. Off: the review waits, as the next row describes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Review-agent CI wait                  | `settings.taskMaster.reviewCiWaitMinutes`                                                                       | — (no env equivalent; default `15`)                                                  | With **Review while CI runs** off, how long the reconciler holds a `reviewing` task whose PR has CI still `in_progress` or not yet registered before spawning the review agent anyway. `0` disables waiting. It also bounds the wait for GitHub to compute mergeability, with either setting. See [`tasks-internals.md`](tasks-internals.md#review-agent-mechanics).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Auto-approve worker follow-ups        | `settings.taskMaster.autoApproveFollowUps`                                                                      | — (no env equivalent; default off)                                                   | Approves an issue a task's worker filed, without waiting for you, when the originating task was created or approved by a human, the issue lints without errors and has no `Manual: true`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Retry after a review rate limit       | `settings.taskMaster.reviewProviderAutoRetry`                                                                   | — (no env equivalent; default off)                                                   | When the review provider (Hermes) is rate-limited, the task stays in `reviewing` with a "Review provider rate-limited, resets …" line on its card, and no round is spent. On: the review is requested once more shortly after the reset time the provider's message names (at most once per reset window; never when the message names no time). Off: use **Retry review**. See [`tasks-internals.md`](tasks-internals.md#review-agent-mechanics).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Rate-limit grace window               | `settings.taskMaster.rateLimitGraceMinutes`                                                                     | `MULLION_TASK_RATE_LIMIT_GRACE_MINUTES` (`5`)                                        | How long the reconciler holds a task alive after the agent reports a subscription-quota `rate_limit` failure (Claude Code's weekly limit, opencode go's quota, agy's `RESOURCE_EXHAUSTED`) before falling through to the normal fail path. Max 1440 (24h); `0` opts out. Durable on the task row, so it survives the session's own error-state TTL clearing — see [`tasks-internals.md`](tasks-internals.md#rate-limit-grace) for the full mechanism.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Longest rate-limit park               | `settings.taskMaster.rateLimitMaxParkHours`                                                                     | `MULLION_TASK_RATE_LIMIT_MAX_PARK_HOURS` (`24`)                                      | #3234 — when a rate-limited worker's provider reset is within this many hours (Codex's "try again at …" — a time-only "7:56 PM" is its next occurrence after the message — agy's "Resets in 102h16m12s", or, for a MiniMax Token Plan quota on mcode or opencode, the end of the plan's exhausted window, asked of MiniMax with mcode's sign-in, #3726), the worker is stopped and the task parked `ready` until the reset. The auto-claim sweep resumes it after the reset, even while "Pause auto-claim" is on. While it is still parked the card reads "Rate limited · resumes in 2h" until the reset, then "Rate limited · reset passed, waiting to resume", and the task detail and the GitHub PR/issue strips keep the RATE LIMITED badge; a past reset on a task that is no longer parked (the park reason cleared) shows neither. A reset further out fails the task instead, with `needsHumanReason: "rate-limited"`, the reset in `rateLimitUntil` and the provider's text in `rateLimitMessage`; the card reads "Quota exhausted · resets in 4d" and Retry works once the quota is back. Enforced once in `parkRateLimitedTask`, so it covers every CLI. The reset is read from `stop_failure` events, which are kept even when `sessions.eventPersistence` is off. Max 168 (a week); `0` never parks.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Auto-adopt rebased remote head        | `settings.taskMaster.autoAdoptRebasedRemote`                                                                    | — (no env equivalent; default `false`)                                               | When a task's PR branch was rebased or amended outside the worker, automatically fetch the PR branch and reset the clean worktree to the PR head if every local commit has a patch-equivalent commit on the remote (otherwise keep "needs a human" and list local-only commits). Operators can also trigger this manually via the "Adopt remote head" action (`POST /api/tasks/:id/adopt-remote-head`). Surfaced in Settings → Task Master, disabled while Task Master is off.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Collect review nits                   | `settings.taskMaster.collectNits`                                                                               | — (no env equivalent; default on)                                                    | An approval whose suggestions are all `docs` or `nit` starts no suggestions round; they are stored for a later sweep. See [Collected nits](#collected-nits). Off: every suggestion gets the round. No Settings control; set it through `PATCH /api/settings`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Nit sweep                             | `settings.taskMaster.nitSweep.{minItems,maxAgeDays,autoApprove}`                                                | — (no env equivalent; defaults 10, 7, off)                                           | When collected nits become one issue, and whether that proposal is approved at once. See [The nit sweep](#the-nit-sweep).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Lean launch                           | `settings.taskMaster.leanLaunch`                                                                                | — (no env equivalent; default `true`)                                                | A task session (worker or reviewer) running Claude Code launches with `--strict-mcp-config`, so it sees only Mullion's MCP server and the extra MCP servers configured in Mullion, not your own MCP servers, claude.ai connectors or plugin servers. Interactive sessions and other CLIs are unchanged. Surfaced in Settings → Task Master.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Sign task commits                     | `settings.taskMaster.signCommits`                                                                               | — (no env equivalent; default `false`)                                               | Off: a task session, and the salvage commit and task-branch rebase Mullion makes itself, get `commit.gpgsign=false`, so an unattended worker never needs a signing key unlocked. On, for repositories that require signed commits: nothing is injected and the host's git config decides; the key must work without anyone at the machine. Surfaced in Settings → Task Master.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Claim pacing: host load               | `settings.taskMaster.pacing.maxLoadPerCore`                                                                     | — (no env equivalent; default `1.0`)                                                 | Auto-claim takes nothing for a host whose 1-minute load per core is at or above this (at most 0.95 where the load is the busy cores). See [Claim pacing](#claim-pacing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Claim pacing: provider quota          | `settings.taskMaster.pacing.quotaSlowdownPercent`                                                               | — (no env equivalent; default `80`)                                                  | At or above this share of a provider's window, auto-claim takes at most one new task per sweep for that agent. See [Claim pacing](#claim-pacing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Claim pacing: rate-limited tasks      | `settings.taskMaster.pacing.rateLimitParkThreshold`                                                             | — (no env equivalent; default `2`)                                                   | With this many of an agent's tasks waiting on a rate limit, auto-claim takes nothing more for it. See [Claim pacing](#claim-pacing).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

### Worker slots of a feature build

The three worker limits above count who is working, not which tasks exist. For a
task without feature mode that is every `in_progress` task, as described. For a
feature build (#4629):

- The **orchestrator** holds a slot while its turn runs. Once its turn has ended
  — it waits for its children, a person or a rate limit — it holds none.
- Each **child of a part** holds one on the host it runs on, from its start until
  its turn ends, and again during a later turn. It counts in the total, the
  host's and the project's limit. A child that was killed or crashed, or whose
  host does not answer, holds none. Children without a part, and children of
  sessions a person started, are not limited.
- **Starting** a child for a part needs a free slot on a host that is not
  overloaded. Placement picks among the hosts that have the project, as for a
  task, and keeps a host or platform the spawn names. The orchestrator that asks
  is not counted against its own child, and the check is made where the child is
  recorded, so two starts cannot take the same last slot.
- While **no other child of the build is working**, one child starts even when
  every slot is taken or every host is overloaded, so a build cannot get stuck.
- A refused spawn leaves the part `planned`. Mullion sends the orchestrator one
  message when a slot is free and **holds that slot** for up to 10 minutes (one
  part of a build at a time): no
  queued or ready task takes it. An orchestrator that is stopped for a person or
  waiting out a rate limit is told later.
- Only starting is limited. A session that wakes up, to merge or to fix
  findings, is never blocked, so a host can be over its limit for a while; no
  task starts there until it is below the limit again.

The slots panel lists the working parts under their feature build, on the host
each one runs on. Turn ends are read every few seconds, so a count can lag one by
that much.

### Claim pacing

Auto-claim slows itself from three signals, so a busy host or a provider near
its limit does not need "Pause auto-claim". Pacing only lowers how many tasks a
sweep claims; it never raises `maxConcurrent` or a host's worker limit.

- **Host load.** Nothing is claimed for a task that would run on a host at or
  above `maxLoadPerCore` (1-minute load divided by cores). Where the load is
  the busy cores (Windows, and a Linux container, whose load average can be the
  whole physical server's) it cannot pass 1 per core, so such a host is
  compared with `maxLoadPerCore` or 0.95, whichever is lower. For an `auto`
  project that means every eligible host is that busy, since placement picks the
  least loaded one. A remote host whose last capacity report is more than 5
  minutes old is not limited.
- **Provider quota.** When Runway reports an agent's provider window at or above
  `quotaSlowdownPercent`, one sweep claims at most one new task for that agent.
  At exhaustion the [quota quarantine](#runway-quota-headroom) applies instead.
- **Rate limits.** When at least `rateLimitParkThreshold` of an agent's tasks
  have a rate-limit reset in the future, nothing new is claimed for it until
  fewer do.

A paced task stays in Ready and its "Next:" line says why, for example
"Claiming slowed: host load 1.3 per core". Only new claims are paced: a manual
claim, a Retry, a rate-limit park's resume, reviews and follow-up rounds are not.

### Runway quota headroom

When Task Master is wired to a [Runway](https://github.com/s3ntin3l8/mullion-session-manager/issues/29)
quota tracker, the quota gate applies at both **claim** and **dispatch**: it
skips auto-claiming a task whose agent's provider is out of quota, and if the
provider runs out of quota while a queued task (including a queued Retry) waits
in `claimed`, dispatch holds it there without taking a concurrency slot or
failing it (quota waits do not count toward the 6 h dispatch give-up). Once the
quarantine lifts, the next sweep dispatches the held task and clears its
waiting reason. A task claimed by hand onto an already exhausted agent still
runs: dispatch only holds a task when the quarantine began after it was queued
(a quarantine that lifts and returns holds it again).
`settings.runway.headroomPercent` (Settings → Runway quota → Quota
headroom, 0-50, default `0`) keeps a margin: a card counts as exhausted at
`pctUsed >= 100 - headroom` (or `usedValue >= limitValue × (1 - headroom/100)`),
so with 10 an agent at 90% is no longer claimed onto. The quarantine and the
quota badge share one helper, so they apply the same rule; the quarantine is
only refreshed when a poll lands, so after changing the headroom the claim gate
follows within one poll interval. A stale or unlimited
card, or one with no usable numbers, still means "no quota information", never
"exhausted". `0` acts only at exhaustion. What lifts a quarantine (the window
reset) is unchanged.

### Trusted authors

The label alone isn't a trust boundary: on a public repo an outsider can open
issues and comment freely, and a template or Action can label an issue on
their behalf. So Task Master only ingests an issue whose author has
GitHub `author_association` `OWNER`, `MEMBER` or `COLLABORATOR`, or whose
login is in the trusted list (`settings.taskMaster.trustedLogins`, unioned with
comma-separated `MULLION_TASK_TRUSTED_LOGINS`; case-insensitive — use it for
bot accounts, which never carry those associations). An issue from anyone else
is ignored entirely (logged once), and comments from anyone else are dropped
from the worker's prompt, replaced by a one-line "N comments from unverified
authors omitted" marker. The comment fetch pages back (at most 5 requests
per thread) past untrusted comments, so an outsider flood can't crowd out an
earlier maintainer comment. A missing association is treated as untrusted.

The same rule covers **pull request review comments**. Only trusted authors'
unresolved comments return a task to its worker, or count toward the
"approved, with suggestions" round (or are [collected](#collected-nits) when
all are tagged docs or nit). A comment from anyone else starts no round,
spends none, and is logged by author. If the repository requires conversations
to be resolved, its thread still blocks the merge, and the task then shows as
needing a human ("blocked on unresolved review conversations"). The PR view's
hand-off prompt follows the same rule: it leaves such threads and reviews out
and says how many, omits the title of an unverified author's PR, and for a
fork also the failing check names.

Bots never carry a trusted association. For review comments Mullion trusts
these without any configuration: the review bot
(`settings.reviewRelay.reviewerBotLogin`), GitHub code scanning
(`github-advanced-security[bot]`), and its own GitHub Apps. **To add another
review bot**, put its login with the `[bot]` suffix (for example
`claude[bot]`) in the trusted list. A bot matches only the `[bot]` form, and a
user account only the bare one. An organization member whose membership is
private can read as unverified to a GitHub App; add their login the same way.

Adding a login does not replay comments older than one a task has already
been sent.

Review threads and their comments are read page by page, up to 40 requests per
pull request. If that is not enough, the task is **not auto-approved or
auto-merged** and its card says so: check the comments on the pull request and
merge it there ("Merge anyway" does not skip this). A read that fails holds the
task until a later attempt succeeds. While more comments exist than can be
read, new ones are not sent back to the worker either. The PR view's
hand-off prompt reads a bounded newest window and says when it is incomplete.

A reviewer that starts a new session on a follow-up round gets the earlier
reviews and comments in its prompt, filtered by the same rule and bounded in
size, and is told not to fetch comments itself.

No separate control for dependency-aware claiming (`#667`) — a
zero-dependency issue costs nothing extra to begin with, so there's
nothing to opt out of. Its own cost is bounded by the mechanisms in
[`tasks-internals.md`](tasks-internals.md#dependency-aware-claiming-667),
not a Settings toggle.

## Worktree lifecycle

A task's worktree lives at `.mullion-worktrees/mullion-task-<id>-<slug>`,
on branch `mullion/task-<id>-<slug>` — the path and branch are both
derived from the task's id and a sanitized title slug via
`git-worktree.ts`'s `deriveTaskBranchName`, the single source of truth
for the shape. The id sits in the name so two tasks titled the same
under one project still get distinct branches and directories; the
slug makes them self-describing in `git branch` and on the GitHub PR
header. Both are stamped onto the task row at claim/enqueue time (not
eagerly at task creation), but not actually created on disk until
dispatch (task-claim queueing, rate-limit-storm fix — see
`enqueueTask`/`dispatchClaimedTask`). The slug is frozen at claim
time: title edits after claim do NOT rename the branch. It's
removed only once its task reaches `done` or `failed` — never on session
death alone — and only when `getGitStatus` reports the tree clean; a
refusal leaves the path on the task row rather than destroying anything
with uncommitted work. There is no periodic retry of a refused removal,
though — the reconciler's main sweep only polls `in_progress` tasks (a
`claimed` row is queued, session-less, and invisible to it by
construction — see Lifecycle above), not `done`/`failed` ones. The only
two paths that revisit a refused-but-now-clean worktree are a boot-time
sweep (below) and a re-claim of the same task.

**Sessions get the same treatment (`#772`).** A task's worker and (optional)
review sessions are killed — `killSession`, so the row actually flips to
`"killed"`, not left for the 30s exited-session reconciler to eventually
mark `"exited"` — at every point that supersedes or ends the link: approve
(human or auto-approve), give-up, Retry (the old worker session, before a
fresh one is spawned), every fresh `→ reviewing` entry (the prior round's
review session, on a reject-and-re-review cycle), and closing the linked
GitHub issue directly on GitHub instead of through Mullion (`#775`) —
`syncClosedIssueToLocal`'s `reviewing → done` write, reachable from both the
`issues.closed` webhook and the poll sweep's read-back, is the one path
`#772` didn't cover; it's gated on the same CAS the transition itself uses,
so only the pass that actually wins the race runs cleanup. Before this,
nothing in the task lifecycle ever terminated a session once it stopped
being the task's current one — it just kept running, invisible from the
task view once its pointer was overwritten or nulled, and cluttering both
the sidebar and the Unified Board's ad-hoc lane indefinitely (both filter
out `"killed"` sessions, never `"active"`/`"exited"` ones).

**Task sessions are named and hidden from the sidebar by default (`#9`).**
Every task-owned spawn (claim/retry's worker, the reviewer, a rebase worker
— `#758`) is created with `name: "Task #<id> · worker"` / `"Task #<id> ·
review"` and `nameLocked: true`, instead of the bare launch command a
manually-started `claude`/`opencode` session would show as. `nameLocked:
true` here is a deliberate deviation from that column's own default
intent: a launch-time name pattern (`CommandPalette`'s
`expandSessionNamePattern`) leaves it `false` on purpose, so a live OSC
title update can still override it, but a task session's whole point is a
name that reliably identifies which task it belongs to — which an OSC
update would defeat. Once named, a task session is still hidden from the
sidebar by default (a new `settings.sessions.showTaskSessions` setting, off
by default, same persistence mechanism as `hideEndedSessions`). A session
counts as a task session if a task started it (`Session.taskId`) or a task
links to it, so a worker the task has since replaced stays hidden too
(`collectTaskSessionIds`, `frontend/src/boardLanes.ts`). The phone's session
picker and the launcher's "Open existing" apply the same setting; the board's
ad-hoc lane never lists a task session. This is a toggle, not a hard
exclusion: a `"killed"` task session is
already filtered out of the sidebar unconditionally (the status check
above runs first, before this setting is even consulted), so the toggle
only ever governs whether a task session that was not killed is visible — a
human may still want to glance at or attach to one directly without
navigating into the task view first.

**`→ failed` removes only the worktree, never the branch (`#483`).** That
asymmetry is deliberate, not an oversight: the branch is what Retry (see
Lifecycle above) resumes on. `resumeTaskWorktree`
(`src/services/git-worktree.ts`) checks out that preserved branch into a
fresh worktree at the same deterministic path — a real branch checkout
(`git worktree add <path> <branch>`, no `-b`, no `--detach`), not
`checkoutBranchWorktree`'s dock-preview-specific detached-HEAD flow.
Refuses (returns `null`, surfaced as a `worktree-failed` 502) only when the
branch no longer exists or is already checked out elsewhere — both
unexpected states a human should look at, not silently worked around.
Restricted to the same closed `mullion/task-<id>-<slug>` namespace
`clearOrphanedTaskWorktree` enforces. Proxies to a remote host via
`SessionBackend.resumeTaskWorktree` → `/internal/git-worktree/resume`
(`#484`), the same way create/remove/prune already did.

The boot-time sweep prunes worktrees left behind by a crash or an
out-of-band `rm -rf`, now for a remote-hosted project too (`#484`) — every
project is grouped by host and swept via `SessionBackend`
(`listTaskWorktreeDirs`/`pruneWorktrees`, both proxying to
`/internal/git-worktree/*`) rather than reading the primary's own
filesystem directly. A host that's unreachable at boot just has its orphan
cleanup deferred (claim-time `clearOrphanedTaskWorktree`, already
remote-capable since `#283`, remains the correctness backstop), not lost —
see `src/plugins/task-watcher.ts`'s own doc comment. Everything else in
this section — create, the clean-check removal above, and the reconciler's
own steady-state cleanup — proxies to a remote host via the same
`SessionBackend`/`/internal/*` pattern the rest of Mullion's remote-host
support uses. See `src/services/git-worktree.ts` and
`src/plugins/task-watcher.ts` for the implementation and their own
extensive design comments.

## Known limitations

- **Projects sharing a repo don't both import its issues (#2233).** Only the
  oldest project on an `owner/repo` creates tasks from its issues; a younger
  project on the same repo shows none of them. Tasks a younger project
  already had before this rule are kept, not merged.
  If a project's host is unreachable and nothing is remembered about its
  repo (for example right after a restart), import for repos younger than it
  is deferred and a warning naming the project id is logged each time. The
  deferral lasts at most 30 minutes; after that the project is treated as
  having no GitHub repo and stops blocking the others. **Recovery:** bring
  the host back (or remove the dead host and its projects); the project
  rejoins on its next successful resolve.

- **The reviewer App (`#737`) can't satisfy a CODEOWNERS-based rule.** A
  GitHub App can't be listed in a `CODEOWNERS` file — only a repo's numeric
  "require N approving reviews" branch protection rule can consume its
  `APPROVE`. If a repo's required-review rule is CODEOWNERS-driven instead,
  the reviewer App's approval satisfies nothing and the PR stays `blocked`
  regardless of how clean the review agent's verdict is.
- **Promotion, issue ingest, the boot-time orphan sweep, Retry, and
  review-findings/commit-title ingestion and seeding all now work for
  remote-hosted projects (`#484`, `#760`, `#778`).** The one remaining gap
  is version skew: a remote host running an agent build older than the
  feature in question degrades per-path rather than breaking — promotion
  501s with `remote-not-supported` (see
  [`tasks-internals.md`](tasks-internals.md#task--pr-promotion)), Retry
  501s the same way, the ingest/orphan sweeps just log and skip that host,
  and a remote host too old to have `/internal/task-review-findings`
  (`#760`) or `/internal/task-commit-title` (`#778`) makes
  `readTaskReviewFindings`/`readTaskCommitTitle` throw a `HostRequestError`
  — logged and either retried next tick (review-findings) or gracefully
  falling back to the raw task title (commit-title), same as a genuinely
  unreachable host, never misread as "the review/worker wrote nothing."
  `resolveSessionsDir()`'s own failure (a peer too old to have
  `/internal/config` — unlikely, since that route long predates `#778` —
  or simply unreachable) falls back to the primary's local path with a
  warn, the seed-side equivalent of the same posture. Update the agent
  build on that host to close the gap.
- **`git-push.ts`'s push credential is https-transport only.** A task's
  branch is pushed via `git -c http.extraHeader=...`, which only applies to
  an `origin` configured over https — a remote-hosted project whose
  `origin` is an ssh remote silently falls back to whatever ssh key is
  already set up on that host, which may or may not have push access. Same
  limitation a local push already had; proxying to a remote host (`#484`)
  doesn't change it.
- **Retrying a task whose preserved worktree path already has something
  sitting at it (e.g. a crashed prior retry attempt) has no automatic
  cleanup.** `resumeTaskWorktree`'s `git worktree add` simply fails in that
  case (surfaced as `worktree-failed`), the same way a fresh claim's own
  orphan-clearing (`clearOrphanedTaskWorktree`) would refuse a dirty
  leftover — but retry doesn't run that clearing step first, since it would
  refuse exactly the branch with commits that retry exists to resume. A human needs to
  resolve it manually today. This no longer includes the `* → reviewing`
  gate's own no-commits failure (`#722`, now proxied to remote hosts too
  via `commitHostWipChanges`, issue `#1100` — see
  [`tasks-internals.md`](tasks-internals.md#the-no-commits-gate-and-turn-finished-check)):
  it salvages a WIP commit before failing, which is what lets
  `removeWorktreeIfClean` actually remove the worktree (it refuses on
  dirty, not on committed-but-unpushed). Every OTHER automatic failure that
  can leave a worktree dirty still has no salvage step — the budget-exceeded
  force-fail above, and session death (owned by `session-reconciler.ts`,
  outside this file) both go straight to `removeWorktreeIfClean` with
  whatever was on disk at the moment they fired, same as before `#722`.
- **GitHub App scoping is opt-in and repo-level, not per-task.** A GitHub
  App configured via `PUT /api/integrations/github/app` (see
  [`github-integration.md`](github-integration.md#github-app-opt-in-layers-on-top-of-the-patoauth-token))
  makes Task Master's writes and issue-label ingest use a short-lived
  installation token scoped to the single repo in question, instead of the
  shared install-wide PAT — but a GitHub App installation token can't scope
  to an individual issue/task, only a repository, so "per-task" here means
  "minted fresh per task, limited to that task's repo," not a token bound
  to one issue number. Without an App configured (the default), every write
  still shares the one install-wide PAT, same as before. The
  cap/budget/kill-switch above are unaffected either way.
- **`tasks.assignee` is never populated.** The assignee flow is one-way: on
  claim, Mullion assigns the linked issue to the integration's own login on
  GitHub, but nothing ever writes the local `tasks.assignee` column, so it is
  always null despite being plumbed through the API and rendered in the task
  detail.
- **GitHub only.** Non-GitHub issue trackers are out of scope.
- **A re-parenting (or de-parenting) between polls produces no live push
  (`#701`).** Sub-issue hierarchy has no push-based path the way dependency
  edges do — `sub_issues` is deliberately not a subscribed webhook event
  (see [`tasks-internals.md`](tasks-internals.md#task-hierarchy-sub-issues-701)),
  and `upsertIssueTask`'s own `/ws/tasks` broadcast only fires on a task's
  first sighting, not a re-sighting with a real column change. A poll
  writes the new parent correctly, but a board a user is already looking at
  only picks it up on the frontend's own next periodic refetch, not
  instantly.
- **A task branch in a resumable state refuses manual deletion from the
  GitPanel.** [#442](https://github.com/s3ntin3l8/mullion-session-manager/issues/442)'s
  branch-delete route refuses (`reason: "task-branch"`) a `mullion/task-<N>`
  branch belonging to a task whose status is `claimed`/`in_progress`/
  `reviewing`/`failed`/`cancelled` — the same set `resumeTaskWorktree` (`#483`) checks
  out for Retry. Force overrides the refusal and **will break Retry**: once
  the branch is gone, `resumeTaskWorktree`'s `git worktree add` has nothing
  to check out and 502s `worktree-failed`, the same failure mode this
  section's "no automatic cleanup" gap above already describes for a
  crashed retry attempt.
- **A GitHub-linked task whose reads fail is never auto-claimed, where
  before `#667` it was.** A dead token, a rate limit, a 5xx — anything
  that prevents a sweep from observing an issue's dependency state — leaves
  `dependencyCount`/`blockedBy` unresolved, and `dependencyGate` treats
  "never observed" the same as "known blocked" (see
  [`tasks-internals.md`](tasks-internals.md#dependency-aware-claiming-667)
  for why that's the deliberate, fail-closed choice, not an oversight).
  Visible on the board as the blocked icon with a "Checking dependencies…"
  tooltip rather than silent; manual Claim still works regardless.
- **`.../dependencies/blocked_by` and `.../dependencies/blocking` are each
  capped at one page (100 items)**, matching `listLabeledIssues`' own
  documented page cap. A task with more than 100 blockers, or an issue with
  more than 100 dependents, only sees the first page.
- **A cyclic or permanently-open dependency stalls a task forever, with no
  detection.** GitHub does not prevent transitive dependency cycles, and a
  blocker closed as "not planned" unblocks its dependents exactly the same
  as one closed as completed (GitHub's `state` is `closed` regardless of
  `state_reason`) — but an abandoned, still-open blocker does not. The
  board's blocked badge is the only signal; there is no timeout or cycle
  detection.
- **`dependencyGate` only sees a blocker an issue actually declares as a
  `blocked_by` edge — nothing cross-checks an issue's own prose against
  another issue's or PR's real state.** Issue #1326 is the concrete case:
  its body describes PR #1324 (`feat/android-device-panel`) as already
  landed ("has a complete backend ... and a working frontend panel
  component") and scopes an addition on top of it, but #1324 was still
  open — `mergeable: CONFLICTING`, no reviews — when #1326 was labeled
  `ready`. `blocked_by` on #1326 was empty, so the gate read `clear`, the
  task was claimed, and the worker's worktree (branched from `origin/main`)
  had none of the files the spec named. There is no code fix for this: an
  issue whose scope depends on a not-yet-merged PR needs that PR's issue
  declared as a `blocked_by` edge (or the `ready` label held off) at file
  time — the gate has no way to infer a prose dependency claim.
- **With webhooks off (or unreachable), a landed blocker's dependents wait
  up to the poll interval, not the ~1s the webhook push gives them** — see
  [`tasks-internals.md`](tasks-internals.md#github-sync)'s blocker-close
  read-back — this requires a delivered `issues`/`closed` webhook or the
  next poll's own read-back to fire; there is no separate faster path for
  this specific case.
- **Stale as of `#818` — the pipeline now DOES reach a merged release, when
  configured to.** All three absences this bullet used to describe have
  shipped: a per-project `autoTagRelease` toggle, a post-merge trigger, and
  a durable `tasks.releaseError` field. See
  [`tasks-internals.md`](tasks-internals.md#autorelease-after-tasks-land-744)
  for the full mechanism. What's still real: `autoTagRelease` does nothing
  without `mergeOnApprove` also on (no task PR ever merges through Mullion
  otherwise), and a repo whose release workflow is `workflow_dispatch`-only
  (no `on: push` trigger) never gets a release PR out of a task landing at
  all — a human still needs the manual Run button there.
- **A silently-stalled review agent gets exactly one automatic re-arm per
  review round (issue `#1344`/task 409707), and a human can re-arm it again
  any time via Re-review (issue `#1345`, see "Board actions" above).** A
  review agent that goes idle with no reported `errorState`/`errorDetail` at
  all (unlike a reported `rate_limit`, which the rate-limit grace window
  already covers) is ingested as `lastReviewVerdict = "inconclusive"` once
  the review-findings grace period elapses. The automatic sweep
  (`reannounceInconclusiveReviewsAfterGrace`, `task-late-findings.ts`) re-arms
  such a task once `tasks.lastReviewVerdictAt` is more than an hour old,
  bounded to `tasks.inconclusiveReviewRearmCount < 1` so a genuinely-broken
  review adapter can't loop forever unattended. See
  [`tasks-internals.md`](tasks-internals.md#review-agent-mechanics) for the
  columns it clears and why.

## Troubleshooting

- **A task is stuck in `reviewing` with a `lastReviewVerdict` of
  `"inconclusive"`.** Click Re-review (see "Board actions" above) rather
  than waiting for the hourly automatic re-arm, or editing the DB by hand —
  see "Known limitations" above.
- **A `done` task's PR won't merge (`mergeOnApprove` is on and it's stuck).**
  Check `tasks.mergeError` in the task detail — it names the actual cause
  (`behind`/`unstable`/`blocked`/`dirty`/a required-review gap). "Merge
  now"/"Retry merge" in the task detail re-arms the sweep immediately. See
  [`tasks-internals.md`](tasks-internals.md#merge-on-approve) for what each
  `mergeable_state` means and what the sweep does about it, and
  [`tasks-internals.md`](tasks-internals.md#auto-rebase-758) if the project
  has `autoApprove` on and the PR is `dirty`. In a repository that requires
  resolved conversations, "N review conversations are still open" is the cause:
  resolve them on GitHub, or choose **Resolve them and approve** at Approve.
- **The task detail says "Merge status could not be confirmed".** The merge request
  timed out on the wire, and a timeout does not say whether GitHub applied it.
  The sweep first re-reads the PR: if it merged, the task is finished as usual;
  if the read fails too, this neutral message stays (not "PR open" and not a
  failure) until the next backoff tick re-checks. A task with `mergedAt` set
  never shows a merge error or a merge button, even if a late timeout or
  webhook races the sweep.
- **A red CI check never seems to trigger an automatic return to the
  worker.** Any red check on the head counts, required or not, so branch
  protection is not the cause. Check, in order: the project has `autoApprove`
  on and Task Master is enabled; the task's agent can take a seeded prompt;
  the task still has a worktree; and the automatic round cap
  (`maxAutoReturnRounds`) is not already spent — once it is, the task stays in
  Reviewing with one PR comment naming the failing check(s), and "Merge anyway"
  is the override when only non-required checks are red. A check that is only _pending_ never returns the worker, and
  neither does a red check while the head's Actions runs are still going. A
  code-scanning check never returns the worker (see `code-scanning-alerts` under
  "Needs a human"). The
  worker is also not sent back twice for the same commit: if the check is still
  red and the head has not moved, Mullion re-runs the failed jobs itself and, if
  that does not clear it, parks the task as "CI still red after the worker" with
  one PR comment; the card says how many reruns there were ("with no rerun",
  "and one rerun" or "and two reruns"). A worker that says the failure cannot be fixed from
  the PR (see "Needs a human") parks it at once, with its reason. See
  [`tasks-internals.md`](tasks-internals.md#auto-approve).
- **Retry put the task in Ready instead of running it.** The task failed
  before it ever had a branch/worktree (e.g. no host matched its `Platform:`
  line), so there is nothing to resume: Retry resets it to `ready` and a
  normal claim starts it fresh. If the project's auto-claim is paused, claim
  it by hand.
- **A task's GitHub label/comment never appeared.** Check
  `tasks.githubSyncError` in the task detail — GitHub sync is best-effort
  and does not retry a missed write; see
  [`tasks-internals.md`](tasks-internals.md#github-sync). A read-only
  token 403s on the very first write (claim), so this is often a scope
  problem — see [`github-integration.md`](github-integration.md#task-master-additional-scope).
- **A task board looks like nothing is happening for minutes at a time.**
  Check Settings → Task Master's "Pause auto-claim" toggle first (a paused
  install still dispatches already-queued tasks, but won't pick up new
  `ready` candidates; a rate-limit park still resumes), then the GitHub rate limit (a
  `GitHubRateLimitError` in the server log means requests with that
  credential are fast-failing until its pause ends — see
  [`tasks-internals.md`](tasks-internals.md#github-rate-limiting-759)).
