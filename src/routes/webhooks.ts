import { broadcastTaskEvent } from "../services/task-events.js";
import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { broadcastToProject } from "../services/github-ws-broadcast.js";
import { getWebhookSecret } from "../services/github-webhook.js";
import { resolveGitHubToken } from "../services/github-integration.js";
import { parseSubIssues } from "../services/github.js";
import {
  findReviewingTaskByPr,
  findTaskBlockerStateByIssue,
  findTaskByIssue,
  findUnmergedTaskByPr,
  getProjectById,
  listProjectRefsOldestFirst,
  recordMergeIfUnmerged,
} from "../services/task-store.js";
import { mergeRecordedSet } from "../services/task-merge-human.js";
import { notePartPrMerged } from "../services/task-part-push.js";
import { cleanupMergedTaskBranch } from "../services/task-approve.js";
import { closeIssueOnMerge } from "../services/task-github-sync.js";
import { endReviewingOnPrState } from "../services/task-review-end.js";
import { syncClosedIssue } from "../services/task-landed-elsewhere.js";
import { noteLeftoverPrClosed } from "../services/task-leftover-pr.js";
import { invalidateMergedPrs } from "../services/github-merged-prs.js";
import { invalidatePrDetail } from "../services/github-pr-detail.js";
import { listBlockingIssues } from "../services/github-write.js";
import { resolveTaskMasterConfig } from "../services/task-config.js";
import { upsertIssueTask } from "../services/task-watcher.js";
import { removeEpicMark } from "../services/task-epic-mark.js";
import { LOCAL_HOST_ID } from "../services/host-registry.js";
import { pickRepoOwners, repoKey as repoKeyOf, resolveRepoKeys } from "../services/repo-key.js";
import {
  FAILURE_REASON_ISSUE_CLOSED,
  syncUnlabeledIssueToLocal,
} from "../services/task-github-sync.js";
import { resumeCiBlockedTasks } from "../services/task-ci-blocker.js";
import { refreshTaskBlockers } from "../services/task-dependencies.js";
import { dispatchQueuedTasks } from "../services/task-dispatch.js";

const HUB_SIGNATURE_256 = "x-hub-signature-256";
const HUB_EVENT = "x-github-event";

function timingSafeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function verifySignature(payload: string | Buffer, signature: string, secret: string): boolean {
  const expected = `sha256=${crypto.createHmac("sha256", secret).update(payload).digest("hex")}`;
  return timingSafeEqual(expected, signature);
}

interface GitHubIssuePayload {
  number?: number;
  title?: string;
  body?: string | null;
  html_url?: string;
  state?: "open" | "closed";
  user?: { login?: string } | null;
  author_association?: string;
  labels?: Array<{ name?: string }>;
  // #667 — present on the same "issues" webhook payload as the REST issue
  // object (verified live during planning); read only for the
  // blocker-close push below (`blocking`), on a `closed` delivery.
  issue_dependencies_summary?: { blocking?: number };
  sub_issues_summary?: { total?: number; completed?: number } | null;
}

// #667 — the `issue_dependencies` event's own two issue references.
// `blocked_issue` is always in THIS delivery's own repo (`payload.repository`
// below) — GitHub's docs list no separate `blocked_issue_repo` field, only
// `blocking_issue_repo` for the cross-repo case, which this route doesn't
// need: it only ever refreshes the blocked task, whose repo is already
// known from the top-level `owner`/`repo` this handler already parses.
interface GitHubIssueRefPayload {
  number?: number;
}

interface GitHubPushPayload {
  ref?: string;
  after?: string;
  head_commit?: { id?: string };
  repository?: { full_name?: string; open_issues_count?: number };
  action?: string;
  pull_request?: Record<string, unknown>;
  workflow_run?: Record<string, unknown>;
  issue?: GitHubIssuePayload & { pull_request?: Record<string, unknown> };
  // Present alongside `issue` on "labeled"/"unlabeled" deliveries — the
  // single label that was added/removed, a sibling of `issue`, not nested
  // inside it. `issue.labels` (above) is the issue's CURRENT full label
  // list after the change; this is which one changed.
  label?: { name?: string };
  release?: Record<string, unknown>;
  // #667 — issue_dependencies event only; blocked_by_added/removed carries
  // both, blocking_added/removed (unused here) carries both too.
  blocked_issue?: GitHubIssueRefPayload;
  blocking_issue?: GitHubIssueRefPayload;
}

// check_run / check_suite / status are not in WEBHOOK_EVENTS today, so they are
// forward-looking: they only count once the hook is subscribed to them.
const PR_STATE_EVENTS = new Set([
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "pull_request_review_thread",
  "check_run",
  "check_suite",
  "status",
  "workflow_run",
  "push",
]);

export async function webhookRoutes(app: FastifyInstance) {
  // GitHub's HMAC (X-Hub-Signature-256) is computed over the exact bytes it
  // sent on the wire. Fastify's inherited `application/json` parser hands
  // this handler an already-*parsed* object, so reconstructing "the same
  // bytes" via `JSON.stringify(request.body)` is a lossy re-serialization —
  // a payload that doesn't round-trip byte-identically (key order, unicode
  // escape variance, whitespace) would silently and permanently 401, and an
  // empty body makes `request.body === undefined`, and
  // `JSON.stringify(undefined)` is the *value* `undefined`, not a string, so
  // `.update(undefined)` used to throw a 500 instead of the intended 401
  // (AS6). Removing the inherited parsers and installing a single raw-buffer
  // "*" one captures the exact bytes GitHub signed instead — verify the HMAC
  // against those, then JSON.parse only after the signature has checked out.
  // This route is registered as its own top-level plugin (see
  // `app.register(webhookRoutes)` in app.ts), so it already has its own
  // encapsulated Fastify context — these parser calls only affect this
  // route, the same isolation internal.ts's own dev-server-proxy route
  // documents for the identical pattern.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_req, payload, done) => {
    done(null, payload);
  });

  // No route-level auth — HMAC-SHA256 is the trust mechanism. GitHub can't
  // send custom auth headers. The webhook handler is unauthenticated at the
  // app level and relies entirely on signature verification.
  app.post(
    "/api/webhooks/github",
    // All repositories share this limit, and GitHub does not resend a refused delivery.
    { config: { rateLimit: { max: 1000, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const secret = getWebhookSecret(app);
      if (!secret) {
        return reply.code(401).send({ error: "webhook not configured" });
      }

      const signature = request.headers[HUB_SIGNATURE_256] as string | undefined;
      if (!signature) {
        return reply.code(401).send({ error: "missing signature" });
      }

      // The raw bytes captured by the content-type parser above — a Buffer,
      // except when GitHub sends a genuinely empty POST with no
      // Content-Type header at all, which no parser matches, leaving
      // request.body undefined. Falling back to an empty Buffer keeps the
      // HMAC comparison well-defined (it will simply never match a real
      // signature) rather than throwing.
      const rawBody: Buffer = Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0);
      if (!verifySignature(rawBody, signature, secret)) {
        return reply.code(401).send({ error: "invalid signature" });
      }

      const event = request.headers[HUB_EVENT] as string | undefined;
      if (!event) {
        return reply.code(200).send({ ok: true });
      }

      let payload: GitHubPushPayload;
      try {
        payload = rawBody.length > 0 ? JSON.parse(rawBody.toString("utf8")) : {};
      } catch {
        return reply.code(400).send({ error: "invalid JSON body" });
      }
      const repoFullName: string | undefined = payload?.repository?.full_name;
      if (!repoFullName) {
        return reply.code(200).send({ ok: true });
      }

      const [owner, repo] = repoFullName.split("/");
      if (!owner || !repo) {
        return reply.code(200).send({ ok: true });
      }

      const repoKey = `${owner}/${repo}`;
      app.log.info({ event, repo: repoKey }, "webhook received");

      // Find all matching projects
      // Oldest first: the first project on a repo owns its issue import (#2233).
      const rows = listProjectRefsOldestFirst(app);

      // #490 — keeps cwd/hostId alongside id (not just a number[] like
      // before) so the "issues" case below can pass a ProjectRef into
      // syncClosedIssueToLocal without a second query per project.
      // resolveRepoRef is host-agnostic (works for remote-hosted projects
      // too), unlike task-watcher.ts's own poll sweep, which only reads
      // local filesystem state — so webhook-driven ingest reaches
      // remote-hosted projects the poll loop can't, for free.
      //
      // #667 — every project's repoRef is resolved into `projectsByRepoKey`
      // (not just this delivery's own repo), reusing the exact same
      // resolveRepoRef calls this loop already makes. The blocker-close
      // push below needs it: a closing issue's dependents can live in a
      // DIFFERENT repo/project than the one this delivery arrived on, so
      // matching against only `matchedProjects` (this delivery's repo)
      // would miss them entirely.
      const projectsByRepoKey = new Map<
        string,
        Array<{ id: number; cwd: string; hostId: string }>
      >();
      // Same resolver and owner rule as task-watcher's poll (#2233), so both
      // paths agree on which project imports a repo's issues.
      const repoKeys = await resolveRepoKeys(app, rows);
      const repoOwners = pickRepoOwners(rows, repoKeys);
      for (const row of rows) {
        const key = repoKeys.get(row.id)?.key;
        if (!key) continue;
        const entry = { id: row.id, cwd: row.cwd, hostId: row.hostId || LOCAL_HOST_ID };
        const existing = projectsByRepoKey.get(key);
        if (existing) existing.push(entry);
        else projectsByRepoKey.set(key, [entry]);
      }
      const matchedProjects = projectsByRepoKey.get(repoKeyOf({ owner, repo })) ?? [];
      const projectIds = matchedProjects.map((p) => p.id);

      // Record in ActivityTracker (best-effort, may not be initialized yet).
      app.githubActivityTracker?.recordWebhook(repoKey);

      // #490 — resolved once per delivery, not per project: whether this
      // install ingests at all, and which label counts as a task label.
      const taskMasterEnabled = resolveTaskMasterConfig(app).enabled;
      const taskLabel = app.config.MULLION_TASK_LABEL;

      // Hermes review, PR #670 — `owner`/`repo` are the same for every
      // matched project (all matched via the same `repoKey`), so a token
      // resolved for the `issue_dependencies` case below is the same
      // regardless of which project the loop is currently on. Lazily
      // resolved (only when the delivery actually needs it) and memoized
      // per-delivery, so N matched projects on the same repo cost one
      // resolveGitHubToken call instead of N.
      let dependencyTokenPromise: Promise<string | null> | null = null;
      function resolveDependencyToken(): Promise<string | null> {
        dependencyTokenPromise ??= resolveGitHubToken(app, { owner, repo });
        return dependencyTokenPromise;
      }

      // Broadcast event to each matching project
      const action = payload.action;
      for (const projectId of projectIds) {
        const pid = String(projectId);
        switch (event) {
          case "pull_request": {
            const pr = payload.pull_request;
            if (!pr) break;
            let prAction: "opened" | "closed" | "sync" = "sync";
            if (action === "opened") prAction = "opened";
            else if (action === "closed") prAction = "closed";
            else if (action === "synchronize") prAction = "sync";
            broadcastToProject(pid, {
              type: "pr",
              action: prAction,
              projectId: pid,
              pr: typeof pr === "object" ? pr : {},
            });
            // #1015 (archive) — the ONLY place a PR merged directly on
            // github.com (not through Mullion's own merge-on-approve sweep)
            // is ever observed: task-reconciler.ts's processMergeRequests
            // sweep only polls a done task's PR when mergeRequestedAt is
            // set, which never happens for a hand-merge. `merged` is only
            // meaningful on a "closed" delivery — GitHub always sends it,
            // `false` for a close-without-merge.
            if (
              // CodeQL flagged `pr !== null` here as comparing inconvertible
              // types — `if (!pr) break` above already excludes null (and
              // undefined), so it was dead code, not a real guard.
              prAction === "closed" &&
              typeof pr === "object" &&
              "merged" in pr &&
              pr.merged === true &&
              "number" in pr &&
              typeof pr.number === "number"
            ) {
              notePartPrMerged(app, projectId, pr.number);
              const now = new Date();
              const matchedTask = findUnmergedTaskByPr(app, projectId, pr.number);
              if (matchedTask) {
                // archivedAt is auto-set only when the task is ALREADY
                // `done` at merge time (the common case — approve runs
                // before a human merges the PR). A PR merged early, while
                // the task still sits in reviewing, only gets mergedAt here;
                // the reviewing-task ending just below moves it to done.
                const changes = recordMergeIfUnmerged(
                  app,
                  matchedTask.id,
                  matchedTask.status === "done"
                    ? mergeRecordedSet(now, { archivedAt: now })
                    : mergeRecordedSet(now),
                );
                // Clears the board's "PR open — needs merge" badge live.
                broadcastTaskEvent({
                  taskId: matchedTask.id,
                  projectId,
                  kind: "ingested",
                  ts: Date.now(),
                });
                // A reviewing task's merge is cleaned up by endReviewingTask
                // just below; only an already-done task needs it here.
                if (changes > 0 && matchedTask.status === "done") {
                  const mergedProject = getProjectById(app, projectId);
                  if (mergedProject) {
                    cleanupMergedTaskBranch(app, matchedTask, mergedProject);
                    // A hand-merged PR never reaches markTaskMerged, and the
                    // `→ done` sync left the issue open until now: close it
                    // here (idempotent; `Closes #N` usually did already).
                    void closeIssueOnMerge(app, matchedTask, mergedProject);
                  } else {
                    app.log.warn(
                      { taskId: matchedTask.id, projectId },
                      "[webhooks] merged PR's project row is missing — branch cleanup and the issue close were skipped",
                    );
                  }
                }
              }
            }
            // #2103 — a PR closed under a REVIEWING task (merged by hand, or
            // closed without merging) is the end of that task. A close without
            // a merge only starts the grace window (#2140); the reconciler's
            // later ticks end the task if it stays closed. Not awaited: it may
            // read the worktree's diff, and a webhook must answer fast.
            if (prAction === "closed" && typeof pr === "object" && "number" in pr) {
              const prNumber = pr.number;
              if (typeof prNumber === "number" && !("merged" in pr && pr.merged === true)) {
                noteLeftoverPrClosed(app, projectId, prNumber);
              }
              const reviewing =
                typeof prNumber === "number"
                  ? findReviewingTaskByPr(app, projectId, prNumber)
                  : undefined;
              const taskProject = reviewing ? getProjectById(app, projectId) : undefined;
              if (reviewing && taskProject) {
                void endReviewingOnPrState(
                  app,
                  reviewing,
                  taskProject,
                  {
                    state: "closed",
                    merged: "merged" in pr && pr.merged === true,
                    mergedAt:
                      "merged_at" in pr && typeof pr.merged_at === "string" ? pr.merged_at : null,
                    closedAt:
                      "closed_at" in pr && typeof pr.closed_at === "string" ? pr.closed_at : null,
                  },
                  { closeEvent: true },
                ).catch((err) =>
                  app.log.warn(
                    { err, taskId: reviewing.id, prNumber },
                    "webhook: ending a reviewing task from its closed PR failed",
                  ),
                );
              }
            }
            break;
          }
          // Review activity on a PR: the open-PR list's review state (reviews,
          // threads, comments) lives in the poller's cache, so this only
          // nudges the browser to refetch and the next poll (seconds away —
          // the webhook just marked the repo active) carries the new data
          // and pushes again when it differs. An `issue_comment` on a plain
          // issue (no `pull_request` key) isn't PR review state.
          case "pull_request_review":
          case "pull_request_review_comment":
          case "pull_request_review_thread":
          case "issue_comment": {
            if (event === "issue_comment" && !payload.issue?.pull_request) break;
            broadcastToProject(pid, {
              type: "pr",
              action: "sync",
              projectId: pid,
              pr: { event },
            });
            break;
          }
          case "workflow_run": {
            const workflowRun = payload.workflow_run;
            if (!workflowRun) break;
            broadcastToProject(pid, {
              type: "ci",
              action: action === "completed" ? "completed" : "started",
              projectId: pid,
              run: typeof workflowRun === "object" ? workflowRun : {},
            });
            break;
          }
          case "issues": {
            const issue = payload.issue;
            if (!issue) break;
            const openCount = payload.repository?.open_issues_count ?? 0;
            broadcastToProject(pid, {
              type: "issue",
              action: action === "closed" ? "closed" : "opened",
              projectId: pid,
              counts: { open: openCount, closed: 0 },
            });

            // #490/#490a — webhook-driven task ingest, sharing
            // upsertIssueTask (ingest), syncClosedIssueToLocal (closed),
            // and syncUnlabeledIssueToLocal (unlabeled) with the poll loop
            // (task-watcher.ts) so the two paths can't drift. "labeled"/
            // "opened" ingest (the latter covers an issue created with the
            // task label already applied, which never fires a separate
            // "labeled" event), "closed" (done-sync, gated via
            // canTransition inside syncClosedIssueToLocal), and "unlabeled"
            // (gated to backlog/ready inside syncUnlabeledIssueToLocal) are
            // all handled — the same three cases the poll loop's read-back
            // now covers, so this is no longer narrower than it.
            //
            // Wrapped in try/catch (Hermes review, PR #503 follow-up):
            // this handler has no other try/catch anywhere, and a
            // synchronous DB throw (e.g. a locked SQLite file) from the
            // lookups/upsert below would otherwise surface as a 500,
            // breaking the documented always-200 posture the rest of this
            // route relies on. The closed/unlabeled sync calls themselves
            // are fire-and-forget (see their own comment below) and handle
            // their own errors via a `.catch()`, not this try/catch.
            if (taskMasterEnabled && issue.number !== undefined) {
              try {
                if (
                  // Hermes review, PR #503: an issue created with the task
                  // label already applied (label picker at creation, or the
                  // API's create-with-labels) fires "opened", not
                  // "labeled" — gating on "labeled" alone would leave it
                  // waiting for the next poll tick despite webhooks being
                  // enabled.
                  (action === "labeled" || action === "opened") &&
                  issue.title !== undefined &&
                  issue.html_url !== undefined &&
                  // `state !== "closed"` (not `state === "open"`) so a
                  // payload that genuinely omits `state` still ingests —
                  // GitHub always sends it on real issue payloads, this is
                  // just fail-open for an unexpected/legacy shape rather
                  // than silently dropping delivery. What this DOES stop:
                  // labeling an already-closed issue can fire "labeled" too
                  // (closing doesn't remove other labels), which previously
                  // both created a brand-new `ready` task for a dead issue
                  // AND — once upsertIssueTask's relabel-resurrection check
                  // landed — could have sprung a `failed` label-lost task
                  // for a MEANWHILE-closed issue back to `ready`.
                  issue.state !== "closed" &&
                  (issue.labels ?? []).some((l) => l.name === taskLabel)
                ) {
                  // #2233 — projects sharing a repo all get the broadcast
                  // above, but only the oldest imports the issue.
                  if (projectId !== repoOwners.get(repoKeyOf({ owner, repo }))) break;
                  // No own-bot login here on purpose: whether an issue is one of
                  // Mullion's own proposals is decided only by the poll, which
                  // reads the author from GitHub's API. A webhook payload's
                  // author must never be what lets an issue in as a proposal.
                  upsertIssueTask(app, projectId, {
                    number: issue.number,
                    title: issue.title,
                    body: issue.body ?? null,
                    htmlUrl: issue.html_url,
                    authorLogin: issue.user?.login ?? null,
                    authorAssociation: issue.author_association,
                    subIssues: parseSubIssues(issue.sub_issues_summary),
                  });
                } else if (action === "closed" || action === "unlabeled") {
                  // "unlabeled" only proceeds when the label GitHub reports
                  // removed is the task label — an issue can have other
                  // labels come and go with no relevance here.
                  if (action === "unlabeled" && payload.label?.name !== taskLabel) break;
                  // #4490 — a closed epic's "Do next" mark goes with it.
                  if (action === "closed") removeEpicMark(app, `${owner}/${repo}`, issue.number);
                  const projectRef = matchedProjects.find((p) => p.id === projectId);
                  if (projectRef) {
                    const task = findTaskByIssue(app, projectId, issue.number);
                    if (task) {
                      const projectRefArg = { cwd: projectRef.cwd, hostId: projectRef.hostId };
                      // Deliberately NOT awaited (Hermes review, PR #510):
                      // "unlabeled" can drive syncUnlabeledIssueToLocal's
                      // "failed" sync, which makes up to 3 sequential
                      // GitHub write calls (2x removeLabel + createComment)
                      // — awaiting that inline risks pushing this response
                      // past GitHub's ~10s webhook delivery timeout,
                      // triggering a retried (harmless, idempotent, but
                      // wasteful) delivery. Both sync functions already
                      // catch and log their own failures internally (never
                      // throw), so this `.catch()` is a last-resort net,
                      // not the primary error path.
                      const syncPromise =
                        action === "closed"
                          ? task.status === "backlog" || task.status === "ready"
                            ? // Same call as the poll sweep's read-back: an unclaimed
                              // task settles to done (merged closing PR) or failed.
                              syncUnlabeledIssueToLocal(
                                app,
                                task,
                                projectRefArg,
                                FAILURE_REASON_ISSUE_CLOSED,
                              )
                            : syncClosedIssue(app, task, projectRefArg)
                          : syncUnlabeledIssueToLocal(app, task, projectRefArg);
                      syncPromise.catch((err) => {
                        app.log.warn(
                          { err, event, action, projectId, issueNumber: issue.number },
                          "[webhooks] background task sync failed",
                        );
                      });
                    }
                  }
                }
              } catch (err) {
                app.log.warn(
                  { err, event, action, projectId, issueNumber: issue.number },
                  "[webhooks] task ingest/sync failed — delivery still acknowledged",
                );
              }
            }
            break;
          }
          // #667 — a dependency edge changed on the blocked issue's own
          // repo (this delivery's repo, per GitHub's payload shape — see
          // GitHubIssueRefPayload's doc comment). `blocking_added`/
          // `blocking_removed` fire on the same event but describe the
          // OTHER direction (this issue newly blocks something else) —
          // irrelevant to whether THIS project's own task is claimable, so
          // only the `blocked_by_*` pair is handled.
          case "issue_dependencies": {
            if (
              !taskMasterEnabled ||
              (action !== "blocked_by_added" && action !== "blocked_by_removed")
            ) {
              break;
            }
            const blockedIssueNumber = payload.blocked_issue?.number;
            if (blockedIssueNumber === undefined) break;
            const task = findTaskBlockerStateByIssue(app, projectId, blockedIssueNumber);
            if (!task) break;
            // Hermes review, PR #670 — `blocked_by_removed` is exactly the
            // action where the stored `dependencyCount` is known-stale in a
            // direction that trips refreshTaskBlockers' defensive shortfall
            // check: this delivery IS the evidence that one blocker just
            // stopped counting, but GitHub's own `total_blocked_by` summary
            // can still lag the removal for a few seconds even on an
            // immediate re-fetch (verified live during review — see
            // task-dependencies.ts's own comment). Decrementing the known
            // count by the one blocker we know was just removed avoids
            // manufacturing a "1 blocker(s) not visible" false positive on
            // the single-blocker case, without needing an extra API round
            // trip to re-fetch a summary that might still be stale anyway.
            const expectedDependencyCount =
              action === "blocked_by_removed"
                ? Math.max(0, (task.dependencyCount ?? 0) - 1)
                : task.dependencyCount;
            resolveDependencyToken()
              .then((token) => {
                if (!token) return;
                return refreshTaskBlockers(app, {
                  taskId: task.id,
                  projectId,
                  owner,
                  repo,
                  issueNumber: blockedIssueNumber,
                  dependencyCount: expectedDependencyCount,
                  token,
                });
              })
              // #2364 — a claimed task held on this blocker starts now.
              .then(() => dispatchQueuedTasks(app))
              // Not awaited, same "stay under GitHub's ~10s delivery
              // timeout" posture as the closed/unlabeled sync above —
              // refreshTaskBlockers never throws on its own, this only
              // catches resolveGitHubToken itself failing.
              .catch((err) => {
                app.log.warn(
                  { err, event, action, projectId, issueNumber: blockedIssueNumber },
                  "[webhooks] dependency refresh failed",
                );
              });
            break;
          }
          case "push": {
            const ref: string | undefined = payload.ref;
            const sha: string | undefined = payload.head_commit?.id ?? payload.after;
            if (!ref) break;
            const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
            broadcastToProject(pid, {
              type: "push",
              projectId: pid,
              branch,
              sha: sha ?? "",
            });
            break;
          }
          case "release": {
            const release = payload.release;
            if (!release) break;
            broadcastToProject(pid, {
              type: "release",
              action: "published",
              projectId: pid,
              release: typeof release === "object" ? release : {},
            });
            break;
          }
        }
      }

      // A task parked `ci-unfixable` on this issue resumes now rather than at the
      // next poll. Its own query, not the `blocking > 0` one below: the best-effort
      // `blocked_by` link may never have been added. Not awaited, never throws.
      if (taskMasterEnabled && event === "issues" && action === "closed" && payload.issue?.number) {
        void resumeCiBlockedTasks(app, { closed: { owner, repo, number: payload.issue.number } });
      }

      // #667 — blocker-close push: run ONCE per delivery, not per matched
      // project like the switch above — a closing issue's dependents can
      // live in an entirely different project/repo than the one THIS
      // issue belongs to, so this can't be scoped to `projectIds`.
      // Deliberately outside the per-project switch/loop and not awaited,
      // same "stay under GitHub's ~10s delivery timeout" posture as the
      // unlabeled/closed sync above; every failure is caught and logged,
      // never surfaced as a 500.
      if (
        taskMasterEnabled &&
        event === "issues" &&
        action === "closed" &&
        payload.issue?.number !== undefined &&
        (payload.issue.issue_dependencies_summary?.blocking ?? 0) > 0
      ) {
        const closedIssueNumber = payload.issue.number;
        (async () => {
          const token = await resolveDependencyToken();
          if (!token) return;
          const dependents = await listBlockingIssues(token, owner, repo, closedIssueNumber);
          for (const dep of dependents) {
            const candidateProjects = projectsByRepoKey.get(repoKeyOf(dep)) ?? [];
            for (const proj of candidateProjects) {
              const task = findTaskBlockerStateByIssue(app, proj.id, dep.number);
              if (!task) continue;
              await refreshTaskBlockers(app, {
                taskId: task.id,
                projectId: proj.id,
                owner: dep.owner,
                repo: dep.repo,
                issueNumber: dep.number,
                dependencyCount: task.dependencyCount,
                token,
              });
            }
          }
          // #2364 — a claimed task held on this blocker starts now.
          await dispatchQueuedTasks(app);
        })().catch((err) => {
          app.log.warn(
            { err, owner, repo, issueNumber: closedIssueNumber },
            "[webhooks] blocker-close dependent refresh failed",
          );
        });
      }

      // The merged-PR lookup is cheap to re-derive and any delivery may change it.
      invalidateMergedPrs(owner, repo);
      // Do NOT clear the per-repo PRs cache: both read routes are cache-only,
      // so clearing it blanks the list until the next poll. Mark the repo dirty
      // instead — the poller is pulled forward (~2s) and replaces the entry,
      // while readers keep the last answer meanwhile. The PR detail cache is
      // short-lived and fetched live, so that one is dropped (just this PR when
      // the payload names one, else the repo's).
      // Only events that can change the PR list / its CI / reviews / comment
      // counts: issues, releases and dependency events cannot, and on a busy
      // tracker they would otherwise hold the poller at ~2s.
      if (
        !PR_STATE_EVENTS.has(event) &&
        !(event === "issue_comment" && payload.issue?.pull_request)
      ) {
        return reply.code(200).send({ ok: true });
      }
      if (matchedProjects.length > 0) app.githubActivityTracker?.markDirty(repoKey);
      const prNum =
        payload.pull_request?.number ??
        (payload.issue?.pull_request ? payload.issue.number : undefined);
      const prNumber = typeof prNum === "number" ? prNum : undefined;
      invalidatePrDetail(owner, repo, prNumber);

      return reply.code(200).send({ ok: true });
    },
  );
}
