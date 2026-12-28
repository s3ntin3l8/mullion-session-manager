import type { TerminalPalette } from "./terminal-query-reply.js";
import type { McpServerEntry } from "../shared/types.js";
import { compareWorktreePaths } from "./worktree-paths.js";
import type { GitIdentity } from "./git-env.js";
import type { BrowserTarget } from "./browser-manager.js";
import type { SessionGithubAuth } from "./session-github-token.js";
import type { WorktreePathCandidate, WorktreePathRelation } from "./worktree-paths.js";
import { renderScrollback } from "./scrollback-render.js";
import {
  readSessionTranscript,
  type TranscriptQuery,
  type TranscriptResult,
} from "./session-transcript.js";
import { readSubagentTranscript } from "./subagent-transcripts.js";
import { readSessionUsage, type UsageResult, type UsageState } from "./session-usage.js";
import type { FastifyInstance } from "fastify";
import { existsSync, readFileSync, unlinkSync } from "node:fs";
import type { SessionInfo } from "./pty-manager.js";
import type { SessionLiveness } from "./session-process.js";
import type { CgroupProcess } from "./cgroup-inventory.js";
import { LOCAL_HOST_ID, UnknownHostError } from "./host-registry.js";
import { getRemoteHostClient, HostRequestError, type SpawnResult } from "./remote-host-client.js";
import type { ReattachSessionOptions } from "./remote-host-client-types.js";
import {
  HostOutcomeUnknownError,
  isHostBusyError,
  isOutcomeUnknown,
  slowHostDetail,
  unknownOutcomeText,
} from "./remote-host-errors.js";
import { invalidateRemoteWorktreeCache } from "./remote-worktree-cache.js";
import { readRestoreInfo, type RestoreInfo } from "./session-state-persistence.js";
import { isUsableCwd } from "./scope/spawn.js";
import { saveSessionFileUpload, saveSessionUpload, uploadRetentionMs } from "./session-upload.js";
import {
  taskReviewFindingsPath,
  taskCommitTitlePath,
  taskRereviewRequestPath,
} from "./task-prompt.js";
import { readCiUnfixableFile } from "./task-ci-unfixable-file.js";
import {
  checkoutBranchWorktree,
  clearOrphanedTaskWorktree,
  createWorktree,
  listTaskWorktreeDirs,
  pruneWorktrees,
  pruneWorktreeMetadata,
  removeListedWorktree,
  removeWorktree,
  removeWorktreeIfClean,
  resumeTaskWorktree,
  syncWorktree,
  type CheckoutWorktreeResult,
  type ClearOrphanedTaskWorktreeResult,
  type CreateWorktreeResult,
  type PruneWorktreesResult,
  type RemoveIfCleanResult,
  type RemoveListedWorktreeResult,
  type WorktreeResult,
} from "./git-worktree.js";
import type { WorktreeIncludeOpts } from "./worktree-include.js";
import { listLeftoverWorktrees, removeLeftoverWorktree } from "./leftover-worktrees.js";
import type { LeftoverFolder, LeftoverRemoveResult } from "../shared/leftover-worktrees.js";
import { deleteBranch, type DeleteBranchResult } from "./git-branch-delete.js";
import { listWorktrees } from "./git-refs.js";
import type { GitWorktreeInfo } from "./git-refs.js";
import {
  exportWorktreeState,
  importWorktreeState,
  type ExportWorktreeStateResult,
  type ImportWorktreeStateOptions,
  type ImportWorktreeStateResult,
} from "./git-worktree-transfer.js";
import {
  checkoutBranch,
  createBranch,
  pullBranch,
  rebaseBranch,
  type GitBranchOpResult,
} from "./git-branch-ops.js";
import type { PromoteDecision } from "../shared/promote-decision.js";
import { adapterHasInitialPromptArgs } from "./hook-adapters/index.js";
import { compileOutputMatcher, waitForOutput } from "./output-wait.js";
import { warnHostThrottled } from "./host-warn-throttle.js";
import { gateLaunchOptions, gateOperation, unsupportedOperation } from "./host-agents.js";
import {
  deliverPrompt,
  REMOTE_WAIT_CHUNK_MS,
  resolveWaitStartOffset,
  type PromptOutcome,
  type WaitOutputOutcome,
  type WaitOutputRequest,
} from "./session-prompt.js";
import type { PromptInput } from "./session-prompt.js";
import { yieldWhileKilling } from "./task-slow-work.js";
import { deliverInterrupt, type InterruptOutcome } from "./session-interrupt.js";

/**
 * A mutating remote call whose connection was lost after the request was sent:
 * the host may have acted on it. Raised (never returned) by every mutating
 * `RemoteBackend` call, so a truthiness check on a boolean result can never read
 * it as success, and typed so a route can answer "MAY HAVE BEEN DELIVERED"
 * instead of "failed to reach host" (which invites a blind retry).
 */
export class MutationOutcomeUnknownError extends HostOutcomeUnknownError {
  constructor(
    hostId: string,
    readonly op: string,
    cause: unknown,
  ) {
    super(hostId, cause);
    this.name = "MutationOutcomeUnknownError";
    this.message = unknownOutcomeText(`the ${op} request`, slowHostDetail(cause));
  }
}

/** The explicit "may have been delivered" message for an unknown-outcome error,
 * or null when `err` is any other failure. */
export function unknownOutcomeMessage(err: unknown): string | null {
  if (err instanceof MutationOutcomeUnknownError) return err.message;
  if (isOutcomeUnknown(err)) {
    return unknownOutcomeText("the request", slowHostDetail(err));
  }
  return null;
}

export type HostErrorClassification = "rejected" | "busy" | "unreachable";

/**
 * Logs a failed remote-host call, split into rejected, busy, or unreachable.
 * A `HostRequestError` means the agent is reachable and REJECTED the request;
 * a busy error means the outbound channel concurrency cap was reached;
 * anything else is an unreachable host (a transient blip).
 * Returns the classification string so callers don't re-run instanceof checks.
 */
export function warnHostError(
  log: FastifyInstance["log"],
  bindings: Record<string, unknown>,
  err: unknown,
  rejectedMsg: string,
  unreachableMsg: string,
  busyMsg?: string,
  /** Poll-driven callers pass the host id so a host that stays down logs once
   * per 10 minutes per message (host-warn-throttle.ts) instead of every poll. */
  throttleHostId?: string,
): HostErrorClassification {
  const emit = (fields: Record<string, unknown>, message: string): void => {
    if (throttleHostId === undefined) log.warn(fields, message);
    else warnHostThrottled(log, throttleHostId, fields, message);
  };
  if (isHostBusyError(err)) {
    emit({ ...bindings, err }, busyMsg ?? unreachableMsg.replace("unreachable", "busy"));
    return "busy";
  }
  const rejected = err instanceof HostRequestError;
  emit({ ...bindings, err }, rejected ? rejectedMsg : unreachableMsg);
  return rejected ? "rejected" : "unreachable";
}

/** Options for SessionBackend.spawn — one shape shared by the interface, LocalBackend and RemoteBackend. */
export interface SpawnOpts {
  // #2528 — the creating dashboard's palette. A local spawn is answered from
  // the primary's own per-session entry (session-lifecycle.ts); this carries
  // it to a remote host, which holds the PTY and answers its startup query.
  palette?: TerminalPalette;
  id: string;
  cwd: string;
  command: string;
  cols: number;
  rows: number;
  skipPermissions?: boolean;
  promptsOn?: boolean;
  initialPrompt?: string;
  seedPrompt?: string;
  // The agent CLI's own conversation id to reopen. Forwarded to a remote host
  // (the restore after a reboot resumes on the session's own host). The promote
  // route still sets it only for a local session: its conversation transfer
  // (opencode-session-transfer.ts) has no remote side.
  resumeAgentSessionId?: string;
  projectId?: number;
  // Issue #822 — see CreateSessionBody.env's own doc comment
  // (session-lifecycle.ts). Forwarded to a remote host verbatim
  // (RemoteBackend.spawn below).
  env?: Record<string, string>;
  // Issue: per-project briefing storage (a follow-up PR) — see
  // CreateSessionOptions.briefingOverride's own doc comment
  // (pty-manager.ts). Forwarded to a remote host verbatim
  // (RemoteBackend.spawn below), same as seedPrompt/env.
  briefingOverride?: string;
  // Issue #937 — see CreateSessionOptions.workflowConventionsText's own
  // doc comment (pty-manager.ts). Already fully resolved (both the
  // project's injectWorkflowConventions column and the global text's
  // non-emptiness) by session-lifecycle.ts before this is ever called —
  // same "forwarded to a remote host verbatim" posture as
  // briefingOverride above.
  workflowConventionsText?: string;
  // PR-5 — see CreateSessionOptions.projectSkill/projectReviewerAgent's
  // own doc comments (pty-manager.ts). Same "forwarded to a remote host
  // verbatim" posture as briefingOverride above.
  projectSkill?: string;
  projectReviewerAgent?: string;
  // Issue #957 — see CreateSessionOptions.model's own doc comment
  // (pty-manager.ts). Forwarded to a remote host verbatim, same as
  // projectReviewerAgent above.
  model?: string;
  // Issue #958 — same posture as `model` above, for opencode's
  // `small_model` config key.
  smallModel?: string;
  // Issue #884 — see CreateSessionOptions.injectAgentGuide/
  // injectProjectBriefing's own doc comments (pty-manager.ts). Already
  // resolved to a definite boolean by session-lifecycle.ts before this is
  // ever called — same "forwarded to a remote host verbatim, never
  // re-derived" posture as briefingOverride above.
  injectAgentGuide?: boolean;
  injectProjectBriefing?: boolean;
  // Issue #1089 — see CreateSessionOptions.injectMullionBundle's own doc
  // comment (pty-manager.ts). Already resolved to a definite boolean by
  // session-lifecycle.ts before this is ever called — same "forwarded to
  // a remote host verbatim, never re-derived" posture as
  // injectAgentGuide/injectProjectBriefing above.
  injectMullionBundle?: boolean;
  // See CreateSessionOptions.mcpConfirm (session-types.ts): primary-resolved,
  // forwarded verbatim.
  mcpConfirm?: boolean;
  // See CreateSessionOptions.claudeNoChrome (session-types.ts).
  claudeNoChrome?: boolean;
  // See CreateSessionOptions.leanLaunch (session-types.ts).
  leanLaunch?: boolean;
  // See CreateSessionOptions.signCommits (session-types.ts).
  signCommits?: boolean;
  // See CreateSessionOptions.mcpServers (session-types.ts): primary-resolved,
  // forwarded verbatim.
  mcpServers?: Record<string, McpServerEntry>;
  // See CreateSessionOptions.taskId's own doc comment (pty-manager.ts) —
  // Task Master spawn sites set this to flag an unattended worker
  // session, which the opencode adapter uses to deny superpowers skills
  // that gate on a human in the loop. Same "forwarded to a remote host
  // verbatim" posture as briefingOverride above.
  taskId?: number;
  // See CreateSessionOptions.background (session-types.ts).
  background?: boolean;
  // Resolved on the primary (project override, else settings.sessions.gitIdentity)
  // and forwarded to a remote host verbatim: it becomes user.name/user.email in
  // the session's numbered GIT_CONFIG_* env (session-env.ts buildGitConfigEnv).
  gitIdentity?: GitIdentity;
  // Issue #2639 — see CreateSessionOptions.browserTarget (session-types.ts).
  // Forwarded to a remote host verbatim.
  browserTarget?: BrowserTarget;
  // #2246 — see CreateSessionOptions.githubAuth. Forwarded to a remote host in
  // the (signed) spawn body and kept in that agent's memory only.
  githubAuth?: SessionGithubAuth;
}

// The seam that lets every route (sessions.ts, terminal.ts's non-attach
// paths, session-reconciler.ts) spawn/query/terminate a session without
// caring whether it lives on this process's own app.pty or on a remote
// agent over HTTP — see the plan's "same intent-vs-live-state seam, now
// host-aware" framing. WS attach is deliberately NOT part of this
// interface: piping bytes needs the raw upstream socket
// (remote-host-client.ts's `streams.attach()`), not a request/response call, so
// routes/terminal.ts branches on local-vs-remote directly instead.
/** #3175 — how a reattach-only request to a remote agent ended. A transport
 * failure or an unverifiable master throws instead: retry, never "dead". */
export type ReattachOutcome =
  /** The agent tracks the session again. */
  | "reattached"
  /** The agent has no running master for it: nothing was launched. */
  | "not-running"
  /** The agent cannot do a reattach-only request (too old) or refused it. */
  | "refused";

export interface SessionBackend {
  /**
   * #3175 — remote hosts only: re-track a session whose dtach master survived
   * an agent restart, without ever launching a program. Absent on the local
   * backend, which has `adoptSurvivingSession`.
   */
  reattachSurviving?(opts: ReattachSessionOptions): Promise<ReattachOutcome>;
  spawn(opts: SpawnOpts): Promise<SpawnResult>;
  // `opts.fresh` (issue #1962): the answer must not come from a cache that
  // predates the call. Only a remote host has such a cache (1.5 s); a local
  // read is always current.
  liveStatus(
    ids: string[],
    idleThresholdMs: number,
    sessionProjectIds?: Record<string, number>,
    opts?: { fresh?: boolean },
  ): Promise<Record<string, SessionInfo | null>>;
  // Issue #1265 — TOTAL tri-state map: every requested id is always present
  // in the result, so a caller can never mistake "this reachable host's
  // response omitted the id" for a confident "dead." Named `liveness`, not
  // `isMasterAlive`, because it's batch-shaped (`ids[]` -> record) and the
  // old name collided with PtyManager's differently-shaped single-id
  // `isMasterAliveState(id)` — see that method's own doc comment.
  liveness(ids: string[]): Promise<Record<string, SessionLiveness>>;
  /**
   * For sessions already confirmed dead: did their host reboot under them, and
   * which conversation did the agent CLI have? Read it before terminate()
   * deletes the state files. A missing id means "unknown", never "rebooted".
   * Rejects when the host cannot be asked (unreachable, or an agent too old to
   * have the route).
   */
  restoreInfo(ids: string[]): Promise<Record<string, RestoreInfo>>;
  /** Whether `cwd` is still a directory on this host. Rejects when the host cannot say. */
  cwdExists(cwd: string): Promise<boolean>;
  compareWorktreePaths(
    target: string,
    candidates: WorktreePathCandidate[],
    signal?: AbortSignal,
  ): Promise<WorktreePathRelation[]>;
  terminate(id: string): Promise<void>;
  // Phase 4 (#187) — the scrollback replay buffer for whichever host
  // actually runs this session's PTY. Never rejects for "not currently
  // tracked" (a restart before reattach, same as liveStatus's own
  // null-safe posture) — returns an empty buffer instead, since that's a
  // legitimate "no history yet" state, not a host/session error.
  getScrollback(id: string): Promise<Buffer>;
  // The same history as plain text (issue #2112): the terminal replayed through
  // a headless emulator at the session's own size, so a full-screen TUI's
  // repaints resolve to what was on screen. Empty when the session isn't
  // tracked, like getScrollback.
  getRenderedScrollback(id: string): Promise<string>;
  // Issue #2268 — one page of the session's conversation as plain text, read
  // from the agent CLI's own transcript file on the host that runs it. A
  // failure the caller can act on (not running, not supported, not reported
  // yet) is a `{ ok: false, status }` result, not a throw.
  getTranscript(id: string, query: TranscriptQuery): Promise<TranscriptResult>;
  // Issue #4176 — token usage from that transcript, continuing from `state`.
  getUsage(id: string, state: UsageState | null): Promise<UsageResult>;
  // Issue #3996 — the same for one of the session's subagents, by agentId.
  getSubagentTranscript(
    id: string,
    agentId: string,
    query: TranscriptQuery,
  ): Promise<TranscriptResult>;
  // Icebox item filed during Phase 5 (#230) planning — the genuine OS
  // subprocesses running inside a session's cgroup (MCP servers,
  // `Bash run_in_background` jobs, nested CLIs), not to be confused with
  // Claude Code subagents (in-process, no PID — see #191/#193). Local hosts
  // only for now: it reads this process's own systemd/cgroupfs, the same
  // scoping RemoteBackend still applies to resumeTaskWorktree below (#484's
  // scope — checkoutBranchWorktree above got its own remote support in
  // #345). Returns `[]` on a remote host rather than throwing, same "not
  // supported yet" posture as resumeTaskWorktree.
  listSessionProcesses(id: string): Promise<CgroupProcess[]>;
  // Issue #68: writes a pasted/attached image under a session's own cwd —
  // on whichever host actually runs that session's CLI, since a file path
  // is only useful to a process that can open it — and returns that path.
  uploadImage(cwd: string, buffer: Buffer, mime: string): Promise<{ path: string }>;
  // Generic-file counterpart to uploadImage (drag & drop of any file type):
  // same placement under the session's cwd, keeping a sanitized copy of the
  // original file name.
  uploadFile(cwd: string, buffer: Buffer, name: string): Promise<{ path: string }>;
  // Issue #178 — delivers a human decision to a pending review gate, on
  // whichever host is actually holding the open hook connection (only that
  // process's hooks.ts can write the reply — see that file's
  // resolvePendingGate). Returns false if no gate is currently pending for
  // this session (already resolved, timed out, or its connection died).
  resolveReviewGate(
    id: string,
    gateId: string | undefined,
    decision: "approved" | "denied",
    reason?: string,
  ): Promise<boolean>;
  // Issue #1472 — clears non-blocking attention (issue #1430's explicit
  // "acknowledge" action) on whichever host actually tracks this session's
  // live PtyManager state, the same local/remote split resolveReviewGate
  // above already uses. Returns `false` for the same two cases
  // PtyManager.acknowledgeAttention's own doc comment describes — a
  // genuinely still-pending blocking kind, or an id the OWNING host itself
  // doesn't track — both of which the route reports as the same 409; a
  // caller here has no way (and no need) to distinguish them further.
  acknowledgeAttention(id: string): Promise<boolean>;
  // Issue #1951 — types a prompt into the session's agent on whichever host
  // owns its PTY (`sessions.prompt` for a child on another host). Resolves a
  // refusal as a value, never a throw: an unreachable host or an agent too
  // old to have the route is `{ ok: false, status }` like any other refusal.
  prompt(id: string, opts: PromptInput): Promise<PromptOutcome>;
  // `sessions.interrupt` against the session's own host: cancels its current
  // turn (services/session-interrupt.ts). A refusal is a value, like prompt's;
  // an agent too old to have the route is a 501. The implementations do NO
  // blocked/gone dialog gate of their own: callers must gate first (the
  // control-socket op does) or Esc would answer a pending permission dialog.
  interrupt(id: string): Promise<InterruptOutcome>;
  // Issue #1951 — `sessions.wait_for_output` against the session's own host.
  // A remote host is waited on in bounded chunks (the request client has no
  // caller-supplied abort, and an agent must not hold a subscription for an
  // hour on behalf of a primary that may have given up).
  waitOutput(id: string, req: WaitOutputRequest): Promise<WaitOutputOutcome>;
  // Issue #271 — creates a worktree on whichever host actually owns `cwd`'s
  // filesystem, for the launcher-toggle and promote flows. Returns
  // `{ created: false, reason, detail? }` when creation fails for a
  // git-level reason (bad baseRef, not a repo, a branch/path collision —
  // see git-worktree.ts's CreateWorktreeReason, issue #677); callers must
  // not proceed to spawn a session against a nonexistent path.
  // `opts.copyWorktreeInclude` copies the main checkout's `.worktreeinclude`
  // entries in, on that host (worktree-include.ts); never for Task Master.
  createWorktree(
    cwd: string,
    baseRef: string,
    seed: string,
    branchName?: string,
    opts?: WorktreeIncludeOpts,
  ): Promise<CreateWorktreeResult>;
  // Checks out an existing branch into a fresh detached-HEAD worktree on
  // whichever host owns `cwd`'s filesystem (dock preview flow, issue #345).
  checkoutBranchWorktree(
    cwd: string,
    branch: string,
    opts?: WorktreeIncludeOpts,
  ): Promise<CheckoutWorktreeResult>;
  // Issue #345 — force-removes a dock-preview worktree (`git worktree
  // remove --force`) on whichever host owns it. Distinct from
  // removeWorktreeIfClean below (never `--force`) — an HMR dev server
  // running inside a preview worktree is almost always dirty. Used by
  // killSession/the reconciler/the spawn-failure rollback, and by the
  // worktreeRefresh sync tick's `pendingRemoval` retry — see
  // git-worktree.ts's PreviewWorktreeInfo.remove doc comment.
  removeWorktree(worktreePath: string, parentCwd?: string): Promise<boolean>;
  // Issue #345 — resets a dock-preview worktree to the current tip of a
  // LOCAL branch ref (`git reset --hard`, no fetch) on whichever host owns
  // it, for the worktreeRefresh live-sync tick. Safe only because the
  // worktree's HEAD is detached (checkoutBranchWorktree above) — see
  // git-worktree.ts's syncWorktree doc comment.
  syncWorktree(worktreePath: string, branch: string): Promise<boolean>;
  // #483 — the retry route's resume-on-preserved-branch checkout (see
  // git-worktree.ts's resumeTaskWorktree doc comment). #484 — proxied to a
  // remote host via /internal/git-worktree/resume, the same way every
  // other worktree-lifecycle op on this interface already is.
  //
  // Issue #3194 — `opts.fromOrigin` fetches the branch from origin when this
  // host does not have it: a retry re-placed onto a new host resumes the
  // branch FROM origin there (it was confirmed to be on origin first).
  resumeTaskWorktree(
    cwd: string,
    branchName: string,
    opts?: { fromOrigin?: boolean; unsigned?: boolean },
  ): Promise<WorktreeResult | null>;
  // #484 — lists this host's own on-disk task-worktree directories, for the
  // primary's orphan sweep (task-worktree-sweep.ts). See
  // git-worktree.ts's listTaskWorktreeDirs doc comment for what "task
  // worktree" means here and why this can't distinguish orphan from in-use
  // on its own.
  listTaskWorktreeDirs(cwd: string): Promise<string[]>;
  // #4682 — see leftover-worktrees.ts. `name` narrows the list to one folder.
  listLeftoverWorktrees(cwd: string, name?: string): Promise<LeftoverFolder[]>;
  removeLeftoverWorktree(cwd: string, name: string, force: boolean): Promise<LeftoverRemoveResult>;
  // Issue #271 — stashes a seed prompt for a NEW session's SessionStart hook
  // to pick up, on whichever host that session actually runs on.
  stashSeed(id: string, seed: string): Promise<void>;
  // Issue #271 — delivers a promote decision to whichever host is actually
  // holding the open promote_request connection (only that process's
  // hooks.ts can write the reply). Returns false if no promote request is
  // currently pending for this session.
  resolvePendingPromote(id: string, decision: PromoteDecision): Promise<boolean>;
  // Phase 6's 6.8 (issue #283) — removes a task worktree on whichever host
  // actually owns it, only when clean (never `--force`; see
  // git-worktree.ts's removeWorktreeIfClean doc comment for what "clean"
  // does and doesn't protect against).
  removeWorktreeIfClean(worktreePath: string, parentCwd?: string): Promise<RemoveIfCleanResult>;
  // Phase 6's 6.8 (issue #283) — removes the explicitly-named orphan task
  // worktrees in `orphanPaths` on whichever host owns `cwd`'s filesystem.
  // Deliberately takes a caller-computed delete list, not just `cwd` — see
  // git-worktree.ts's pruneWorktrees doc comment for why.
  pruneWorktrees(
    cwd: string,
    orphanPaths: string[],
    finishRemovalPaths?: string[],
  ): Promise<PruneWorktreesResult>;
  // Phase 6's 6.8 (issue #283) — task-claim.ts's pre-claim orphan clearing;
  // see git-worktree.ts's clearOrphanedTaskWorktree doc comment for why
  // this (unlike removeWorktreeIfClean) also deletes the branch ref.
  //
  // Issue #3229 — `opts.abandonedBranchNames` names the branches the task
  // row records as abandoned: the clear never deletes one of them.
  clearOrphanedTaskWorktree(
    cwd: string,
    worktreePath: string,
    branchName: string,
    opts?: { abandonedBranchNames?: readonly string[] },
  ): Promise<ClearOrphanedTaskWorktreeResult>;
  // Issue #442 — deletes a local branch on whichever host owns `cwd`'s
  // filesystem, for Source Control's manual branch-management UI. The
  // `task-branch` refusal reason isn't produced here — it needs the tasks
  // DB table, which this DB-less seam has no access to; that guard lives
  // one layer up, in routes/projects.ts (see git-branch-delete.ts's own
  // doc comment).
  deleteBranch(
    cwd: string,
    name: string,
    opts?: { force?: boolean; fromSubdirectory?: boolean },
  ): Promise<DeleteBranchResult>;
  // Issue #1672 — the Git view's guarded checkout / create / rebase of the
  // project checkout, on whichever host owns `cwd`. Same DB-less split as
  // deleteBranch: the active-session guard lives in routes/projects.ts.
  checkoutBranch(cwd: string, branch: string): Promise<GitBranchOpResult>;
  createBranch(
    cwd: string,
    name: string,
    startPoint: string,
    opts?: { checkout?: boolean },
  ): Promise<GitBranchOpResult>;
  rebaseBranch(cwd: string, onto?: string): Promise<GitBranchOpResult>;
  // Issue #3068 — fast-forwards one branch wherever it is checked out (or
  // only its ref, when nowhere). `expectedWorktree` is the checkout the route
  // guarded; see git-branch-ops.ts's pullBranch.
  pullBranch(
    cwd: string,
    branch: string,
    expectedWorktree: string | null,
  ): Promise<GitBranchOpResult>;
  // Issue #442 — removes any worktree `git worktree list` itself reports
  // for `cwd` (not just a task-scoped one) on whichever host owns it. The
  // `sessions-active` refusal reason isn't produced here either, for the
  // same DB-access reason as deleteBranch above; see git-worktree.ts's
  // removeListedWorktree doc comment for what force does and doesn't do.
  removeListedWorktree(
    cwd: string,
    worktreePath: string,
    opts?: { force?: boolean },
  ): Promise<RemoveListedWorktreeResult>;
  // Issue #442 — clears stale worktree administrative metadata (`git
  // worktree prune`) on whichever host owns `cwd`. Never removes a worktree
  // that still exists on disk — see git-worktree.ts's pruneWorktreeMetadata
  // doc comment.
  pruneWorktreeMetadata(cwd: string): Promise<{ pruned: boolean }>;
  // Issue #4009 — exports a worktree or checkout's state (HEAD + uncommitted
  // tracked changes and untracked non-ignored files) as a `git bundle`,
  // leaving the source checkout byte-for-byte unchanged.
  exportWorktreeState(cwd: string): Promise<ExportWorktreeStateResult>;
  // Issue #4009 — fetches from origin and imports a worktree state bundle into
  // a new Mullion-managed worktree on a new branch under `cwd`.
  importWorktreeState(opts: ImportWorktreeStateOptions): Promise<ImportWorktreeStateResult>;
  // `fromSubdirectory` accepts a `cwd` inside a repository, not only its root.
  listWorktrees(
    cwd: string,
    opts?: { fromSubdirectory?: boolean },
  ): Promise<GitWorktreeInfo[] | null>;
  // #760 — reads a task's round-suffixed review-findings file
  // (`taskReviewFindingsPath`, task-prompt.ts) from whichever host actually
  // ran the review agent that wrote it. `processReviewingTasks`
  // (task-reconciler.ts) used to read this straight off the local
  // filesystem and skip remote-hosted tasks entirely — see that function's
  // own doc comment for why a remote task could never auto-approve as a
  // result.
  //
  // Returns `null` ONLY for a genuinely absent/empty file (the review
  // hasn't finished, or the agent never wrote one — an expected, common
  // state). Throws for every other failure: a host unreachable, a peer
  // 5xx, a filesystem permission error, or — critically — a 404 from a
  // peer whose build predates this route entirely (version skew). A
  // caller must never collapse any of those into "the file is absent" —
  // that would ingest a transient failure as a genuine "review wrote
  // nothing" verdict and post a false inconclusive comment. See
  // RemoteBackend's own doc comment on this method for how the wire
  // format keeps "absent" and "404, route doesn't exist" distinguishable.
  readTaskReviewFindings(taskId: number, round: number): Promise<string | null>;
  // #760 — deletes a task's round-suffixed review-findings file once its
  // content has been durably ingested (task-reconciler.ts's
  // `unlinkFindingsFileIfPresent`), on whichever host actually holds it.
  // Best-effort by contract at the call site, same posture as today's
  // local-only unlink — never throws for "already gone," and a failure is
  // logged and otherwise ignored there, not surfaced to this method's
  // caller as something to act on.
  deleteTaskReviewFindings(taskId: number, round: number): Promise<void>;
  // #778 — the SEED-side counterpart of the read/delete pair above. Every
  // caller that builds a prompt telling an agent WHERE to write a
  // sessionsDir-relative file (`taskReviewFindingsPath`,
  // `taskCommitTitlePath` — both task-prompt.ts) used to compute that
  // directory unconditionally from THIS process's own `app.pty.hookSocketPath`,
  // even when the agent about to receive that prompt runs on a different
  // host with its own (possibly different) `SESSIONS_DIR`. That's a
  // seed-a-path-the-agent-can't-write-to bug, not a read/ingest bug — this
  // resolves the OWNING host's sessionsDir so a caller can build the right
  // path before the prompt goes out. Returns a bare directory string, no
  // identifiers involved — safe by construction, same posture as the
  // read/delete pair's "caller passes identifiers, never a path" rule, just
  // inverted (this returns a path fragment, not content).
  resolveSessionsDir(): Promise<string>;
  // #778 — the READ-side counterpart of the SEED-side fix above, for the
  // Conventional Commits title file (`taskCommitTitlePath`, task-prompt.ts):
  // `task-reconciler.ts`'s `-> reviewing` ingest used to read this straight
  // off the local filesystem (`existsSync`/`readFileSync`) and silently
  // no-op for a remote-hosted task, same class of gap #760 fixed for
  // review-findings. Same contract as `readTaskReviewFindings`: `null`
  // ONLY for a genuinely absent/empty file, throws for everything else
  // (host unreachable, a peer 5xx, version skew). Not round-suffixed
  // (unlike review findings) — see `taskCommitTitlePath`'s own doc comment
  // — so there is no matching delete method; the file is meant to persist.
  readTaskCommitTitle(taskId: number): Promise<string | null>;
  // A suggestions-round worker's "review this" request
  // (`taskRereviewRequestPath`, task-prompt.ts): `null` ONLY for a genuinely
  // absent file, throws for everything else (host unreachable, a peer 5xx,
  // version skew — a peer build with no route included), same contract as
  // `readTaskCommitTitle`. Keyed, never deleted — see the path helper.
  readTaskRereviewRequest(taskId: number, key: number): Promise<string | null>;
  // A worker's "this red CI check cannot be fixed from this PR" declaration
  // (`taskCiUnfixablePath`, task-prompt.ts), keyed by the PR head it was
  // returned for. Same contract as `readTaskRereviewRequest`: `null` ONLY for
  // a genuinely absent file, throws for everything else (host unreachable, a
  // peer 5xx, version skew — a peer build with no route included). `headSha`
  // must be a 40-char lowercase hex SHA; anything else throws before any path
  // is built. Keyed, never deleted.
  readTaskCiUnfixable(taskId: number, headSha: string): Promise<string | null>;
}

const FULL_SHA = /^[0-9a-f]{40}$/;

/** The head keys a file path and a query string, so it is checked at every entry. */
export function assertFullSha(headSha: string): void {
  if (!FULL_SHA.test(headSha)) throw new Error("headSha must be a 40-char lowercase hex SHA");
}

class LocalBackend implements SessionBackend {
  constructor(private readonly app: FastifyInstance) {}

  async spawn(opts: SpawnOpts): Promise<SpawnResult> {
    // B6 fix — PtyManager.getOrCreate()/Session.spawn() themselves never
    // throw synchronously (getOrCreate() is sync by design; a spawn failure
    // is caught-and-logged internally, not thrown out of getOrCreate() —
    // see pty-manager.ts's Session.spawn()), but the session it just created
    // now exposes spawnOutcome(): the SAME first-attempt promise spawn()
    // kicked off internally, awaited here instead of discarded. This is what
    // lets a genuine local spawn failure (missing systemd-run/dtach, a
    // vanished cwd, a scope-name collision) actually reject this call and
    // reach session-lifecycle.ts's existing rollback `catch` block — before
    // this fix, that block was dead code for the local-spawn path: a real
    // failure returned 201 with a live-looking row, a created worktree never
    // registered for cleanup, and no program actually running (the row only
    // self-healed later via the 30s reconciler).
    const session = this.app.pty.getOrCreate(opts);
    await session.spawnOutcome();
    // No version-skew risk for a local spawn — same process/build as the
    // caller, so this is computed directly rather than echoed back.
    // injectAgentGuide/injectProjectBriefing are read straight off the
    // resulting Session (issue #884) rather than echoing `opts` back
    // verbatim — a session id already tracked by this PtyManager (a
    // reattach, not a fresh spawn) keeps its ORIGINAL spawn-time values,
    // which may differ from what this particular call requested; the
    // Session itself is the only source of truth for what's actually live.
    return {
      initialPromptApplied:
        opts.initialPrompt !== undefined && adapterHasInitialPromptArgs(opts.command),
      injectAgentGuide: session.injectAgentGuide,
      injectProjectBriefing: session.injectProjectBriefing,
      // Issue #1089 — same "echoed back, not assumed" posture as the two
      // injectAgentGuide fields above, read straight off the resulting
      // Session for the identical reattach-keeps-original-values reason.
      // Previously missing here, which meant a LOCAL spawn's SpawnResult
      // never carried this field at all — session-lifecycle.ts's
      // version-skew warning loop had nothing to compare against even
      // though there is no actual skew risk on this path (same process,
      // same build as the caller).
      injectMullionBundle: session.injectMullionBundle,
      // Same "read off the Session" echo for the MCP confirm flag.
      mcpConfirm: session.mcpConfirm,
      claudeNoChrome: session.claudeNoChrome,
      // Hermes review, PR #966 — same "echoed back, not assumed" posture
      // as the two injectAgentGuide fields above, but for taskId: read
      // straight off the resulting Session rather than echoing `opts.taskId`
      // back verbatim, so a reattach (session id already tracked by this
      // PtyManager) reports the ORIGINAL spawn-time value, not whatever
      // this particular call happened to request. The Session itself is
      // the only source of truth for what's actually live.
      taskIdApplied: opts.taskId !== undefined && session.taskId === opts.taskId,
    };
  }

  async liveStatus(
    ids: string[],
    idleThresholdMs: number,
    _sessionProjectIds?: Record<string, number>,
  ): Promise<Record<string, SessionInfo | null>> {
    const result: Record<string, SessionInfo | null> = Object.create(null);
    for (const id of ids) {
      result[id] = this.app.pty.get(id)?.toInfo(idleThresholdMs) ?? null;
    }
    return result;
  }

  // Perf audit finding B8(2) — used to Promise.all(ids.map(id =>
  // app.pty.isMasterAliveState(id))): one `systemctl --user is-active`
  // subprocess spawn per active session, every reconcile tick.
  // isMasterAliveStateBatch (pty-manager.ts) does the equivalent check with
  // a single `systemctl --user list-units` spawn for the whole batch, and
  // — issue #1265 — returns a TOTAL map (every requested id present), so
  // this can pass it straight through with no re-derivation.
  async liveness(ids: string[]): Promise<Record<string, SessionLiveness>> {
    return this.app.pty.isMasterAliveStateBatch(ids);
  }

  async restoreInfo(ids: string[]): Promise<Record<string, RestoreInfo>> {
    const result: Record<string, RestoreInfo> = Object.create(null);
    for (const id of ids) result[id] = readRestoreInfo(this.app.pty.sessionsDir, id);
    return result;
  }

  async cwdExists(cwd: string): Promise<boolean> {
    return isUsableCwd(cwd);
  }

  compareWorktreePaths(
    target: string,
    candidates: WorktreePathCandidate[],
  ): Promise<WorktreePathRelation[]> {
    // Only the remote usage guard calls this seam today. Local callers own
    // these filesystem paths; the agent endpoint separately enforces roots.
    return compareWorktreePaths(
      target,
      candidates,
      () => true,
      (id) => this.app.pty.get(id)?.liveCwd ?? null,
    );
  }

  async terminate(id: string): Promise<void> {
    await yieldWhileKilling(this.app.pty.terminate(id));
  }

  async getScrollback(id: string): Promise<Buffer> {
    return this.app.pty.get(id)?.getScrollback() ?? Buffer.alloc(0);
  }

  async getRenderedScrollback(id: string): Promise<string> {
    const session = this.app.pty.get(id);
    if (!session) return "";
    return renderScrollback(session.getRenderableScrollback(), session.size);
  }

  async getTranscript(id: string, query: TranscriptQuery): Promise<TranscriptResult> {
    return readSessionTranscript(this.app.pty.get(id), query);
  }

  async getUsage(id: string, state: UsageState | null): Promise<UsageResult> {
    return readSessionUsage(this.app.pty.get(id), state);
  }

  async getSubagentTranscript(
    id: string,
    agentId: string,
    query: TranscriptQuery,
  ): Promise<TranscriptResult> {
    return readSubagentTranscript(this.app.pty.get(id), agentId, query);
  }

  listSessionProcesses(id: string): Promise<CgroupProcess[]> {
    return this.app.pty.listSessionProcesses(id);
  }

  async uploadImage(cwd: string, buffer: Buffer, mime: string): Promise<{ path: string }> {
    return { path: saveSessionUpload(cwd, buffer, mime, uploadRetentionMs(this.app.config)) };
  }

  async uploadFile(cwd: string, buffer: Buffer, name: string): Promise<{ path: string }> {
    return { path: saveSessionFileUpload(cwd, buffer, name, uploadRetentionMs(this.app.config)) };
  }

  async resolveReviewGate(
    id: string,
    gateId: string | undefined,
    decision: "approved" | "denied",
    reason?: string,
  ): Promise<boolean> {
    return this.app.resolveHookGate(id, gateId, decision, reason);
  }

  async acknowledgeAttention(id: string): Promise<boolean> {
    return this.app.pty.acknowledgeAttention(id);
  }

  async prompt(id: string, opts: PromptInput): Promise<PromptOutcome> {
    const delivery = await deliverPrompt(this.app, id, {
      ...opts,
      notRunning: "the session is not running",
    });
    return delivery.ok
      ? { ok: true, outputOffset: delivery.outputOffset, afterSeq: delivery.afterSeq }
      : delivery;
  }

  async interrupt(id: string): Promise<InterruptOutcome> {
    return deliverInterrupt(this.app, id, { notRunning: "the session is not running" });
  }

  async waitOutput(id: string, req: WaitOutputRequest): Promise<WaitOutputOutcome> {
    const matcher = compileOutputMatcher(req.match, req.regex);
    if (!matcher.ok) return { failed: true, status: 400, error: matcher.error };
    const session = this.app.pty.get(id);
    if (!session || !session.isAlive) return { notRunning: true };
    const start = resolveWaitStartOffset(session, req.afterOffset, req.afterSeq);
    const result = await waitForOutput(matcher, req.timeoutMs, {
      signal: req.signal,
      onData: (listener) => session.onData((chunk) => listener(Buffer.from(chunk))),
      // A cursor from before a restart can be AHEAD of the counter; treat
      // that as "no gap output" rather than an error (like afterSeq).
      ...(start !== undefined ? { seed: session.getOutputSince(start) } : {}),
      alive: () => session.isAlive && req.alive(),
      size: session.size,
      warn: (msg, err) => this.app.log.warn({ err }, msg),
    });
    if ("aborted" in result) return { aborted: true };
    return { ...result, outputOffset: session.outputOffset };
  }

  createWorktree(
    cwd: string,
    baseRef: string,
    seed: string,
    branchName?: string,
    opts?: WorktreeIncludeOpts,
  ): Promise<CreateWorktreeResult> {
    return createWorktree({ cwd, baseRef, seed, branchName, ...opts });
  }

  checkoutBranchWorktree(
    cwd: string,
    branch: string,
    opts?: WorktreeIncludeOpts,
  ): Promise<CheckoutWorktreeResult> {
    return checkoutBranchWorktree(cwd, branch, opts);
  }

  removeWorktree(worktreePath: string, parentCwd?: string): Promise<boolean> {
    return removeWorktree(worktreePath, parentCwd);
  }

  syncWorktree(worktreePath: string, branch: string): Promise<boolean> {
    return syncWorktree(worktreePath, branch);
  }

  resumeTaskWorktree(
    cwd: string,
    branchName: string,
    opts?: { fromOrigin?: boolean; unsigned?: boolean },
  ): Promise<WorktreeResult | null> {
    // Issue #3194 — the options are forwarded ONLY when there are any. The
    // ordinary resume keeps its exact two-argument call shape into
    // git-worktree.ts, so a caller (or a test) that watches that function
    // sees no third argument on the path that never asks for a
    // from-origin resume.
    return opts === undefined
      ? resumeTaskWorktree(cwd, branchName)
      : resumeTaskWorktree(cwd, branchName, opts);
  }

  listTaskWorktreeDirs(cwd: string): Promise<string[]> {
    return Promise.resolve(listTaskWorktreeDirs(cwd));
  }

  listLeftoverWorktrees(cwd: string, name?: string): Promise<LeftoverFolder[]> {
    return listLeftoverWorktrees(cwd, name);
  }

  removeLeftoverWorktree(cwd: string, name: string, force: boolean): Promise<LeftoverRemoveResult> {
    return removeLeftoverWorktree(cwd, name, { force });
  }

  async stashSeed(id: string, seed: string): Promise<void> {
    this.app.pty.stashSeed(id, seed);
  }

  async resolvePendingPromote(id: string, decision: PromoteDecision): Promise<boolean> {
    return this.app.resolvePendingPromote(id, decision);
  }

  removeWorktreeIfClean(worktreePath: string, parentCwd?: string): Promise<RemoveIfCleanResult> {
    return removeWorktreeIfClean(worktreePath, parentCwd);
  }

  pruneWorktrees(
    cwd: string,
    orphanPaths: string[],
    finishRemovalPaths?: string[],
  ): Promise<PruneWorktreesResult> {
    return pruneWorktrees(cwd, orphanPaths, finishRemovalPaths);
  }

  clearOrphanedTaskWorktree(
    cwd: string,
    worktreePath: string,
    branchName: string,
    opts: { abandonedBranchNames?: readonly string[] } = {},
  ): Promise<ClearOrphanedTaskWorktreeResult> {
    return clearOrphanedTaskWorktree(cwd, worktreePath, branchName, opts);
  }

  deleteBranch(
    cwd: string,
    name: string,
    opts?: { force?: boolean; fromSubdirectory?: boolean },
  ): Promise<DeleteBranchResult> {
    return deleteBranch(cwd, name, opts);
  }

  checkoutBranch(cwd: string, branch: string): Promise<GitBranchOpResult> {
    return checkoutBranch(cwd, branch);
  }

  createBranch(
    cwd: string,
    name: string,
    startPoint: string,
    opts?: { checkout?: boolean },
  ): Promise<GitBranchOpResult> {
    return createBranch(cwd, name, startPoint, opts);
  }

  rebaseBranch(cwd: string, onto?: string): Promise<GitBranchOpResult> {
    return rebaseBranch(cwd, onto);
  }

  pullBranch(
    cwd: string,
    branch: string,
    expectedWorktree: string | null,
  ): Promise<GitBranchOpResult> {
    return pullBranch(cwd, branch, expectedWorktree);
  }

  removeListedWorktree(
    cwd: string,
    worktreePath: string,
    opts?: { force?: boolean },
  ): Promise<RemoveListedWorktreeResult> {
    return removeListedWorktree(cwd, worktreePath, opts);
  }

  pruneWorktreeMetadata(cwd: string): Promise<{ pruned: boolean }> {
    return pruneWorktreeMetadata(cwd);
  }

  exportWorktreeState(cwd: string): Promise<ExportWorktreeStateResult> {
    return exportWorktreeState(cwd);
  }

  importWorktreeState(opts: ImportWorktreeStateOptions): Promise<ImportWorktreeStateResult> {
    return importWorktreeState(opts);
  }

  listWorktrees(
    cwd: string,
    opts?: { fromSubdirectory?: boolean },
  ): Promise<GitWorktreeInfo[] | null> {
    return listWorktrees(cwd, opts);
  }

  // #760 — the resolved sessions dir (`app.pty.sessionsDir`, not
  // `app.config.SESSIONS_DIR` directly, which ensureSessionsDir may have
  // redirected). It used to be derived as `path.dirname(hookSocketPath)`,
  // which stopped being a directory once the hook socket became a named pipe
  // on Windows (issue #1728).
  private findingsPath(taskId: number, round: number): string {
    return taskReviewFindingsPath(this.app.pty.sessionsDir, taskId, round);
  }

  async readTaskReviewFindings(taskId: number, round: number): Promise<string | null> {
    const findingsPath = this.findingsPath(taskId, round);
    if (!existsSync(findingsPath)) return null;
    const content = readFileSync(findingsPath, "utf8").trim();
    return content.length > 0 ? content : null;
  }

  async deleteTaskReviewFindings(taskId: number, round: number): Promise<void> {
    const findingsPath = this.findingsPath(taskId, round);
    if (existsSync(findingsPath)) unlinkSync(findingsPath);
  }

  // #778 — same expression every seed call site used to inline directly;
  // kept identical on purpose (zero divergence risk), just given a name
  // other callers can use without reaching into `app.pty` themselves.
  async resolveSessionsDir(): Promise<string> {
    return this.app.pty.sessionsDir;
  }

  async readTaskCommitTitle(taskId: number): Promise<string | null> {
    const titlePath = taskCommitTitlePath(this.app.pty.sessionsDir, taskId);
    if (!existsSync(titlePath)) return null;
    const content = readFileSync(titlePath, "utf8").trim();
    return content.length > 0 ? content : null;
  }

  async readTaskRereviewRequest(taskId: number, key: number): Promise<string | null> {
    const requestPath = taskRereviewRequestPath(this.app.pty.sessionsDir, taskId, key);
    if (!existsSync(requestPath)) return null;
    // The file's existence is the request, so an empty file still counts.
    return readFileSync(requestPath, "utf8").trim() || "(no reason given)";
  }

  async readTaskCiUnfixable(taskId: number, headSha: string): Promise<string | null> {
    assertFullSha(headSha);
    return readCiUnfixableFile(this.app.pty.sessionsDir, taskId, headSha);
  }
}

// Issue #1265 — the one place in this codebase that interprets
// `/internal/sessions/liveness`'s wire shape (see RemoteBackend.liveness
// above). `RemoteHostClient.request<T>`'s final step is a raw
// `(await res.json()) as T` with no runtime validation, so `wire` here is
// only a boolean map by *assumed* contract, not a verified one — a
// malformed/truncated body from a misbehaving or ancient agent build must
// still resolve to "unknown," never crash the reconciler or silently read
// as "dead." Deliberately not exported and not reused elsewhere: every
// other consumer of liveness data works with the typed, total
// `SessionLiveness` map directly and has nothing left to launder.
function livenessFromWire(wire: unknown, id: string): SessionLiveness {
  if (wire === null || typeof wire !== "object") return "unknown";
  const value = (wire as Record<string, unknown>)[id];
  if (value === true) return "alive";
  if (value === false) return "dead";
  return "unknown";
}

/**
 * Issue #3721 — the answer for sessions whose host row is gone (deleted).
 * `sessions.host_id` is not a real foreign key, so a session placed on a host
 * from another project keeps naming it. Such a host is not unreachable, it no
 * longer exists: its sessions are not live anywhere, and saying so is not a
 * failure to log (the session list used to log "host unreachable" on every
 * poll for them).
 */
function sessionsOnDeletedHost<T>(ids: string[], value: T): Record<string, T> {
  const result: Record<string, T> = Object.create(null);
  for (const id of ids) result[id] = value;
  return result;
}

/**
 * Issue #3721 — the host's client, or null when its row is gone. Only
 * `UnknownHostError` (a deleted host) is swallowed; every other failure to
 * build a client propagates exactly as `RemoteBackend`'s `client` getter
 * would. A module function, not a method: RemoteBackend's methods are each
 * classified mutating or read-only (session-backend-unknown-outcome.test.ts).
 */
function clientUnlessHostDeleted(
  app: FastifyInstance,
  hostId: string,
): ReturnType<typeof getRemoteHostClient> | null {
  try {
    return getRemoteHostClient(app, hostId);
  } catch (err) {
    if (err instanceof UnknownHostError) return null;
    throw err;
  }
}

/**
 * The one place that reads `/internal/sessions/restore-info`'s wire shape.
 * Only a complete, well-typed entry counts: anything else is left out, which
 * the caller reads as "unknown".
 */
function restoreInfoFromWire(wire: unknown, id: string): RestoreInfo | null {
  if (wire === null || typeof wire !== "object" || !Object.hasOwn(wire, id)) return null;
  const entry = (wire as Record<string, unknown>)[id];
  if (entry === null || typeof entry !== "object") return null;
  const { rebooted, agentSessionId } = entry as Record<string, unknown>;
  if (typeof rebooted !== "boolean") return null;
  if (agentSessionId !== null && typeof agentSessionId !== "string") return null;
  return { rebooted, agentSessionId };
}

export class RemoteBackend implements SessionBackend {
  constructor(
    private readonly app: FastifyInstance,
    private readonly hostId: string,
  ) {}

  private get client() {
    return getRemoteHostClient(this.app, this.hostId);
  }

  /**
   * Issue #2583 — a worktree change on this host invalidates the resolver's
   * cached worktree listing (it answers "is this directory one of the repo's
   * worktrees?", and that answer is about to change).
   *
   * Invalidated AFTER the change lands, so a listing fetched WHILE the change
   * was in flight is not the one that gets stored — and so the next lookup
   * asks the agent about the state the change produced.
   *
   * `this.client` is read by the caller before this runs, so a host row that
   * cannot produce a client still throws synchronously, exactly as it did
   * before (see session-lifecycle.ts's own note about that getter).
   */
  private async changedWorktrees<T>(op: string, result: Promise<T>): Promise<T> {
    try {
      return await this.mutating(op, result);
    } finally {
      invalidateRemoteWorktreeCache(this.app, this.hostId);
    }
  }

  /** Wraps a MUTATING remote call: a connection lost after the request was
   * sent is re-raised as MutationOutcomeUnknownError (the host may have acted);
   * every other failure propagates unchanged. */
  private async mutating<T>(op: string, result: Promise<T>): Promise<T> {
    try {
      return await result;
    } catch (err) {
      if (isOutcomeUnknown(err)) throw new MutationOutcomeUnknownError(this.hostId, op, err);
      throw err;
    }
  }

  async reattachSurviving(opts: ReattachSessionOptions): Promise<ReattachOutcome> {
    // An agent without the option strips `reattachOnly` and would LAUNCH a
    // new program for a dead session, so the host must advertise it first.
    const gate = await gateLaunchOptions(this.app, this.hostId, ["reattachOnly"]);
    if (!gate.ok) {
      if (gate.code === "unreachable") throw new Error(gate.message);
      return "refused";
    }
    try {
      await this.mutating("reattach", this.client.sessions.reattach(opts));
      return "reattached";
    } catch (err) {
      if (err instanceof HostRequestError)
        return err.statusCode === 409 ? "not-running" : "refused";
      throw err;
    }
  }

  spawn(opts: SpawnOpts): Promise<SpawnResult> {
    return this.mutating("spawn", this.client.sessions.spawn(opts));
  }

  liveStatus(
    ids: string[],
    idleThresholdMs: number,
    sessionProjectIds?: Record<string, number>,
    opts?: { fresh?: boolean },
  ): Promise<Record<string, SessionInfo | null>> {
    const client = clientUnlessHostDeleted(this.app, this.hostId);
    if (!client) return Promise.resolve(sessionsOnDeletedHost(ids, null));
    return client.sessions.liveStatus(ids, idleThresholdMs, sessionProjectIds, opts);
  }

  // Issue #1265 — derives the TOTAL tri-state map from the wire's existing
  // boolean-with-omitted-keys shape (`sessions.liveness`/
  // `/internal/sessions/liveness`), which stays unchanged on purpose: an
  // agent legitimately runs a different build than the primary
  // (docs/multi-host.md's "Agent updates" — updates are per-host and
  // manually triggered), and this wire shape has no envelope to carry a
  // version/skew signal in, so extending it would break silently in one
  // direction (an old primary reading a new agent's response, or vice
  // versa) rather than failing loudly. An id this reachable agent's
  // response omits — whether because it's genuinely unverifiable there, or
  // because it's simply too old to answer at all — is "unknown," never
  // folded into "dead"; see livenessFromWire below, this file's only place
  // that interprets the wire's omission convention.
  async liveness(ids: string[]): Promise<Record<string, SessionLiveness>> {
    const client = clientUnlessHostDeleted(this.app, this.hostId);
    if (!client) return sessionsOnDeletedHost(ids, "dead");
    const wire = await client.sessions.liveness(ids);
    const result: Record<string, SessionLiveness> = Object.create(null);
    for (const id of ids) result[id] = livenessFromWire(wire, id);
    return result;
  }

  async restoreInfo(ids: string[]): Promise<Record<string, RestoreInfo>> {
    const result: Record<string, RestoreInfo> = Object.create(null);
    const client = clientUnlessHostDeleted(this.app, this.hostId);
    if (!client || ids.length === 0) return result;
    const wire = await client.sessions.restoreInfo(ids);
    for (const id of ids) {
      const info = restoreInfoFromWire(wire, id);
      if (info) result[id] = info;
    }
    return result;
  }

  async cwdExists(cwd: string): Promise<boolean> {
    try {
      // The folder picker's listing: not confined to the agent's project roots,
      // and 404 for anything that is not a directory there.
      await this.client.files.listDirectories(cwd, false);
      return true;
    } catch (err) {
      if (err instanceof HostRequestError) {
        if (err.statusCode === 404) return false;
        // Exists but cannot be listed; the launch reports its own failure.
        if (err.statusCode === 403) return true;
      }
      throw err;
    }
  }

  async compareWorktreePaths(
    target: string,
    candidates: WorktreePathCandidate[],
    signal?: AbortSignal,
  ): Promise<WorktreePathRelation[]> {
    const relations: WorktreePathRelation[] = [];
    let generation: string | undefined;
    for (let index = 0; index < candidates.length; index += 256) {
      if (signal?.aborted) return candidates.map(() => "unknown");
      const batch = candidates.slice(index, index + 256);
      try {
        const result = await this.client.sessions.compareWorktreePaths(target, batch);
        if (signal?.aborted) return candidates.map(() => "unknown");
        if (!result || typeof result !== "object")
          throw new Error("Invalid path comparison response");
        const response = result as { generation?: unknown; stable?: unknown; relations?: unknown };
        if (
          response.stable !== true ||
          typeof response.generation !== "string" ||
          !Array.isArray(response.relations) ||
          response.relations.length !== batch.length ||
          (generation !== undefined && generation !== response.generation)
        )
          throw new Error("Inconsistent path comparison response");
        generation = response.generation;
        relations.push(
          ...response.relations.map((item: unknown) =>
            item === "inside" || item === "outside" ? item : "unknown",
          ),
        );
      } catch {
        return candidates.map(() => "unknown");
      }
    }
    return relations;
  }

  terminate(id: string): Promise<void> {
    return yieldWhileKilling(this.mutating("terminate", this.client.sessions.terminate(id)));
  }

  getScrollback(id: string): Promise<Buffer> {
    return this.client.sessions.scrollback(id);
  }

  getRenderedScrollback(id: string): Promise<string> {
    return this.client.sessions.renderedScrollback(id);
  }

  async getTranscript(id: string, query: TranscriptQuery): Promise<TranscriptResult> {
    const gate = await gateOperation(this.app, this.hostId, "session-transcript");
    if (!gate.ok) {
      return { ok: false, status: gate.code === "unreachable" ? 503 : 501, error: gate.message };
    }
    try {
      return await this.client.sessions.transcript(id, query);
    } catch (err) {
      // A refusal is a value, like prompt/wait: an agent too old for the route
      // (404), a rejection, or an unreachable host each get their own status.
      return { ok: false, ...this.remoteRefusal(err, "session-transcript", false) };
    }
  }

  async getUsage(id: string, state: UsageState | null): Promise<UsageResult> {
    const gate = await gateOperation(this.app, this.hostId, "session-usage");
    if (!gate.ok) return { ok: false, error: gate.message };
    return this.client.sessions.usage(id, state);
  }

  async getSubagentTranscript(
    id: string,
    agentId: string,
    query: TranscriptQuery,
  ): Promise<TranscriptResult> {
    const gate = await gateOperation(this.app, this.hostId, "session-subagent-transcript");
    if (!gate.ok) {
      return { ok: false, status: gate.code === "unreachable" ? 503 : 501, error: gate.message };
    }
    try {
      return await this.client.sessions.subagentTranscript(id, agentId, query);
    } catch (err) {
      return { ok: false, ...this.remoteRefusal(err, "session-subagent-transcript", false) };
    }
  }

  listSessionProcesses(_id: string): Promise<CgroupProcess[]> {
    // Not supported on remote hosts yet — no remote-host-client wiring for
    // this exists. See the interface doc comment above.
    return Promise.resolve([]);
  }

  uploadImage(cwd: string, buffer: Buffer, mime: string): Promise<{ path: string }> {
    return this.mutating("image upload", this.client.sessions.uploadImage(cwd, buffer, mime));
  }

  uploadFile(cwd: string, buffer: Buffer, name: string): Promise<{ path: string }> {
    return this.mutating("file upload", this.client.sessions.uploadFile(cwd, buffer, name));
  }

  async resolveReviewGate(
    id: string,
    gateId: string | undefined,
    decision: "approved" | "denied",
    reason?: string,
  ): Promise<boolean> {
    return this.mutating(
      "review-gate",
      this.client.sessions.reviewGate(id, gateId, decision, reason),
    );
  }

  acknowledgeAttention(id: string): Promise<boolean> {
    return this.mutating("attention-ack", this.client.sessions.acknowledgeAttention(id));
  }

  async prompt(id: string, opts: PromptInput): Promise<PromptOutcome> {
    const gate = await gateOperation(this.app, this.hostId, "session-control");
    if (!gate.ok) {
      return { ok: false, status: gate.code === "unreachable" ? 503 : 501, error: gate.message };
    }
    try {
      const delivered = await this.client.sessions.prompt(id, opts);
      return { ok: true, outputOffset: delivered.outputOffset, afterSeq: delivered.afterSeq };
    } catch (err) {
      return { ok: false, ...this.remoteRefusal(err, "session-control", true) };
    }
  }

  async interrupt(id: string): Promise<InterruptOutcome> {
    const gate = await gateOperation(this.app, this.hostId, "session-control");
    if (!gate.ok) {
      return { ok: false, status: gate.code === "unreachable" ? 503 : 501, error: gate.message };
    }
    try {
      await this.client.sessions.interrupt(id);
      return { ok: true };
    } catch (err) {
      return { ok: false, ...this.remoteRefusal(err, "session-interrupt", true) };
    }
  }

  async waitOutput(id: string, req: WaitOutputRequest): Promise<WaitOutputOutcome> {
    const deadline = Date.now() + req.timeoutMs;
    // The cursor the NEXT chunk resumes from. Chunk 1 uses the caller's own
    // (possibly absent: "only output from now on"); each later chunk resumes
    // exactly where the previous one stopped, so nothing printed between two
    // requests is lost. (A match split across that exact boundary can be
    // missed — milliseconds wide, and the price of not holding one request
    // open for the whole wait.)
    let cursor = req.afterOffset;
    for (;;) {
      if (req.signal.aborted) return { aborted: true };
      const remaining = deadline - Date.now();
      if (!req.alive()) {
        return { matched: false, gone: true, outputOffset: cursor ?? 0 };
      }
      if (remaining <= 0) {
        return { matched: false, timedOut: true, outputOffset: cursor ?? 0 };
      }
      let chunk;
      try {
        chunk = await this.client.sessions.waitOutput(id, {
          match: req.match,
          regex: req.regex,
          timeoutMs: Math.min(remaining, REMOTE_WAIT_CHUNK_MS),
          ...(cursor !== undefined ? { afterOffset: cursor } : {}),
          // Resolved on the owning host; an agent that predates it drops it.
          ...(req.afterSeq !== undefined ? { afterSeq: req.afterSeq } : {}),
        });
      } catch (err) {
        return { failed: true, ...this.remoteRefusal(err, "session-control", false) };
      }
      if ("notRunning" in chunk) return { notRunning: true };
      if ("matched" in chunk && chunk.matched) return chunk;
      if ("gone" in chunk) return chunk;
      // This chunk elapsed with no match: carry on from where it stopped.
      cursor = chunk.outputOffset;
    }
  }

  /**
   * A failed remote call, as the status/message `sessions.prompt` and
   * `sessions.wait_for_output` reply with. The agent answers its own refusals
   * as HTTP 422 carrying `{status, error}` (a 4xx, because the request client
   * discards the body of a 5xx); a 404 is an agent build too old to have the
   * route at all; anything else is a rejection or an unreachable host.
   */
  private remoteRefusal(
    err: unknown,
    op: string,
    mutating: boolean,
  ): { status: number; error: string } {
    // #2637 — the channel closed after the request was sent: for a MUTATING call
    // (a prompt) the host may have acted on it. Say so explicitly; "unreachable"
    // invites the calling agent to retry, which types the prompt twice. A read
    // (wait-output, transcript) has nothing to double, so it falls through to the
    // plain unreachable answer below.
    if (mutating && isOutcomeUnknown(err)) {
      return {
        status: 502,
        error:
          slowHostDetail(err) === undefined
            ? `the connection to the session's host was lost after the request was sent, so the ${op} request MAY HAVE BEEN DELIVERED (outcome unknown); check the session's output before sending it again`
            : unknownOutcomeText(`the ${op} request`, slowHostDetail(err)),
      };
    }
    if (err instanceof HostRequestError) {
      if (err.statusCode === 404) {
        return { status: 501, error: unsupportedOperation(this.hostId, op).message };
      }
      if (err.statusCode === 422) {
        try {
          const parsed = JSON.parse(err.body) as { status?: unknown; error?: unknown };
          if (typeof parsed.status === "number" && typeof parsed.error === "string") {
            return { status: parsed.status, error: parsed.error };
          }
        } catch {
          // fall through to the generic rejection below
        }
      }
      return {
        status: 502,
        error: `the session's host rejected the request (HTTP ${err.statusCode})`,
      };
    }
    return { status: 502, error: slowHostDetail(err) ?? "the session's host is unreachable" };
  }

  createWorktree(
    cwd: string,
    baseRef: string,
    seed: string,
    branchName?: string,
    opts?: WorktreeIncludeOpts,
  ): Promise<CreateWorktreeResult> {
    return this.changedWorktrees(
      "worktree create",
      this.client.git.createWorktree(cwd, baseRef, seed, branchName, opts),
    );
  }

  checkoutBranchWorktree(
    cwd: string,
    branch: string,
    opts?: WorktreeIncludeOpts,
  ): Promise<CheckoutWorktreeResult> {
    return this.changedWorktrees(
      "worktree checkout",
      this.client.git.checkoutBranchWorktree(cwd, branch, opts),
    );
  }

  removeWorktree(worktreePath: string, parentCwd?: string): Promise<boolean> {
    return this.changedWorktrees(
      "worktree remove",
      this.client.git.removeWorktree(worktreePath, parentCwd),
    );
  }

  syncWorktree(worktreePath: string, branch: string): Promise<boolean> {
    return this.mutating("worktree sync", this.client.git.syncWorktree(worktreePath, branch));
  }

  resumeTaskWorktree(
    cwd: string,
    branchName: string,
    opts?: { fromOrigin?: boolean; unsigned?: boolean },
  ): Promise<WorktreeResult | null> {
    return this.changedWorktrees(
      "worktree resume",
      this.client.sessions.resumeTaskWorktree(cwd, branchName, opts),
    );
  }

  listTaskWorktreeDirs(cwd: string): Promise<string[]> {
    return this.client.sessions.taskWorktreeDirs(cwd);
  }

  listLeftoverWorktrees(cwd: string, name?: string): Promise<LeftoverFolder[]> {
    return this.client.git.leftoverWorktrees(cwd, name);
  }

  removeLeftoverWorktree(cwd: string, name: string, force: boolean): Promise<LeftoverRemoveResult> {
    return this.changedWorktrees(
      "worktree remove",
      this.client.git.removeLeftoverWorktree(cwd, name, force),
    );
  }

  stashSeed(id: string, seed: string): Promise<void> {
    return this.mutating("seed stash", this.client.sessions.stashSeed(id, seed));
  }

  resolvePendingPromote(id: string, decision: PromoteDecision): Promise<boolean> {
    return this.mutating("promote decision", this.client.sessions.pendingPromote(id, decision));
  }

  removeWorktreeIfClean(worktreePath: string, parentCwd?: string): Promise<RemoveIfCleanResult> {
    return this.changedWorktrees(
      "worktree remove",
      this.client.git.removeWorktreeIfClean(worktreePath, parentCwd),
    );
  }

  pruneWorktrees(
    cwd: string,
    orphanPaths: string[],
    finishRemovalPaths?: string[],
  ): Promise<PruneWorktreesResult> {
    return this.changedWorktrees(
      "worktree prune",
      this.client.git.pruneWorktrees(cwd, orphanPaths, finishRemovalPaths),
    );
  }

  clearOrphanedTaskWorktree(
    cwd: string,
    worktreePath: string,
    branchName: string,
    opts: { abandonedBranchNames?: readonly string[] } = {},
  ): Promise<ClearOrphanedTaskWorktreeResult> {
    return this.changedWorktrees(
      "worktree clear",
      this.client.git.clearOrphanedTaskWorktree(
        cwd,
        worktreePath,
        branchName,
        opts.abandonedBranchNames,
      ),
    );
  }

  deleteBranch(
    cwd: string,
    name: string,
    opts?: { force?: boolean; fromSubdirectory?: boolean },
  ): Promise<DeleteBranchResult> {
    return this.mutating(
      "branch delete",
      this.client.git.deleteBranch(cwd, name, opts?.force, opts?.fromSubdirectory),
    );
  }

  checkoutBranch(cwd: string, branch: string): Promise<GitBranchOpResult> {
    return this.mutating("branch checkout", this.client.git.checkout(cwd, branch));
  }

  createBranch(
    cwd: string,
    name: string,
    startPoint: string,
    opts?: { checkout?: boolean },
  ): Promise<GitBranchOpResult> {
    return this.mutating(
      "branch create",
      this.client.git.branchCreate(cwd, name, startPoint, opts?.checkout),
    );
  }

  rebaseBranch(cwd: string, onto?: string): Promise<GitBranchOpResult> {
    return this.mutating("rebase", this.client.git.rebase(cwd, onto));
  }

  pullBranch(
    cwd: string,
    branch: string,
    expectedWorktree: string | null,
  ): Promise<GitBranchOpResult> {
    return this.mutating("branch pull", this.client.git.branchPull(cwd, branch, expectedWorktree));
  }

  removeListedWorktree(
    cwd: string,
    worktreePath: string,
    opts?: { force?: boolean },
  ): Promise<RemoveListedWorktreeResult> {
    return this.changedWorktrees(
      "worktree remove",
      this.client.git.removeListedWorktree(cwd, worktreePath, opts?.force),
    );
  }

  pruneWorktreeMetadata(cwd: string): Promise<{ pruned: boolean }> {
    return this.changedWorktrees("worktree prune", this.client.git.pruneWorktreeMetadata(cwd));
  }

  exportWorktreeState(cwd: string): Promise<ExportWorktreeStateResult> {
    return this.client.git.exportWorktreeState(cwd);
  }

  importWorktreeState(opts: ImportWorktreeStateOptions): Promise<ImportWorktreeStateResult> {
    return this.changedWorktrees("worktree import", this.client.git.importWorktreeState(opts));
  }

  async listWorktrees(
    cwd: string,
    opts?: { fromSubdirectory?: boolean },
  ): Promise<GitWorktreeInfo[] | null> {
    const listed = opts?.fromSubdirectory
      ? await this.client.git.worktreesFromSubdirectory(cwd)
      : await this.client.git.branches(cwd);
    return listed?.worktrees ?? null;
  }

  // #760 — mirrors LocalBackend's own pair exactly, over the wire. `null`
  // is a genuine 200 response (`{ content: null }`) from the peer's own
  // /internal/task-review-findings — never confused with a thrown
  // HostRequestError, which `sessions.readTaskReviewFindings` (and this
  // method) let propagate unchanged. That distinction is what keeps a
  // version-skew 404 (the route doesn't exist on an old peer build) from
  // ever being misread as "the findings file is absent" — see the
  // interface doc comment above.
  readTaskReviewFindings(taskId: number, round: number): Promise<string | null> {
    return this.client.sessions.readTaskReviewFindings(taskId, round);
  }

  deleteTaskReviewFindings(taskId: number, round: number): Promise<void> {
    return this.mutating(
      "deleteTaskReviewFindings",
      this.client.sessions.deleteTaskReviewFindings(taskId, round),
    );
  }

  // #778 — reuses the existing `/internal/config` route (issue #247/roadmap
  // 7.4), which already returns `sessionsDir` for exactly this purpose —
  // no new route needed. Deliberately uncached: a review-agent spawn or a
  // worker seed happens once per round/claim, not once per reconcile tick,
  // so the request volume this adds is proportional to real work, not sweep
  // frequency. A cached value would also risk staleness across a remote
  // host redeploy that changes its own SESSIONS_DIR — the primary process
  // doesn't restart when a peer does, so a stale cache entry would silently
  // outlive the value it cached. Throws on any config.read() failure
  // (unreachable host, version-skewed peer, ...) — callers decide the
  // fallback, this method doesn't guess one.
  async resolveSessionsDir(): Promise<string> {
    const config = await this.client.config.read();
    return config.sessionsDir;
  }

  readTaskCommitTitle(taskId: number): Promise<string | null> {
    return this.client.sessions.readTaskCommitTitle(taskId);
  }

  readTaskRereviewRequest(taskId: number, key: number): Promise<string | null> {
    return this.client.sessions.readTaskRereviewRequest(taskId, key);
  }

  readTaskCiUnfixable(taskId: number, headSha: string): Promise<string | null> {
    assertFullSha(headSha);
    return this.client.sessions.readTaskCiUnfixable(taskId, headSha);
  }
}

/** Resolve the backend that owns sessions for `hostId` — `"local"` (and,
 * defensively, any falsy/undefined hostId from a pre-#26 row) is served
 * in-process via `app.pty`; everything else is a RemoteHostClient reached
 * over HTTP. Never throws for an unknown remote hostId itself — the first
 * call against the returned backend will (via getRemoteHostClient), which
 * is where callers already handle failure (skip-on-unreachable, spawn
 * rollback, etc). */
export function resolveBackend(app: FastifyInstance, hostId: string): SessionBackend {
  if (!hostId || hostId === LOCAL_HOST_ID) return new LocalBackend(app);
  return new RemoteBackend(app, hostId);
}

/**
 * Issue #4009 — relays a worktree's state (HEAD + uncommitted non-ignored
 * changes) from `sourceCwd` on the source backend to a new Mullion-managed
 * worktree under `targetCwd` on the target backend. Nothing is pushed to git.
 *
 * The source branch is returned separately from the branch created by import.
 */
export async function relayWorktreeState(
  source: SessionBackend,
  sourceCwd: string,
  target: SessionBackend,
  targetCwd: string,
  opts: { seed?: string; branchName?: string } = {},
): Promise<
  | (Extract<ImportWorktreeStateResult, { ok: true }> & { sourceBranch: string | null })
  | (Extract<ExportWorktreeStateResult, { ok: false }> & { stage: "export" })
  | (Extract<ImportWorktreeStateResult, { ok: false }> & { stage: "import" })
> {
  const exported = await source.exportWorktreeState(sourceCwd);
  if (!exported.ok) return { ...exported, stage: "export" };
  const imported = await target.importWorktreeState({
    cwd: targetCwd,
    bundle: exported.bundle,
    headSha: exported.headSha,
    branch: exported.branch,
    hasSnapshot: exported.hasSnapshot,
    seed: opts.seed,
    branchName: opts.branchName,
  });
  return imported.ok
    ? { ...imported, sourceBranch: exported.branch }
    : { ...imported, stage: "import" };
}

// #778 — the shared fallback every `resolveSessionsDir()` caller uses. On
// any failure to resolve the OWNING host's own sessionsDir (unreachable
// host, a version-skewed peer with no `/internal/config`, ...), falls back
// to the primary's own local path rather than throwing — that degrades to
// today's (wrong-for-remote, but at least non-crashing) behavior instead of
// stranding whatever spawn/re-seed was about to happen. Never seeds an
// obviously-unwritable path by silently swallowing the error either: always
// logs. `logContext` lets each call site attach its own identifiers
// (taskId, hostId, ...) without this helper needing to know their shape.
export async function resolveSessionsDirWithFallback(
  app: FastifyInstance,
  backend: SessionBackend,
  logContext: Record<string, unknown>,
): Promise<string> {
  try {
    return await backend.resolveSessionsDir();
  } catch (err) {
    app.log.warn(
      { err, ...logContext },
      "session-backend: failed to resolve the owning host's own sessionsDir — falling back to the primary's local path (wrong for a remote host whose SESSIONS_DIR differs)",
    );
    return app.pty.sessionsDir;
  }
}
