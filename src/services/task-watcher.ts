import type { FastifyInstance } from "fastify";
import { GitHubRateLimitError, isGitHubRateLimited } from "./github-fetch.js";
import { BACKGROUND_SLOWDOWN, githubReserve, runAtBackgroundPriority } from "./github-budget.js";
import { occupiesSlot, projectClaimBudgets } from "./task-project-slots.js";
import { and, eq, gt, inArray, isNotNull, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { projects, tasks } from "../db/schema.js";
import { resolveGitHubToken, resolveOwnBotLogin } from "./github-integration.js";
import { pickRepoOwners, repoKey, resolveRepoKeys, type ResolvedRepo } from "./repo-key.js";
import type { GitHubRepoRef } from "./git-remote.js";
import { GitHubApiError, listLabeledIssues, type TaskIssue } from "./github.js";
import { getIssueState, getIssueSummary, getIssueTitle } from "./github-write.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { getStoredSettings } from "./settings.js";
import { resolveTaskMasterConfig } from "./task-config.js";
import { pollRunwayQuota } from "./runway-quarantine.js";
import { enqueueTask } from "./task-claim.js";
import { onClaimRequest } from "./task-claim-request.js";
import { removeEpicMark } from "./task-epic-mark.js";
import { startEpicClaims } from "./task-epic-claims.js";
import { announceHighProposal } from "./task-proposal-notify.js";
import { readQueuePlaces, sortByPlace } from "./task-claim-order.js";
import { createFileOverlapGate, isParkResume } from "./task-file-overlap.js";
import { clearClaimPacing, startClaimPacing } from "./task-claim-pacing-sweep.js";
import { dispatchQueuedTasks } from "./task-dispatch.js";
import {
  syncUnlabeledIssueToLocal,
  FAILURE_REASON_LABEL_LOST,
  FAILURE_REASON_ISSUE_CLOSED,
} from "./task-github-sync.js";
import { syncClosedIssue } from "./task-landed-elsewhere.js";
import {
  ACTIVE_TASK_STATUSES,
  canTransition,
  recordTaskTransition,
  type TaskStatus,
} from "./task-state.js";
import { broadcastTaskEvent } from "./task-events.js";
import { isTrustedAuthor, resolveTrustedLogins } from "./task-trust.js";
import { reconcileIssueStatus } from "./task-issue-status.js";
import { proposalContentSha, type ProposalState } from "./task-proposal.js";
import { sweepCollectedNits } from "./task-nit-sweep.js";
import { hasManualDirective as isManualOnly } from "./issue-body-directives.js";
import { linkFollowUp } from "./task-follow-up.js";
import {
  dependencyGate,
  refreshTaskBlockers,
  type DependencyGateRow,
} from "./task-dependencies.js";
import { nextBoardOrder } from "./task-store.js";
import { runAsGitHubCaller } from "./github-request-stats.js";
import { reviewCapReached } from "./task-review-cap.js";

// Read-back (6.4/#217) — how many previously-tracked-but-now-missing
// issues get an individual GET check per project per sweep. Bounded so a
// repo where someone bulk-closes dozens of labeled issues at once can't
// turn one poll cycle into dozens of extra GitHub requests; the remainder
// just gets checked on a later sweep (nothing is permanently skipped,
// only deferred — logged when the cap is hit). #490a — applied
// INDEPENDENTLY to the close-sync candidate list and the unlabel-sync
// candidate list (see syncProjectTasks below), not shared between them:
// sharing one budget would let either kind of churn starve the other out
// of a sweep entirely.
const MAX_READBACK_CHECKS_PER_SWEEP = 20;

// #667 — bounds on the lazy dependency check in autoClaimReadyTasks below.
// The naive "check every ready task with dependencyCount > 0 during ingest"
// design doesn't survive this feature's own motivating scenario: a ~32-issue
// roadmap labeled ready up front has ~31 candidates with dependencies, so
// "only check tasks with dependencies" filters nothing — a per-sweep cap
// alone would still mean 20 calls/project/60s = 1200/hr against a 5000/hr
// core limit. (#759 added install-wide 429/Retry-After handling —
// githubApiFetch/githubRequest, github-fetch.ts — as the actual backstop
// against that overrun; these per-sweep caps below still matter on their
// own terms, to keep one project/pass from starving the others, not just
// to avoid tripping GitHub's limit.)
// So the check moved into autoClaimReadyTasks itself,
// where it only ever resolves blockers for a candidate the loop is actually
// about to try, bounded three ways (cheapest first): a capacity pre-count
// (§ autoClaimReadyTasks, zero calls once at cap), this TTL (skip a
// recently-checked task with no call), and this per-sweep cap as a backstop
// for the pathological "first N candidates are all blocked" ordering.
const BLOCKER_RECHECK_TTL_MS = 5 * 60 * 1000;
const MAX_DEPENDENCY_CHECKS_PER_SWEEP = 20;

// Display-refresh pass (issue: dependency badges stuck on "Checking
// dependencies…") — resolveStaleTaskBlockers below. refreshTaskBlockers's
// ONLY poll-path caller used to be autoClaimReadyTasks, which is gated on
// `autoClaimPaused` (rate-limit parks aside) and only ever looks at `ready`
// tasks — so a paused install, or one whose GitHub-linked tasks are all
// still `backlog`, left
// every one of them at `dependencyGate() === "unresolved"` forever, with
// nothing ever calling refreshTaskBlockers to move them off it. This pass
// is the fix: it runs unconditionally (still behind pollOnce's own
// `taskMaster.enabled` gate — see pollOnce's own comment on why NOT
// bypassing that one too is deliberate) so blocker state is a read-only
// display concern, not gated behind autonomous-behavior toggles the way
// claiming itself is.
//
// A SECOND, LONGER TTL than BLOCKER_RECHECK_TTL_MS on purpose — that one
// guards a claim *decision* and wants to stay tight; this one only guards a
// *badge*, and a blocker that closes is already pushed near-real-time by
// webhooks.ts's own blocker-close handler regardless of this TTL.
const BLOCKER_DISPLAY_TTL_MS = 30 * 60 * 1000;

// Independent of MAX_DEPENDENCY_CHECKS_PER_SWEEP, not shared with it — same
// reasoning as MAX_READBACK_CHECKS_PER_SWEEP's own independence from its
// sibling budget: sharing one budget would let either kind of churn starve
// the other out of a sweep entirely. Like MAX_DEPENDENCY_CHECKS_PER_SWEEP
// (and unlike MAX_READBACK_CHECKS_PER_SWEEP, which is per-project), this is
// a single global cap for the whole tick — this pass, like
// autoClaimReadyTasks, runs once per tick over a query that isn't
// project-scoped.
const MAX_DISPLAY_DEPENDENCY_CHECKS_PER_SWEEP = 10;

// #701 — fillParentIssueTitles' own cap. Same value as
// MAX_READBACK_CHECKS_PER_SWEEP/MAX_DEPENDENCY_CHECKS_PER_SWEEP,
// deliberately NOT tuned down to any one install's own distinct-parent
// count: this is a one-shot pass that goes permanently quiet once caught
// up (see that function's own doc comment), so there's no steady-state
// cost a tighter cap would be protecting against — and a cap that exactly
// matched a given install's requirement would leave zero slack for a
// transient per-parent failure (which still consumes a slot, see
// MAX_PARENT_TITLE_ATTEMPTS below) without stretching convergence past a
// single sweep.
const MAX_PARENT_TITLE_FETCHES_PER_SWEEP = 20;

// #2919 — refreshParentIssueMeta: how often one distinct parent (epic) is
// re-fetched for its state and sub-issue progress, and the per-sweep cap.
// Unlike the title fill this IS a TTL refresh: an epic's progress changes as
// its children close, and a closed epic must drop out of the board's filter.
const PARENT_META_TTL_MS = 10 * 60 * 1000;
const MAX_PARENT_META_FETCHES_PER_SWEEP = 20;
// A parent whose children are all terminal (a finished epic) is only re-checked
// this often — enough to notice a reopen without a permanent trickle of calls
// for every epic that ever existed. A parent that keeps failing (deleted or
// private epic) backs off to the same interval after this many failures.
const PARENT_META_SETTLED_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_PARENT_META_FAILURES = 3;

// A deleted or private parent 404s forever, and this pass has no TTL to
// rate-limit re-attempts the way the blocker pass's BLOCKER_DISPLAY_TTL_MS
// does — without a give-up point, one permanently-unreachable parent would
// burn a cap slot every single sweep, forever. Per-watcher-instance (see
// parentTitleFetchAttempts below), so a restart retries — correct for the
// "parent was private, now isn't" case.
const MAX_PARENT_TITLE_ATTEMPTS = 3;

// Cap on the attempt-counter Map itself — nothing otherwise bounds how many
// distinct permanently-unreachable parents could accumulate keys. NOT an
// LRU (a `Map.set` on an existing key doesn't reorder JS iteration order):
// eviction below prefers a key that's already given up
// (attempts >= MAX_PARENT_TITLE_ATTEMPTS) over the oldest-inserted one, so
// pressure doesn't preferentially reset exactly the entries this cap and
// the give-up counter exist to keep quiet — a true LRU/FIFO eviction would
// tend to evict whichever parent has been failing longest, which is
// disproportionately likely to be one already at its give-up limit.
const MAX_PARENT_TITLE_ATTEMPT_ENTRIES = 500;

export { isManualOnly };

// #1016 — an issue with GitHub sub-issues that still has OPEN children is a
// tracking epic, not leaf work: dispatching it to a worker produces a
// zero-commit turn (there is nothing in the epic's own body to implement)
// that fails the task and posts "agent ended its turn with no commits"
// publicly on the issue (task-reconciler.ts's checkReviewingGate), or — if
// a human clicks Approve anyway — closes the tracking issue while its
// children are still open (task-github-sync.ts). We check for outstanding
// OPEN work (`total - completed > 0`), not just any attached children,
// because GitHub's `sub_issues_summary.total` is cumulative (counts every
// linked child, closed or open; `completed` is the separate closed count).
// Checking total > 0 would keep the flag true indefinitely even after all
// children close, preventing a human-dragged `ready` override from
// surviving the next poll sweep — see the demotion block below for why
// that matters. With this shape, a completed epic (all children closed) is
// no longer treated as an epic, so manual overrides stick permanently.
// `undefined` (a webhook-built TaskIssue, which has no
// sub_issues_summary to read) is treated as "not known to be an epic" —
// the same "leave it alone, no fail-closed reasoning" posture #701 already
// established for this field, not "not an epic."
// Issues already warned about as untrusted — see upsertIssueTask's trust gate.
// Bounded: once full, further issues are counted (not warned individually) and
// a running "suppressed" total is logged at the 1st and every 100th, so a
// sustained influx stays visible instead of going silent.
const MAX_WARNED_UNTRUSTED = 500;
const warnedUntrustedIssues = new Set<string>();
let suppressedUntrustedWarnings = 0;

function isEpicIssue(issue: TaskIssue): boolean {
  return (issue.subIssues?.total ?? 0) - (issue.subIssues?.completed ?? 0) > 0;
}

/**
 * #490 — the insert-or-update-per-(project,issue) ingest write, lifted out
 * of the poll sweep below so `webhooks.ts`'s webhook-driven ingest can
 * share the exact same logic rather than reimplementing it and risking the
 * two drifting apart. See the poll sweep's own doc comment for the
 * reasoning behind each piece (backlog-vs-ready default, the
 * onConflictDoUpdate target/set split, the `IS NOT` no-op guard).
 */
export function upsertIssueTask(
  app: FastifyInstance,
  projectId: number,
  issue: TaskIssue,
  // The App bot's own login, lowercased (resolveOwnBotLogin). An untrusted
  // author that IS this install's bot is ingested as a "proposal" instead of
  // being dropped: backlog until a human approves. Null/absent = no App.
  ownBotLogin?: string | null,
): void {
  // Trust gate — an issue opened by someone with no standing in the repo
  // (or with the label added by a template/Action rather than a maintainer)
  // must not become an autonomous worker's spec. Runs before the upsert, so
  // no insert and no title/body update of an already-known row (author and
  // association are fixed per issue, so this also stops post-label body
  // edits by an outsider); the only write is the ready→backlog demotion below.
  const trustedAuthor = isTrustedAuthor(
    issue.authorAssociation,
    issue.authorLogin,
    resolveTrustedLogins(app),
  );
  const isProposal =
    !trustedAuthor &&
    ownBotLogin != null &&
    issue.authorLogin != null &&
    issue.authorLogin.toLowerCase() === ownBotLogin;
  if (!trustedAuthor && !isProposal) {
    // Warn once per issue, not once per 60s sweep — bounded so a flood of
    // untrusted labeled issues can't grow the set without limit.
    const key = `${projectId}#${issue.number}`;
    if (!warnedUntrustedIssues.has(key)) {
      if (warnedUntrustedIssues.size < MAX_WARNED_UNTRUSTED) {
        warnedUntrustedIssues.add(key);
        app.log.warn(
          { projectId, issueNumber: issue.number, author: issue.authorLogin },
          "[task-watcher] ignoring labeled issue from untrusted author — add the login to Task Master's trusted logins to allow it",
        );
      } else {
        suppressedUntrustedWarnings++;
        if (suppressedUntrustedWarnings === 1 || suppressedUntrustedWarnings % 100 === 0) {
          app.log.warn(
            { suppressed: suppressedUntrustedWarnings },
            "[task-watcher] untrusted-author warning limit reached — further untrusted issues are ignored without individual warnings",
          );
        }
      }
    }
    // An already-known row (ingested before this gate, or its author since
    // dropped off the allowlist) must not stay auto-claimable: demote an
    // unstarted `ready` one to backlog, so it only runs if a human drags it.
    const demoted = app.db
      .update(tasks)
      .set({ status: "backlog" satisfies TaskStatus })
      .where(
        and(
          eq(tasks.projectId, projectId),
          eq(tasks.issueNumber, issue.number),
          eq(tasks.status, "ready" satisfies TaskStatus),
          isNull(tasks.sessionId),
          // A proposal row is demoted by the proposal path below, not here: this
          // branch also runs when the own-bot lookup merely failed this sweep.
          isNull(tasks.proposalState),
        ),
      )
      .returning({ id: tasks.id })
      .all();
    for (const { id } of demoted) {
      recordTaskTransition(app, {
        taskId: id,
        projectId,
        from: "ready",
        to: "backlog",
        via: "github-sync-untrusted-author",
        context: { issueNumber: issue.number },
      });
    }
    // A worker already running on this issue (author since removed from the
    // allowlist, or ingested before the gate existed) is deliberately left
    // alone — a human approves its output — but surface the drift so an
    // operator notices an in-flight task whose spec is no longer trusted.
    const inFlight = app.db
      .select({ id: tasks.id, status: tasks.status })
      .from(tasks)
      .where(
        and(
          eq(tasks.projectId, projectId),
          eq(tasks.issueNumber, issue.number),
          inArray(tasks.status, [...ACTIVE_TASK_STATUSES]),
        ),
      )
      .all();
    for (const t of inFlight) {
      const flightKey = `${projectId}#${issue.number}#in-flight-${t.id}`;
      if (
        warnedUntrustedIssues.has(flightKey) ||
        warnedUntrustedIssues.size >= MAX_WARNED_UNTRUSTED
      ) {
        continue;
      }
      warnedUntrustedIssues.add(flightKey);
      app.log.warn(
        { projectId, issueNumber: issue.number, taskId: t.id, status: t.status },
        "[task-watcher] in-flight task's issue is from an untrusted author — left running; review its output before approving",
      );
    }
    return;
  }
  // #490a — checked BEFORE the write so a genuinely new task can be told
  // apart from a re-sighting update (even a real one, where a column
  // actually changed) for the /ws/tasks broadcast below. Widened beyond a
  // bare existence check (originally just `{ id }`) to also carry what the
  // relabel-resurrection check right below needs — one query either way,
  // same (projectId, issueNumber) pair the upsert's own conflict target
  // already indexes on.
  const existingRow = app.db
    .select({
      id: tasks.id,
      status: tasks.status,
      failureReason: tasks.failureReason,
      branchName: tasks.branchName,
      worktreePath: tasks.worktreePath,
      // #1016 (Hermes-equivalent review catch) — the re-sighting epic-demotion
      // check below needs this to tell "newly detected" from "already known,"
      // see that check's own doc comment for why.
      subIssueTotal: tasks.subIssueTotal,
      // The pre-update body — the manual-directive-removal promotion below
      // compares it against this sighting's body.
      body: tasks.body,
      title: tasks.title,
      sessionId: tasks.sessionId,
      proposalState: tasks.proposalState,
      approvedBodySha: tasks.approvedBodySha,
    })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), eq(tasks.issueNumber, issue.number)))
    .get();
  const existed = existingRow !== undefined;
  // A row Mullion filed as a proposal itself (the nit sweep) stays one even
  // when the token that filed its issue belongs to a trusted human.
  const proposed = isProposal || (existingRow !== undefined && existingRow.proposalState !== null);

  const initialStatus =
    isProposal || isManualOnly(issue.body) || isEpicIssue(issue) ? "backlog" : "ready";

  // #667 — dependencyCount is only present on a listLabeledIssues-sourced
  // TaskIssue (the poll sweep); a webhook-built one (routes/webhooks.ts) has
  // no summary to read and omits it entirely. The `set`/`where` additions
  // below are built in lockstep, and ONLY when it's present — a webhook-
  // driven re-sighting must not reset an already-known count back to
  // unknown, and the `where` no-op guard shouldn't fire on a column that
  // isn't actually part of this write.
  const hasDependencyCount = issue.dependencyCount !== undefined;
  // #701 — same lockstep-only-when-present rule as hasDependencyCount above,
  // but `null` is a meaningful, DISTINCT state from `undefined` here: a
  // poll-sourced `issue.parent === null` means "GitHub confirms no parent"
  // and must actively clear a previously-stored one (a parent can be
  // removed), while `issue.parent === undefined` (a webhook-built TaskIssue,
  // which has no parent_issue_url to read) must leave a stored parent alone.
  const hasParent = issue.parent !== undefined;
  const hasSubIssues = issue.subIssues !== undefined;
  const newParentNumber = issue.parent?.number ?? null;
  const newParentRepo = issue.parent?.repo ?? null;

  const row = app.db
    .insert(tasks)
    .values({
      projectId,
      issueNumber: issue.number,
      title: issue.title,
      body: issue.body,
      htmlUrl: issue.htmlUrl,
      status: initialStatus,
      // A first sighting lands at the bottom of its column. A re-sighting
      // never writes this: `set` below leaves boardOrder alone.
      boardOrder: existed ? 0 : nextBoardOrder(app.db, initialStatus),
      proposalState: isProposal ? ("proposed" satisfies ProposalState) : null,
      dependencyCount: issue.dependencyCount ?? null,
      parentIssueNumber: newParentNumber,
      parentIssueRepo: newParentRepo,
      // parentIssueTitle deliberately omitted — defaults to NULL, which is
      // exactly what arms task-watcher.ts's fillParentIssueTitles for a
      // freshly-ingested child.
      subIssueTotal: issue.subIssues?.total ?? null,
      subIssueCompleted: issue.subIssues?.completed ?? null,
    })
    .onConflictDoUpdate({
      target: [tasks.projectId, tasks.issueNumber],
      set: {
        title: issue.title,
        body: issue.body,
        htmlUrl: issue.htmlUrl,
        updatedAt: new Date(),
        ...(hasDependencyCount ? { dependencyCount: issue.dependencyCount } : {}),
        ...(hasParent
          ? {
              parentIssueNumber: newParentNumber,
              parentIssueRepo: newParentRepo,
              // Clear the denormalised title iff the parent identity
              // actually moved — otherwise every re-sighting would wipe a
              // filled cache and fillParentIssueTitles would refetch it
              // forever. Bare (unqualified) column references inside an
              // ON CONFLICT DO UPDATE SET/WHERE refer to the row's CURRENT
              // (pre-update) value in SQLite — i.e. the stored value being
              // compared against, not the incoming one — verified against
              // a real DB in task-watcher.test.ts rather than trusted from
              // docs alone, since a silent misread here fails in either
              // direction (title never clears, or clears every sweep).
              parentIssueTitle: sql`CASE WHEN ${tasks.parentIssueNumber} IS NOT ${newParentNumber}
                                          OR ${tasks.parentIssueRepo} IS NOT ${newParentRepo}
                                     THEN NULL ELSE ${tasks.parentIssueTitle} END`,
              // #2919 — the epic's own state/progress belong to the parent
              // identity too; clear them with the title so a re-parented
              // child never shows the old epic's numbers.
              parentIssueState: sql`CASE WHEN ${tasks.parentIssueNumber} IS NOT ${newParentNumber}
                                          OR ${tasks.parentIssueRepo} IS NOT ${newParentRepo}
                                     THEN NULL ELSE ${tasks.parentIssueState} END`,
              parentSubIssueTotal: sql`CASE WHEN ${tasks.parentIssueNumber} IS NOT ${newParentNumber}
                                          OR ${tasks.parentIssueRepo} IS NOT ${newParentRepo}
                                     THEN NULL ELSE ${tasks.parentSubIssueTotal} END`,
              parentSubIssueCompleted: sql`CASE WHEN ${tasks.parentIssueNumber} IS NOT ${newParentNumber}
                                          OR ${tasks.parentIssueRepo} IS NOT ${newParentRepo}
                                     THEN NULL ELSE ${tasks.parentSubIssueCompleted} END`,
            }
          : {}),
        ...(hasSubIssues
          ? {
              subIssueTotal: issue.subIssues?.total,
              subIssueCompleted: issue.subIssues?.completed,
            }
          : {}),
      },
      where: sql`${tasks.title} IS NOT ${issue.title} OR ${tasks.body} IS NOT ${issue.body} OR ${tasks.htmlUrl} IS NOT ${issue.htmlUrl}
        ${hasDependencyCount ? sql`OR ${tasks.dependencyCount} IS NOT ${issue.dependencyCount}` : sql``}
        ${hasParent ? sql`OR ${tasks.parentIssueNumber} IS NOT ${newParentNumber} OR ${tasks.parentIssueRepo} IS NOT ${newParentRepo}` : sql``}
        ${hasSubIssues ? sql`OR ${tasks.subIssueTotal} IS NOT ${issue.subIssues?.total} OR ${tasks.subIssueCompleted} IS NOT ${issue.subIssues?.completed}` : sql``}`,
    })
    .returning({ id: tasks.id })
    .get();

  // #488/#490a — a brand-new task gets a live "ingested" event on the same
  // /ws/tasks channel transitions use, so the Tasks panel shows it within
  // ~1s instead of waiting for the next 60s poll — the same latency gap
  // #488 closed for status changes, now closed for arrivals too. Only
  // fires when `existed` was false: the `where` clause above means `row`
  // can be undefined for a no-op re-sighting anyway, but the `existed`
  // check is what actually distinguishes "new" from "updated with a real
  // change" — both leave `row` populated.
  if (!existed && row) {
    broadcastTaskEvent({ taskId: row.id, projectId, kind: "ingested", ts: Date.now() });
    if (isProposal) linkFollowUp(app, projectId, issue);
    if (isProposal) announceHighProposal(app, projectId, issue, undefined);
    return;
  }

  // A proposal (the install's own bot's issue) must never be runnable without
  // a human Approve. A row that is not yet a proposal (ingested before the
  // bot lost trust, say) becomes one; an approved one stays approved only
  // while title+body are exactly what the human approved. Both demote an
  // unstarted `ready` task, like the untrusted-author branch above.
  if (proposed && existingRow !== undefined) {
    const stillApproved =
      existingRow.proposalState === "approved" &&
      existingRow.approvedBodySha === proposalContentSha(issue.title, issue.body);
    const unstarted = existingRow.sessionId === null;
    if (!stillApproved && existingRow.proposalState !== "proposed" && unstarted) {
      app.db
        .update(tasks)
        .set({ proposalState: "proposed" satisfies ProposalState, approvedBodySha: null })
        .where(
          and(
            eq(tasks.id, existingRow.id),
            isNull(tasks.sessionId),
            inArray(tasks.status, ["backlog", "ready"] satisfies TaskStatus[]),
          ),
        )
        .run();
      const demotedProposal = app.db
        .update(tasks)
        .set({ status: "backlog" satisfies TaskStatus })
        .where(
          and(
            eq(tasks.id, existingRow.id),
            eq(tasks.status, "ready" satisfies TaskStatus),
            isNull(tasks.sessionId),
          ),
        )
        .run();
      if (demotedProposal.changes > 0) {
        recordTaskTransition(app, {
          taskId: existingRow.id,
          projectId,
          from: "ready",
          to: "backlog",
          via: "github-sync-proposal-body-changed",
          context: { issueNumber: issue.number },
        });
      }
    } else if (!stillApproved && existingRow.proposalState === "approved" && !unstarted) {
      const flightKey = `${projectId}#${issue.number}#proposal-edited-${existingRow.id}`;
      if (
        !warnedUntrustedIssues.has(flightKey) &&
        warnedUntrustedIssues.size < MAX_WARNED_UNTRUSTED
      ) {
        warnedUntrustedIssues.add(flightKey);
        app.log.warn(
          { projectId, issueNumber: issue.number, taskId: existingRow.id },
          "[task-watcher] an approved proposal's issue was edited after approval — left running; review its output before approving",
        );
      }
    }
  }

  // The worker's report of this issue can arrive after its first sighting.
  if (isProposal) linkFollowUp(app, projectId, issue);
  if (proposed) announceHighProposal(app, projectId, issue, existingRow?.body);

  // #1016 — the upsert above never touches `status` on a re-sighting (same
  // "durable subset only" rule the relabel-resurrection comment below
  // explains), so an issue that GAINS sub-issues after already being
  // ingested `ready` would otherwise stay claimable forever: subIssueTotal
  // flowing in on a later sweep doesn't retroactively re-run the
  // `initialStatus` epic check above, that only runs at first insert.
  // Demoted here instead, narrowly: only `ready → backlog`, and only when
  // no session has ever touched this task (`sessionId IS NULL`) — a
  // `claimed`/`in_progress`/`reviewing`/`done`/`failed` task is not this
  // guard's business, and a task a human has already started work on keeps
  // going regardless of what GitHub reports about its children afterward.
  //
  // Also gated on `(existingRow.subIssueTotal ?? 0) === 0` — i.e. only on
  // the TRANSITION into "known to be an epic," not on every re-sighting of
  // an already-known one. Once `subIssueTotal` is already
  // non-null-and-nonzero in the DB, this block never fires again for that
  // task, so a human override sticks permanently — matching #1021's own
  // "not automatic" reverse-direction design, this is the forward-direction
  // equivalent: detect once, then leave it to a human. With `isEpicIssue`
  // now checking outstanding OPEN work (total - completed > 0) rather than
  // cumulative total, a completed epic (all children closed) is no longer
  // treated as an epic, so a human-dragged `ready` survives the next poll
  // sweep — no special escape-hatch logic needed.
  const isNewlyDetectedEpic = (existingRow?.subIssueTotal ?? 0) === 0 && isEpicIssue(issue);
  if (existingRow !== undefined && isNewlyDetectedEpic) {
    const demoted = app.db
      .update(tasks)
      .set({ status: "backlog" satisfies TaskStatus })
      .where(
        and(
          eq(tasks.id, existingRow.id),
          eq(tasks.status, "ready" satisfies TaskStatus),
          isNull(tasks.sessionId),
        ),
      )
      .run();
    if (demoted.changes > 0) {
      recordTaskTransition(app, {
        taskId: existingRow.id,
        projectId,
        from: "ready",
        to: "backlog",
        via: "github-sync-epic-detected",
        context: { issueNumber: issue.number },
      });
    }
  }

  // Manual-directive addition — the mirror of the removal rule below. An
  // issue ingested `ready` whose body LATER gains `Manual: true` would stay
  // auto-claimable forever (the upsert never touches `status`), so the edit
  // that adds the directive demotes it. Edge-triggered on the previous body
  // lacking the directive, so a human who drags it back to `ready` keeps
  // that choice; the guarded UPDATE leaves anything claimed or with a
  // session alone.
  if (existingRow !== undefined && !isManualOnly(existingRow.body) && isManualOnly(issue.body)) {
    const demotedManual = app.db
      .update(tasks)
      .set({ status: "backlog" satisfies TaskStatus })
      .where(
        and(
          eq(tasks.id, existingRow.id),
          eq(tasks.status, "ready" satisfies TaskStatus),
          isNull(tasks.sessionId),
        ),
      )
      .run();
    if (demotedManual.changes > 0) {
      recordTaskTransition(app, {
        taskId: existingRow.id,
        projectId,
        from: "ready",
        to: "backlog",
        via: "github-sync-manual-added",
        context: { issueNumber: issue.number },
      });
    }
  }

  // Manual-directive removal — an issue ingested to `backlog` because its
  // body carried `Manual: true` stays parked after the line is deleted
  // (the upsert never touches `status`). The edit itself is the evidence a
  // human wanted it claimable: the PREVIOUS body had the directive and this
  // one doesn't. A later re-sighting can't promote (the old body no longer
  // has it), so a task a human moved back to `backlog` stays put. Epics with
  // open sub-issues stay parked, and the guarded UPDATE leaves anything that
  // moved or already has a session alone. Promotion only makes the task
  // claimable; dispatch gates (dependencies, caps) still apply.
  if (
    existingRow !== undefined &&
    isManualOnly(existingRow.body) &&
    !isManualOnly(issue.body) &&
    !isEpicIssue(issue) &&
    !proposed
  ) {
    const promoted = app.db
      .update(tasks)
      .set({ status: "ready" satisfies TaskStatus })
      .where(
        and(
          eq(tasks.id, existingRow.id),
          eq(tasks.status, "backlog" satisfies TaskStatus),
          isNull(tasks.sessionId),
        ),
      )
      .run();
    if (promoted.changes > 0) {
      recordTaskTransition(app, {
        taskId: existingRow.id,
        projectId,
        from: "backlog",
        to: "ready",
        via: "github-sync-manual-removed",
        context: { issueNumber: issue.number },
      });
    }
  }

  // Relabel-resurrection — a task that previously auto-failed because its
  // GitHub issue lost the `mullion-task` label
  // (`syncUnlabeledIssueToLocal`, task-github-sync.ts) self-heals the
  // moment a sighting here confirms the label is present again, closing
  // the loop that otherwise left a re-added label a silent no-op (the
  // upsert above never touches `status` on a re-sighting). A DELIBERATE
  // separate, status-guarded UPDATE — not folded into the upsert's own
  // `set`/`where` above — for two reasons: it keeps the ingest write's
  // `set` clause free of a `status` column entirely (so an ordinary
  // re-sighting can never touch status, matching every other column's
  // documented "durable subset only" rule), and the guarded
  // `.where(...).run(); if (changes === 0) return;` shape is this exact
  // file's own established idiom for "did my specific condition actually
  // still hold at write time" (`syncClosedIssueToLocal`/
  // `syncUnlabeledIssueToLocal`, task-github-sync.ts) — so the `changes`
  // count is the definitive, race-safe signal for whether resurrection
  // actually happened, not an inference from before/after status that
  // could be confounded by an unrelated concurrent write.
  //
  // Scoped narrowly, mirroring `syncUnlabeledIssueToLocal`'s own "leave
  // anything with real work behind it alone" posture:
  //  - the EXACT label-lost failure reason, not FAILURE_REASON_ISSUE_CLOSED
  //    — a closed issue re-gaining the label must NOT reopen it, since
  //    listLabeledIssues (the poll path) never surfaces a closed issue in
  //    the first place and the webhook path guards issue.state separately
  //    (routes/webhooks.ts) — this condition is the second, belt-and-
  //    suspenders line of defense against resurrecting a closed one.
  //  - no branch/worktree — a task that was ever claimed has real work and
  //    its own cleanup story; this must never short-circuit that.
  if (
    existingRow !== undefined &&
    existingRow.status === "cancelled" &&
    existingRow.failureReason === FAILURE_REASON_LABEL_LOST &&
    existingRow.branchName === null &&
    existingRow.worktreePath === null
  ) {
    const resurrectableStatus =
      proposed || isManualOnly(issue.body) || isEpicIssue(issue) ? "backlog" : "ready";
    const resurrected = app.db
      .update(tasks)
      .set({
        status: resurrectableStatus,
        failureReason: null,
        failureDiagnostics: null,
        completedAt: null,
        // Like a retry (task-retry.ts): a task the user archived while it was
        // failed comes back visible, not hidden on the backlog.
        archivedAt: null,
        ...(proposed
          ? { proposalState: "proposed" satisfies ProposalState, approvedBodySha: null }
          : {}),
      })
      .where(
        and(
          eq(tasks.id, existingRow.id),
          eq(tasks.status, "cancelled" satisfies TaskStatus),
          eq(tasks.failureReason, FAILURE_REASON_LABEL_LOST),
          isNull(tasks.branchName),
          isNull(tasks.worktreePath),
        ),
      )
      .run();
    if (resurrected.changes > 0) {
      recordTaskTransition(app, {
        taskId: existingRow.id,
        projectId,
        from: "cancelled",
        to: resurrectableStatus,
        via: "github-sync-relabeled",
        context: { issueNumber: issue.number },
      });
    }
  }

  // Repair: Archive only accepts done/failed, so an archived backlog/ready task
  // is a leftover (e.g. a relabel revived it before it cleared archivedAt) and
  // would stay hidden with no Unarchive. A deliberately archived done/failed
  // task is untouched. Decision: every other path that sets backlog/ready
  // (demotions above, task-dispatch, task-start-fresh, task-rate-limit-park)
  // moves a task that is not finished, so it cannot be archived; the sweep
  // here covers any that slipped through.
  app.db
    .update(tasks)
    .set({ archivedAt: null })
    .where(
      and(
        eq(tasks.projectId, projectId),
        eq(tasks.issueNumber, issue.number),
        inArray(tasks.status, ["backlog", "ready"] satisfies TaskStatus[]),
        isNotNull(tasks.archivedAt),
      ),
    )
    .run();
}

// Stagger initial fetches so N projects don't all hit GitHub at once — same
// shape as github-pr-poller.ts's own STARTUP_STAGGER_MS.
const STARTUP_STAGGER_MS = 2_000;

/**
 * How many slots auto-claim pacing treats as taken: running tasks plus queued
 * ones that are genuinely waiting for a worker slot.
 *
 * A task held for a required host (issue #2006, `tasks.dispatchHeld`) is not
 * waiting for a slot — it cannot run
 * until its host returns — so it must not use up the pacing budget, or one
 * sleeping Mac would stall every unrelated ready task.
 */
export function countOccupiedSlots(app: FastifyInstance): number {
  return app.db.select({ id: tasks.id }).from(tasks).where(occupiesSlot()).all().length;
}

/**
 * Background poller for the task watcher (Phase 2.5's thin slice, issue
 * #214; hardened in Phase 6's 6.9/#233 and 6.4/#217). Discovers open,
 * `MULLION_TASK_LABEL`-labeled issues on every connected project's repo —
 * local or remote-hosted (#484) — and records them as tasks —
 * insert-or-**update** per (projectId, issueNumber): a first sighting
 * inserts a new row (see `initialStatusFor` for the backlog-vs-ready
 * default), a repeat sighting updates only the durable subset
 * (title/body/htmlUrl) an issue is authoritative for, per the roadmap's
 * reconciliation rule — `boardOrder` and every runtime column are never
 * touched by this sync, so a task the user has already dragged, claimed, or
 * advanced is never reset by the next poll. `status` is untouched too EXCEPT
 * for one narrow, self-inflicted case this sync itself created: a task it
 * auto-failed for losing the tracking label springs back to ready/backlog
 * the moment a re-sighting confirms the label is back — see
 * `upsertIssueTask`'s own `canResurrect` doc comment. The unique index on
 * `tasks` drives the conflict target, not a last-seen cursor.
 *
 * #484 — resolves each project's repo via `resolveRepoRef(app, {cwd,
 * hostId})` (host-aware: a local call reads `.git/config` directly, a
 * remote one proxies to `/internal/github-repo`) rather than the raw
 * `parseGitRemote(cwd)` this used to call directly — that was this sweep's
 * whole reason for being local-hosted-projects-only, now resolved the same
 * way task-github-sync.ts's writes already were.
 *
 * Mirrors github-pr-poller.ts's shape closely (re-entrancy guard, staggered
 * initial sweep, `.unref()`'d timers, per-row errors logged and skipped so
 * one bad repo can't abort the sweep) — deliberately, since this is the same
 * "poll every connected project's GitHub repo on an interval" problem.
 */
export function startTaskWatcher(app: FastifyInstance): () => void {
  let interval: ReturnType<typeof setInterval> | null = null;
  let sweepTimer: ReturnType<typeof setTimeout> | null = null;
  let running = false;

  // #4238 — counts sweeps, so that the display-only checks can run on every
  // BACKGROUND_SLOWDOWN-th one while a budget is low.
  let sweepCount = 0;

  /** Whether this sweep makes the display-only checks with `token`. */
  function displayChecksDue(token: string): boolean {
    const { level } = githubReserve(token);
    if (level === "ok") return true;
    return level === "slow" && sweepCount % BACKGROUND_SLOWDOWN === 0;
  }

  // #701 — fillParentIssueTitles' give-up counter, keyed by `repo#number`.
  // Lives at this scope (one per startTaskWatcher instance, i.e. per
  // process) rather than per-tick, so it actually bounds attempts across
  // sweeps — see MAX_PARENT_TITLE_ATTEMPTS' own comment.
  const parentTitleFetchAttempts = new Map<string, number>();
  // #2919 — `repo#number` -> last attempt (success or failure) for
  // refreshParentIssueMeta's TTL. In-memory: a restart refreshes everything
  // once, which is what populates a fresh install's epic counts.
  const parentMetaFetchedAt = new Map<string, number>();
  // Consecutive failures per parent, for the backoff above. Cleared on success.
  const parentMetaFailures = new Map<string, number>();

  // #484 — every connected project, not just local-hosted ones; the
  // `!row.hostId` normalization (a pre-#26 row predating the NOT NULL
  // default on this column) now matters beyond defense in depth, since
  // syncProjectTasks threads hostId through to resolveRepoRef, which needs
  // a real host id string, never a falsy one.
  function pollableProjectRows() {
    return (
      app.db
        .select({ id: projects.id, cwd: projects.cwd, hostId: projects.hostId })
        .from(projects)
        // Oldest first: the repo-owner rule (#2233) treats the first project on
        // a repo as the one that imports its issues.
        .orderBy(projects.createdAt, projects.id)
        .all()
        .map((row) => ({ ...row, hostId: row.hostId || LOCAL_HOST_ID }))
    );
  }

  async function syncProjectTasks(
    projectId: number,
    cwd: string,
    hostId: string,
    label: string,
    // #667 — populated here with this sweep's own freshly-resolved
    // repoRef/token so autoClaimReadyTasks's lazy dependency checks (called
    // once, after every project's syncProjectTasks has run for this same
    // tick — see pollOnce below) can reuse them instead of re-resolving. A
    // fresh Map per pollOnce tick, not a module/closure-level one: reusing
    // a prior tick's token across ticks would risk a silently-stale
    // credential for a project whose resolution happens to fail on a later
    // tick, for zero benefit (resolveGitHubToken already caches).
    githubContext: Map<number, { owner: string; repo: string; token: string }>,
    // #2233 — repoKey → id of the one project that imports that repo's issues.
    // A project that is not the owner still joins `githubContext` (its
    // existing tasks keep being reconciled) but ingests nothing.
    repoOwners: Map<string, number>,
    // #2233 — repoKey → open+labeled issue numbers the owner fetched this
    // tick, so a non-owner can still run its close/unlabel read-back.
    ownerIssueSets: Map<string, Set<number>>,
    // Resolved once per tick by resolveRepoKeys (null: no GitHub repo, or
    // its host is unreachable right now).
    repoRef: GitHubRepoRef | null,
  ): Promise<void> {
    if (!repoRef) {
      // #484 — for a remote-hosted project, `null` here is now ambiguous:
      // "not a GitHub repo" (the same durable case a local project's null
      // means) vs. "couldn't reach this project's host" (resolveRepoKeys'
      // own handling of an unreachable host). Logged at debug so a dead agent host
      // doesn't silently look identical to a project that was never on
      // GitHub — matching this sweep's own read-back-cap logging posture
      // elsewhere in this file.
      if (hostId !== LOCAL_HOST_ID) {
        app.log.debug(
          { projectId, hostId },
          "[task-watcher] could not resolve a GitHub repo for this remote-hosted project (not a GitHub repo, or its host is unreachable) — skipping",
        );
      }
      return;
    }

    // #489 remaining scope — resolved per-project, AFTER repoRef, the same
    // reorder task-github-sync.ts/task-promote.ts already use: an App
    // installation token is scoped to a single repo, so there's no longer
    // one token to resolve for the whole sweep up front. Falls back to the
    // shared PAT/OAuth token when no App covers this repo (or no App is
    // configured at all) — this is what makes Task Master's own ingest
    // consistently App-scoped instead of writes-only, closing the gap an
    // install configuring an App would otherwise still hit on every read.
    let token: string | null;
    try {
      token = await resolveGitHubToken(app, repoRef);
    } catch (err) {
      if (!(err instanceof GitHubRateLimitError)) throw err;
      // No token can be minted during the pause (#4238): only this project's
      // GitHub part is skipped, local claim and dispatch carry on.
      app.log.debug(
        { projectId, owner: repoRef.owner, repo: repoRef.repo },
        "[task-watcher] skipped for the GitHub rate limit",
      );
      return;
    }
    if (!token) {
      app.log.debug(
        { projectId, owner: repoRef.owner, repo: repoRef.repo },
        "[task-watcher] no GitHub token available for this project, skipping",
      );
      return;
    }
    githubContext.set(projectId, { owner: repoRef.owner, repo: repoRef.repo, token });

    const key = repoKey(repoRef);
    const ownerId = repoOwners.get(key);
    const isOwner = ownerId === undefined || ownerId === projectId;
    if (!isOwner) {
      app.log.info(
        { projectId, ownerProjectId: ownerId, owner: repoRef.owner, repo: repoRef.repo },
        "[task-watcher] skipping issue import: another project owns (or may own) this repo",
      );
    }

    try {
      let openIssueNumbers: Set<number>;
      if (isOwner) {
        const fetchedAt = Date.now();
        const issues = await listLabeledIssues(token, repoRef.owner, repoRef.repo, label);
        // Phase 6 (6.9/#233) — a first sighting of an issue is inserted
        // "ready" (auto-claim eligible) unless its body opts out via
        // `Manual: true`, in which case "backlog" — see upsertIssueTask's own
        // doc comment. A repeat sighting never touches status.
        const ownBotLogin = await resolveOwnBotLogin(app);
        for (const issue of issues) {
          upsertIssueTask(app, projectId, issue, ownBotLogin);
          // GitHub's issue status, both ways (task-issue-status.ts). Poll-only:
          // a status change made on GitHub lands on the next tick.
          if (issue.planningStatus !== undefined) {
            reconcileIssueStatus(
              app,
              projectId,
              repoRef,
              issue.number,
              issue.planningStatus,
              isTrustedAuthor(
                issue.authorAssociation,
                issue.authorLogin,
                resolveTrustedLogins(app),
              ),
              fetchedAt,
            );
          }
        }
        openIssueNumbers = new Set(issues.map((i) => i.number));
        ownerIssueSets.set(key, openIssueNumbers);
      } else {
        // The owner (oldest, so it ran first) already fetched this repo's
        // set. Absent means the owner failed or is deferred this tick: skip
        // the read-back rather than guess. Both sync helpers re-confirm with
        // getIssueState, so a stale set never causes a false failure.
        const shared = ownerIssueSets.get(key);
        if (!shared) return;
        openIssueNumbers = shared;
      }

      // Read-back (6.4/#217, widened by #490a) — a previously-tracked,
      // still-non-terminal task whose issue no longer appears in this
      // sweep's open+labeled set has either been closed or had the label
      // removed on GitHub. Two disjoint candidate lists below (a task's
      // status is single-valued, so a row can only ever land in one),
      // each with its OWN cap rather than sharing one: widening the old
      // "reviewing only" set to also include backlog/ready for the unlabel
      // check would otherwise let a busy board's backlog/ready churn starve
      // "reviewing" tasks (or vice versa) out of every sweep once either
      // set alone exceeded the shared cap — see MAX_READBACK_CHECKS_PER_SWEEP's
      // own doc comment for why a cap exists at all.
      //
      // Filtered BEFORE the cap below (independent review, PR #474) — not
      // just before the network call. A task whose status can't possibly
      // be acted on for either check (claimed/in_progress: not
      // canTransition(status,"done"), and not backlog/ready either) is
      // excluded up front rather than costing a GitHub request purely to
      // produce a log line — the same "leave it alone, don't even check"
      // posture the pre-#490a code already had for closed-while-claimed.
      const trackedNonTerminal = app.db
        .select()
        .from(tasks)
        .where(
          and(
            eq(tasks.projectId, projectId),
            isNotNull(tasks.issueNumber),
            notInArray(tasks.status, ["done", "failed", "cancelled"]),
          ),
        )
        .all();
      const disappearedForClose = trackedNonTerminal.filter(
        (t) =>
          !openIssueNumbers.has(t.issueNumber!) && canTransition(t.status as TaskStatus, "done"),
      );
      const disappearedForUnlabel = trackedNonTerminal.filter(
        (t) =>
          !openIssueNumbers.has(t.issueNumber!) && (t.status === "backlog" || t.status === "ready"),
      );
      if (disappearedForClose.length > MAX_READBACK_CHECKS_PER_SWEEP) {
        app.log.warn(
          { projectId, total: disappearedForClose.length, checking: MAX_READBACK_CHECKS_PER_SWEEP },
          "[task-watcher] more issues dropped out of the labeled set than this sweep checks for close-sync — remainder deferred to a later sweep",
        );
      }
      if (disappearedForUnlabel.length > MAX_READBACK_CHECKS_PER_SWEEP) {
        app.log.warn(
          {
            projectId,
            total: disappearedForUnlabel.length,
            checking: MAX_READBACK_CHECKS_PER_SWEEP,
          },
          "[task-watcher] more issues dropped out of the labeled set than this sweep checks for unlabel-sync — remainder deferred to a later sweep",
        );
      }
      const projectRef = { cwd, hostId };
      for (const task of disappearedForClose.slice(0, MAX_READBACK_CHECKS_PER_SWEEP)) {
        await syncClosedIssue(app, task, projectRef);
      }
      // #490a — confirm before acting: "dropped out of the open+labeled
      // set" alone is ambiguous (closed, transferred, deleted, the label
      // renamed, MULLION_TASK_LABEL reconfigured, or this sweep's own
      // listLabeledIssues call hitting its 100-item page cap — see
      // docs/github-integration.md's Current limitations). A single fresh
      // GET settles it — and settles BOTH ways a backlog/ready candidate
      // can turn out to genuinely no longer be trackable (Hermes review,
      // PR #510): confirmed `closed`, or confirmed `open` with the task
      // label genuinely absent. A backlog/ready task's issue closing
      // without ever having the label removed (closed while still
      // labeled, or closed after some other label churn) is NOT covered by
      // `disappearedForClose` above — that list is gated on
      // canTransition(status,"done"), true only for `reviewing` — so
      // without this, a `ready` task whose issue is confirmed closed would
      // never transition out of `ready` at all: re-probed every sweep
      // forever (permanently occupying one of this cap's slots), AND still
      // sitting in `ready`, where `autoClaimReadyTasks()` below would
      // happily spawn a real agent to work a task whose issue is already
      // closed. `syncUnlabeledIssueToLocal`'s own decision (fail
      // backlog/ready, leave anything with real work alone) is exactly
      // right for "no longer relevant" regardless of which of the two
      // reasons triggered it.
      // Normal priority (#4238): it takes a closed or unlabeled issue's task out
      // of `ready`, so holding it back would let auto-claim start an agent on it.
      for (const task of disappearedForUnlabel.slice(0, MAX_READBACK_CHECKS_PER_SWEEP)) {
        try {
          const { state, labels } = await getIssueState(
            token,
            repoRef.owner,
            repoRef.repo,
            task.issueNumber!,
          );
          if (state === "closed") {
            // Closed is closed regardless of the label — record the true
            // reason (previously this shared the label-lost string with the
            // branch below, which was misleading AND made a closed task
            // indistinguishable from a label-lost one for upsertIssueTask's
            // relabel-resurrection check).
            await syncUnlabeledIssueToLocal(app, task, projectRef, FAILURE_REASON_ISSUE_CLOSED);
          } else if (state === "open" && !labels.includes(label)) {
            await syncUnlabeledIssueToLocal(app, task, projectRef, FAILURE_REASON_LABEL_LOST);
          }
        } catch (err) {
          if (err instanceof GitHubRateLimitError) break;
          app.log.warn(
            { taskId: task.id, issueNumber: task.issueNumber, err },
            "[task-watcher] unlabel read-back check failed",
          );
        }
      }
    } catch (err) {
      // Logged once where the pause starts (#4238), not per repository. The
      // pause covers the refused request itself, a plain GitHubApiError.
      if (
        err instanceof GitHubRateLimitError ||
        (err instanceof GitHubApiError && isGitHubRateLimited(token))
      ) {
        app.log.debug(
          { owner: repoRef.owner, repo: repoRef.repo },
          "[task-watcher] skipped for the GitHub rate limit",
        );
      } else if (err instanceof GitHubApiError) {
        app.log.warn(
          { owner: repoRef.owner, repo: repoRef.repo, statusCode: err.statusCode },
          "[task-watcher] GitHub API error",
        );
      } else {
        app.log.error(
          { err, owner: repoRef.owner, repo: repoRef.repo },
          "[task-watcher] unexpected error",
        );
      }
    }
  }

  // Phase 6 (6.2/#215) — auto-claim: every task discovered as "ready" (the
  // watcher's own ingest already excludes `Manual: true` issues from this
  // set by inserting them as "backlog" instead — see syncProjectTasks
  // above) gets claimed autonomously, in `claimOrder` order
  // (task-claim-order.ts) via
  // task-claim.ts's shared orchestration (`auto: true`, so an agent with no
  // seed-delivery channel is refused rather than silently spawned with no
  // instructions).
  //
  // #667 — a candidate whose dependencyGate() isn't "clear" is skipped
  // rather than claimed; see task-dependencies.ts for the full gate table
  // and this file's own MAX_DEPENDENCY_CHECKS_PER_SWEEP/
  // BLOCKER_RECHECK_TTL_MS for why the check is lazy (resolved only for a
  // candidate this loop is actually about to try) rather than eager (during
  // ingest, for every ready task with dependencies — which doesn't survive
  // this feature's own motivating scenario, see those constants' comment).
  //
  // Capacity pre-count (#667) — a call-avoidance guard, not a correctness
  // check: `enqueueTask` never cap-checks (queueing is unconditional, the
  // whole point of the claim/dispatch split — see task-claim.ts), so
  // there's no "cap" outcome left for this loop to react to after the
  // fact. Auto-claim still needs to pace ITSELF, though — without this,
  // one sweep would drain the entire `ready` backlog into "claimed" the
  // instant capacity opens even slightly, turning the board's Ready column
  // into dead weight and making `ready`'s own boardOrder-preserving queue
  // pointless (see task-claim.ts's own doc comment on why manual claim and
  // auto-claim queue in different places). So this counts BOTH `claimed`
  // and `in_progress` as "occupied" — deliberately not the same set
  // CONCURRENCY_CAPPED_STATUSES exports now (that constant is
  // `in_progress`-only, the real dispatch-time cap) — this is pure pacing:
  // don't queue more than there's genuine room for, given what's already
  // either running or already waiting in line.
  //
  // Gated on the runtime pause (settings.taskMaster.autoClaimPaused), the
  // roadmap's stated kill-switch requirement — distinct from the "enabled"
  // toggle above (which also stops auto-claim, but via a heavier "Task
  // Master off entirely" switch): pause is scoped to only auto-claim, so a
  // human can still manually claim/approve/reject while paused. Both are
  // now settings-backed and take effect on the next sweep with no restart
  // (see task-config.ts). Read fresh every sweep, not cached.
  //
  // #4184 — pause means "start no new work". A rate-limit park is work that
  // was already claimed and got interrupted, so a paused sweep still resumes
  // those (and only those) once their reset has passed, behind the same gates.
  async function autoClaimReadyTasks(
    githubContext: Map<number, { owner: string; repo: string; token: string }>,
    // #4228 — an on-demand pass: only "Do next" tasks and what they wait for.
    { doNextOnly = false } = {},
  ): Promise<Set<number>> {
    // Task ids this pass itself called refreshTaskBlockers on this tick,
    // regardless of outcome — handed back to resolveStaleTaskBlockers so it
    // doesn't immediately re-check (and double the GitHub call for) a row
    // this pass just checked. Needed specifically for the shortfall case:
    // a shortfall is deliberately never stamped to blockedByCheckedAt by
    // either pass (see refreshTaskBlockers' own doc comment), so without
    // this set the SQL-level TTL filter alone wouldn't catch it — the row
    // would still read as "never checked" and get re-fetched a second time
    // in the very same sweep.
    const refreshedThisSweep = new Set<number>();

    const paused = getStoredSettings(app.db).taskMaster.autoClaimPaused;

    const ready = app.db
      .select({
        id: tasks.id,
        projectId: tasks.projectId,
        issueNumber: tasks.issueNumber,
        dependencyCount: tasks.dependencyCount,
        blockedBy: tasks.blockedBy,
        blockedByCheckedAt: tasks.blockedByCheckedAt,
        rateLimitUntil: tasks.rateLimitUntil,
        failureReason: tasks.failureReason,
        boardOrder: tasks.boardOrder,
        body: tasks.body,
        htmlUrl: tasks.htmlUrl,
        resumeQueued: tasks.resumeQueued,
      })
      .from(tasks)
      .where(and(eq(tasks.status, "ready"), isNull(tasks.archivedAt)))
      .all();

    // #4158 — checked for every ready task up front, so a card's hold reason
    // stays current while the sweep is at capacity or paused.
    const fileOverlap = await createFileOverlapGate(app, ready);
    for (const row of ready) fileOverlap.check(row);

    const maxConcurrent = resolveTaskMasterConfig(app).maxConcurrent;
    const occupied = countOccupiedSlots(app);
    let remaining = maxConcurrent - occupied;
    // #4228 — a "Do next" task, and what it waits for, is queued even while the
    // slots are full, so dispatch takes it when one frees. Every other hold
    // below still applies, and dispatch alone enforces `maxConcurrent`.
    const places: ReturnType<typeof readQueuePlaces> =
      ready.length === 0 ? new Map() : readQueuePlaces(app);
    const isDoNext = (taskId: number) => places.get(taskId)?.doNextFor != null;
    if (remaining <= 0 && !ready.some((row) => isDoNext(row.id))) {
      app.log.debug(
        { occupied, maxConcurrent },
        "[task-watcher] at capacity, skipping auto-claim sweep entirely",
      );
      if (!doNextOnly) clearClaimPacing(app);
      return refreshedThisSweep;
    }

    // #4239 — at the review limit nothing new is claimed; a park's resume
    // (`resumeQueued`) finishes existing work and still goes through.
    const reviewFull = reviewCapReached(app) !== null;
    // #4215 — per-project auto-claim switch and task limit.
    const budgets = projectClaimBudgets(app);

    let dependencyChecksThisSweep = 0;
    let cappedOut = false;
    // #4159 — host load, provider quota and rate-limit parks can lower (never
    // raise) how many NEW tasks this sweep takes.
    const pacing = startClaimPacing(app, Math.max(remaining, 1));
    const epics = startEpicClaims(app, places, maxConcurrent);

    for (const row of sortByPlace(ready, places)) {
      if ((doNextOnly || remaining <= 0) && !isDoNext(row.id)) continue;
      if (epics.full(row.id)) continue;
      // #2940 — a parked task stays ready until the provider reset. Skipping
      // here (not failing the claim) keeps the sweep from warning every tick.
      if (row.rateLimitUntil != null && row.rateLimitUntil.getTime() > Date.now()) continue;
      // Not the reset alone: it can linger on a row that is waiting for
      // something else.
      const resumesPark = isParkResume(row);
      if (paused && !resumesPark) continue;
      if (reviewFull && !row.resumeQueued) continue;
      // #4215 — auto-claim off, or no free slot under the project's limit.
      // Before the dependency gate (no GitHub call for a skipped task), and it
      // uses up none of the sweep's global slots.
      if (!budgets.hasRoom(row.projectId)) continue;
      // #4158 — asked again here: a task claimed earlier in this pass holds
      // files too. A park's resume is held like any other.
      if (fileOverlap.check(row)) continue;

      let gateRow: DependencyGateRow = row;
      let gate = dependencyGate(gateRow);

      if (gate !== "clear") {
        const isStale =
          row.blockedByCheckedAt === null ||
          Date.now() - row.blockedByCheckedAt.getTime() >= BLOCKER_RECHECK_TTL_MS;
        const ctx = githubContext.get(row.projectId);

        if (isStale && ctx && row.issueNumber !== null) {
          if (dependencyChecksThisSweep >= MAX_DEPENDENCY_CHECKS_PER_SWEEP) {
            cappedOut = true;
          } else {
            dependencyChecksThisSweep++;
            refreshedThisSweep.add(row.id);
            await refreshTaskBlockers(app, {
              taskId: row.id,
              projectId: row.projectId,
              owner: ctx.owner,
              repo: ctx.repo,
              issueNumber: row.issueNumber,
              dependencyCount: row.dependencyCount,
              token: ctx.token,
            });
            const [fresh] = app.db
              .select({
                issueNumber: tasks.issueNumber,
                dependencyCount: tasks.dependencyCount,
                blockedBy: tasks.blockedBy,
              })
              .from(tasks)
              .where(eq(tasks.id, row.id))
              .all();
            if (fresh) {
              gateRow = fresh;
              gate = dependencyGate(gateRow);
            }
          }
        }
      }

      if (gate !== "clear") {
        app.log.debug(
          { taskId: row.id, gate, blockedBy: gateRow.blockedBy },
          "[task-watcher] auto-claim skipped — dependency gate not clear",
        );
        continue;
      }

      // A park's resume or a queued round (`resumeQueued`) is work already
      // claimed, so it is never paced.
      const paced = resumesPark || row.resumeQueued ? null : pacing.check(row.id);
      if (paced?.held) continue;

      try {
        // enqueueTask never cap-checks (see this loop's own pre-count
        // comment above) — its failure reasons are all genuine problems
        // with THIS candidate (not-found/not-ready/archived/no-seed-channel), never
        // a capacity signal, so every failure here is warn-worthy and none
        // of them should stop the sweep the way "cap" used to.
        const claimedForEpics = epics.claiming(row.id);
        const outcome = await enqueueTask(app, row.id, { auto: true, ...fileOverlap.asOf });
        if (outcome.ok) {
          claimedForEpics();
          remaining--;
          budgets.take(row.projectId);
          await fileOverlap.claimed(row);
          paced?.claimed();
        } else {
          app.log.warn(
            { taskId: row.id, reason: outcome.reason },
            "[task-watcher] auto-claim did not succeed",
          );
        }
      } catch (err) {
        app.log.error({ err, taskId: row.id }, "[task-watcher] auto-claim threw unexpectedly");
      }
    }

    // An on-demand pass saw only some candidates, so it keeps the last reading.
    if (!doNextOnly) pacing.finish();

    if (cappedOut) {
      app.log.warn(
        { checked: MAX_DEPENDENCY_CHECKS_PER_SWEEP },
        "[task-watcher] more ready tasks needed a dependency check than this sweep's cap allows — remainder deferred to a later sweep",
      );
    }

    return refreshedThisSweep;
  }

  // Decoupled from auto-claim (see MAX_DISPLAY_DEPENDENCY_CHECKS_PER_SWEEP's
  // own comment for why) — resolves blockers for the sake of the board's
  // badge, independent of autoClaimReadyTasks' own claim-gate check. Any
  // status a task can sit in pre-`done`/`failed` is a candidate, not just
  // `ready`: a task sitting in `claimed`/`in_progress`/`reviewing` is past the
  // claim-gate check above (see docs/tasks-internals.md's "Dependency-aware
  // claiming" section), so it can have a never-resolved dependency state and
  // the board has no other path to ever check it.
  async function resolveStaleTaskBlockers(
    githubContext: Map<number, { owner: string; repo: string; token: string }>,
    // Ids autoClaimReadyTasks already called refreshTaskBlockers on this
    // same tick — see that Set's own doc comment. Skipped here even though
    // some of them (a shortfall) won't show up as fresh in the SQL TTL
    // filter, to avoid a second GitHub call for the same task in the same
    // sweep.
    alreadyRefreshedThisSweep: Set<number>,
  ): Promise<void> {
    const cutoff = new Date(Date.now() - BLOCKER_DISPLAY_TTL_MS);

    const candidates = app.db
      .select({
        id: tasks.id,
        projectId: tasks.projectId,
        issueNumber: tasks.issueNumber,
        dependencyCount: tasks.dependencyCount,
      })
      .from(tasks)
      .where(
        and(
          notInArray(tasks.status, ["done", "failed", "cancelled"]),
          isNotNull(tasks.issueNumber),
          // Only rows a check could actually change — dependencyGate
          // short-circuits `dependencyCount === 0` to "clear" without ever
          // reading blockedBy (task-dependencies.ts), so those rows cost
          // nothing and must not be selected here at all: if they were only
          // skipped inside the loop below instead, they'd still occupy
          // queue positions ahead of the per-sweep cap, and since they also
          // have blockedByCheckedAt IS NULL they'd sort to the very front —
          // crowding out rows that genuinely need a call on a large board.
          or(isNull(tasks.dependencyCount), gt(tasks.dependencyCount, 0)),
          or(isNull(tasks.blockedByCheckedAt), lt(tasks.blockedByCheckedAt, cutoff)),
        ),
      )
      // Never-checked rows first (NULL sorts first via IS NOT NULL ASC),
      // then oldest-checked — so a fresh/paused install's backlog of
      // never-resolved tasks converges within a couple of sweeps instead of
      // thrashing against already-resolved-but-stale rows.
      .orderBy(sql`${tasks.blockedByCheckedAt} IS NOT NULL`, tasks.blockedByCheckedAt, tasks.id)
      .all();

    let checks = 0;
    let cappedOut = false;

    for (const row of candidates) {
      if (alreadyRefreshedThisSweep.has(row.id)) continue;
      if (checks >= MAX_DISPLAY_DEPENDENCY_CHECKS_PER_SWEEP) {
        cappedOut = true;
        continue;
      }
      const ctx = githubContext.get(row.projectId);
      if (!ctx) {
        // No repoRef/token resolved for this project this tick (ingest
        // couldn't reach it, or it has no token configured) — nothing to
        // check against; try again next sweep, same posture as ingest's own
        // per-project skip.
        continue;
      }

      checks++;
      await refreshTaskBlockers(app, {
        taskId: row.id,
        projectId: row.projectId,
        owner: ctx.owner,
        repo: ctx.repo,
        issueNumber: row.issueNumber!,
        dependencyCount: row.dependencyCount,
        token: ctx.token,
        // See refreshTaskBlockers' own doc comment on this param — a
        // display-only refresh must not let a permanently-failing or
        // permanently-shortfalling row hammer this pass on every tick
        // forever at the expense of every other candidate.
        stampOnFailure: true,
      });
    }

    if (cappedOut) {
      app.log.debug(
        { checked: MAX_DISPLAY_DEPENDENCY_CHECKS_PER_SWEEP },
        "[task-watcher] more tasks needed a display dependency refresh than this sweep's cap allows — remainder deferred to a later sweep",
      );
    }
  }

  // #701 — a ONE-SHOT CACHE-FILL, not a TTL-guarded refresh like
  // resolveStaleTaskBlockers above. Deliberately a different shape — say so
  // explicitly, since a reader who just read that pass will expect a TTL
  // here too: an issue's title does not go stale in a way that matters to a
  // display chip, so there is no TTL and no periodic re-check. The
  // candidate query is simply `parentIssueTitle IS NULL`, which converges
  // to empty and then costs one cheap SELECT per sweep forever, doing
  // nothing further. upsertIssueTask is what re-arms this pass, by nulling
  // a stored title only when the parent identity itself changes.
  async function fillParentIssueTitles(
    githubContext: Map<number, { owner: string; repo: string; token: string }>,
  ): Promise<void> {
    const candidates = app.db
      .select({
        id: tasks.id,
        projectId: tasks.projectId,
        parentIssueNumber: tasks.parentIssueNumber,
        parentIssueRepo: tasks.parentIssueRepo,
      })
      .from(tasks)
      .where(
        and(
          // Hermes review — deliberate, but worth spelling out since it's
          // a real (if narrow) gap: a child that reaches done/failed
          // before this pass ever reaches it keeps a bare `#N` chip
          // forever, since it drops out of candidacy the moment it goes
          // terminal and there's no re-arm on reopen. Accepted rather than
          // widening this to every status: a terminal task's own board
          // relevance is already winding down, and re-checking it forever
          // would cost a permanent trickle of GitHub calls for a cosmetic
          // detail on a task nobody is actively looking at anymore.
          notInArray(tasks.status, ["done", "failed", "cancelled"]),
          isNotNull(tasks.parentIssueNumber),
          isNotNull(tasks.parentIssueRepo),
          isNull(tasks.parentIssueTitle),
        ),
      )
      .orderBy(tasks.id)
      .all();

    if (candidates.length === 0) return;

    // Dedup by distinct parent BEFORE fetching — this is what makes the
    // pass converge in one sweep rather than one call per CHILD (e.g. 32
    // children of 10 parents is 10 calls deduped, comfortably under the
    // cap, vs. 32 calls capped and spread across several ticks otherwise).
    interface ParentGroup {
      parentIssueRepo: string;
      parentIssueNumber: number;
      rows: { id: number; projectId: number }[];
    }
    const byParent = new Map<string, ParentGroup>();
    for (const row of candidates) {
      const key = `${row.parentIssueRepo}#${row.parentIssueNumber}`;
      let group = byParent.get(key);
      if (!group) {
        group = {
          parentIssueRepo: row.parentIssueRepo!,
          parentIssueNumber: row.parentIssueNumber!,
          rows: [],
        };
        byParent.set(key, group);
      }
      group.rows.push({ id: row.id, projectId: row.projectId });
    }

    let fetches = 0;
    let cappedOut = false;

    for (const [key, group] of byParent) {
      // Already gave up on this parent after repeated failures — see the
      // catch branch below. Not re-attempted until a process restart.
      if ((parentTitleFetchAttempts.get(key) ?? 0) >= MAX_PARENT_TITLE_ATTEMPTS) continue;
      if (fetches >= MAX_PARENT_TITLE_FETCHES_PER_SWEEP) {
        cappedOut = true;
        continue;
      }
      // The CHILD's project token is used to fetch the PARENT, which can be
      // in a different repo — cross-repo sub-issues are first-class in
      // GitHub's model, same posture task-dependencies.ts's blocker fetch
      // already takes for cross-repo blockers. `group.rows` can legitimately
      // span more than one Mullion project (two projects registered against
      // the same repo, or a genuine cross-repo shared parent) — deduped by
      // token (not just the first project found), and every distinct token
      // is tried in turn below before counting a failure. Hermes review:
      // the give-up key is shared across every project in the group, so
      // stopping at the first-found token would let one under-scoped
      // project's token (403/404 on this parent) starve the whole group —
      // including sibling projects whose OWN token could see it fine —
      // into eventually giving up.
      const distinctCtxs = [
        ...new Map(
          group.rows
            .map((r) => githubContext.get(r.projectId))
            .filter((c): c is { owner: string; repo: string; token: string } => c !== undefined)
            .map((c) => [c.token, c] as const),
        ).values(),
      ];
      if (distinctCtxs.length === 0) continue;

      const separatorIndex = group.parentIssueRepo.indexOf("/");
      if (separatorIndex === -1) continue; // malformed — shouldn't happen, defensive only
      const parentOwner = group.parentIssueRepo.slice(0, separatorIndex);
      const parentRepo = group.parentIssueRepo.slice(separatorIndex + 1);

      let title: string | undefined;
      let lastErr: unknown;
      // Distinguishes "every distinct token in this group genuinely
      // failed" (count it against the give-up budget) from "ran out of
      // this sweep's own cap partway through the retry sequence" (defer,
      // don't count) — the latter must not silently masquerade as the
      // former, or a group with several tokens could exhaust its give-up
      // budget purely on cap pressure rather than real failures.
      let exhaustedAllTokens = true;
      for (const ctx of distinctCtxs) {
        if (fetches >= MAX_PARENT_TITLE_FETCHES_PER_SWEEP) {
          cappedOut = true;
          exhaustedAllTokens = false;
          break;
        }
        fetches++;
        try {
          title = await getIssueTitle(ctx.token, parentOwner, parentRepo, group.parentIssueNumber);
          break;
        } catch (err) {
          lastErr = err;
          // Not asked (#4238): must not count towards giving up.
          if (err instanceof GitHubRateLimitError) exhaustedAllTokens = false;
        }
      }

      if (title !== undefined) {
        app.db
          .update(tasks)
          .set({ parentIssueTitle: title })
          .where(
            and(
              eq(tasks.parentIssueRepo, group.parentIssueRepo),
              eq(tasks.parentIssueNumber, group.parentIssueNumber),
              // Re-check, don't just trust the earlier SELECT — a
              // concurrent re-parenting between the SELECT above and this
              // UPDATE must not clobber a title that arrived (or was
              // invalidated again) in between.
              isNull(tasks.parentIssueTitle),
            ),
          )
          .run();
        parentTitleFetchAttempts.delete(key);
        for (const row of group.rows) {
          broadcastTaskEvent({
            taskId: row.id,
            projectId: row.projectId,
            kind: "hierarchy",
            ts: Date.now(),
          });
        }
      } else if (exhaustedAllTokens) {
        const attempts = (parentTitleFetchAttempts.get(key) ?? 0) + 1;
        if (
          !parentTitleFetchAttempts.has(key) &&
          parentTitleFetchAttempts.size >= MAX_PARENT_TITLE_ATTEMPT_ENTRIES
        ) {
          // Evict a key that's already given up before falling back to the
          // oldest-inserted one — see MAX_PARENT_TITLE_ATTEMPT_ENTRIES' own
          // comment for why plain insertion-order eviction is the wrong
          // default here.
          let victim: string | undefined;
          for (const [k, v] of parentTitleFetchAttempts) {
            if (v >= MAX_PARENT_TITLE_ATTEMPTS) {
              victim = k;
              break;
            }
          }
          victim ??= parentTitleFetchAttempts.keys().next().value;
          if (victim !== undefined) parentTitleFetchAttempts.delete(victim);
        }
        parentTitleFetchAttempts.set(key, attempts);
        if (attempts >= MAX_PARENT_TITLE_ATTEMPTS) {
          app.log.warn(
            { err: lastErr, parent: key, attempts },
            "[task-watcher] giving up on this parent's title after repeated failures — will retry on restart",
          );
        } else {
          app.log.debug(
            { err: lastErr, parent: key, attempts },
            "[task-watcher] parent title fetch failed, will retry next sweep",
          );
        }
      }
    }

    if (cappedOut) {
      app.log.debug(
        { checked: MAX_PARENT_TITLE_FETCHES_PER_SWEEP },
        "[task-watcher] more parents needed a title fetch than this sweep's cap allows — remainder deferred to a later sweep",
      );
    }
  }

  // #2919 — the parent (epic) refresh: state and sub-issue progress, plus the
  // title as a side effect. Candidates are the children of every parent,
  // terminal or not (a closed epic can be reopened, and its terminal children
  // must not strand it as "closed"), deduped per distinct parent, fetched at
  // most once per PARENT_META_TTL_MS, never-fetched first and then least
  // recently fetched, so the per-sweep cap rotates fairly through a long
  // tail of parents. A failed attempt also waits out the TTL.
  async function refreshParentIssueMeta(
    githubContext: Map<number, { owner: string; repo: string; token: string }>,
  ): Promise<void> {
    const candidates = app.db
      .select({
        id: tasks.id,
        projectId: tasks.projectId,
        parentIssueNumber: tasks.parentIssueNumber,
        parentIssueRepo: tasks.parentIssueRepo,
        parentIssueState: tasks.parentIssueState,
        status: tasks.status,
      })
      .from(tasks)
      .where(and(isNotNull(tasks.parentIssueNumber), isNotNull(tasks.parentIssueRepo)))
      .orderBy(tasks.id)
      .all();
    if (candidates.length === 0) return;

    const byParent = new Map<
      string,
      {
        repo: string;
        number: number;
        projectIds: Set<number>;
        never: boolean;
        settled: boolean;
      }
    >();
    for (const row of candidates) {
      const key = `${row.parentIssueRepo}#${row.parentIssueNumber}`;
      let g = byParent.get(key);
      if (!g) {
        g = {
          repo: row.parentIssueRepo!,
          number: row.parentIssueNumber!,
          projectIds: new Set(),
          never: false,
          settled: true,
        };
        byParent.set(key, g);
      }
      g.projectIds.add(row.projectId);
      if (row.parentIssueState === null) g.never = true;
      if (row.status !== "done" && row.status !== "failed" && row.status !== "cancelled")
        g.settled = false;
    }
    // Never-fetched parents first (a fresh install converges before refreshes),
    // then the least recently fetched.
    const groups = [...byParent.entries()].sort(
      (a, b) =>
        Number(b[1].never && !parentMetaFailures.has(b[0])) -
          Number(a[1].never && !parentMetaFailures.has(a[0])) ||
        (parentMetaFetchedAt.get(a[0]) ?? 0) - (parentMetaFetchedAt.get(b[0]) ?? 0),
    );

    let fetches = 0;
    const now = Date.now();
    for (const [key, g] of groups) {
      const last = parentMetaFetchedAt.get(key);
      const backedOff = (parentMetaFailures.get(key) ?? 0) >= MAX_PARENT_META_FAILURES;
      const ttl = g.settled || backedOff ? PARENT_META_SETTLED_TTL_MS : PARENT_META_TTL_MS;
      if (last !== undefined && now - last < ttl) continue;
      if (fetches >= MAX_PARENT_META_FETCHES_PER_SWEEP) break;
      const sep = g.repo.indexOf("/");
      if (sep === -1) continue;
      const owner = g.repo.slice(0, sep);
      const repo = g.repo.slice(sep + 1);
      const ctxs = [
        ...new Map(
          [...g.projectIds]
            .map((id) => githubContext.get(id))
            .filter((c): c is { owner: string; repo: string; token: string } => c !== undefined)
            .map((c) => [c.token, c] as const),
        ).values(),
      ];
      if (ctxs.length === 0) continue;
      let summary: Awaited<ReturnType<typeof getIssueSummary>> | undefined;
      let lastErr: unknown;
      // The cap bounds distinct parents, not token attempts: a parent that
      // needs a fallback token must not eat two slots.
      fetches++;
      for (const ctx of ctxs) {
        try {
          summary = await getIssueSummary(ctx.token, owner, repo, g.number);
          break;
        } catch (err) {
          lastErr = err;
        }
      }
      // Not asked (#4238): neither a fetch nor a failure to remember.
      if (summary === undefined && lastErr instanceof GitHubRateLimitError) continue;
      parentMetaFetchedAt.set(key, now);
      if (parentMetaFetchedAt.size > 1000) {
        const oldest = parentMetaFetchedAt.keys().next().value;
        if (oldest !== undefined) parentMetaFetchedAt.delete(oldest);
      }
      if (summary === undefined) {
        parentMetaFailures.set(key, (parentMetaFailures.get(key) ?? 0) + 1);
        app.log.debug({ err: lastErr, parent: key }, "[task-watcher] parent meta fetch failed");
        continue;
      }
      parentMetaFailures.delete(key);
      // #4490 — a closed epic's "Do next" mark goes with it.
      if (summary.state === "closed") removeEpicMark(app, g.repo, g.number);
      const changed = app.db
        .update(tasks)
        .set({
          parentIssueTitle: summary.title,
          parentIssueState: summary.state,
          parentSubIssueTotal: summary.subIssues?.total ?? null,
          parentSubIssueCompleted: summary.subIssues?.completed ?? null,
        })
        .where(
          and(
            eq(tasks.parentIssueRepo, g.repo),
            eq(tasks.parentIssueNumber, g.number),
            // Only rows whose values actually differ: an unchanged refresh
            // must neither bump updatedAt nor emit a hierarchy event per child
            // every 10 minutes.
            sql`(${tasks.parentIssueTitle} IS NOT ${summary.title}
              OR ${tasks.parentIssueState} IS NOT ${summary.state}
              OR ${tasks.parentSubIssueTotal} IS NOT ${summary.subIssues?.total ?? null}
              OR ${tasks.parentSubIssueCompleted} IS NOT ${summary.subIssues?.completed ?? null})`,
          ),
        )
        .returning({ id: tasks.id, projectId: tasks.projectId })
        .all();
      for (const row of changed) {
        broadcastTaskEvent({
          taskId: row.id,
          projectId: row.projectId,
          kind: "hierarchy",
          ts: Date.now(),
        });
      }
    }
  }

  // One claim pass at a time, so that two cannot both count the same free slot.
  let claimChain: Promise<unknown> = Promise.resolve();
  function claimSerially(...args: Parameters<typeof autoClaimReadyTasks>) {
    const pass = claimChain.then(() => autoClaimReadyTasks(...args));
    claimChain = pass.catch(() => {});
    return pass;
  }

  // The last poll's, for an on-demand pass's dependency checks.
  let lastGithubContext: Parameters<typeof autoClaimReadyTasks>[0] = new Map();
  let claimRequested = false;
  const stopClaimRequests = onClaimRequest(app, () => {
    // One waiting pass covers every mark made before it starts.
    if (claimRequested) return;
    claimRequested = true;
    void claimChain
      .then(() => {
        claimRequested = false;
        if (!resolveTaskMasterConfig(app).enabled) return;
        return runAsGitHubCaller("task-watcher", () =>
          claimSerially(lastGithubContext, { doNextOnly: true }),
        );
      })
      .catch((err: unknown) => {
        claimRequested = false;
        app.log.error({ err }, "[task-watcher] Do next claim pass failed");
      });
  });

  // Every GitHub request of a sweep is counted as this watcher's (#4253).
  const pollOnce = (): Promise<void> => runAsGitHubCaller("task-watcher", sweepOnce);

  async function sweepOnce(): Promise<void> {
    if (running) return;
    running = true;
    try {
      // Settings UI follow-up — Task Master's enabled state is now
      // runtime-toggleable (env default, overridable via
      // settings.taskMaster.enabled; see task-config.ts). Checked first,
      // before pollableProjectRows() and before any per-project token
      // resolution (#489 remaining scope — token resolution moved inside
      // syncProjectTasks, per project), so a disabled install does exactly
      // one settings SELECT per tick and nothing else — no GitHub calls,
      // no task queries, no auto-claim attempts.
      if (!resolveTaskMasterConfig(app).enabled) {
        app.log.debug("[task-watcher] Task Master is disabled, skipping sweep");
        return;
      }
      // #759 — deliberately NOT an entry-level "skip this whole tick"
      // check here, unlike task-reconciler.ts's three GitHub-only sweeps.
      // This tick's own GitHub calls (syncProjectTasks/
      // resolveStaleTaskBlockers/fillParentIssueTitles) already fail fast
      // at the transport layer regardless (githubApiFetch/githubRequest,
      // github-fetch.ts — the primary defense), but autoClaimReadyTasks and
      // dispatchQueuedTasks below are independent of GitHub connectivity
      // entirely (see autoClaimReadyTasks's own doc comment) — gating the
      // whole tick on the GitHub budget would silently stop local-only
      // auto-claim from working while GitHub is rate-limited, which is
      // exactly the kind of GitHub-availability coupling this codebase's
      // roadmap decision (local-board-works-regardless-of-GitHub) rejects.
      const label = app.config.MULLION_TASK_LABEL;
      const rows = pollableProjectRows();

      // Issue #29 — refresh the Runway quota BEFORE the claim path below.
      //
      // The order matters: autoClaimReadyTasks asks isAgentQuarantined for
      // every candidate, so the quarantine has to be current before it
      // runs, or the first sweep after a provider runs dry would still
      // claim a task onto it.
      //
      // A Runway failure is NOT fatal here: pollRunwayQuota returns "no
      // information" and the previous reading stands, so an outage never
      // stops the sweep.
      await pollRunwayQuota(app);

      // #667 — one Map per tick, populated by each project's own
      // syncProjectTasks call below and consumed by autoClaimReadyTasks
      // right after — see syncProjectTasks's own param doc for why this
      // isn't hoisted to a longer-lived scope.
      const githubContext = new Map<number, { owner: string; repo: string; token: string }>();
      // #2233 — resolved once per tick; rows are oldest-first, so the oldest
      // project on a repo owns its issue import.
      const resolved = await resolveRepoKeys(app, rows);
      const repoOwners = pickRepoOwners(rows, resolved);
      const ownerIssueSets = new Map<string, Set<number>>();
      for (const row of rows) {
        await syncProjectTasks(
          row.id,
          row.cwd,
          row.hostId,
          label,
          githubContext,
          repoOwners,
          ownerIssueSets,
          resolved.get(row.id)?.ref ?? null,
        );
      }
      // Collected review nits become one issue per project once due.
      await sweepCollectedNits(app, githubContext, repoOwners);
      // Independent of whether a GitHub token is configured (Hermes/
      // independent review posture carried into 6.2): a locally-created
      // task can reach "ready" with no GitHub connection at all, and the
      // roadmap's local-board-works-regardless-of-GitHub decision means
      // auto-claim shouldn't silently stop working just because ingest
      // has nothing to do this sweep.
      lastGithubContext = githubContext;
      const refreshedByClaimPath = await claimSerially(githubContext);
      // Periodic dispatch backstop (task-claim queueing, rate-limit-storm
      // fix) — task-dispatch.ts's opportunistic hook (off every
      // recordTaskTransition) handles the common case in near-real-time;
      // this tick is what guarantees a queued task is never stuck forever
      // if that hook's trigger was ever missed (e.g. a process restart
      // right after a task was enqueued but before its own transition's
      // listeners ran).
      // Not awaited: a slow worktree create must not skip the next tick (#4332).
      void dispatchQueuedTasks(app).catch((err: unknown) => {
        app.log.error({ err }, "[task-watcher] dispatch sweep failed");
      });
      // Deliberately decoupled from autoClaimReadyTasks — see
      // resolveStaleTaskBlockers' own doc comment and
      // MAX_DISPLAY_DEPENDENCY_CHECKS_PER_SWEEP's for why this runs
      // regardless of autoClaimPaused (unlike autoClaimReadyTasks itself)
      // while still sharing this sweep's own taskMaster.enabled gate above
      // and reusing the githubContext already resolved by the ingest loop.
      // refreshedByClaimPath is passed through so a row the claim path just
      // checked this same tick isn't immediately checked again here.
      //
      // #4238 — these three passes only fill in what the board displays, so
      // they are background requests, and leave out a project whose token's
      // budget is low or paused.
      sweepCount++;
      const displayContext = new Map(
        [...githubContext].filter(
          ([, ctx]) => !isGitHubRateLimited(ctx.token) && displayChecksDue(ctx.token),
        ),
      );
      await runAtBackgroundPriority(() =>
        resolveStaleTaskBlockers(displayContext, refreshedByClaimPath),
      );
      // #701 — also reuses this tick's githubContext. No Set handshake
      // needed the way resolveStaleTaskBlockers has one for the claim path:
      // fillParentIssueTitles' own candidate query (parentIssueTitle IS
      // NULL) can't overlap with anything the blocker passes above just
      // did, since those only ever touch dependencyCount/blockedBy.
      await runAtBackgroundPriority(() => fillParentIssueTitles(displayContext));
      await runAtBackgroundPriority(() => refreshParentIssueMeta(displayContext));
    } catch (err) {
      app.log.error({ err }, "[task-watcher] poll cycle failed");
    } finally {
      running = false;
    }
  }

  const pollIntervalMs = app.config.MULLION_TASK_POLL_INTERVAL * 1000;
  const rows = pollableProjectRows();

  // Settings UI follow-up — a boot-time snapshot, not the only enabled
  // check (pollOnce's own per-tick check above is what actually matters
  // for correctness). This one exists purely to avoid scheduling the
  // staggered per-project initial-fetch dance below when Task Master is
  // off at startup: with the plugin now always registering (see
  // plugins/task-watcher.ts), skipping this means a disabled install goes
  // straight to one cheap interval that no-ops every tick, instead of a
  // burst of per-project GitHub-ingest timers that would each immediately
  // no-op anyway. If the user flips the setting on later, the very next
  // pollOnce() tick (up to pollIntervalMs away) picks it up — the same
  // latency the pre-existing autoClaimPaused toggle already accepts, and
  // unavoidable without re-deriving this function's whole timer setup
  // reactively.
  if (rows.length === 0 || !resolveTaskMasterConfig(app).enabled) {
    interval = setInterval(pollOnce, pollIntervalMs);
    interval.unref();
    return () => {
      stopClaimRequests();
      if (interval) clearInterval(interval);
    };
  }

  const initialTimers: ReturnType<typeof setTimeout>[] = [];
  // #2233 — same owner rule as pollOnce, resolved lazily on the first
  // staggered fetch and shared by the rest.
  let initialResolved: Promise<{
    resolved: Map<number, ResolvedRepo>;
    owners: Map<string, number>;
  }> | null = null;
  const initialIssueSets = new Map<string, Set<number>>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const t = setTimeout(() => {
      void runAsGitHubCaller("task-watcher", async () => {
        try {
          // Same resolved-enabled gate as pollOnce (Settings UI follow-up) —
          // this staggered initial fetch is a separate code path from
          // pollOnce's own gate and would otherwise ingest from GitHub on
          // startup even with Task Master disabled, now that the plugin
          // always registers.
          if (!resolveTaskMasterConfig(app).enabled) return;
          // Throwaway per-call Map — autoClaimReadyTasks doesn't run on this
          // staggered initial-fetch path, so there's nothing to hand context
          // to; the real pollOnce tick that follows builds its own.
          initialResolved ??= resolveRepoKeys(app, rows).then((resolved) => ({
            resolved,
            owners: pickRepoOwners(rows, resolved),
          }));
          const { resolved, owners } = await initialResolved;
          await syncProjectTasks(
            row.id,
            row.cwd,
            row.hostId,
            app.config.MULLION_TASK_LABEL,
            new Map(),
            owners,
            initialIssueSets,
            resolved.get(row.id)?.ref ?? null,
          );
        } catch (err) {
          app.log.warn({ err, projectId: row.id }, "[task-watcher] initial fetch failed");
        }
      });
    }, i * STARTUP_STAGGER_MS);
    t.unref();
    initialTimers.push(t);
  }

  const longestDelay = (rows.length - 1) * STARTUP_STAGGER_MS;
  const margin = Math.max(pollIntervalMs * 2, 10_000);
  sweepTimer = setTimeout(() => {
    pollOnce();
    interval = setInterval(pollOnce, pollIntervalMs);
    interval.unref();
  }, longestDelay + margin);
  sweepTimer.unref();

  return () => {
    stopClaimRequests();
    for (const t of initialTimers) clearTimeout(t);
    if (sweepTimer) clearTimeout(sweepTimer);
    if (interval) clearInterval(interval);
  };
}
