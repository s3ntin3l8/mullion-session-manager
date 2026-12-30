import type { SessionGithubRole } from "./session-github-role.js";
import type { TerminalPalette } from "./terminal-query-reply.js";
import type { UsageRoundReason } from "../shared/api-types/tasks.js";
import type { PlacementTarget } from "./placement.js";
import type { BuildHandoffSeedInput } from "./session-handoff.js";
import type { projects, sessions } from "../db/schema.js";

// Issue #271 — the launcher's opt-in "isolate this session" toggle: when
// present, the session is created inside a fresh worktree instead of
// `cwd ?? project.cwd` directly. `baseRef` is the base-ref picker's chosen
// value (the roadmap's "picker, not one hardcoded rule" for the interactive
// path — see git-worktree.ts). `branchName` is optional; when omitted, a
// branch name is derived from a generated seed.
export interface WorktreeIntent {
  baseRef?: string;
  branchName?: string;
  /** Check out an existing branch via `git worktree add --force`. Mutually
   * exclusive with `baseRef` (which creates a new branch). */
  branch?: string;
}

// Field-for-field mirror of routes/sessions.ts's `createSessionSchema`
// (the Fastify JSON-schema validator for POST /api/sessions' body). The two
// live in different files — this interface here so createSessionRecord and
// its Task Master callers get real typing, the JSON schema there so Fastify
// can validate the wire body before this function ever sees it — and
// nothing enforces they stay in sync: adding a field to one without the
// other either silently drops it (schema only) or lets an unvalidated field
// through (type only). Update both together.
export interface CreateSessionBody {
  projectId: number;
  command: string;
  // #2528 — see createSessionSchema's `palette` (routes/sessions.ts).
  palette?: TerminalPalette;
  name?: string;
  // #9 — settable at creation, not just via a later PATCH. Without this, a
  // caller that wants a name to survive a live OSC title update (issue #69)
  // has to create, THEN immediately PATCH — a window in which the agent's
  // own title could already have overwritten it. See `sessions.nameLocked`
  // (schema.ts) for the column's own default-false rationale; this lets a
  // caller opt into the opposite up front.
  nameLocked?: boolean;
  // Overrides the parent project's cwd for this session only — e.g. a
  // launcher/action (src/services/project-config.ts) targeting a monorepo
  // subdirectory. Falls back to the project's own cwd when omitted. Ignored
  // when `worktree` is present — the worktree's own path is the effective
  // cwd in that case.
  cwd?: string;
  // "dock" for a session spawned from a project's dock controls (see
  // GET /api/projects/:id/dock) rather than a normal launcher/manual
  // session — lets the client keep dock terminals out of the regular
  // per-project session list. Defaults to "terminal" (the schema default).
  kind?: "terminal" | "dock";
  // #2494 — the dock control this `kind: "dock"` session was launched from.
  dockControlId?: string;
  worktree?: WorktreeIntent;
  // Issue #1951 — "give this session its own fresh worktree", with the base
  // ref and branch name chosen by the SERVER on the host the session is
  // placed on (resolveHostBaseRef + a generated `mullion/child-…` branch).
  // `worktree` needs the caller to name a baseRef — which, for a targeted
  // spawn (`target`), is not knowable until placement has picked the host,
  // and a SHA resolved on the wrong machine is not on the clone that cuts
  // the worktree. Mutually exclusive with `worktree` and with `cwd`
  // (checked by the route): a caller-supplied cwd would be the repo the
  // worktree is cut from, and the child-cwd containment check does not
  // run for a worktree.
  isolate?: boolean;
  // #4621 — the part of the parent's feature build this child is given.
  part?: string;
  // Issue #1951 — the wire spelling of `CreateSessionParams.target`: run the
  // session on THIS host id, or on any host of THIS platform. At most one of
  // the two (the route rejects both); the route turns it into `target`.
  targetHostId?: string;
  targetPlatform?: string;
  // Issue #2237 — apply the "auto" placement policy to THIS launch only,
  // whatever the project's stored mode is (the project row is never
  // written). Mutually exclusive with `targetHostId`/`targetPlatform` (the
  // route) and `hostId` (createSessionRecord).
  placement?: "auto";
  // When true, a preview worktree created for this session is periodically
  // synced to the branch's latest commit via `git reset --hard`. Set by
  // the frontend based on the dock control's worktreeRefresh config.
  worktreeRefresh?: boolean;
  // When true, append the agent's skip-permissions flag (e.g.
  // --dangerously-skip-permissions, --auto) so the CLI skips permission
  // prompts. Default false.
  skipPermissions?: boolean;
  // #2211 — see CreateSessionOptions.promptsOn.
  promptsOn?: boolean;
  // Phase 5 (Track B, issue #193 5.3b) — set only by the sessions.spawn_child
  // control-socket op (control-socket.ts), which stamps it from the caller's
  // OWN pinned session id, never from a request body it forwards verbatim.
  // A direct full-scope POST /api/sessions caller may also set this
  // explicitly (see createSessionRecord's validation below) — the socket op
  // is the narrow, session-scoped path to the same outcome, not the only one.
  parentSessionId?: number;
  // Issue #1624 — advisory placement hint for the frontend (see
  // sessions.openHint in db/schema.ts). Only meaningful with parentSessionId.
  open?: "right" | "below";
  // Issue #822 — extra env vars for this session's launch, on top of
  // whatever a dock control (project-config.ts's normalizeRawControl) or
  // direct caller supplies. Persisted to sessions.env (schema.ts) so a
  // re-bootstrap on reattach after a Mullion restart reproduces the same
  // launch plan — see that column's own doc comment. Applied in
  // launch-plan.ts's buildLaunchPlan BEFORE every Mullion-owned env write
  // (shell integration, the MULLION_* vars, SSH_AUTH_SOCK, hook-adapter
  // envAdditions), so none of those can be overridden by it — enforced by
  // reserved-key rejection at the dock-config write path, not here.
  env?: Record<string, string>;
  // Issue #957 — the model to set on the spawned session: opencode's
  // `provider/model`, or the bare `--model` value for Claude Code, Codex or
  // agy (issue #1408). Ignored for every other command. For Task Master,
  // set by task-claim.ts / task-reconciler.ts after running
  // resolveOpenCodeModel / resolveCliModel; for the public UI, callers
  // typically leave this unset so the settings default (or the CLI's own
  // fallback) applies. An explicit value is validated by the route (issue
  // #1423) before it reaches here — see task-model-resolve.ts's
  // explicitModelError.
  model?: string;
  // Issue #958 — opencode's `small_model` config key (lightweight tasks
  // like title generation). Same threading posture as `model` above.
  smallModel?: string;
  // A caller-supplied first-turn prompt, RAW and NOT YET translated — same
  // public name and meaning as the promote route's own `seedPrompt` body
  // field (that route has its own separate schema; this is
  // POST /api/sessions' first prompt-delivery affordance). Deliberately
  // NOT the same thing as CreateSessionParams.seedPrompt below despite the
  // identical name: that one is a resolved, ALREADY-DECIDED "deliver as
  // context only" value computed by this interface's own route handler
  // (routes/sessions.ts), which destructures this field out of the request
  // body before ever constructing a CreateSessionParams — the two never
  // coexist on the same object. See that handler for the
  // commandSupportsSeed-gated translation.
  seedPrompt?: string;
}

/** The branches Mullion cuts for `isolate`d children. */
export const CHILD_BRANCH_PREFIX = "mullion/child-";

export type CreateSessionParams = CreateSessionBody & {
  // #4621 — resolves the base of an `isolate`d child's worktree on the host it
  // is placed on, instead of the default branch, and the row of `part`.
  isolateBase?: (
    hostId: string,
    cwd: string,
  ) => Promise<{ ok: true; baseRef: string } | { ok: false; detail: string }>;
  partId?: number;
  // Issue #3555 — branch-preview.ts only: the port allocated for a branch
  // preview's dev server, delivered as `PORT` in the session's environment.
  // `PORT` is a reserved env key (session-env-keys.ts: it is a server-identity
  // var buildSessionEnv() scrubs), so it cannot travel in `env`; this typed
  // field is the one exemption, set after the reserved-key check and then
  // persisted with the rest of sessions.env so a reattach replays it. Like
  // initialPrompt below, NOT part of CreateSessionBody: POST /api/sessions's
  // schema (additionalProperties: false) never lets a caller set it.
  previewPort?: number;
  // Task Master only (task-claim.ts/task-reconciler.ts) — a prompt to start
  // the spawned agent's first turn with, see pty-manager.ts's
  // CreateSessionOptions.initialPrompt for the full delivery chain.
  // Deliberately NOT part of CreateSessionBody above (or routes/sessions.ts's
  // createSessionSchema, which mirrors it field-for-field — see that
  // interface's own doc comment): an ordinary caller of POST /api/sessions
  // never gets to set this, since
  // createSessionRecord's internal Task Master callers invoke it directly as
  // a TS function, bypassing route body validation entirely — the public
  // launcher/promote flows have no equivalent of an unattended "first turn."
  initialPrompt?: string;
  // Issue #678 — the context-only seed prompt: stashed for a hook-based
  // agent's SessionStart `additionalContext` or opencode's static
  // `instructions` file, never submitted as an argv turn. This is the
  // RESOLVED value, already decided by a route handler — NOT the same
  // thing as CreateSessionBody.seedPrompt above despite the identical
  // name, which is that field's raw, untranslated caller input. Two
  // callers construct this today, both via their own commandSupportsSeed
  // gate deciding between this field and `initialPrompt` above: the
  // promote route (POST /api/sessions/:id/promote's own `seedPrompt` body
  // field) and, since the spawn_child_session fix, POST /api/sessions
  // itself (which destructures CreateSessionBody.seedPrompt out of the
  // request body before ever building this object — the two fields never
  // coexist on the same value). See stashSeed's own doc comment
  // (pty-manager.ts) for why this is stashed BEFORE spawn() is called, not
  // after — that ordering is the actual race fix this issue is about.
  seedPrompt?: string;
  // Issue #271 follow-up — routes/sessions.ts's promote handler, when
  // opencode-session-transfer.ts already imported the source session's full
  // conversation history into this new session's own worktree cwd. Also NOT
  // part of CreateSessionBody, same posture as initialPrompt/seedPrompt
  // above. See SessionBackend.spawn's own doc comment for why this is
  // local-only for now.
  resumeAgentSessionId?: string;
  // Issue: per-project briefing storage (a follow-up PR) — resolved here,
  // on the primary (where the DB lives), and threaded through spawn() below
  // the same way seedPrompt is. Also NOT part of CreateSessionBody: no
  // public route sets this yet. See CreateSessionOptions.briefingOverride's
  // own doc comment (pty-manager.ts) for the full multi-host reasoning.
  briefingOverride?: string;
  // PR-5 — see CreateSessionOptions.projectSkill/projectReviewerAgent's own
  // doc comments (pty-manager.ts). Same "not part of CreateSessionBody, no
  // public route sets these directly" posture as briefingOverride above —
  // the producer below resolves them from project_tooling itself.
  projectSkill?: string;
  projectReviewerAgent?: string;
  // Issue #957 — see CreateSessionBody.model above. NOT part of
  // CreateSessionBody: only Task Master / internal callers ever set
  // this (it must be resolved on the primary, see briefingOverride's
  // own comment for the same multi-host reasoning).
  model?: string;
  // Issue #958 — same posture as `model` above, for opencode's
  // `small_model` config key.
  smallModel?: string;
  // Set ONLY by the Task Master spawn sites (task-claim.ts's
  // dispatchClaimedTask/dispatchQueuedRetry, task-reconciler.ts's spawnReviewAgentNow,
  // task-reseed.ts's reseedTaskIfSessionExited) to signal "this session is
  // an unattended Task Master agent." Threaded all the way through to the
  // opencode and codex adapters' HookAdapterContext.taskId, which use a
  // positive value to deny superpowers skills that gate on a human in the
  // loop (brainstorming / writing-plans / finishing-a-development-branch). See
  // CreateSessionOptions.taskId's own doc comment (pty-manager.ts) for the
  // full rationale for the launch-time behaviour. It is ALSO persisted, as
  // sessions.task_id (#2804), so a sweep can tell a task's session from a
  // human's; the launch-time behaviour still reads the in-memory value. Not
  // part of CreateSessionBody, no public route sets this — same posture as
  // briefingOverride/projectSkill above.
  taskId?: number;
  // Launch with the background CPU/IO constraints (a child session). Not part
  // of CreateSessionBody: POST /api/sessions derives it from parentSessionId,
  // and a relaunch from a row derives it from the stored column.
  background?: boolean;
  // Issue #1724 / roadmap 8.10 — "this session is unattended" (a Task Master
  // worker or reviewer), which is what the placement policy scores on: an
  // unattended session gets NO local bonus, because the goal is to drain the
  // primary onto the least-loaded eligible machine. An interactive session
  // is local-PREFERRED, because terminal latency matters to a human.
  //
  // NOT part of CreateSessionBody: no public route sets it — the placement
  // mode is the project's opt-in, and the unattended/interactive distinction
  // is a property of the CALLER (Task Master spawn sites), not of the user.
  // Same posture as `taskId` above.
  unattended?: boolean;
  // #2246 — which GitHub identity the session's own git/gh acts as, for a
  // session with a `taskId`: the review agent is `"reviewer"` (read-only,
  // reviewer App first), every other Task Master session is a `"worker"`
  // (the default). Without a `taskId` the session is manual (the user's
  // account) unless it is a child, which takes its parent's role (#4628). Same
  // posture as `taskId`: set by the spawn sites, never a route.
  taskRole?: "worker" | "reviewer";
  // #4628 — the GitHub role this session takes over from the one it replaces
  // (restore, handoff, promote). Never a route's input: unset, the role follows
  // from `taskId`/`parentSessionId` (session-github-role.ts).
  githubRole?: SessionGithubRole;
  // Issue #4176 — what spawned this task session, stored on its `session_usage`
  // row. Set by every spawn site that passes `taskId`.
  roundReason?: UsageRoundReason;
  // Issue #1724 / roadmap 8.10 — "this session MUST run on this host",
  // bypassing the placement policy entirely.
  //
  // For a session that has to be where ANOTHER session is: the reviewer and
  // the rebase worker read the task's worktree, so they must run on the host
  // that holds it — the host its worker session was placed on. Scoring them
  // independently would put the reviewer on a different machine from the
  // diff it is supposed to read.
  //
  // NOT part of CreateSessionBody: no public route takes it from a client.
  // Server-side callers that already know the host set it — Task Master, and
  // `promote_to_worktree` (#1958), which pins the replacement to the host its
  // worktree was cut on.
  hostId?: string;
  // Issue #1724 — WHY the session is on that host, when the caller decided
  // it (Task Master's claim path, and the promote route, decide the host
  // before the worktree is cut, so the two cannot disagree). The row records it, so the
  // decision can be explained rather than re-derived.
  placementReason?: string;
  // Issue #1951 — "this session MUST run on a host matching this" (a host id
  // or a platform), where `hostId` above is "run on THIS host, no questions
  // asked". Unlike `hostId`, a target goes through the placement policy's
  // eligibility rules (online, not drained, has the project — `hostCwds`)
  // and is REFUSED (`no-target-host`) when nothing matches, rather than
  // falling back to the project's host.
  //
  // Public: `POST /api/sessions` exposes it as `targetHostId` /
  // `targetPlatform`, and `sessions.spawn_child` forwards it from a session
  // scope. Mutually exclusive with `hostId`.
  target?: PlacementTarget;
  // Issue #1964 — "this session OWNS the worktree it runs in": recorded on the
  // row so it can be reclaimed once the session ends. For a worktree the
  // caller cut ITSELF and passes as `cwd` (`promote_to_worktree`); a worktree
  // created here (`worktree: {baseRef}`, `isolate`) is recorded without this.
  //
  // NOT part of CreateSessionBody: no public route sets it.
  ownedWorktree?: { branch: string; repoCwd: string };
  // Issue #3990 — set only by POST /api/sessions/:id/handoff. Persisted on
  // the new row so its session-scoped control-socket token may read the
  // source session's transcript (read-only, transcript only, not inherited).
  // NOT part of CreateSessionBody: no public route sets it.
  transcriptSourceSessionId?: number;
  /** Targeted continue: import the source checkout inside the create rollback scope. */
  worktreeHandoff?: {
    sourceHostId: string;
    sourceCwd: string | null;
    seedInput: BuildHandoffSeedInput;
    promptDelivery: "initialPrompt" | "seedPrompt";
  };
};

export type CreateSessionResult =
  | {
      ok: true;
      row: typeof sessions.$inferSelect;
      project: typeof projects.$inferSelect;
      // Hermes review, PR #538 — echoes SessionBackend.spawn's own
      // SpawnResult so Task Master callers (task-claim.ts) can tell whether
      // an `initialPrompt` they sent was actually honored, rather than
      // trusting their own request-time guess (which a version-skewed
      // remote agent can silently defeat — see SpawnResult's own doc
      // comment). `undefined` when no `initialPrompt` was requested at all.
      initialPromptApplied?: boolean;
    }
  | { ok: false; reason: "unknown-project" }
  // `detail` (issue #677) — the actual reason a worktree creation call
  // failed (e.g. "branch already exists"), forwarded from
  // CreateWorktreeResult so routes/sessions.ts's error response can surface
  // it instead of one hardcoded generic message. Mirrors task-claim.ts's
  // own ClaimTaskOutcome.detail field, which routes/tasks.ts already reads
  // straight through — that route needs no change for this.
  | { ok: false; reason: "worktree-failed"; detail?: string }
  | { ok: false; reason: "handoff-source-not-a-repo"; detail: string }
  // `detail` (issue #988) — the classified spawn error message (e.g. "cwd
  // does not exist: ..." from pty-manager.ts's bootstrapMaster, rather than
  // the misleading raw "spawn systemd-run ENOENT"), so callers that log a
  // spawn failure (task-reseed.ts) can say what actually happened.
  | {
      ok: false;
      reason: "spawn-failed";
      detail?: string;
      /** The host was unreachable or busy, so trying again can help. */
      hostTransient?: boolean;
    }
  // Issue #2621 — an in-flight mutation over the outbound channel whose connection
  // closed, so whether the spawn or worktree operation executed on the host is unknown.
  | { ok: false; reason: "outcome-unknown"; detail?: string; sessionId?: number }
  // Phase 5 (Track B, issue #193 5.3b) — parentSessionId validation
  // failures, all clean 4xx per the roadmap's security guardrails for
  // sessions.spawn_child (never a 500).
  | { ok: false; reason: "unknown-parent" }
  | { ok: false; reason: "parent-wrong-project" }
  | { ok: false; reason: "parent-is-child" }
  | { ok: false; reason: "cwd-outside-project" }
  // Issue #1724 — the session was pinned to a host the project is not on,
  // and the caller supplied no directory of its own. There is nowhere for
  // it to run: the project's own path does not exist on that host.
  | { ok: false; reason: "host-unknown-project"; detail?: string }
  // Issue #1951 — a targeted spawn (`params.target`) found no host that is
  // eligible AND matches. `detail` names only the target the caller asked
  // for, never the rest of the fleet. Issue #2241 — also an Auto launch that
  // the project's platform flag leaves no host for (`detail` names the flag).
  | {
      ok: false;
      reason: "no-target-host";
      detail: string;
      /** Issue #4885 — the named host lacks this CLI. */
      missingCli?: { hostId: string; cli: string };
    }
  // Lazy checkout materialization — placement chose a host the project has no
  // checkout on yet; the clone job is running (or was just started). No session
  // row exists. POST /api/sessions answers 202 and the launcher re-submits once
  // the job is done; every other caller treats it as a refusal.
  | { ok: false; reason: "preparing-checkout"; projectId: number; hostId: string; detail: string }
  | { ok: false; reason: "child-cap-exceeded" }
  // #4629 — no worker slot for a feature build's part child; the part waits.
  | { ok: false; reason: "no-free-slot"; detail: string }
  // #4436 — killed before the launch finished: nothing is left running, and the
  // row stays `killed`.
  | { ok: false; reason: "killed-during-launch"; detail: string; sessionId: number }
  // Issue #2569 — the chosen host's agent does not negotiate an operation or a
  // launch option this launch needs, so starting it there would silently drop
  // the field. `detail` names the host and the missing option and points at
  // the host's Update action. Refused before any worktree or process exists.
  | { ok: false; reason: "host-unsupported"; detail: string }
  | { ok: false; reason: "host-awaiting-approval"; detail: string }
  // Issue #4351 — the host is held while its agent is updated.
  | { ok: false; reason: "host-updating"; detail: string }
  // Issue #3588 — a dock session's setup recipe failed or timed out, so its
  // command was not run. `detail` names the outcome and carries the log's tail.
  | { ok: false; reason: "setup-failed"; detail: string }
  // Hermes review, this PR — validated here (not just dock-config.ts's write
  // path), so a direct full-scope `POST /api/sessions` caller carrying `env`
  // is bound by the same reserved-key rules as a dock control. See
  // session-env-keys.ts's own comment for why this is the required second
  // enforcement point, not a redundant one.
  | { ok: false; reason: "reserved-env-key"; detail: string }
  // Issue #1951 — contradictory placement/worktree options. Re-validated
  // HERE, not just in POST /api/sessions, for the same reason `env` and
  // `parentSessionId` are: createSessionRecord has non-HTTP callers (Task
  // Master) and would otherwise silently prefer one option over the other.
  | { ok: false; reason: "invalid-options"; detail: string }
  // Issue #1223 — the insert below hit `sessions_stack_identity_unique`
  // (schema.ts), the DB-level partial-unique-index guard for a
  // `docker-stack:<composeProject>` session's identity. This is the ONLY
  // caller-visible reason this variant can ever be returned: the index's
  // `WHERE` clause is scoped to exactly `kind = 'dock' AND status = 'active'
  // AND name LIKE 'docker-stack:%'`, so no other insert (a
  // `docker-logs:<containerName>` row, a plain terminal session, ...) can
  // ever trigger it — see the index's own doc comment in schema.ts.
  // Deliberately NOT resolved here: whether the conflicting row is a live
  // reuse candidate or a stale dead-process row requires the same
  // `app.pty.isMasterAliveState(...)` liveness check `findActiveStackSession`
  // already trusts (sessions.status records intent, not live process
  // state — AGENTS.md's session-model invariant), and that check belongs
  // in the caller that actually holds `withStackLock` (project-docker.ts's
  // `startStackSession`), not buried in this generic helper.
  | { ok: false; reason: "unique-conflict" };

export type ProjectRow = typeof projects.$inferSelect;
export type StepFailure = { ok: false; result: CreateSessionResult };
export type Step<T> = ({ ok: true } & T) | StepFailure;
