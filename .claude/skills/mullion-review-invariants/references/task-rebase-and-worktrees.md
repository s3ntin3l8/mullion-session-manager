# Reopening a done task, mergeability and worktree reclaim

Read this when a diff touches `task-reopen-done.ts`, `isConflictSpent`, anything
that reads GitHub's `mergeable`, or the code that clears and recreates a task's
worktree. Code is cited by symbol, not line.

## 1. Never put a second agent into a worktree an agent still holds

**Invariant.** `processPendingReviewSpawns` selects tasks that are `reviewing`
with no `reviewSessionId` and no `reviewRunId`. Any path that nulls
`reviewSessionId` or `reviewSpawnClaimedAt`, or gives the task a new worker
`sessionId`, while it stays `reviewing`, re-arms that pass. A conflict is always
resolved by the task's own worker in a repair round (`in_progress`), never by a
second session beside a `reviewing` or `done` task.

**Breaks.** Two agent PTYs write one git tree: corrupt index, clobbered commits,
duplicate pushes.

**Check.** For any change touching a `reviewSessionId: null` write, or a widened
CAS status set, re-read the WHERE in `processPendingReviewSpawns`.

## 2. A reopened `done` task merges the way it would have, and cannot bounce

**Invariant.** `reopenDoneTask` is the only way a sweep takes a task out of
`done`. It keeps the merge request unless the next approve sets it again
(`mergeOnApprove`) or the task is a feature build. `reopenForConflict` refuses
when `isConflictSpent`, whose columns no reopen resets. A conflict only Mullion's
own rebase met is noted (`noteRebaseConflict`) and read by `prFacts`.

**Breaks.** A task approved by a person never merges; or a task moves between
`done` and `reviewing` on every tick with no worker round in between.

**Check.** For a new field on the merge path, ask whether the reopen must clear
it. For a new reopen condition, ask which column bounds it across reopens.

## 3. `mergeable` is tri-state

**Invariant.** `mergeable: null` (or state `unknown`) means GitHub is still
computing: wait and retry, neither clean nor dirty. `attemptAutoApprove`
requires `mergeable === true` before approving. A conflict is a point of the
repair round; `decideNextStep` waits for a running review before it starts one.
`classifyMergeReadiness` maps unknown to `computing`, and `unstable` is never
merged.

**Breaks.** An `!== false` or truthiness test approves or merges an unverified
PR just after a push.

**Check.** `git grep -nE "mergeable (!==|===|==) " -- src`; any `!== false` or
bare truthiness in task logic is the red flag.

## 4. Worktree reclaim clears the directory and the branch

**Invariant.** `git worktree add -b` creates the branch ref before it fails on
an existing non-empty directory, and `git worktree remove` never deletes the
branch. `clearOrphanedTaskWorktree` therefore removes the directory (including
when `removeWorktreeIfClean` reports `not-a-repo` but the path exists, with a
containment check under `.mullion-worktrees`; `not-a-repo` means no `.git`
entry, while a `.git` entry whose `git status` fails or times out is
`status-failed`, which removes neither directory nor branch), then deletes the branch only if
it holds no commit beyond the default branch (`deleteBranchWithoutCommits`,
#4272), whether or not a directory was there. A branch with commits is kept and
refused with a "resolve manually" error. A failed `createWorktree` add removes
only what that call created (`removeFailedAdd`). `deriveWorktreePath` must keep
predicting the path `createWorktree` creates.

**Exception (issue #3229).** A branch the task row records as ABANDONED is
never force-deleted — a "Start fresh" left it on its host with the worker's
commits, so it is the one branch whose deletion is data loss. The claim path
therefore derives a branch name that differs from every abandoned name
(`mullion/task-<id>-<slug>-attempt-<n>`), and the reclaim skips the abandoned
names it is handed.

**Breaks.** A claim retry loop (claim, worktree failure, retry) that recreates
the branch each time, or deletion of a branch holding recoverable work.

A failed `git status` is not evidence that a tree is empty: never map `null`
from `getGitStatus` to permission to delete.

**Check.** For any change to claim, retry or promote cleanup, ask whether both
halves are cleared, and whether a test asserts the branch is gone and a real
same-name retry succeeds, not only that the directory no longer exists. For a
change that derives or abandons branch names, ask whether an abandoned branch
can still be deleted — and whether the claim that follows an abandonment gets
a name of its own.
