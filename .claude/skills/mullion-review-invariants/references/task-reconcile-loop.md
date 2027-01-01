# The task reconcile loop: sweep order, auto-return, approval carry

Read this when a diff touches `reconcileTasks`, a sweep it calls, or what happens
when a review sends a task back to its worker. Verified against `origin/main`
6af59eac; code is cited by symbol, not line.

## 1. The sweep order is load-bearing

**Invariant.** `reconcileTasks` runs `processHermesRuns`, `processReviewingTasks`
(verdict ingest), `processAutoApprovals`, `processReviewingPrState`,
`notifyApprovalsAwaitingHuman`, `retryStrandedDraftPRs`, `processMergeRequests`
and so on; `processPendingReviewSpawns` and `processHermesDispatch` run after
the in_progress pass. Several sweeps (ingest, spawns, merge) must run on a
tick where nothing is in progress, so they sit before that pass's
`rows.length` early return. A sweep that turns state into a user-visible nudge
must run after the sweeps that can close or take the task.

**Breaks.** Announcing or acting on a task auto-approve just took; a sweep behind
an early `return` stops running on idle ticks and strands reviewing tasks.

**Check.** Read the call list at the top of `reconcileTasks`. A new sweep needs a
placement reason; a new early `return` before the spawn passes is a red flag.

## 2. Auto-return spends a bounded round and is rolled back on a failed re-seed

**Invariant.** `autoReturnTask` moves `reviewing` to `in_progress` by CAS, bumps
`autoReturnRounds` only for reasons that spend a round (`conflict` does not),
then force re-seeds the worker. If the
re-seed fails it rolls back status, rounds, the carry marker, the cap-announce
markers and `claimedAt` (itself CAS'd). `autoReturnCapAnnouncedAt` and
`needsHumanReason` are cleared at every site that resumes work (auto-return,
reject, retry, entering reviewing).

Ingestion starts no round. `decideNextStep` (`task-next-step.ts`) decides on every
open point together, and `startRepairRound` (`task-repair-round.ts`) is the only
caller of `autoReturnTask` in that sweep (`task-feature-conflict.ts` only reopens
an approved feature build). A conflict-only round is bounded by
`isConflictSpent` instead of the round limit. The round limit parks a task there
too, once, and only when a blocking point is open.

The cap ITSELF is a precedence, not a single number:
`project.maxAutoReturnRounds ?? installCap`, where `installCap` is the
install-wide `taskMaster.maxAutoReturnRounds` (default 10), and `0` at
either level means UNLIMITED — it resolves to `Infinity`, so every
`rounds >= cap` comparison keeps working unchanged. That precedence lives
in `resolveMaxAutoReturnRounds` (`src/services/task-auto-return-rounds.ts`,
moved out of the reconciler when the import cycle was broken); a project's
own cap overrides the install-wide one, and the project value wins even
when it is 0.

**Breaks.** Burning limited rounds when nothing was delivered; a capped task
showing "review in flight" forever; a resumed task keeping a stale "needs a
human" banner.

**Check.** A new auto-return reason: does it set `spendsRound` correctly and
survive a failed re-seed? `git grep -n autoReturnCapAnnouncedAt -- src` and confirm
a clear at each work-resuming write. A change to the CAP reads
`resolveMaxAutoReturnRounds` (`src/services/task-auto-return-rounds.ts`) — the
project value wins over the install-wide one, and 0 means unlimited at
either level.

## 3. A carried approval needs a current approval

**Invariant.** An `approved-with-suggestions` review returns nothing: its
suggestions go to `collected_nits` (`collectableNits`, docs/tasks.md "Collected
nits"). A return that does carry an approval (a CI fix) keeps the review handle through
`in_progress` to `reviewing`, so the auto-approve gate reads the
already-ingested verdict. `hasCurrentApproval` (an approving verdict AND ingested
for the current review handle) gates any carry. A human reject clears
`approvalCarriedAt`; a fresh ingest overwrites it. An approval is not
head-bound by design: do not flag that as new.

**Breaks.** Carrying an approval from a non-approving verdict merges unreviewed
work; a carried approval surviving a rejection.

**Check.** For any new head-moving auto-return path (CI fix, PR-comment return)
add a fact to `decideNextStep`, not a path; read how it sets `carryApproval`, whether it requires `hasCurrentApproval`, and
whether its prompt says so (`approvalCarried`).

## 4. A `return` inside a per-host loop ends that host's pass

**Invariant.** The in_progress to reviewing transition and similar loops run
inside `Promise.all` over per-host groups. A `return` inside the per-row `for`
aborts every remaining task on that host for the tick; use `continue`.
Unreachable-host handling (`HostUnreachableError`) is the case that bit this.

**Breaks.** One task's transient host error starves every other task on that host.

**Check.** Find `return` statements inside `for (const row of hostRows)` in any
diff to the reconcile loops and confirm they are meant to end the host's pass.
