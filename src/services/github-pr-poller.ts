import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { projects, tasks } from "../db/schema.js";
import { parseGitRemote, type GitHubRepoRef } from "./git-remote.js";
import { resolveChecksReadToken, resolveGitHubToken } from "./github-integration.js";
import {
  GitHubApiError,
  getPullRequestMergeState,
  computePRSummary,
  getRepoPRsStatus,
  refreshDefaultBranchCi,
  setRepoPollInterval,
  setRepoPRsStatus,
} from "./github.js";
import { onGitHubPrWrite } from "./github-pr-write-events.js";
import { GIT_NO_AUTO_GC, gitEnv } from "./git-env.js";
import { ActivityTracker } from "./github-activity-tracker.js";
import { enrichPrsWithReviewState } from "./github-pr-reviews.js";
import { annotateRelayReviewState } from "./relay-review-state.js";
import { diffPrSnapshots, snapshotPr, type PrChange, type PrSnapshot } from "./github-pr-phase.js";
import {
  createProbeMemo,
  derivePrEvents,
  pruneClosedMeta,
  sessionIdsOnBranch,
  type ProjectSession,
} from "./pr-session-events.js";
import {
  notePrTransitions,
  watchTransitionsOf,
  type WatchTransition,
} from "./pr-watch-notifier.js";
import { broadcastToProject } from "./github-ws-broadcast.js";
import { resolveGitHubPoll, toActivityIntervals } from "./runtime-config.js";
import { getStoredSettings } from "./settings.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { getRemoteHostClient, HostRequestError } from "./remote-host-client.js";
import { runAsGitHubCaller } from "./github-request-stats.js";
import { GitHubRateLimitError, isGitHubRateLimited } from "./github-fetch.js";
import {
  BACKGROUND_SLOWDOWN,
  githubReserve,
  runAtBackgroundPriority,
  runAtNormalPriority,
} from "./github-budget.js";

const execFileAsync = promisify(execFile);

async function checkoutBranch(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      [...GIT_NO_AUTO_GC, "-C", cwd, "symbolic-ref", "--short", "HEAD"],
      {
        timeout: 3_000,
        windowsHide: true,
        // git honors GIT_DIR/GIT_WORK_TREE before -C, so scrub the ambient env.
        env: gitEnv(),
      },
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

interface PrMeta {
  number: number;
  headBranch: string;
  title: string;
  htmlUrl: string;
}

async function resolveRemoteRepoRef(
  app: FastifyInstance,
  row: { cwd: string; hostId: string },
): Promise<GitHubRepoRef | null> {
  try {
    return await getRemoteHostClient(app, row.hostId).git.githubRepo(row.cwd);
  } catch (err) {
    const message =
      err instanceof HostRequestError
        ? "[github-pr-poller] agent rejected github-repo request, skipping row"
        : "[github-pr-poller] host unreachable, skipping row";
    app.log.warn({ hostId: row.hostId, err }, message);
    return null;
  }
}

function repoHasActivity(status: { prSummary: { total: number } }): boolean {
  return status.prSummary.total > 0;
}

// A webhook marks a repo dirty and its refresh is pulled forward to this,
// a debounce so a burst of deliveries (push + check runs) costs one refresh.
const PULL_FORWARD_MS = 2_000;
// Newly found repos start this far apart, so a boot with many of them doesn't
// fire every request at once.
const STAGGER_MS = 2_000;

interface RepoPoll {
  repoRef: GitHubRepoRef;
  // Every project on this repo; one refresh serves them all.
  projectIds: number[];
  // Infinity while its refresh is running.
  dueAt: number;
  lastPolledAt: number | null;
  // BACKGROUND_SLOWDOWN while this repo's budget is running low (#4238), else 1.
  slowdown: number;
}

export function startGitHubPRPoller(app: FastifyInstance, tracker?: ActivityTracker): () => void {
  // Env defaults, overridable from Settings → Integrations (see
  // runtime-config.ts). A later settings change retunes the tracker in place
  // via ActivityTracker.setIntervals (settings.ts's applySettingsPatch).
  const activityTracker =
    tracker ??
    new ActivityTracker(toActivityIntervals(resolveGitHubPoll(getStoredSettings(app.db), app)));
  app.githubActivityTracker = activityTracker;

  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let cleanupCalled = false;
  // Keyed by lower-cased "owner/repo".
  const repos = new Map<string, RepoPoll>();
  // When the project list is next re-read, so an added, removed or re-pointed
  // repo is noticed even while every known one is on a long interval.
  let discoverAt = 0;

  // Last poll's per-PR snapshot for each repo, so a poll that changed
  // something (a review landed, CI flipped) can push the browser instead of
  // waiting for its next refetch. Process-local; the first poll of a repo has
  // no baseline and so never pushes.
  const lastSnapshots = new Map<string, Map<number, PrSnapshot>>();
  // The branch/title/url of each open PR at the last poll: a PR that vanished
  // from the open list has no live row left to read them from.
  const lastPrMeta = new Map<string, Map<number, PrMeta>>();

  async function resolveAllRepos(): Promise<
    { repoRef: GitHubRepoRef | null; projectId: number }[]
  > {
    const rows = app.db
      .select({ id: projects.id, cwd: projects.cwd, hostId: projects.hostId })
      .from(projects)
      .all();
    return Promise.all(
      rows.map(async (row) => ({
        projectId: row.id,
        repoRef:
          row.hostId === LOCAL_HOST_ID
            ? parseGitRemote(row.cwd)
            : await resolveRemoteRepoRef(app, row),
      })),
    );
  }

  // One repo's refresh: open PRs + their CI, then the default branch's CI for
  // the right-sidebar badge. fetchDefaultBranchRuns (behind it) never throws —
  // Actions being off or a lookup failing degrades to "no signal" — so it
  // can't fail the PR half.
  async function refreshRepo(
    token: string,
    owner: string,
    repo: string,
    repoKey: string,
    projectIds: number[],
  ): Promise<number> {
    const status = await getRepoPRsStatus(token, owner, repo);
    // Review state (GraphQL) is best-effort and never throws. It carries the
    // head commit's statusCheckRollup, so it reads with a token that sees
    // non-Actions checks too when the App has that grant (issue #1672).
    const rollupToken = (await resolveChecksReadToken(app, { owner, repo })) ?? token;
    await enrichPrsWithReviewState(rollupToken, owner, repo, status.prs, app.log);
    // The review relay's state (issue #1744): the landed check is a GitHub call,
    // so it happens here, off the request path; the routes read the cache.
    try {
      status.prs = await annotateRelayReviewState(app, status.prs, { owner, repo }, token);
    } catch (err) {
      // The annotation is decorative: whatever goes wrong (a rate limit, an
      // unmintable token, a bug), the PR list and the default-branch badge must
      // still refresh, so the list is cached un-annotated. Logged at error
      // level so a bug stays loud rather than reading as "no review".
      // A rate limit has its own log lines (#4238).
      if (!(err instanceof GitHubRateLimitError)) {
        app.log.error(
          { err, owner, repo },
          "[github-pr-poller] the review relay's state failed, caching PRs un-annotated",
        );
      }
    }
    // Enrichment folds non-Actions checks into each PR's ciStatus, so the
    // summary computed from the Actions runs alone is stale by now.
    status.prSummary = computePRSummary(status.prs);
    setRepoPRsStatus(owner, repo, status);
    const changes = pushPrChanges(repoKey, status.prs, projectIds);
    if (changes.length > 0) {
      // Notifications are a side channel: they must never cost the poll its
      // activity bookkeeping or the default-branch refresh below.
      // Not awaited either: merge lookups and git probes are I/O the poll
      // shouldn't wait on.
      emitSessionEvents(token, owner, repo, repoKey, projectIds, changes).catch((err) => {
        app.log.warn({ err, owner, repo }, "[github-pr-poller] session event emit failed");
      });
    }
    activityTracker.recordPollResult(repoKey, repoHasActivity(status));
    await refreshDefaultBranchCi(token, owner, repo);
    const low =
      githubReserve(token).level !== "ok" || githubReserve(rollupToken, "graphql").level !== "ok";
    return low ? BACKGROUND_SLOWDOWN : 1;
  }

  // Previous metadata is returned alongside the changes' own so a vanished
  // PR can still be resolved to a branch; the maps are replaced every poll.
  function pushPrChanges(
    repoKey: string,
    prs: (Parameters<typeof snapshotPr>[0] & PrMeta)[],
    projectIds: number[],
  ): PrChange[] {
    const next = prs.map(snapshotPr);
    const prev = lastSnapshots.get(repoKey);
    lastSnapshots.set(repoKey, new Map(next.map((p) => [p.number, p])));
    const prevMeta = lastPrMeta.get(repoKey) ?? new Map<number, PrMeta>();
    const nextMeta = metaOf(prs);
    lastPrMeta.set(repoKey, new Map([...prevMeta, ...nextMeta]));
    if (!prev) {
      // First poll with a known audience: there is no baseline to diff, but a
      // browser that loaded before the cache filled got a 204 and is showing
      // nothing — tell it to refetch. No session events (nothing "changed").
      pushSync(projectIds, []);
      return [];
    }
    const changes = diffPrSnapshots(prev, next);
    if (changes.length === 0) return [];
    pushSync(
      projectIds,
      changes.map((c) => c.number),
    );
    return changes;
  }

  function pushSync(projectIds: number[], changed: number[]): void {
    for (const projectId of projectIds) {
      const pid = String(projectId);
      broadcastToProject(pid, { type: "pr", action: "sync", projectId: pid, pr: { changed } });
    }
  }

  function metaOf(prs: PrMeta[]): Map<number, PrMeta> {
    return new Map(
      prs.map((p) => [
        p.number,
        { number: p.number, headBranch: p.headBranch, title: p.title, htmlUrl: p.htmlUrl },
      ]),
    );
  }

  // PR transitions -> the owning session's event stream (bell/timeline,
  // events.subscribe). A session owns a PR when it is on its head branch or
  // is the Task Master task session for it. Best effort: a failed merge
  // lookup or a missing session just means no event.
  async function emitSessionEvents(
    token: string,
    owner: string,
    repo: string,
    repoKey: string,
    projectIds: number[],
    changes: PrChange[],
  ): Promise<void> {
    const branchOf = createProbeMemo((s) => checkoutBranch(s.cwd));
    const metas = lastPrMeta.get(repoKey);
    // #3982 — sessions that asked to watch their PR hear of it through the message queue.
    // A failure here must not cost the bell events their delivery.
    const watchPr = async (
      number: number,
      headBranch: string | undefined,
      transitions: WatchTransition[],
    ): Promise<void> => {
      try {
        await notePrTransitions(app, {
          projectIds,
          owner,
          repo,
          number,
          headBranch,
          transitions,
          localBranchOf: checkoutBranch,
        });
      } catch (err) {
        app.log.warn({ err, owner, repo, number }, "[github-pr-poller] pr watch notify failed");
      }
    };
    // Per-PR work is independent (a closed PR costs a merge lookup), so run it
    // side by side; the caller doesn't await this at all.
    const results = await Promise.allSettled(
      changes.map(async (change) => {
        const meta = metas?.get(change.number);
        let merged = false;
        let title = meta?.title ?? "";
        let url = meta?.htmlUrl ?? "";
        if (change.kind === "closed") {
          // Normal priority: a watching session acts on this answer, and a
          // refused lookup would read as "closed without merging".
          const state = await runAtNormalPriority(() =>
            getPullRequestMergeState(token, owner, repo, change.number),
          );
          // Closed unmerged emits no bell event, but a watching session still has to hear
          // it (and turn its watch off). A failed lookup reads as "closed" too.
          if (!state?.merged) {
            await watchPr(change.number, meta?.headBranch, [{ kind: "closed" }]);
            return;
          }
          merged = true;
          title = state.title || title;
          url = state.htmlUrl || url;
        }
        const events = derivePrEvents(change, { number: change.number, title, url }, merged);
        if (events.length === 0) return;
        await watchPr(change.number, meta?.headBranch, watchTransitionsOf(events));
        for (const projectId of projectIds) {
          for (const id of await sessionsForPr(
            projectId,
            change.number,
            meta?.headBranch,
            branchOf,
          )) {
            const session = app.pty.get(id);
            for (const ev of events) session?.emitPrEvent(ev.kind, ev.payload);
          }
        }
      }),
    );
    // Closed PRs have had their one look at the carried-over metadata.
    // Re-read: pushPrChanges replaces this map every poll, and this runs
    // detached, so the one captured above may already be stale.
    pruneClosedMeta(lastPrMeta.get(repoKey), changes);
    // allSettled so one PR's failure neither skips the prune above nor hides
    // the other PRs' events; surface it to the caller's warn.
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw (failed as PromiseRejectedResult).reason;
  }

  // The session row matches on its displayBranch (polled git status first),
  // so the hook-reported branch alone would miss worktree sessions.
  async function sessionsForPr(
    projectId: number,
    number: number,
    headBranch: string | undefined,
    branchOf: (s: ProjectSession) => Promise<string | null>,
  ): Promise<string[]> {
    const ids = new Set<string>();
    if (headBranch) {
      const onBranch = await sessionIdsOnBranch(
        app.pty.projectSessions(projectId),
        headBranch,
        branchOf,
      );
      for (const id of onBranch) ids.add(id);
    }
    const rows = app.db
      .select({ sessionId: tasks.sessionId })
      .from(tasks)
      .where(and(eq(tasks.projectId, projectId), eq(tasks.prNumber, number)))
      .all();
    for (const r of rows) if (r.sessionId !== null) ids.add(String(r.sessionId));
    return [...ids];
  }

  // Reconciles the schedule with the projects as they are now.
  async function discover(): Promise<void> {
    const rows = await resolveAllRepos();
    const found = new Map<string, { repoRef: GitHubRepoRef; projectIds: number[] }>();
    for (const { repoRef, projectId } of rows) {
      if (!repoRef) continue;
      const key = `${repoRef.owner}/${repoRef.repo}`.toLowerCase();
      const known = found.get(key);
      if (known) known.projectIds.push(projectId);
      else found.set(key, { repoRef, projectIds: [projectId] });
    }
    let added = 0;
    for (const [key, group] of found) {
      const state = repos.get(key);
      if (state) Object.assign(state, group);
      else {
        repos.set(key, {
          ...group,
          dueAt: Date.now() + added++ * STAGGER_MS,
          lastPolledAt: null,
          slowdown: 1,
        });
      }
    }
    for (const key of repos.keys()) {
      if (found.has(key)) continue;
      repos.delete(key);
      activityTracker.clearDirty(key);
    }
  }

  async function pollRepo(key: string, state: RepoPoll): Promise<void> {
    const { owner, repo } = state.repoRef;
    state.dueAt = Infinity;
    activityTracker.clearDirty(key);
    // When the reserve lifts, if this refresh is skipped for it.
    let resumeAt = Infinity;
    let token: string | null = null;
    try {
      // #489 remaining scope — resolved per-repo, "read" scope (an App
      // installation token is scoped to a single repo, so there's no
      // longer one token to resolve for the whole poll). Falls back to
      // the shared PAT/OAuth token when no App covers this repo or none
      // is configured.
      token = await resolveGitHubToken(app, state.repoRef, "read");
      if (!token) {
        app.log.debug({ owner, repo }, "[github-pr-poller] no GitHub token available, skipping");
        return;
      }
      // Paused: skip quietly, the refusal that started it was logged (#4238).
      if (isGitHubRateLimited(token)) return;
      const reserve = githubReserve(token);
      if (reserve.level === "refuse") {
        state.slowdown = BACKGROUND_SLOWDOWN;
        resumeAt = reserve.resetAt;
        return;
      }
      state.slowdown = await refreshRepo(token, owner, repo, key, state.projectIds);
    } catch (err) {
      // Refused locally by the reserve or the pause. The pause also covers the
      // request GitHub itself refused, which arrives as a plain GitHubApiError.
      if (
        err instanceof GitHubRateLimitError ||
        (err instanceof GitHubApiError && token !== null && isGitHubRateLimited(token))
      ) {
        app.log.debug({ owner, repo }, "[github-pr-poller] skipped for the GitHub rate limit");
      } else if (err instanceof GitHubApiError) {
        app.log.warn(
          { owner, repo, statusCode: err.statusCode },
          "[github-pr-poller] GitHub API error",
        );
      } else {
        app.log.error({ err, owner, repo }, "[github-pr-poller] unexpected error");
      }
    } finally {
      // Rescheduled whatever happened. `min`, so a webhook that landed during
      // the refresh keeps its earlier due time.
      state.lastPolledAt = Date.now();
      const interval = activityTracker.getIntervalFor(key) * state.slowdown;
      setRepoPollInterval(owner, repo, interval);
      state.dueAt = Math.min(state.dueAt, state.lastPolledAt + interval, resumeAt);
    }
  }

  async function sweep(): Promise<void> {
    discoverAt = Date.now() + activityTracker.quietInterval;
    // Its own catch: the repos already known must still be refreshed (and
    // rescheduled), or they would stay due and re-fire the timer at once.
    try {
      await discover();
    } catch (err) {
      app.log.error({ err }, "[github-pr-poller] could not re-read the project list");
    }
    const now = Date.now();
    const due = [...repos].filter(([, state]) => state.dueAt <= now);
    for (const [key, state] of due) {
      if (cleanupCalled) break;
      await pollRepo(key, state);
    }
  }

  // One sweep at a time: refreshes only the repos that are due.
  async function tick(): Promise<void> {
    if (cleanupCalled || running) return;
    running = true;
    try {
      // Labelled here and not around arm(): a timer keeps the scope it was made in.
      await runAsGitHubCaller("pr-poller", () => runAtBackgroundPriority(sweep));
    } catch (err) {
      app.log.error({ err }, "[github-pr-poller] poll cycle failed");
    } finally {
      running = false;
      arm();
    }
  }

  // The only place the poll timer is set: replacing (not stacking) it keeps
  // one chain alive however many pull-forwards and sweeps race.
  function arm(): void {
    if (cleanupCalled || running) return;
    if (pollTimer) clearTimeout(pollTimer);
    let next = discoverAt;
    for (const state of repos.values()) next = Math.min(next, state.dueAt);
    pollTimer = setTimeout(tick, Math.max(0, next - Date.now()));
    pollTimer.unref();
  }

  function pullForward(key: string): void {
    const soon = Date.now() + PULL_FORWARD_MS;
    const state = repos.get(key);
    if (state) state.dueAt = Math.min(state.dueAt, soon);
    // Possibly a project added since the last look.
    else discoverAt = Math.min(discoverAt, soon);
    arm();
  }

  // Settings changed: re-time every repo from its last refresh.
  function retune(): void {
    for (const [key, state] of repos) {
      const interval = activityTracker.getIntervalFor(key) * state.slowdown;
      setRepoPollInterval(state.repoRef.owner, state.repoRef.repo, interval);
      if (state.lastPolledAt === null || state.dueAt === Infinity) continue;
      if (!activityTracker.isDirty(key)) state.dueAt = state.lastPolledAt + interval;
    }
    discoverAt = Math.min(discoverAt, Date.now() + activityTracker.quietInterval);
    arm();
  }

  activityTracker.onPullForward(pullForward);
  activityTracker.onRetune(retune);
  const stopWriteListener = onGitHubPrWrite((owner, repo) =>
    activityTracker.markDirty(`${owner}/${repo}`),
  );

  // On a timer rather than inline, so boot doesn't wait on remote hosts. With no
  // projects there is nothing to read until the next look.
  if (app.db.select({ id: projects.id }).from(projects).all().length === 0) {
    discoverAt = Date.now() + activityTracker.quietInterval;
  }
  arm();

  return () => {
    cleanupCalled = true;
    activityTracker.onPullForward(null);
    activityTracker.onRetune(null);
    stopWriteListener();
    if (pollTimer) clearTimeout(pollTimer);
    app.githubActivityTracker = undefined;
  };
}
