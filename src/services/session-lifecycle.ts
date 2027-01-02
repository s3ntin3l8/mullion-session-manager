import { withDockPreviewPort } from "./dock-preview-port.js";
import { announcePartsOf, linkPart, partTaskId } from "./task-parts.js";
import { launchingSessionIds } from "./session-attach.js";
import { partSlotRefusal, placeSession, refuseForSlot } from "./session-part-slot.js";
import { claimHostStep, hostUpdatingReason, withHostSteps } from "./host-holds.js";
import { setSessionPalette } from "./terminal-query-reply.js";
import { resolveStartPalette } from "./session-start-palette.js";
import type { FastifyInstance } from "fastify";
import { resolveGitIdentity } from "./git-identity.js";
import { crossProjectAllowed } from "./cross-project.js";
import path from "node:path";
import { and, eq, or } from "drizzle-orm";
// Issue #1223 — only used for the `instanceof BetterSqlite3.SqliteError`
// check below, to detect `sessions_stack_identity_unique`'s violation.
// Empirically confirmed (throwaway script against a real better-sqlite3
// DB): the driver throws `SqliteError` with `.code === "SQLITE_CONSTRAINT_UNIQUE"`
// (not the bare `SQLITE_CONSTRAINT` family), and drizzle's synchronous
// `db.transaction()` wrapper (drizzle-orm/better-sqlite3/session.js) is a
// thin pass-through to better-sqlite3's own `Database#transaction()` — it
// re-throws the same error unchanged, so catching it here (at the
// `app.db.transaction(...)` call site) is the correct, and only, place.
import BetterSqlite3 from "better-sqlite3";
import { projects, sessionHandoffs, sessions, sessionUsage } from "../db/schema.js";
import { commandAgentBin } from "./hook-adapters/index.js";
import { waitForCliJob } from "./cli-jobs.js";
import { isDockPreviewWorktree, trackPreviewWorktree } from "./git-worktree.js";
import { getStoredSettings } from "./settings.js";
import { resolveBackend, warnHostError, type SpawnOpts } from "./session-backend.js";
import { previewRemover } from "./checkout-removal.js";
import { LOCAL_HOST_ID, getHostRow } from "./host-registry.js";
import { HOST_AWAITING_APPROVAL_MESSAGE, isHostTransientError } from "./remote-host-errors.js";
import { isOutcomeUnknown, slowHostDetail, spawnFailureDetail } from "./remote-host-errors.js";
import { resolveRepoRef } from "./host-git.js";
import {
  resolveSessionGithubAuth,
  trackSessionGithubAuth,
  untrackSessionGithubAuth,
} from "./session-github-auth.js";
import { decideSessionGithubRole, type SessionGithubRole } from "./session-github-role.js";
import type { SessionGithubAuth } from "./session-github-token.js";
import { startSetupRecipe } from "./setup-recipe.js";
import { prepareDockLaunch, recordSetupHint } from "./dock-setup.js";
import {
  rollbackCreate,
  type CreateRollback,
  abandonKilledLaunch,
  isLaunchKilled,
} from "./session-create-rollback.js";
import {
  SPAWN_SETTLE_MS,
  completeHandoff,
  releaseHandoff,
  setHandoffSettle,
} from "./session-handoff-recovery.js";
import { recordSessionBrowserBinding } from "./session-browsers.js";
import { isSiblingWorktreeCwd } from "./session-cwd.js";
import type { LaunchNeeds } from "./placement.js";
import {
  ensureRemoteHostProtocols,
  gateLaunchOptions,
  gateOperation,
  hostLaunchOptions,
} from "./host-agents.js";
import type { BrowserTarget } from "./browser-manager.js";
import { resolveSessionBrowserTarget } from "./browser-target.js";
import { requiredLaunchOptions, type LaunchFields } from "./launch-requirements.js";
import { HOST_MICROPHONE_ENV_KEY, resolveCreateSessionEnv } from "./session-env-keys.js";
import { MAX_SESSION_ENV_ENTRIES, MAX_SESSION_ENV_VALUE_LENGTH } from "./session-limits.js";
import {
  readProjectBriefing,
  readProjectSkill,
  readProjectReviewerAgent,
} from "./project-tooling.js";
import {
  discoverCommittedScaffold,
  discoverCommittedScaffoldOnHost,
} from "./session-lifecycle-scaffold.js";
import {
  isKnownHostUnapproved,
  prepareHandoffWorktree,
  prepareWorktree,
  resolveWorktreeCwd,
  type SessionPlacement,
} from "./session-lifecycle-placement.js";
import { killSession } from "./session-lifecycle-kill.js";
import type {
  CreateSessionParams,
  CreateSessionResult,
  ProjectRow,
  Step,
  StepFailure,
} from "./session-lifecycle-types.js";

// Issue #822 — bounds shared between routes/sessions.ts's `env` schema
// property, routes/internal-schemas.ts's duplicate for the agent-side
// spawn schema, and services/dock-config.ts's own env validation, so "how
// much env is too much" has one answer regardless of which write path a
// caller used. Not a security boundary (a full-scope caller can already
// achieve an arbitrary env var via `command` composition, e.g. `FOO=bar
// claude`) — the real constraint is transport, not intent:
// remote-host-client.ts's `streams.attach()` has nowhere to put `env` but the WS
// upgrade's query string (a GET has no body, and the `ws` package exposes
// no custom-body-on-upgrade option), which shares Node's 16 KB
// --max-http-header-size with the request line, the Bearer token, and the
// three HMAC signature headers. A worst-case env at these bounds
// JSON-stringifies to ~4.2 KB and, after URLSearchParams percent-encoding
// (the dominant multiplier — `{`, `}`, `"`, `:`, `,` all escape to 3 bytes
// each), lands the full request target at ~4.6 KB — comfortably clear of
// the limit even alongside the other query params and auth headers. Do not
// raise these without recomputing that encoded size (see the PR that added
// this comment for the calculation) — the old 64×4096 bound encoded to
// ~263 KB, well past --max-http-header-size, the moment a dock control
// actually used a meaningful chunk of it. (Untested what Node/`ws` actually
// do past the limit — a rejected upgrade or a hang, take your pick — the
// point of this bound is staying clear of it, not characterizing the
// failure.)
export { MAX_SESSION_ENV_ENTRIES, MAX_SESSION_ENV_VALUE_LENGTH };

export { discoverCommittedScaffold, discoverCommittedScaffoldOnHost };
export { resolveWorktreeCwd };
export { killSession };
export type {
  CreateSessionBody,
  CreateSessionParams,
  CreateSessionResult,
  WorktreeIntent,
} from "./session-lifecycle-types.js";

// Default terminal size for a session that hasn't had a browser attach yet
// to report its real dimensions — the first WS attach immediately resizes
// to whatever the client actually has (see terminal.ts).
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

// Issue #345 — the catch handler shared by a remote preview worktree's
// remove/sync closures (see trackPreviewWorktree's call site below). Always
// resolves `false`, never rejects — a `pendingRemoval`/sync-tick retry has
// to see a clean `false`, not a thrown error escaping into
// killSession/the reconciler/the tick's own catch. Distinguishes a
// `HostRequestError` (agent reachable but rejecting — e.g. a
// resolveWithinRoots failure) from a bare unreachable-host error, mirroring
// session-reconciler.ts's own split: unlike a transient network blip, a
// rejection is persistent and will keep recurring every retry otherwise
// silently forever.
// `alreadyWarned` (Hermes review, this PR) — the sync tick fires every 5s
// and the pendingRemoval retry does too, so an unmuted warn here would spam
// once per tick for as long as a host stays down or keeps rejecting —
// unlike a local failure, which is silent. Callers (trackPreviewWorktree's
// remove/sync closures below) track a per-operation "already warned since
// the last success" flag and pass it through, so only the FIRST failure in
// a given down-stretch actually logs; a later success resets that flag, so
// a fresh outage warns again.
function logPreviewWorktreeHostError(
  app: FastifyInstance,
  op: "remove" | "sync",
  hostId: string,
  worktreePath: string,
  err: unknown,
  alreadyWarned: boolean,
): false {
  if (!alreadyWarned) {
    if (isOutcomeUnknown(err)) {
      app.log.warn(
        { hostId, worktreePath, err },
        `preview worktree ${op}: connection lost mid-request, outcome unknown`,
      );
    } else {
      warnHostError(
        app.log,
        { hostId, worktreePath },
        err,
        `preview worktree ${op}: host rejected the request (will keep retrying, further failures suppressed until it succeeds once)`,
        `preview worktree ${op}: host unreachable (further failures suppressed until it succeeds once)`,
        `preview worktree ${op}: host busy (will keep retrying, further failures suppressed until it succeeds once)`,
      );
    }
  }
  return false;
}

// isSiblingWorktreeCwd lives in session-cwd.ts (issue #2713); re-exported here.
export { isSiblingWorktreeCwd };

// Shared by POST /api/sessions (the launcher's worktree toggle, option 1),
// POST /api/sessions/:id/promote (option 2), and POST /api/tasks/:id/claim
// (Phase 2.5's 2.5.2 — issue #216) — all three ultimately need "insert a
// session row and spawn it," optionally inside a freshly created worktree
// first. Rolls the DB row back on a spawn failure, same as the original
// inline POST /api/sessions handler did. Exported for routes/tasks.ts to
// reuse rather than re-implementing worktree-then-spawn-then-rollback.
export async function createSessionRecord(
  app: FastifyInstance,
  params: CreateSessionParams,
): Promise<CreateSessionResult> {
  // M5 — one rollback scope for everything createSessionRecordInner does
  // after its worktree exists: every early exit (unique-conflict,
  // child-cap-exceeded, cwd-outside-project, a throw between insert and
  // spawn) must remove the worktree AND its branch, not just the
  // spawn-failure catch. The inner function records what it has created on
  // `rb`; this wrapper unwinds it on any non-ok result or throw. Once the
  // spawn succeeded (`rb.spawned`) ownership has passed to the live session
  // and nothing is rolled back.
  const rb: CreateRollback = { done: false, spawned: false, projectId: params.projectId };
  // Issue #4351 — a create is one step: the worktree and the spawn either both
  // run or neither does.
  return withHostSteps(() => createOrRollBack(app, params, rb));
}

async function createOrRollBack(
  app: FastifyInstance,
  params: CreateSessionParams,
  rb: CreateRollback,
): Promise<CreateSessionResult> {
  try {
    const result = await createSessionRecordInner(app, params, rb);
    if (!result.ok) await rollbackCreate(app, rb);
    return result;
  } catch (err) {
    if (!rb.spawned) await rollbackCreate(app, rb);
    throw err;
  } finally {
    if (rb.sessionId !== undefined) launchingSessionIds(app).delete(rb.sessionId);
    // The row's env holds the port from the insert on.
    rb.releasePort?.();
    // From here an unsettled handoff is the recovery pass's (issue #4152).
    if (rb.handoffId !== undefined) releaseHandoff(rb.handoffId);
  }
}

// The createSessionRecordInner pipeline (issue #1525): each step below was a
// contiguous block of what used to be one ~620-line function. Steps that can
// end the create early return `Step<T>` — `{ ok: false, result }` carries the
// CreateSessionResult to hand straight back; the caller (createSessionRecord)
// unwinds `rb` on any non-ok result, so no step rolls back on its own except
// spawnOrRollback, whose spawn-failure path owns extra in-memory cleanup.
type SessionRow = typeof sessions.$inferSelect;
function hostUpdating(app: FastifyInstance, hostId: string) {
  const detail = hostUpdatingReason(getHostRow(app, hostId)?.name || hostId);
  return { ok: false as const, reason: "host-updating" as const, detail };
}
const fail = (reason: Extract<CreateSessionResult, { ok: false }>["reason"]): StepFailure => ({
  ok: false,
  result: { ok: false, reason } as CreateSessionResult,
});

async function createSessionRecordInner(
  app: FastifyInstance,
  callerParams: CreateSessionParams,
  rb: CreateRollback,
): Promise<CreateSessionResult> {
  // Hermes review, this PR (issue #822) — dock-config.ts's validateOneControl
  // is not the only producer of a session's `env`; a direct full-scope
  // `POST /api/sessions` call bypasses it entirely. Enforce the same
  // reserved-key rule here so it's bound regardless of caller, matching the
  // parentSessionId validation (validateParent) — also re-validated here for
  // exactly the same "not just the socket op" reason.
  // Issue #3555 — a branch preview's `previewPort` joins the env as `PORT`
  // only after that check (CreateSessionParams.previewPort).
  const resolvedEnv = resolveCreateSessionEnv(callerParams.env, callerParams.previewPort);
  if (!resolvedEnv.ok) {
    return { ok: false, reason: "reserved-env-key", detail: resolvedEnv.reservedKey };
  }
  const params: CreateSessionParams = { ...callerParams, env: resolvedEnv.env };
  const { projectId } = params;

  // Issue #1951 — options that contradict each other are refused, never
  // resolved by silently preferring one: `hostId` ("run exactly here") vs
  // `target` ("run on a host matching this"), and `isolate` (a server-chosen
  // worktree) vs `worktree` (a caller-chosen one) or `cwd` (which would be
  // the repo that worktree is cut FROM, and the child-cwd containment check
  // does not run for a worktree).
  if (params.hostId !== undefined && params.target !== undefined) {
    return {
      ok: false,
      reason: "invalid-options",
      detail: "hostId and target are mutually exclusive",
    };
  }
  if (
    params.placement !== undefined &&
    (params.hostId !== undefined || params.target !== undefined)
  ) {
    return {
      ok: false,
      reason: "invalid-options",
      detail: "placement is mutually exclusive with hostId and a target",
    };
  }
  if (params.isolate) {
    if (params.worktree !== undefined) {
      return {
        ok: false,
        reason: "invalid-options",
        detail: "isolate and worktree are mutually exclusive",
      };
    }
    if (params.cwd !== undefined) {
      return {
        ok: false,
        reason: "invalid-options",
        detail: "isolate and cwd are mutually exclusive",
      };
    }
  }

  const [project] = app.db.select().from(projects).where(eq(projects.id, projectId)).all();
  if (!project) return { ok: false, reason: "unknown-project" };
  // Issue #1724 / roadmap 8.10 — THE host this session is created on, named
  // once and used for everything that has to agree about it: the row the
  // insert writes, the spawn the backend is resolved for, the seed stashed
  // into it, the worktree closures that clean up after it, AND the rollback
  // (rb.hostId — which is what a failed create unwinds through).
  //
  // It is the PLACEMENT policy's choice (issue #1723): the project's own host
  // for a "pinned" project, and a decided host for an "auto" one. The
  // decision carries the project's path ON THAT HOST — a session runs in a
  // directory, so the host and the directory have to agree, and the worktree
  // is cut from the project root ON THAT HOST.
  //
  // Read once per create (issue #1525): the live-child cap at insert and
  // every injection default in resolveSpawnInputs come from this snapshot.
  const sessionSettings = getStoredSettings(app.db).sessions;
  // Issue #2569 — what this launch needs of its host, known before anything
  // exists: Auto and a target skip hosts that lack it, an explicit host is
  // refused below.
  const handoff = params.worktreeHandoff;
  const launchOptions = requiredLaunchOptions(earlyLaunchFields(project, params, sessionSettings));
  if (handoff) launchOptions.push(handoff.promptDelivery);
  const needs: LaunchNeeds = {
    requiredOperations:
      params.worktree || params.isolate || handoff ? ["sessions", "git-worktrees"] : ["sessions"],
    requiredLaunchOptions: launchOptions,
  };
  // Issue #2596 — read every unread host protocol (bounded) before placement
  // decides on it; an unread one would otherwise be gated as the legacy baseline.
  await ensureRemoteHostProtocols(app, { target: params.target });
  // Issue #4351 — a caller that named a held host is told so, not that
  // nothing eligible matches.
  const namedHost = params.hostId ?? params.target?.hostId;
  if (namedHost !== undefined && !claimHostStep(namedHost, "starting a session")) {
    return hostUpdating(app, namedHost);
  }
  const placementResult = await placeSession(app, project, params, needs);
  if (!placementResult.ok) {
    // The result is already a create refusal, `missingCli` and all.
    return placementResult;
  }
  const placement = placementResult.placement;
  const placementHost = placement.hostId;
  if (isKnownHostUnapproved(app, placementHost)) {
    return {
      ok: false,
      reason: "host-awaiting-approval",
      detail: HOST_AWAITING_APPROVAL_MESSAGE,
    };
  }
  if (!claimHostStep(placementHost, "starting a session")) {
    return hostUpdating(app, placementHost);
  }
  rb.hostId = placementHost;

  // A preview control started from the Dock gets its `PORT` here, before the
  // host check below so that the check covers the env.
  const port = await withDockPreviewPort(app, params, placementHost, placement.cwd);
  if (!port.ok) return { ok: false, reason: "spawn-failed", detail: port.detail };
  rb.releasePort = port.release;
  if (port.env !== params.env) {
    params.env = port.env;
    needs.requiredLaunchOptions = [...new Set([...launchOptions, "env" as const])];
  }

  // Issue #2569 — whichever way the host was chosen, it must negotiate what
  // this launch needs BEFORE the worktree is cut or the row inserted: an
  // agent's spawn schema strips a field it does not know, so the launch would
  // otherwise start without it.
  const unsupported = await checkHostSupport(app, placementHost, needs);
  if (unsupported !== null) return { ok: false, reason: "host-unsupported", detail: unsupported };

  const parent = validateParent(app, params);
  if (!parent.ok) return parent.result;

  let cwd: string | undefined;
  if (handoff) {
    const prepared = await prepareHandoffWorktree(app, project, handoff, placement, rb);
    if (!prepared.ok) return prepared.result;
    cwd = prepared.cwd;
    if (handoff.promptDelivery === "initialPrompt") {
      params.initialPrompt = prepared.seed;
    } else {
      params.seedPrompt = prepared.seed;
    }
  } else {
    const prepared = await prepareWorktree(app, project, params, rb, placement);
    if (!prepared.ok) return prepared.result;
    cwd = prepared.cwd;
  }

  // Phase 5 (Track B) — cwd containment for a child spawn only. Skipped
  // when `worktree` was requested: that path's cwd comes from
  // checkoutBranchWorktree/resolveWorktreeCwd (a controlled backend call,
  // not a raw caller-supplied path), not the caller's own raw input — the
  // actual threat this guards against is an arbitrary `cwd` override
  // reaching a spawn through the caller's own inherited hook token, which
  // only the no-worktree branch can carry unchecked. (A worktree's own cwd
  // is, in fact, nested under the project root via `.mullion-worktrees/` —
  // it just never needs this check because it was never caller-supplied.)
  if (parent.parentId !== null && !params.worktree && !params.isolate) {
    // Issue #1724 — the containment is measured against the project root ON
    // THE PLACEMENT HOST, because that is the directory the child will be
    // spawned in. For a pinned project that is `projects.cwd` exactly as
    // before; for a placed one it is the host's mapped path.
    const effectiveCwd = path.resolve(cwd ?? placement.cwd);
    const projectRoot = path.resolve(placement.cwd);
    const withinProject =
      effectiveCwd === projectRoot || effectiveCwd.startsWith(projectRoot + path.sep);
    if (
      !withinProject &&
      !(await isSiblingWorktreeCwd({ cwd: placement.cwd, hostId: placement.hostId }, effectiveCwd))
    ) {
      return { ok: false, reason: "cwd-outside-project" };
    }
  }

  // Issue #3588 — a dock session (a dev server) waits for the project's setup
  // recipe before anything is spawned, on the host it runs on; a failure
  // fails the start here (the rollback removes a worktree cut above) and no
  // command runs. Agent sessions keep the fire-and-forget recipe below.
  const dockSetup = await prepareDockLaunch(app, project, params, {
    hostId: placementHost,
    cwd: cwd ?? placement.cwd,
    freshWorktree: rb.cutWorktree === true,
  });
  if (!dockSetup.ok) return { ok: false, reason: "setup-failed", detail: dockSetup.detail };

  // #4994 — before the insert: the reconciler ends a row whose program has not
  // started. No `await` between this and the insert.
  await waitForCliJob(app, placementHost, params.command);

  // #4628 — decided before the insert, which stores it on the row.
  const githubRole = decideSessionGithubRole(app, {
    githubRole: params.githubRole,
    taskId: params.taskId,
    taskRole: params.taskRole,
    parentSessionId: parent.parentId,
  });

  // #1339 — before the insert: the row records it for the session's lifetime.
  const palette = resolveStartPalette(app, params.palette, parent.parentId);

  const insert = insertRow(
    app,
    params,
    cwd,
    parent.parentId,
    sessionSettings.maxChildSessionsPerParent,
    // The host this session is spawned on — the same value the spawn below
    // is routed to (resolveBackend(app, placementHost).spawn(...)).
    // Issue #1722 / roadmap 8.8; issue #1724 makes it the placement
    // policy's choice.
    placementHost,
    // Issue #1724 — the decision's own words, so the row can explain itself
    // later without the server log.
    placement.reason,
    // Issue #1964 — the worktree this session owns, if any: one the caller cut
    // itself (promote), or the one prepareWorktree just created for it
    // (`worktree: {baseRef}` / `isolate`). A Task Master session never owns
    // its worktree — the task does, and reclaims it itself — and a dock
    // preview checks out an existing branch (no `rb.branch`), cleaned by its
    // own tracking.
    params.ownedWorktree ??
      (params.taskId === undefined && rb.branch !== undefined && rb.parentCwd !== undefined
        ? { branch: rb.branch, repoCwd: rb.parentCwd }
        : undefined),
    palette.stored,
    rb.handoffId,
    githubRole,
  );
  if (!insert.ok) return insert.result;
  const created = recordSetupHint(app, insert.row, dockSetup.hint);
  // The placement host, not the project's: rb.hostId is what a failed
  // create unwinds through (rollbackCreate terminates the scope and removes
  // the worktree), so it has to be the host the session was actually
  // created on — the same value the spawn uses (issue #1722).
  rb.hostId = placementHost;
  rb.sessionId = created.id;
  // Until the spawn returns, an attach must not read this row as exited.
  launchingSessionIds(app).add(created.id);
  // Before the spawn below: the program's startup color query is answered
  // within a second of it (terminal-query-reply.ts).
  if (palette.answer) setSessionPalette(String(created.id), palette.answer);

  // Issue #4359 — the program starts before the recipe does (below), and a
  // worker may ask to wait for it at once: the row says `running` before the
  // spawn, so that wait does not answer `none`.
  const setupCwd = !dockSetup.waited && (rb.cutWorktree || params.ownedWorktree) ? cwd : undefined;
  if (setupCwd !== undefined && project.setupRecipe?.trim()) {
    app.db
      .update(sessions)
      .set({ setupStatus: "running" })
      .where(eq(sessions.id, created.id))
      .run();
  }

  if (handoff && params.seedPrompt !== undefined) {
    try {
      await resolveBackend(app, placementHost).stashSeed(String(created.id), params.seedPrompt);
    } catch (err) {
      app.pty.discardPendingSeed(String(created.id));
      app.log.warn(
        { err, sessionId: created.id, hostId: placementHost },
        "handoff seed stash failed",
      );
      return { ok: false, reason: "spawn-failed", detail: "Failed to seed the handoff session" };
    }
  } else {
    await stashSeedBestEffort(app, placementHost, created.id, params.seedPrompt);
  }

  const spawnOpts = await resolveSpawnInputs(
    app,
    project,
    params,
    cwd,
    created.id,
    sessionSettings,
    placement,
  );
  // #2246 — resolved here, not in resolveSpawnInputs: it needs the network
  // (App token mint) and, for a remote host, tracking for refresh.
  spawnOpts.githubAuth = await resolveSpawnGithubAuth(
    app,
    project,
    githubRole,
    created.id,
    placementHost,
  );
  spawnOpts.palette = palette.answer;
  const spawned = await spawnOrRollback(
    app,
    project,
    created.id,
    spawnOpts,
    rb,
    placementHost,
    handoff?.promptDelivery === "initialPrompt",
  );
  if (!spawned.ok) return spawned.result;

  rb.spawned = true;
  if (rb.handoffId !== undefined) completeHandoff(app, rb.handoffId);

  trackPreview(app, project, params, cwd, created.id, placementHost);

  // Issue #2245 — a worktree was just cut for this session (prepareWorktree, or
  // the promote route, which hands over the tree it cut as `ownedWorktree`):
  // install its dependencies. Fire-and-forget, so the session is never held up
  // by it and a failure only flags the session. A Task Master retry/resume
  // reuses an existing tree and passes neither, so it does not re-run.
  // A dock session already waited for its recipe above (#3588).
  if (setupCwd !== undefined) {
    startSetupRecipe(app, project, { id: created.id, hostId: placementHost, cwd: setupCwd });
  }

  return {
    ok: true,
    row: created,
    project,
    initialPromptApplied: spawned.initialPromptApplied,
  };
}

// Phase 5 (Track B, issue #193 5.3b) — validated here, not just in the
// sessions.spawn_child socket op, so a direct full-scope POST /api/sessions
// call carrying parentSessionId is bound by the exact same rules (same
// project unless the parent's project is a coordinator — #2110 — one level of
// nesting only, a live-child cap). One level of
// nesting: rejecting a parent that is ITSELF a child means a child can
// never itself become a parent, so cascade-kill (killSession, below)
// never needs to recurse past one level.
function validateParent(
  app: FastifyInstance,
  params: CreateSessionParams,
): Step<{ parentId: number | null }> {
  if (params.parentSessionId === undefined) return { ok: true, parentId: null };
  const [parentRow] = app.db
    .select()
    .from(sessions)
    .where(eq(sessions.id, params.parentSessionId))
    .all();
  if (!parentRow) return fail("unknown-parent");
  if (parentRow.projectId !== params.projectId) {
    // Issue #2110 — a child normally lives in its parent's project. The one
    // exception is an operator's explicit opt-in: a parent whose project is a
    // "coordinator" (projects.allowCrossProjectSpawn) may have a child in
    // another project. Checked HERE, not just in the socket op, so a direct
    // full-scope POST /api/sessions is bound by the same rule.
    const [parentProject] =
      parentRow.projectId === null
        ? []
        : app.db.select().from(projects).where(eq(projects.id, parentRow.projectId)).all();
    const [targetProject] = app.db
      .select()
      .from(projects)
      .where(eq(projects.id, params.projectId))
      .all();
    // Issues #2123 / #2124 — the coordinator must reach the target (its optional
    // target list) and the target must accept it (its consent setting).
    if (!crossProjectAllowed(parentProject, targetProject)) return fail("parent-wrong-project");
  }
  if (parentRow.parentSessionId !== null || parentRow.detachedFromSessionId !== null) {
    return fail("parent-is-child");
  }
  return { ok: true, parentId: params.parentSessionId };
}

// Phase 5 (Track B) — the live-child cap is checked and the row inserted
// inside the SAME transaction (Hermes review, PR #426), not as two
// separate statements: any worktree creation above is async and already
// complete by this point, so this closes the check-then-act race a
// caller combining `parentSessionId` with `worktree` could otherwise hit.
//
// Known limitation, accepted (independent review, PR #426): the cap only
// bounds CONCURRENTLY-live children, not cumulative spawns over time — a
// rate limiter would be the real fix for sustained-low-rate abuse, and is a
// follow-up, not this function.
function insertRow(
  app: FastifyInstance,
  params: CreateSessionParams,
  cwd: string | undefined,
  parentId: number | null,
  maxChildren: number,
  // Issue #1722 / roadmap 8.8 — the host this session is being created
  // ON, recorded on the row so every session-scoped operation can find it
  // without deriving it from the project (a placement policy may put some
  // of a project's sessions on one machine and some on another).
  //
  // The caller (createSessionRecordInner — the ONLY production writer of a
  // session row: `grep -rn "insert(sessions)" src/` finds this one) passes
  // the SAME host the spawn is routed to, so the row and the live scope
  // cannot disagree. Issue #1724: this is the placement policy's choice, and
  // the row follows for free.
  hostId: string,
  // Issue #1724 — WHY the session is on that host, in words. Kept with the
  // row so the decision can be read back later (the UI shows it, #1726);
  // the server log is where it comes from.
  placementReason?: string,
  // Issue #1964 — the worktree this session owns (see sessions.worktree_branch).
  ownedWorktree?: { branch: string; repoCwd: string },
  startPalette?: string | null,
  // Issue #4152 — the handoff record that must name this row.
  handoffId?: string,
  githubRole?: SessionGithubRole,
): Step<{ row: SessionRow }> {
  const {
    projectId,
    command,
    name,
    nameLocked,
    kind,
    dockControlId,
    skipPermissions,
    env,
    promptsOn,
    model,
    smallModel,
    open,
    taskId,
    transcriptSourceSessionId,
  } = params;
  let inserted;
  let partRefusal: string | null = null;
  let slotRefusal: string | null = null;
  try {
    inserted = app.db.transaction((tx) => {
      if (parentId !== null) {
        const liveChildren = tx
          .select()
          .from(sessions)
          .where(
            and(
              or(
                eq(sessions.parentSessionId, parentId),
                eq(sessions.detachedFromSessionId, parentId),
              ),
              eq(sessions.status, "active"),
            ),
          )
          .all();
        if (liveChildren.length >= maxChildren) return null;
      }
      const rows = tx
        .insert(sessions)
        .values({
          projectId,
          // Issue #1722 — the host this session lives on (see the parameter
          // docs above). Written ONCE, here, inside the same transaction
          // that enforces the live-child cap.
          hostId,
          ...(startPalette ? { startPalette } : {}),
          // Issue #1724 — why the session is on that host.
          ...(placementReason !== undefined ? { placementReason } : {}),
          // Issue #1964 — what Mullion has to reclaim when the session ends.
          ...(ownedWorktree !== undefined
            ? { worktreeBranch: ownedWorktree.branch, worktreeRepoCwd: ownedWorktree.repoCwd }
            : {}),
          command,
          ...(githubRole !== undefined ? { githubRole } : {}),
          name: name ?? null,
          cwd: cwd ?? null,
          ...(kind !== undefined ? { kind } : {}),
          ...(dockControlId !== undefined ? { dockControlId } : {}),
          ...(nameLocked !== undefined ? { nameLocked } : {}),
          ...(skipPermissions !== undefined ? { skipPermissions } : {}),
          ...(promptsOn ? { promptsOn } : {}),
          ...(parentId !== null ? { parentSessionId: parentId } : {}),
          ...(parentId !== null && open !== undefined ? { openHint: open } : {}),
          ...(params.background ? { background: true } : {}),
          ...(env !== undefined ? { env: JSON.stringify(env) } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(smallModel !== undefined ? { smallModel } : {}),
          // #2804 — persist the spawning task so a sweep can find this session
          // later (the spawn-time-only `taskId` is otherwise gone after launch).
          ...(taskId !== undefined ? { taskId } : {}),
          // #3990 — read-only transcript grant for handoff/side sessions.
          ...(transcriptSourceSessionId !== undefined ? { transcriptSourceSessionId } : {}),
        })
        .returning()
        .all();
      // #4176 — a task session's usage row, saying what it was spawned for. A
      // feature build's part child counts for its part's task (#4817).
      const usageTaskId = taskId ?? partTaskId(tx, params.partId);
      if (usageTaskId !== undefined) {
        const role = params.taskRole ?? "worker";
        tx.insert(sessionUsage)
          .values({
            sessionId: rows[0]!.id,
            taskId: usageTaskId,
            role,
            roundReason:
              taskId === undefined
                ? "part"
                : (params.roundReason ?? (role === "reviewer" ? "review" : "claim")),
            partId: params.partId,
            agent: commandAgentBin(command) ?? "unknown",
            model: model ?? null,
          })
          .run();
      }
      // Same transaction: a restart must never see the row without its record.
      if (handoffId !== undefined) {
        tx.update(sessionHandoffs)
          .set({ sessionId: rows[0]!.id })
          .where(eq(sessionHandoffs.id, handoffId))
          .run();
      }
      if (params.partId !== undefined && ownedWorktree) {
        slotRefusal = partSlotRefusal(app, tx, params.partId, hostId);
        if (slotRefusal !== null) throw new Error(slotRefusal);
        const child = { sessionId: rows[0]!.id, branch: ownedWorktree.branch };
        partRefusal = linkPart(tx, params.partId, child);
        // Rolls the insert back.
        if (partRefusal !== null) throw new Error(partRefusal);
      }
      return rows;
    });
  } catch (err) {
    if (slotRefusal !== null) {
      return { ok: false, result: refuseForSlot(app, params, slotRefusal) };
    }
    if (partRefusal !== null) {
      return { ok: false, result: { ok: false, reason: "invalid-options", detail: partRefusal } };
    }
    // Issue #1223 — the only unique index any `sessions` insert can hit is
    // `sessions_stack_identity_unique` (schema.ts), scoped to exactly
    // `kind = 'dock' AND status = 'active' AND name LIKE 'docker-stack:%'`.
    // Confirmed empirically: the driver throws `SqliteError` with
    // `.code === "SQLITE_CONSTRAINT_UNIQUE"`, and drizzle's synchronous
    // `db.transaction()` re-throws it unchanged. Any other `SqliteError`
    // (e.g. an unrelated FK violation) is NOT this case and must keep
    // propagating unchanged — re-throw rather than swallow it.
    if (err instanceof BetterSqlite3.SqliteError && err.code === "SQLITE_CONSTRAINT_UNIQUE") {
      return fail("unique-conflict");
    }
    throw err;
  }
  if (!inserted) return fail("child-cap-exceeded");
  if (params.partId !== undefined) announcePartsOf(app, params.partId);
  return { ok: true, row: inserted[0] };
}

// Issue #678 — stashed BEFORE spawn() is called, not after: the agent's own
// process (and therefore its SessionStart hook) can't start until spawn()
// actually runs, so this ordering guarantees the seed is already present by
// the time a hook-based agent's SessionStart fires. Non-fatal on a
// remote-host throw (log and continue to spawn): a seed that fails to stash
// is a degraded promote, not a failed one.
async function stashSeedBestEffort(
  app: FastifyInstance,
  // Issue #1722 / roadmap 8.8 — the SESSION's host (the placement host),
  // not the project's: the seed is stashed into the session that was just
  // created.
  hostId: string,
  sessionId: number,
  seedPrompt: string | undefined,
): Promise<void> {
  if (!seedPrompt || seedPrompt.length === 0) return;
  try {
    // Issue #1722 / roadmap 8.8 — the SESSION's host: the seed is stashed
    // into the session that was just created, so it goes to the host that
    // session runs on.
    await resolveBackend(app, hostId).stashSeed(String(sessionId), seedPrompt);
  } catch (err) {
    app.log.warn(
      { hostId, sessionId, err },
      isOutcomeUnknown(err)
        ? "stashSeed: the connection dropped after the request was sent, so the seed may have landed — proceeding to spawn"
        : "stashSeed: host unreachable or rejected the request — proceeding to spawn without it",
    );
  }
}

// Resolves everything spawn() needs that is decided on the PRIMARY (where
// the DB lives) rather than by whichever host actually spawns — an
// agent-role host has no settings DB of its own (plugins/hooks.ts), so each
// value must already be definite by the time it reaches spawn(), never
// re-derived downstream.
/** The refusal text when `hostId` does not negotiate what the launch needs; null when it does. */
async function checkHostSupport(
  app: FastifyInstance,
  hostId: string,
  needs: LaunchNeeds,
): Promise<string | null> {
  for (const op of needs.requiredOperations ?? []) {
    const gate = await gateOperation(app, hostId, op);
    if (!gate.ok) return gate.message;
  }
  const gate = await gateLaunchOptions(app, hostId, needs.requiredLaunchOptions ?? []);
  return gate.ok ? null : gate.message;
}

/**
 * The launch fields knowable before placement: what the caller set, plus the
 * ones `resolveSpawnInputs` derives from settings alone (git identity, the
 * injection flags, the conventions text). The DB-held briefing/skill and the
 * GitHub credential need I/O and are checked on the full spawn body instead.
 */
function earlyLaunchFields(
  project: ProjectRow,
  params: CreateSessionParams,
  sessionSettings: ReturnType<typeof getStoredSettings>["sessions"],
): LaunchFields {
  const conventions =
    (project.injectWorkflowConventions ?? true) &&
    !(project.suppressConventionsInjectionAfterScaffold ?? false) &&
    sessionSettings.workflowConventionsText.length > 0
      ? sessionSettings.workflowConventionsText
      : undefined;
  return {
    skipPermissions: params.skipPermissions,
    promptsOn: params.promptsOn,
    initialPrompt: params.initialPrompt,
    seedPrompt: params.seedPrompt,
    resumeAgentSessionId: params.resumeAgentSessionId,
    env: params.env,
    briefingOverride: params.briefingOverride,
    projectSkill: params.projectSkill,
    projectReviewerAgent: params.projectReviewerAgent,
    model: params.model,
    smallModel: params.smallModel,
    taskId: params.taskId,
    gitIdentity: resolveGitIdentity(project.gitIdentity, sessionSettings.gitIdentity),
    injectAgentGuide: project.injectAgentGuide ?? sessionSettings.injectAgentGuide,
    injectProjectBriefing: project.injectProjectBriefing ?? sessionSettings.injectProjectBriefing,
    injectMullionBundle: sessionSettings.injectMullionBundle,
    workflowConventionsText: conventions,
  };
}

async function resolveSpawnInputs(
  app: FastifyInstance,
  project: ProjectRow,
  params: CreateSessionParams,
  cwd: string | undefined,
  sessionId: number,
  globalSessionSettings: ReturnType<typeof getStoredSettings>["sessions"],
  // Issue #1724 — the host the session runs on and the project root THERE.
  // The spawn's cwd and the scaffold scan both follow it.
  placement: SessionPlacement,
): Promise<SpawnOpts> {
  // Per-project Mullion pinned note (#942 redesign): `params.briefingOverride`
  // (an explicit caller-supplied value, currently unused by any caller) wins;
  // otherwise this project's own DB row is used as-is. `null`/absent falls
  // through to `undefined`, which writeSessionBriefing treats as "no note for
  // this session" (unlinking any stale per-session copy from a previous spawn).
  const resolvedBriefingOverride =
    params.briefingOverride ?? readProjectBriefing(app.db, project.id) ?? undefined;

  // PR-5 — an explicit caller-supplied value (currently unused by any
  // public route) wins, otherwise this project's own DB row wins.
  const rawProjectSkill = params.projectSkill ?? readProjectSkill(app.db, project.id) ?? undefined;
  const rawProjectReviewerAgent =
    params.projectReviewerAgent ?? readProjectReviewerAgent(app.db, project.id) ?? undefined;

  // Issue #1082(a), rescoped by issue #1098 — once a project has been
  // scaffolded, a committed `.claude/skills/<slug>/SKILL.md`/
  // `.claude/agents/<slug>-reviewer.md` already reaches Claude Code/opencode
  // via each CLI's own native discovery — re-injecting the DB-authored copy
  // on top would double-deliver the same content, so a committed file always
  // wins over the ephemeral DB copy. Checked HERE, on the primary, but the
  // scan itself (issue #1124) is routed to whichever host owns
  // `project.hostId` via `discoverCommittedScaffoldOnHost`: a remote-hosted
  // project's committed scaffold lives on ITS filesystem. It scans for ANY
  // scaffold-shaped slug (#1098), not the one stamped `project.slug`.
  //
  // The scan only decides whether to SUPPRESS the DB copy, so it is skipped
  // outright (issue #1525) when neither a skill nor a reviewer agent is
  // configured — there is nothing to suppress, and the scan is a directory
  // walk (an HTTP round trip for a remote host).
  //
  // `cwd ?? project.cwd`, NOT `project.cwd` alone: `cwd` may have been
  // reassigned to a `.mullion-worktrees/<name>` checkout — a SEPARATE git
  // working tree, possibly cut from a ref that predates the scaffold commit.
  // Claude Code's project-scope discovery is cwd-scoped (see
  // claude-code-skills.ts), so the check must describe the SAME directory
  // the CLI will actually search.
  let scaffoldSkillCommitted = false;
  let scaffoldReviewerCommitted = false;
  if (rawProjectSkill !== undefined || rawProjectReviewerAgent !== undefined) {
    // Issue #1724 — the scan follows the SESSION: it looks in the directory
    // the CLI will actually search (the session's cwd, which for a placed
    // session is a worktree on the placement host), on the host that holds
    // it. The question it answers ("is the scaffold committed here?") is the
    // same wherever the checkout lives — a worktree carries the same commits.
    const scaffoldCwd = cwd ?? placement.cwd;
    const scan = await discoverCommittedScaffoldOnHost(app, placement.hostId, scaffoldCwd);
    scaffoldSkillCommitted = scan.skillCommitted;
    scaffoldReviewerCommitted = scan.reviewerCommitted;
    if (scan.warnings.length > 0) {
      app.log.warn({ warnings: scan.warnings, scaffoldCwd }, "scaffold scan warnings");
    }
  }
  const resolvedProjectSkill = scaffoldSkillCommitted ? undefined : rawProjectSkill;
  const resolvedProjectReviewerAgent = scaffoldReviewerCommitted
    ? undefined
    : rawProjectReviewerAgent;

  // Issue #884 — `project.injectAgentGuide`/`injectProjectBriefing` (this
  // project's own nullable override columns, schema.ts) win when non-null;
  // otherwise fall through to the global setting.
  const resolvedInjectAgentGuide =
    project.injectAgentGuide ?? globalSessionSettings.injectAgentGuide;
  const resolvedInjectProjectBriefing =
    project.injectProjectBriefing ?? globalSessionSettings.injectProjectBriefing;

  // Issue #1089 — just the global setting, straight through (schema.ts's own
  // comment on `projects.injectAgentGuide` explains why injectMullionBundle
  // deliberately has no per-project override).
  const resolvedInjectMullionBundle = globalSessionSettings.injectMullionBundle;

  // Ask the human before a destructive Mullion MCP tool runs (MCP
  // elicitation; HookAdapterContext.mcpConfirm) — resolved here, once, to a
  // single gated value. Off for a Task Master session (`taskId` set: nobody
  // is at its terminal) and for an agent-spawned child (driven by its parent,
  // whose wait_for_session would stall behind a dialog in the child's pane).
  // `!== undefined`, not truthiness: a falsy id is still an id.
  const resolvedMcpConfirm =
    globalSessionSettings.confirmDestructiveMcpTools &&
    params.taskId === undefined &&
    params.parentSessionId === undefined;

  const taskMasterSettings = getStoredSettings(app.db).taskMaster;

  // The user's extra MCP servers (AppSettings.mcpServers): enabled entries
  // only, `${VAR}` left for the launching host to resolve. Read from the
  // stored settings here, on the primary, because an agent host has no
  // settings database. Undefined (not `{}`) when there are none, so the spawn
  // body of an install that does not use this is unchanged.
  const enabledMcpServers = Object.fromEntries(
    Object.entries(getStoredSettings(app.db).mcpServers).filter(([, entry]) => entry.enabled),
  );

  // Issue #937 — the install-wide workflow-conventions text, resolved to a
  // SINGLE already-gated value: inject only when this project hasn't
  // explicitly opted out AND there's a non-empty global text. `undefined`
  // also fails CLOSED on a version-skewed remote build that strips the field.
  // Issue #1208 — a SECOND, independent opt-out layered on top:
  // `suppressConventionsInjectionAfterScaffold` means "the committed AGENTS.md
  // already carries this install's current text" and touches nothing but this
  // gate. `?? false` so existing rows keep today's behavior unchanged.
  const resolvedInjectWorkflowConventions =
    (project.injectWorkflowConventions ?? true) &&
    !(project.suppressConventionsInjectionAfterScaffold ?? false);
  const resolvedWorkflowConventionsText =
    resolvedInjectWorkflowConventions && globalSessionSettings.workflowConventionsText.length > 0
      ? globalSessionSettings.workflowConventionsText
      : undefined;

  return {
    id: String(sessionId),
    // Issue #1724 — the project root on the PLACEMENT host, not the
    // project's own host's root: a session cannot run in a directory that
    // does not exist on the machine it runs on.
    cwd: cwd ?? placement.cwd,
    command: params.command,
    cols: DEFAULT_COLS,
    rows: DEFAULT_ROWS,
    skipPermissions: params.skipPermissions,
    promptsOn: params.promptsOn,
    initialPrompt: params.initialPrompt,
    seedPrompt: params.seedPrompt,
    resumeAgentSessionId: params.resumeAgentSessionId,
    projectId: params.projectId,
    briefingOverride: resolvedBriefingOverride,
    projectSkill: resolvedProjectSkill,
    projectReviewerAgent: resolvedProjectReviewerAgent,
    model: params.model,
    smallModel: params.smallModel,
    injectAgentGuide: resolvedInjectAgentGuide,
    injectProjectBriefing: resolvedInjectProjectBriefing,
    injectMullionBundle: resolvedInjectMullionBundle,
    mcpConfirm: resolvedMcpConfirm,
    claudeNoChrome: globalSessionSettings.claudeNoChrome,
    leanLaunch: taskMasterSettings.leanLaunch,
    signCommits: taskMasterSettings.signCommits,
    mcpServers: Object.keys(enabledMcpServers).length > 0 ? enabledMcpServers : undefined,
    workflowConventionsText: resolvedWorkflowConventionsText,
    // Not persisted with the row: the setting is read for each new session.
    env: getStoredSettings(app.db).terminal.voice.hostMicrophone
      ? { ...params.env, [HOST_MICROPHONE_ENV_KEY]: "1" }
      : params.env,
    taskId: params.taskId,
    background: params.background,
    // Project override beats the install-wide one; undefined injects nothing.
    gitIdentity: resolveGitIdentity(project.gitIdentity, globalSessionSettings.gitIdentity),
  };
}

// #2246 — the GitHub credential for the session's own git/gh. Never throws: a
// failure to resolve is a session with no token (the helper then says what to
// do), not a failed spawn. A restricted role still gets the task credential
// chain then, or git/gh would fall back to the host's own login (#4628).
async function resolveSpawnGithubAuth(
  app: FastifyInstance,
  project: ProjectRow,
  role: SessionGithubRole,
  sessionId: number,
  placementHost: string,
): Promise<SessionGithubAuth | undefined> {
  try {
    // A repo is only needed for an App token; the user's token is not scoped.
    const repo = role === "manual" ? null : await resolveRepoRef(app, project);
    const input = { role, repo };
    const auth = await resolveSessionGithubAuth(app, input);
    trackSessionGithubAuth(String(sessionId), placementHost, input, auth);
    return auth;
  } catch (err) {
    app.log.warn({ err, sessionId }, "could not resolve a GitHub credential for the session");
    return role === "manual" ? undefined : { mode: "task" };
  }
}

// The browser target to send an agent host with a spawn (issue #2639), or
// undefined when there is none to send: a local session (the primary resolves
// it from its own database), the browser disabled, or an agent that predates
// the launch option / per-target browsers (it keeps its own behaviour, which
// is refused rather than guessed). Never throws: a session without a browser
// target still launches; only its browser is unavailable.
export async function resolveAgentBrowserTarget(
  app: FastifyInstance,
  project: ProjectRow,
  sessionId: number,
  placementHost: string,
): Promise<BrowserTarget | undefined> {
  if (placementHost === LOCAL_HOST_ID || !app.browserEnabled) return undefined;
  if (!hostLaunchOptions(app, placementHost).includes("browserTarget")) return undefined;
  try {
    const resolved = await resolveSessionBrowserTarget(app, project.id, sessionId);
    if (!resolved.ok || resolved.target.hostId !== placementHost) return undefined;
    // Issue #2688 — the endpoint is decided when the browser is first used,
    // from the preview the session serves by then (none exists at spawn), and
    // is sent to the agent with that request. The spawn carries the legacy
    // target only, so a session never has two keys for one browser.
    const { endpoint: _endpoint, ...legacy } = resolved.target;
    return legacy;
  } catch (err) {
    app.log.warn({ err, sessionId }, "could not resolve the session's browser target");
    return undefined;
  }
}

// Spawns the session; on failure unwinds everything this create made (see
// the catch). On success also logs the version-skew diagnostics.
async function spawnOrRollback(
  app: FastifyInstance,
  project: ProjectRow,
  sessionId: number,
  spawnOpts: SpawnOpts,
  rb: CreateRollback,
  // Issue #1722 / roadmap 8.8 — the host the session is spawned on (the
  // placement host), not the project's: 8.10 replaces this one value.
  placementHost: string,
  requireInitialPrompt: boolean,
): Promise<Step<{ initialPromptApplied: boolean | undefined }>> {
  const {
    injectAgentGuide,
    injectProjectBriefing,
    injectMullionBundle,
    mcpConfirm,
    claudeNoChrome,
    mcpServers,
    leanLaunch,
    taskId,
  } = spawnOpts;
  let spawnResult;
  let unsupported: string | null = null;
  // Issue #4152 — from the send until an answer, the spawn may be in flight.
  const settle = (ms: number) => {
    if (rb.handoffId !== undefined) setHandoffSettle(app, rb.handoffId, ms);
  };
  const abandon = () => abandonKilledLaunch(app, rb, placementHost, sessionId, project.id);
  try {
    // Issue #2569 — fields only known now (the DB-held briefing/skill, the
    // minted GitHub credential): the same gate over the full spawn body. The
    // worktree and row already exist, so a refusal unwinds through the same
    // catch as a spawn failure.
    unsupported = await checkHostSupport(app, placementHost, {
      requiredLaunchOptions: requiredLaunchOptions(spawnOpts),
    });
    if (unsupported !== null) throw new Error(unsupported);
    // Issue #2639 — an agent host has no database to resolve the session's
    // browser target with, so the primary resolves it here, once, and sends
    // it. The agent's hook-socket browser serves exactly this target (the
    // pool entry the panel resolves), and the binding recorded below is what
    // closes it when the session ends.
    const browserTarget = await resolveAgentBrowserTarget(app, project, sessionId, placementHost);
    // #4436 — no `await` between this check and the spawn.
    if (isLaunchKilled(app, sessionId)) return await abandon();
    settle(SPAWN_SETTLE_MS);
    spawnResult = await resolveBackend(app, placementHost).spawn(
      browserTarget ? { ...spawnOpts, browserTarget } : spawnOpts,
    );
    // A kill that ran meanwhile may have reached the host before the spawn did.
    if (isLaunchKilled(app, sessionId)) {
      settle(0);
      return await abandon();
    }
    if (requireInitialPrompt && spawnResult.initialPromptApplied !== true) {
      throw new Error("The agent did not apply the handoff's initial prompt");
    }
    if (browserTarget) {
      recordSessionBrowserBinding(app, sessionId, browserTarget, { endpointUnfixed: true });
    }
    // Version-skew safety net — "echoed back, not assumed" (SpawnResult's
    // own doc comment), logged rather than threaded up into
    // CreateSessionResult: nothing downstream currently needs to REACT to
    // this. A remote build too old to echo these fields replies `undefined`,
    // and `pty-manager.ts` then falls back to `?? true` — so an absent echo
    // for a *requested `false`* is the one silent-fail-open case worth its
    // own warning (an absent echo for a requested `true` degrades to the same
    // `?? true`, i.e. no divergence).
    for (const [field, requested, applied] of [
      ["injectAgentGuide", injectAgentGuide, spawnResult.injectAgentGuide],
      ["injectProjectBriefing", injectProjectBriefing, spawnResult.injectProjectBriefing],
      // Issue #1089 — same safety net for sessions.injectMullionBundle.
      ["injectMullionBundle", injectMullionBundle, spawnResult.injectMullionBundle],
    ] as const) {
      if (applied !== undefined && applied !== requested) {
        app.log.warn(
          { sessionId, hostId: placementHost, requested, applied },
          `${field}: remote agent applied a different value than requested — possible version skew`,
        );
      } else if (applied === undefined && requested === false) {
        app.log.warn(
          { sessionId, hostId: placementHost, requested },
          `${field}: remote agent did not echo this field, and likely predates it — an old build's own \`?? true\` fallback means it probably injected this even though it was requested off`,
        );
      }
    }
    // The MCP confirm flag fails the other way: an agent that strips it
    // launches a session that never asks (its fallback is `false`), so the
    // case worth a warning is a requested `true` that did not land.
    if (mcpConfirm === true && spawnResult.mcpConfirm !== true) {
      app.log.warn(
        { sessionId, hostId: placementHost, applied: spawnResult.mcpConfirm },
        "mcpConfirm: remote agent did not apply it, and likely predates it — this session's destructive MCP tools will not ask for confirmation",
      );
    }
    // Same direction as the confirm flag: an agent that strips it falls back to
    // `false`, leaving Claude in Chrome on.
    if (claudeNoChrome === true && spawnResult.claudeNoChrome !== true) {
      app.log.warn(
        { sessionId, hostId: placementHost, applied: spawnResult.claudeNoChrome },
        "claudeNoChrome: remote agent did not apply it, and likely predates it — this session launches with Claude in Chrome available",
      );
    }
    // Not a required launch option: an agent that strips `mcpServers` still
    // launches the session, just without the extra servers. There is no echo
    // to compare, so the host's advertised launch options say it.
    if (mcpServers !== undefined && !hostLaunchOptions(app, placementHost).includes("mcpServers")) {
      app.log.warn(
        { sessionId, hostId: placementHost },
        "mcpServers: remote agent predates this option — this session launches without the configured extra MCP servers",
      );
    }
    // Same, for `leanLaunch`, which only changes a task session's launch.
    if (
      taskId !== undefined &&
      leanLaunch === true &&
      !hostLaunchOptions(app, placementHost).includes("leanLaunch")
    ) {
      app.log.warn(
        { sessionId, hostId: placementHost },
        "leanLaunch: remote agent predates this option — this task session launches with every MCP server",
      );
    }
    // Hermes review, PR #966 — same version-skew safety net for the
    // `taskId` Task Master marker. `taskId` is set ONLY for Task Master
    // spawns, so the two failure modes worth a warning are:
    //   1. `taskIdApplied` is `undefined` — the agent pre-dates this field
    //      and the opencode/codex skill denials are silently not in effect.
    //   2. `taskIdApplied` is `false` even though `taskId` was sent — the
    //      resulting Session ended up with `taskId: undefined` (a skewed
    //      agent that knows the wire field but doesn't read it, OR a
    //      reattach of a session whose original spawn predates this change).
    if (taskId !== undefined && spawnResult.taskIdApplied === undefined) {
      app.log.warn(
        { sessionId, hostId: placementHost, requested: taskId },
        "taskId: remote agent did not echo taskIdApplied, and likely predates the Task Master skill-denial fix — opencode/codex brainstorming / writing-plans / finishing-a-development-branch are NOT being denied on this agent",
      );
    } else if (taskId !== undefined && spawnResult.taskIdApplied === false) {
      app.log.warn(
        { sessionId, hostId: placementHost, requested: taskId },
        "taskId: remote agent received the taskId but the resulting Session has taskId: undefined — possible version skew or a reattach of a session whose original spawn predates this field",
      );
    }
  } catch (err) {
    // An unknown outcome included: a killed launch still gets its stop.
    if (isLaunchKilled(app, sessionId)) {
      settle(isOutcomeUnknown(err) ? SPAWN_SETTLE_MS : 0);
      return await abandon();
    }
    // Spawn rollback (issue #26 for the remote case; B6 for the local one):
    // leaving the row behind would be DB litter for a session that was
    // never actually spawned anywhere. B6 made LocalBackend.spawn() await
    // Session.spawnOutcome() and propagate a genuine first-attempt failure
    // (missing systemd-run/dtach, a vanished cwd, a scope-name collision),
    // so this path is reachable for BOTH local and remote spawns.
    // M5 — worktree (and its branch) removal, backend terminate and the row
    // delete all live in rollbackCreate (see createSessionRecord), whose
    // steps are each their own try/catch: RemoteBackend's `client` getter
    // can throw SYNCHRONOUSLY (e.g. a hosts row deleted mid-request), and a
    // `.catch()` chained off the bare call would never attach.
    //
    // Fresh-review finding (Hermes, this PR): a LOCAL spawn failure means
    // PtyManager.getOrCreate() already inserted a Session into its own
    // `sessions` map (and its token into the hook-token registry, issue
    // #3166) before spawn() was awaited — that Session
    // never attached anything, so app.pty.kill() here is a safe,
    // side-effect-free map eviction, not a real "detach a live client" call.
    // Without this, a failed local spawn permanently leaks that Session plus
    // its hookToken -> id entry until the process restarts. A no-op for the
    // remote case.
    app.pty.kill(String(sessionId));
    if (unsupported === null && isOutcomeUnknown(err)) {
      // #2621 — the channel closed after the spawn request was written: the
      // agent may well have started the session. Rolling back would delete
      // the row, worktree and branch the caller is told to re-check (and
      // strand a live agent in a removed cwd), so everything stays put;
      // `rb.done` turns createSessionRecord's own rollback into a no-op and
      // `sessionId` lets the caller find the row. The GitHub-auth tracking
      // stays too: the session may be live on the host, and
      // refreshSessionGithubAuth is what re-sends its renewed credential.
      rb.done = true;
      // No recipe starts for a kept row (a handoff's recovery starts its own),
      // so it must not read `running` for ever.
      if (rb.handoffId === undefined) {
        app.db.update(sessions).set({ setupStatus: null }).where(eq(sessions.id, sessionId)).run();
      }
      // Counted from the failure: the agent may still be starting it.
      settle(SPAWN_SETTLE_MS);
      app.log.warn(
        { err, hostId: placementHost, sessionId },
        "session spawn outcome unknown, keeping the row and worktree",
      );
      return {
        ok: false,
        result: {
          ok: false,
          reason: "outcome-unknown",
          detail: slowHostDetail(err) ?? (err instanceof Error ? err.message : undefined),
          sessionId: Number(sessionId),
        },
      };
    }
    untrackSessionGithubAuth(String(sessionId));
    settle(0); // answered, or never sent
    // B9 — the row itself is deleted right below, so this id is genuinely
    // done: discard any stashed seed too rather than leaking it forever
    // (see PtyManager.discardPendingSeed's own doc comment for why kill()
    // itself deliberately does NOT do this).
    app.pty.discardPendingSeed(String(sessionId));
    await rollbackCreate(app, rb);
    app.log.error({ err, hostId: placementHost }, "session spawn failed, rolled back row");
    if (unsupported !== null) {
      return {
        ok: false,
        result: { ok: false, reason: "host-unsupported", detail: unsupported },
      };
    }
    return {
      ok: false,
      result: {
        ok: false,
        reason: "spawn-failed",
        detail: spawnFailureDetail(getHostRow(app, placementHost)?.name ?? placementHost, err),
        ...(isHostTransientError(err) ? { hostTransient: true } : {}),
      },
    };
  }
  return { ok: true, initialPromptApplied: spawnResult.initialPromptApplied };
}

// Track preview worktrees for sync and cleanup.
function trackPreview(
  app: FastifyInstance,
  project: ProjectRow,
  params: CreateSessionParams,
  cwd: string | undefined,
  sessionId: number,
  // Issue #1722 / roadmap 8.8 — the host the session (and therefore its
  // preview worktree) lives on: the placement host, not the project's.
  placementHost: string,
): void {
  const { worktree, worktreeRefresh, projectId } = params;
  const effectiveCwd = cwd ?? project.cwd;
  if (!(worktree?.branch && isDockPreviewWorktree(effectiveCwd))) return;
  const previewBranch = worktree.branch;
  const previewParentCwd = params.cwd ?? project.cwd;
  trackPreviewWorktree(sessionId, {
    worktreePath: effectiveCwd,
    branch: previewBranch,
    worktreeRefresh: worktreeRefresh ?? false,
    parentCwd: previewParentCwd,
    projectId,
    // Issue #1722 — the SESSION's host (the placement host), so the
    // preview worktree's sync/cleanup closures talk to the machine that
    // actually holds it.
    hostId: placementHost,
    // Issue #345 — host-routed closures, attached only for a remote host
    // (undefined for local, which keeps git-worktree.ts's own local fallback
    // and every existing local-path test unmodified). Never reject —
    // logPreviewWorktreeHostError always resolves `false`, so an
    // unreachable/erroring remote agent reads as `false` (queues
    // cleanupPreviewWorktree's pendingRemoval retry, or skips one sync tick),
    // not as a thrown error escaping into killSession/the reconciler/the
    // sync tick's own catch.
    //
    // A real try/catch inside each async arrow, NOT `.catch()` chained off
    // the bare call (independent review): RemoteBackend.removeWorktree/
    // syncWorktree aren't `async`, and their `client` getter can throw
    // SYNCHRONOUSLY before ever returning a promise for `.catch()` to attach
    // to — marking these `async` makes every throw reach the same catch.
    // removeWarned/syncWarned (Hermes review) — per-closure state tracking
    // whether the LAST attempt already logged a failure, so a host that stays
    // down warns once per outage rather than once per 5s tick forever.
    // Every host removes via the checkout helper, releasing the browsers (#2700).
    remove: previewRemover(
      app,
      { projectId, hostId: placementHost, worktreePath: effectiveCwd, parentCwd: previewParentCwd },
      logPreviewWorktreeHostError,
    ),
    ...(placementHost !== LOCAL_HOST_ID
      ? (() => {
          let syncWarned = false;
          return {
            sync: async () => {
              try {
                const result = await resolveBackend(app, placementHost).syncWorktree(
                  effectiveCwd,
                  previewBranch,
                );
                syncWarned = false;
                return result;
              } catch (err) {
                const wasAlreadyWarned = syncWarned;
                syncWarned = true;
                return logPreviewWorktreeHostError(
                  app,
                  "sync",
                  placementHost,
                  effectiveCwd,
                  err,
                  wasAlreadyWarned,
                );
              }
            },
          };
        })()
      : {}),
  });
}
