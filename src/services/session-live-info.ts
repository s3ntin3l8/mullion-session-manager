import type { FastifyInstance } from "fastify";
import { startThemeOf } from "./session-start-palette.js";
import { and, desc, eq, inArray, like, sql } from "drizzle-orm";
import { projects, sessions } from "../db/schema.js";
import { bindingBrowserTarget } from "./browser-binding-target.js";
import { listSessionBrowserBindings } from "./session-browsers.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { resolveProjectHostId, resolveSessionHostId } from "./session-host.js";
import { anyHostHeld, isHostHeld, claimHostStep, withHostSteps } from "./host-holds.js";
import type { SessionInfo } from "./pty-manager.js";
import { deriveSessionStatus } from "./session-status.js";
import { getPreviewWorktree } from "./git-worktree.js";
import { resolveBackend } from "./session-backend.js";
import { lastSessionTitles } from "./session-store.js";
import { HostRequestError } from "./remote-host-client.js";
import { isHostBusyError } from "./remote-host-errors.js";
import { invalidateOwnedScopesCache, type SessionLiveness } from "./session-process.js";
import { noteHostReachable, warnHostThrottled } from "./host-warn-throttle.js";
import { getAdapterPromptFraming, getAdapterTranscriptFormat } from "./hook-adapters/index.js";

// Throttled per (host, message) — see host-warn-throttle.ts.
const LIVE_INFO_BUSY_MESSAGE = "host busy, reporting default live status";
const LIVE_INFO_REFUSED_MESSAGE =
  "host answered the live-status request with an error, reporting default live status";
const LIVE_INFO_UNREACHABLE_MESSAGE = "host unreachable, reporting default live status";

// Every SessionInfo field EXCEPT the ones `row` (the DB row) already carries
// under the same name (id/cwd/command/createdAt) or that are never exposed
// over REST at all (cols/rows — PTY-internal only; the terminal WS reports
// real dimensions instead — see terminal.ts). Declaring this as an explicit
// exclusion list, rather than hand-picking which fields TO include, is the
// point: TypeScript's excess-property/missing-property check on the object
// literal below is assigned directly to `Record<LiveInfoKey, ...>`, so
// forgetting to add a newly-added SessionInfo field to `buildLiveInfo` is a
// `make typecheck` failure, not silent dead UI. This is the exact bug that
// shipped in PR #300: permissionState/planState/errorState/endedReason were
// added to SessionInfo but never wired into buildLiveInfo, leaving
// Sidebar.tsx's "Needs permission"/"Plan ready"/"API error"/"Tool failure"
// branches unreachable — see the plan doc for the full incident writeup.
// `errorAt` is also excluded: a backend-internal TTL timestamp for the
// session-reconciler's error staleness sweep (issue #320), not something the
// frontend or deriveSessionStatus needs. `backgroundTasksAt` (issue #428) is
// excluded for the identical reason. `agentSessionId`
// (issue #271 follow-up) is excluded the same way: it's read directly off
// `app.pty.get(id)` by the (local-only) promote route's own transfer
// decision, never surfaced to the frontend or consumed by deriveSessionStatus.
// `eventSeqHead` / `agentTurnInFlight` (issue #1962) are excluded likewise:
// the control socket's remote `sessions.wait` / `sessions.prompt` read them
// straight off the host's SessionInfo, they are not part of the session view.
// `errorTransient` (#4399) is excluded too: only the task reconciler needs it,
// off the host's SessionInfo, and the session view shows `errorDetail` alone.
type LiveInfoKey = Exclude<
  keyof SessionInfo,
  | "id"
  | "cwd"
  | "command"
  | "cols"
  | "rows"
  | "createdAt"
  | "errorAt"
  | "errorTransient"
  | "backgroundTasksAt"
  | "agentSessionId"
  | "stateRestored"
  | "staleHooks"
  | "restoredVersion"
  | "hookEmits"
  | "eventSeqHead"
  | "agentTurnInFlight"
  | "turnMayBeOpen"
>;

// Live-only (in-memory PtyManager state on whichever host owns this session,
// local or remote — see pty-manager.ts's SessionInfo doc comments for what
// each means). Falls back to idle/no-signal defaults for a session this
// process hasn't tracked yet (e.g. right after a restart, before anything has
// re-attached) or whose host is currently unreachable (issue #26 — never a
// 500, just stale defaults).
function buildLiveInfo(info: SessionInfo | null | undefined): Pick<SessionInfo, LiveInfoKey> {
  const live: Pick<SessionInfo, LiveInfoKey> = {
    alive: info?.alive ?? false,
    subscriberCount: info?.subscriberCount ?? 0,
    activity: info?.activity ?? "idle",
    lastActivityAt: info?.lastActivityAt ?? null,
    liveCwd: info?.liveCwd ?? null,
    browserUrl: info?.browserUrl ?? null,
    attention: info?.attention ?? false,
    attentionAt: info?.attentionAt ?? null,
    lastTitle: info?.lastTitle ?? null,
    liveBranch: info?.liveBranch ?? null,
    gateState: info?.gateState ?? "idle",
    gatePrompt: info?.gatePrompt ?? null,
    gateAt: info?.gateAt ?? null,
    // Issue: correlate concurrent permission gates — same live/in-memory,
    // host-tracked-only fallback shape as gateState/gatePrompt/gateAt above.
    gates: info?.gates ?? [],
    // Issue #271 — same live/in-memory, host-tracked-only fallback shape.
    promoteState: info?.promoteState ?? "idle",
    promoteSummary: info?.promoteSummary ?? null,
    promoteSuggestedBaseRef: info?.promoteSuggestedBaseRef ?? null,
    promoteAt: info?.promoteAt ?? null,
    permissionState: info?.permissionState ?? "idle",
    permissionAt: info?.permissionAt ?? null,
    planState: info?.planState ?? "idle",
    planAt: info?.planAt ?? null,
    errorState: info?.errorState ?? "idle",
    endedReason: info?.endedReason ?? null,
    exitCode: info?.exitCode ?? null,
    attentionKind: info?.attentionKind ?? null,
    errorDetail: info?.errorDetail ?? null,
    lastAssistantMessage: info?.lastAssistantMessage ?? null,
    currentTodo: info?.currentTodo ?? null,
    toolInFlight: info?.toolInFlight ?? null,
    compactState: info?.compactState ?? "idle",
    compactAt: info?.compactAt ?? null,
    subagentCount: info?.subagentCount ?? 0,
    subagentCountAt: info?.subagentCountAt ?? null,
    subagents: info?.subagents ?? [],
    elicitationState: info?.elicitationState ?? "idle",
    elicitationServer: info?.elicitationServer ?? null,
    elicitationAt: info?.elicitationAt ?? null,
    questionState: info?.questionState ?? "idle",
    questionHeader: info?.questionHeader ?? null,
    questionAt: info?.questionAt ?? null,
    lastTurnEndedAt: info?.lastTurnEndedAt ?? null,
    // Issue #1735 — the last turn end that meant "the agent's work is
    // done". The reconciler's worker->review gate reads this one (through
    // the session's live info), so it has to travel the same path as
    // `lastTurnEndedAt`.
    workFinishedAt: info?.workFinishedAt ?? null,
    // Issue #428 — same live/in-memory, host-tracked-only fallback shape.
    backgroundTasks: info?.backgroundTasks ?? [],
    outstandingBackgroundTasks: info?.outstandingBackgroundTasks ?? [],
    // Issue #404 — same live/in-memory, host-tracked-only fallback shape as
    // every other field above; null for a session this process hasn't
    // tracked yet (e.g. right after a restart) or that never had one.
    pendingDevServerPort: info?.pendingDevServerPort ?? null,
  };
  return live;
}

// The browser the session's own binding points at, if one is running — the
// session's target, never "some browser of the project" (issue #2448).
function sessionBrowser(app: FastifyInstance, row: typeof sessions.$inferSelect) {
  const [binding] = listSessionBrowserBindings(app, row.id);
  if (!binding) return undefined;
  const [project] = app.db.select().from(projects).where(eq(projects.id, row.projectId)).all();
  const target = project ? bindingBrowserTarget(app, project, binding) : null;
  return target ? app.browser.get(target) : undefined;
}

// Perf audit finding A6 — `hostId` is a required parameter, not resolved
// internally: every call site already knows it (either passed in directly,
// as withLiveStatus does, or batched up-front via the projectId->hostId map
// GET /api/sessions (routes/sessions.ts) builds, same reasoning as its own
// sessions.liveStatus batching there). Before this, this function called
// resolveProjectHostId(app, row.projectId) itself — one extra synchronous
// better-sqlite3 SELECT *per session, per request* on top of the list
// route's own already-batched lookup, hit on every 4s poll tick from every
// open tab.
export function withLiveInfo(
  app: FastifyInstance,
  row: typeof sessions.$inferSelect,
  info: SessionInfo | null | undefined,
  hostId: string,
  // Issue #1727 — whether the host ANSWERED. `hostReachable: false` means
  // the host was unreachable, so nothing about the session itself could be
  // established (the live info is the idle/no-signal fallback). Optional and
  // defaulting to "reachable", so every existing caller keeps today's
  // behaviour.
  //
  // Issue #2010 — `hostRefusedStatus` is set when the host answered with an
  // error (HTTP status) instead of not answering; it only changes the
  // suspended detail, never the status.
  // `hostBusy` is set when the host reached its outbound channel concurrency
  // cap — the host is up, but no channel opened so nothing was observed.
  //
  // `lastTitle` is the title to show when the host reports none
  // (session-store.ts's lastSessionTitles, batched by a caller with many rows).
  opts: {
    hostReachable?: boolean;
    hostRefusedStatus?: number;
    hostBusy?: boolean;
    lastTitle?: string;
  } = {},
) {
  const live = buildLiveInfo(info);
  let browserUrl = live.browserUrl;

  if (hostId === LOCAL_HOST_ID && app.browserEnabled && app.browser.instanceCount > 0) {
    const managed = sessionBrowser(app, row);
    if (managed && managed.browser.isConnected()) {
      try {
        browserUrl = managed.page.url();
      } catch {
        // Best-effort
      }
    }
  }

  // Rich statuses — the single derivation point (session-status.ts), called
  // here where the liveness axis (row.status, the DB's own intent) and the
  // agent-activity axis (live, already merged with its idle/no-signal
  // fallbacks above) are both available. Exposed under new `sessionStatus*`
  // keys rather than overwriting `row.status` — that raw DB column
  // ("active"/"killed"/"exited") is a separate, narrower concept other code
  // may still read, and collapsing it into the much richer SessionStatus
  // union here would be a silent breaking change for any such reader.
  const derived = deriveSessionStatus({
    dbStatus: row.status,
    hostReachable: opts.hostReachable,
    hostRefusedStatus: opts.hostRefusedStatus,
    hostBusy: opts.hostBusy,
    info: live,
  });
  const { startPalette, ...publicRow } = row;
  return {
    ...publicRow,
    // #1339 — what a pane compares the dashboard's theme against on connect.
    startTheme: startThemeOf(startPalette),
    ...live,
    lastTitle: live.lastTitle ?? opts.lastTitle ?? null,
    browserUrl,
    // Issue #1727 — the session's EFFECTIVE host: its own when it has one,
    // the project's when it inherits. The raw `hostId` column above stays
    // as it is (null = "inherits the project's host"), so both facts are
    // visible and neither is ambiguous. Resolved HERE, on the server, where
    // the rule already lives (resolveSessionHostId) — the frontend does not
    // re-derive it.
    resolvedHostId: hostId,
    // Issue #822 — same "parse the JSON-as-text column back into an object
    // before it reaches the wire" convention as workspaces.ts's own
    // `layout` field; without this override, the `...row` spread above
    // would leak the raw JSON STRING (not the object a caller posted) as
    // this session's `env`.
    env: parseEnvColumn(app, row),
    // Dock preview sessions (PR #341) run inside a DETACHED-HEAD worktree
    // (git-worktree.ts's checkoutBranchWorktree), so neither `cwd` nor git
    // itself tells the frontend which branch is being previewed — this is
    // the only seam that does. In-memory only: after a server restart this
    // is null for a still-running preview session, the same restart in
    // which its sync tick and cleanup tracking are already lost, so
    // Dock.tsx falls back to the main checkout rather than rendering blank.
    previewBranch: getPreviewWorktree(row.id)?.branch ?? null,
    // Issue #323: static session metadata (not live-updating) — excluded
    // from LiveInfoKey since these never change during a session's lifetime.
    // Included here in the initial REST response for the frontend's
    // state-aware display.
    stateRestored: info?.stateRestored ?? false,
    staleHooks: info?.staleHooks ?? false,
    restoredVersion: info?.restoredVersion ?? null,
    hookEmits: info?.hookEmits ?? [],
    // Same lookup POST /api/sessions/:id/queued-prompts checks (#3979): an
    // agent with hooks but no prompt framing (e.g. mcode) cannot receive queued
    // prompts, so the UI gates on this rather than hookEmits.length.
    canQueuePrompts: getAdapterPromptFraming(row.command, "x", { bracketedPaste: false }) !== null,
    // Whether this agent writes a transcript GET /api/sessions/:id/transcript can
    // read (#4383), not whether this session has reported one yet.
    hasTranscript: getAdapterTranscriptFormat(row.command) !== null,
    sessionStatus: derived.status,
    sessionStatusSeverity: derived.severity,
    sessionStatusDetail: derived.detail,
    sessionStatusAttentionRequired: derived.attentionRequired,
  };
}

// resolveProjectHostId / resolveSessionHostId live in session-host.ts (issue
// #2713) so execution-context.ts can read them without importing this module;
// re-exported so every importer keeps this path.
export { resolveProjectHostId, resolveSessionHostId };

export const TASK_WORKER_NAME_SUFFIX = "· worker";

/**
 * Returns the canonical session name for a Task Master worker session.
 * Shared by every worker spawn site and by `resolveTaskWorkerHost` so the
 * `· worker` suffix cannot drift.
 */
export function taskWorkerSessionName(taskId: number): string {
  return `Task #${taskId} ${TASK_WORKER_NAME_SUFFIX}`;
}

/**
 * The host a task's WORKER session runs on — and therefore the host its
 * worktree is on.
 *
 * Issue #1724 / roadmap 8.10: the reviewer READS the task's
 * worktree, so it must run where that worktree is. Resolution order:
 * 1. `task.sessionId` when non-null and the session row exists (`resolveSessionHostId`).
 * 2. When `task.sessionId` is null (e.g. cleared by `enqueueRetry` before
 *    `dispatchQueuedRetry` runs) and `task.id` is provided, the newest session
 *    row with `taskId = task.id` whose name ends in `· worker`
 *    (`resolveSessionHostId`). Callers that omit `id` skip this lookup and
 *    fall through to the project's host.
 * 3. The project's host (`project?.hostId ?? resolveProjectHostId`) for a task
 *    whose worker never started (or whose row predates placement).
 *
 * A task's sessions therefore share ONE host — the worker decides it, and
 * the rest join it.
 */
export function resolveTaskWorkerHost(
  app: FastifyInstance,
  task: { id?: number; sessionId: number | null; projectId: number },
  // The project row, when the caller already has it. It is AUTHORITATIVE
  // for step 3 (the project's own host fallback): re-reading the project
  // from the db would answer for whatever row carries that id — not
  // necessarily the one the caller is working with, and in a test not even
  // a row at all. Steps 1 and 2 go through `resolveSessionHostId`, so a
  // session row with a null `sessions.hostId` still resolves against the
  // `projects` row in the db.
  project?: { hostId: string },
): string {
  if (task.sessionId !== null) {
    const [row] = app.db.select().from(sessions).where(eq(sessions.id, task.sessionId)).all();
    if (row !== undefined) return resolveSessionHostId(app, row);
  }
  // When `task.sessionId` was cleared (e.g. `enqueueRetry` resets it before
  // `dispatchQueuedRetry` runs), resolve from the task's most recent worker
  // session so retry still targets the host that holds the preserved branch.
  if (task.id !== undefined) {
    const [workerRow] = app.db
      .select()
      .from(sessions)
      .where(and(eq(sessions.taskId, task.id), like(sessions.name, `%${TASK_WORKER_NAME_SUFFIX}`)))
      .orderBy(desc(sessions.id))
      .limit(1)
      .all();
    if (workerRow !== undefined) return resolveSessionHostId(app, workerRow);
  }
  return project?.hostId ?? resolveProjectHostId(app, task.projectId);
}

/** Issue #4351 — whether the host that runs this task is held for an update: a
 * sweep then takes no changing step for it until the release. */
export function isTaskHostHeld(
  app: FastifyInstance,
  task: Parameters<typeof resolveTaskWorkerHost>[1],
): boolean {
  return anyHostHeld() && isHostHeld(resolveTaskWorkerHost(app, task));
}

/** Issue #4351 — runs a task's multi-request work as one step on its host, so
 * an update waits for it. Undefined, with nothing run, while the host is held. */
export function onTaskHost<T>(
  app: FastifyInstance,
  task: Parameters<typeof resolveTaskWorkerHost>[1] & { id: number; issueNumber: number | null },
  work: () => Promise<T>,
): Promise<T | undefined> {
  return withHostSteps(async () => {
    const hostId = resolveTaskWorkerHost(app, task);
    if (!claimHostStep(hostId, `working on task #${task.issueNumber ?? task.id}`)) return undefined;
    return work();
  });
}

// Batch size for the inArray lookup below — same value and same reasoning as
// event-store.ts's own OWNERSHIP_LOOKUP_CHUNK_SIZE (its filterHostOwnership
// is the sibling collision guard for persisted events; this one guards the
// live `cursors`/`seen` relay instead): a numeric sessionId set arriving over
// the wire from an agent is bounded only by how many sessions that host
// tracks, not attacker-controlled the same way, but chunking here too keeps
// this from ever depending on staying under SQLite's ~32,766 bind-parameter
// limit as an invariant a busy host could someday violate.
const SESSION_HOST_LOOKUP_CHUNK_SIZE = 500;

/**
 * Resolves a batch of numeric `sessions.id` values to their owning host.
 *
 * Issue #1722 / roadmap 8.8 — the owning host is the SESSION's own
 * `sessions.hostId` when it has one (a session placed on a host of its
 * own), and the project's host otherwise (`coalesce` over a LEFT JOIN, so
 * a session whose project row is missing still resolves — to "local",
 * exactly as resolveProjectHostId's own fallback does).
 *
 * Issue #1459's collision guard: `relayRemoteEventsHost` (routes/events.ts)
 * uses this to drop a `cursors`/`seen` entry a remote agent reports for a
 * sessionId that doesn't actually resolve to the host reporting it — the
 * same numeric-id-collision hazard event-store.ts's filterHostOwnership
 * guards against for persisted events, just for the live relay instead.
 *
 * A sessionId absent from the returned map means no session row resolves to
 * it at all (already deleted, or simply bogus) — every caller treats that
 * the same as "does not belong to this host" and drops it, mirroring
 * filterHostOwnership's own droppedNotFound case. Batched via `inArray`,
 * chunked at SESSION_HOST_LOOKUP_CHUNK_SIZE, so a `cursors` frame naming many
 * sessions costs one query per chunk, not one per session.
 */
export function resolveSessionHostIds(
  app: FastifyInstance,
  sessionIds: number[],
): Map<number, string> {
  const owners = new Map<number, string>();
  const uniqueIds = [...new Set(sessionIds)];
  for (let i = 0; i < uniqueIds.length; i += SESSION_HOST_LOOKUP_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + SESSION_HOST_LOOKUP_CHUNK_SIZE);
    const rows = app.db
      .select({
        sessionId: sessions.id,
        // The session's own host when it has one, else its project's — the
        // same rule resolveSessionHostId() applies one row at a time.
        hostId: sql<string>`coalesce(${sessions.hostId}, ${projects.hostId})`,
      })
      .from(sessions)
      .leftJoin(projects, eq(sessions.projectId, projects.id))
      .where(inArray(sessions.id, chunk))
      .all();
    for (const row of rows) owners.set(row.sessionId, row.hostId ?? LOCAL_HOST_ID);
  }
  return owners;
}

// Exported for routes/tasks.ts's claim endpoint (issue #216) and
// task-claim.ts, which return the same "session row + live status" shape
// every other session-returning endpoint in routes/sessions.ts does.
export async function withLiveStatus(
  app: FastifyInstance,
  row: typeof sessions.$inferSelect,
  idleThresholdMs: number,
  hostId: string,
) {
  const { info, hostReachable, hostRefusedStatus, hostBusy } = await readSessionLiveInfo(
    app,
    row,
    idleThresholdMs,
    hostId,
  );
  return withLiveInfo(app, row, info, hostId, {
    hostReachable,
    hostRefusedStatus,
    hostBusy,
    lastTitle: info?.lastTitle ? undefined : lastSessionTitles(app.db, [row]).get(row.id),
  });
}

/**
 * One session's `SessionInfo` from the host that owns it, plus whether that
 * host ANSWERED — the read `withLiveStatus` builds the session view from, shared
 * so the REST path and the control socket's remote wait (issue #1962) cannot
 * drift apart.
 *
 * `fresh` (a remote host only) bypasses the host client's 1.5 s cache. On any
 * failure `info` is null, `hostReachable` is false, `failure` says which kind
 * (`unreachable`, `refused`, or `busy`) and `error` is what was thrown; callers that
 * only want a view ignore the last two, a caller that must tell "the host is
 * down" from "the host answered and refused" or "the host is busy" reads `failure`.
 */
export async function readSessionLiveInfo(
  app: FastifyInstance,
  row: typeof sessions.$inferSelect,
  idleThresholdMs: number,
  hostId: string,
  opts: { fresh?: boolean } = {},
): Promise<{
  info: SessionInfo | null;
  hostReachable: boolean;
  /** Why the read failed, classified once here: the host `unreachable` (a
   * network fault, a timeout), `refused` the request (it ANSWERED with an
   * error: its rate limit, a stale token), or `busy` (outbound channel concurrency
   * cap reached). Absent when the read succeeded. */
  failure?: "unreachable" | "refused" | "busy";
  error?: unknown;
  /** The HTTP status the host refused with — set exactly when `failure` is `refused`. */
  hostRefusedStatus?: number;
  /** Set when failure is 'busy' (concurrency cap reached). */
  hostBusy?: boolean;
}> {
  const id = String(row.id);
  // The one place the result is built, so `hostReachable` and `failure` cannot
  // disagree: a read reached the host exactly when it did not fail. On any
  // failure (unreachable, refused, or busy), hostReachable is false because
  // nothing about the session was observed.
  const outcome = (
    info: SessionInfo | null,
    failure?: "unreachable" | "refused" | "busy",
    error?: unknown,
  ) => ({
    info,
    hostReachable: failure === undefined,
    ...(failure === undefined ? {} : { failure, error }),
    // From `failure`, not a second `instanceof` test, so the pair cannot disagree.
    ...(failure === "refused" && error instanceof HostRequestError
      ? { hostRefusedStatus: error.statusCode }
      : {}),
    ...(failure === "busy" ? { hostBusy: true } : {}),
  });
  try {
    const backend = resolveBackend(app, hostId);
    const map =
      opts.fresh === true
        ? await backend.liveStatus([id], idleThresholdMs, undefined, { fresh: true })
        : await backend.liveStatus([id], idleThresholdMs);
    noteHostReachable(
      app.log,
      hostId,
      LIVE_INFO_BUSY_MESSAGE,
      LIVE_INFO_REFUSED_MESSAGE,
      LIVE_INFO_UNREACHABLE_MESSAGE,
    );
    return outcome(map[id] ?? null);
  } catch (err) {
    // Issue #1727 — the host did not answer. That is not "the session is
    // gone": it is "we cannot tell what is going on there". The session is
    // reported as SUSPENDED (host unreachable — may still be running) rather
    // than as the idle no-signal fallback a quiet session gets.
    // Say which it was: a host that ANSWERED with an error (its rate limit, a
    // stale token) is not a network fault, and a log that blames one sends
    // whoever reads it looking in the wrong place.
    const failure = isHostBusyError(err)
      ? "busy"
      : err instanceof HostRequestError
        ? "refused"
        : "unreachable";
    warnHostThrottled(
      app.log,
      hostId,
      { sessionId: row.id, err },
      failure === "busy"
        ? LIVE_INFO_BUSY_MESSAGE
        : failure === "refused"
          ? LIVE_INFO_REFUSED_MESSAGE
          : LIVE_INFO_UNREACHABLE_MESSAGE,
    );
    return outcome(null, failure, err);
  }
}

// One corrupt `env` column must not 500 GET /api/sessions for every session.
function parseEnvColumn(
  app: FastifyInstance,
  row: { id: number; env: string | null },
): Record<string, string> | null {
  if (!row.env) return null;
  try {
    return JSON.parse(row.env) as Record<string, string>;
  } catch (err) {
    app.log.warn({ sessionId: row.id, err }, "session env column is not valid JSON; ignoring");
    return null;
  }
}

/**
 * Sessions already repaired by repairExited — the repair runs at most once per
 * session. Keyed id -> createdAt so a reused ROWID (sessions.id has no
 * AUTOINCREMENT) is not mistaken for an already-repaired session.
 */
const repairedSessionIds = new Map<number, number>();

/**
 * #2602 — for the task sweep: returns true when a task's session derives
 * "exited" (the caller then skips the task; the session reconciler owns
 * failing it). First repairs a row wrongly flipped to "exited" while its
 * scope is in fact alive (the reconciler read it before the scope existed):
 * only an affirmative "alive" repairs — "dead" and "unknown" leave the row
 * alone — and the flip back is CAS'd on `status = 'exited'`. Even a repaired
 * session still returns true for this pass; the normal sweep handles the task
 * on its next one. The repair restores only the row: side effects of the
 * earlier flip (state/token files dropped by terminate, preview worktree and
 * browser-binding cleanup) are not undone — inherent to a backstop.
 */
export async function repairExited(
  app: FastifyInstance,
  hostId: string,
  taskId: number,
  session: typeof sessions.$inferSelect,
  derivedStatus: string,
): Promise<boolean> {
  if (derivedStatus !== "exited") return false;
  if (
    session.status !== "exited" ||
    repairedSessionIds.get(session.id) === session.createdAt.getTime()
  ) {
    return true;
  }
  let liveness: SessionLiveness | undefined;
  try {
    // Never re-read the (400 ms cached) listing that produced the wrong verdict.
    invalidateOwnedScopesCache();
    liveness = (await resolveBackend(app, hostId).liveness([String(session.id)]))[
      String(session.id)
    ];
  } catch {
    return true;
  }
  if (liveness !== "alive") return true;
  repairedSessionIds.set(session.id, session.createdAt.getTime());
  const res = app.db
    .update(sessions)
    .set({ status: "active" })
    .where(and(eq(sessions.id, session.id), eq(sessions.status, "exited")))
    .run();
  if (res.changes === 1) {
    app.log.warn(
      { sessionId: session.id, taskId, hostId },
      "task reconcile: session row said exited but its scope is alive, re-activated it",
    );
  }
  return true;
}
