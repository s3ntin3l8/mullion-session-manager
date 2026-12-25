// Runtime VALUES (not type-only shapes — see src/shared/types.ts and
// src/shared/ws-protocol.ts for those) shared verbatim between the backend
// and the frontend. Same relocation pattern as those two files: each
// constant below used to be independently declared on both sides of the
// workspace boundary, kept in sync by hand with zero compiler enforcement;
// the physical declaration now lives here, and every former declarer
// re-exports it so no existing import path needed to change.
//
// Because these are runtime values, not types, every consumer's import of
// them (this file's own re-exporters included) must be a plain `import`,
// not `import type` — `@typescript-eslint/consistent-type-imports` only
// forces `import type` for imports used exclusively as types, so an import
// with a genuine runtime use (e.g. iterating TASK_STATUSES, or comparing
// against LOCAL_HOST_ID) is unaffected.

/** `tasks.approvedVia` / the transition's `via` for the follow-up rule (#4170). */
export const AUTO_APPROVED_FOLLOW_UP = "auto-approved-follow-up";

// ---------------------------------------------------------------------------
// db/schema.ts — TASK_STATUSES / TaskStatus
// ---------------------------------------------------------------------------
//
// Phase 6 Task Master (6.9/#233) — the full lifecycle status vocabulary.
// `backlog`/`ready` replace the thin slice's single "pending": `ready` is
// what drag-to-ready (interactive) and the watcher's auto-claim ingest
// (autonomous) both write, so it's the concurrency-cap-gated pickup point;
// `backlog` is the un-picked-up staging column (see task-state.ts for the
// legal transition table and the roadmap's Task Model & Task Board section
// for the backlog->ready->...->done column framing). Free text at the SQL
// level (db/schema.ts's tasks.status column) — this union is the
// TypeScript-side source of truth every backend route/service (and, via
// this file, every frontend consumer, e.g. frontend/src/tasksBoard.ts's own
// exhaustiveness check) imports rather than re-declaring.
export const TASK_STATUSES = [
  "backlog",
  "ready",
  "claimed",
  "in_progress",
  "reviewing",
  "done",
  "failed",
  // A task withdrawn before it was claimed (its issue closed or lost its
  // label): no work was lost, so it is not a failure.
  "cancelled",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

// ---------------------------------------------------------------------------
// services/host-registry.ts — LOCAL_HOST_ID
// ---------------------------------------------------------------------------
//
// The stable identifier every `project.hostId` and session-backend lookup
// keys off for "this same process" (as opposed to a registered remote
// host's id, issue #26) — seeded by the migration as the only host id that
// resolves to the in-process PtyManager (session-backend.ts) rather than a
// RemoteHostClient.
export const LOCAL_HOST_ID = "local";
/** Why a degraded host is degraded when its channel is up and answering but every
 * request slot has been busy for several checks in a row. The server sends it as
 * `healthReason`, and the UI keys its explanation off the same string. */
export const CHANNEL_SATURATED_REASON = "channel saturated";

/** Most entries a project's `hostCwds` map may hold. One number for the create
 * and update schemas (routes/projects.ts), the auto-detect sweep
 * (services/host-checkout-detect.ts) and the Edit project dialog, so they
 * cannot drift apart (issue #2090). */
export const MAX_HOST_CWDS = 32;

// ---------------------------------------------------------------------------
// services/pty-manager.ts / frontend/src/lib/terminalGridSize.ts —
// MAX_TERMINAL_COLS / MAX_TERMINAL_ROWS
// ---------------------------------------------------------------------------
//
// Dock monitor resize-runaway — opening the dock on a project with Docker
// Compose services could grow a dock terminal's grid without bound (observed
// live at ~35,140 cols / ~9,000 rows before the tab locked up): the dock's
// CSS deliberately lets a `.dock-monitor`'s content size propagate up to
// `.dock-body` (see empty-states.css's own comment on `.dock-stack-group`),
// which means a terminal's own rendered content can inflate the size of the
// very container the frontend's fitAddon measures it against next — resize
// bigger -> container measures bigger -> propose an even bigger resize ->
// repeat, with no external trigger needed. pty-manager.ts's own
// MIN_TERMINAL_COLS/ROWS had no upper counterpart, so nothing stopped a
// client-supplied size — corrupted by that loop, or by any other client —
// from reaching the pty unbounded.
//
// Genuinely shared (unlike MIN_TERMINAL_COLS/ROWS, which the frontend only
// ever learns at runtime via the GeometryMessage echo, never at build time):
// the frontend clamps proactively, before ever sending a resize
// (frontend/src/TerminalPane.tsx's applyClampedFit()), specifically so a
// runaway proposal never leaves the tab in the first place; the backend
// clamp (this same value, via pty-manager.ts's clampTerminalSize()) is the
// actual last line of defense against any client, this one included.
//
// Sized with deliberate headroom above any realistic display — a monospace
// cell is roughly 6px wide / 12px tall at the lowest configurable font size
// (settings.ts floors fontSize at 10px), so even an extreme span of three
// stacked/tiled 4K displays (≈11,520px wide or ≈6,480px tall) proposes at
// most ~1,920 cols / ~540 rows, well under these — while staying a
// deliberate, consistent ~9x below the observed runaway's magnitude on both
// axes. Generous, not an absolute guarantee for every conceivable future
// display configuration: if a setup somehow does exceed this, the terminal
// renders at the ceiling rather than growing further — the same graceful-
// degradation posture MIN_TERMINAL_COLS/ROWS's own floor already has.
export const MAX_TERMINAL_COLS = 4000;
export const MAX_TERMINAL_ROWS = 1000;

// ---------------------------------------------------------------------------
// services/session-upload.ts / frontend api/sessions.ts — UPLOAD_IMAGE_EXTENSIONS
// ---------------------------------------------------------------------------
//
// The image types a session upload is verified against (the backend
// magic-byte-checks each). The frontend uses the keys to decide whether a
// file travels under its own image mime or as a generic octet-stream upload,
// so the two sides must agree — if they drifted, an image would silently take
// the generic route and skip the magic-byte check. `as const` keeps the
// backend's switch in matchesMagicBytes honest about the literal keys.
export const UPLOAD_IMAGE_EXTENSIONS = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/gif": ".gif",
  "image/webp": ".webp",
} as const satisfies Record<string, string>;

// Per-file upload ceiling: the routes' bodyLimit and the frontend's own
// pre-flight check (so an oversized file is reported up front instead of
// 413ing as a generic "Upload failed"). Generous enough for a screenshot,
// camera photo, or a typical PDF/log attachment, small enough to keep a
// misbehaving/malicious client from parking an arbitrarily large body on disk.
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

// Ceiling for a worktree state git bundle (export/import between hosts). Kept
// separate from MAX_UPLOAD_BYTES (25 MiB) so ordinary uploads keep their limit.
export const MAX_WORKTREE_BUNDLE_BYTES = 50 * 1024 * 1024;

// ---------------------------------------------------------------------------
// routes/project-docker.ts's stackSessionName() / frontend/src/dock/dockHelpers.ts —
// DOCKER_STACK_SESSION_NAME_PREFIX
// ---------------------------------------------------------------------------
//
// Dock log-streaming resize fix (symptom 3) — a stack-wide action
// (restart/apply/pull-and-restart/rebuild-and-restart/stop) spawns a
// `kind: "dock"` session named `${DOCKER_STACK_SESSION_NAME_PREFIX}
// <composeProject>`, `nameLocked: true` (startStackSession,
// routes/project-docker.ts). That name is a stable, recoverable identity for "is a stack
// action currently running against this compose project" — but the
// frontend's own record of it (Dock.tsx's `ephemeralControls`) was
// component-local `useState`, populated only from the POST response that
// started it, so a workspace switch (which unmounts DockColumn) lost track
// of a still-running action even though the backend session survived
// untouched. Genuinely shared, not hand-synced, so the frontend's own
// reconstruction of an ephemeral control from a live session list can
// recognize this prefix without duplicating the string.
export const DOCKER_STACK_SESSION_NAME_PREFIX = "docker-stack:";

// ---------------------------------------------------------------------------
// db/schema.ts — PLACEMENT_MODES / PlacementMode (issue #1723, roadmap 8.9)
// ---------------------------------------------------------------------------
//
// The placement mode of a project: "pinned" (the default — every session
// under the project runs on the project's own host) or "auto" (an eligible
// host is chosen per session; see services/placement.ts).
//
// Declared HERE rather than in each side that needs it, because four
// places have to agree on this vocabulary: the column's enum, the two JSON
// schemas on the project routes, and the frontend's own type. A typo in
// one of them would silently mean "pinned" — the safe default, which makes
// a typo invisible rather than loud. One declaration, one meaning.
//
// All four read it from here: the first three off the list below, the
// frontend's type off the PlacementMode derived from that same list — so
// none of the four is a separate spelling that could drift from the rest.
export const PLACEMENT_MODES = ["pinned", "auto"] as const;

// The MODE type is DERIVED from the list, never spelled out beside it (the
// TaskStatus/TASK_STATUSES precedent above). Two hand-written spellings of
// one vocabulary can drift, and a drifted pair fails silently: the backend
// would accept a mode the frontend's type does not know, or the other way
// round — with the column's enum and the routes' JSON schemas on the
// backend's side of the split. Deriving makes that impossible by
// construction rather than by discipline, and tsc is what checks it (the
// tsconfig covers src/**, so this line is compiled by the type gate).
//
// Consumers import the type from HERE, not from src/shared/types.ts — one
// import path for the list and the type it yields.
export type PlacementMode = (typeof PLACEMENT_MODES)[number];

// Issue #2241 — the platforms a project's `placementConstraints.platform`
// allow-list may name. The values are `process.platform`'s, as hosts report them.
export const PLACEMENT_PLATFORMS = ["darwin", "linux", "win32"] as const;
export type PlacementPlatform = (typeof PLACEMENT_PLATFORMS)[number];

// Issue #2306 — the host capabilities a host can report (and, in a follow-up, a
// project can require). `android-emulator`, not plain `emulator`: the iOS
// Simulator is an emulator too, and it is `xcode`'s.
export const PLACEMENT_CAPABILITIES = ["xcode", "android-emulator"] as const;
export type PlacementCapability = (typeof PLACEMENT_CAPABILITIES)[number];

// ---------------------------------------------------------------------------
// db/schema.ts — HOST_ROLES / HostRole (issue #2239, epic #2228)
// ---------------------------------------------------------------------------
//
// What a host is FOR. "main" is the primary itself (always `local`, never
// settable on a remote host); "worker" is the default for a remote host;
// "burst" is a host that is not always on (a laptop) — it stays out of
// automatic placement and unattended Task Master, but an explicit target
// (`targetHostId`, a `Host:`/`Platform:` directive) still reaches it. Derived
// from the list like PLACEMENT_MODES, so the column, the route schema and the
// frontend type are one spelling.
export const HOST_ROLES = ["main", "worker", "burst"] as const;
export type HostRole = (typeof HOST_ROLES)[number];

// The roles an operator may SET (`PATCH /api/hosts/:id`): everything but
// "main", which is the primary's and fixed. Derived from HOST_ROLES so a new
// role cannot leave the route schema or the frontend patch type behind.
export const HOST_EDITABLE_ROLES = HOST_ROLES.filter((role) => role !== "main") as Exclude<
  HostRole,
  "main"
>[];
export type HostEditableRole = (typeof HOST_EDITABLE_ROLES)[number];

// db/schema.ts — HOST_IDENTITY_EVENT_KINDS / HostIdentityEventKind (issue #3435)
export const HOST_IDENTITY_EVENT_KINDS = [
  "enrolled",
  "claimed",
  "paired",
  "replaced",
  "revoked",
  "token_rotated",
  "code_minted",
] as const;
export type HostIdentityEventKind = (typeof HOST_IDENTITY_EVENT_KINDS)[number];

// db/schema.ts — AUTOMATION_TOKEN_SCOPES / AutomationTokenScope (issue #3440)
export const AUTOMATION_TOKEN_SCOPES = ["enroll", "repair"] as const;
export type AutomationTokenScope = (typeof AUTOMATION_TOKEN_SCOPES)[number];

/** Content-Type of a streamed file body on the primary->agent hop of the file
 * browser's upload (routes/internal.ts registers the parser for it). Not
 * application/octet-stream: /internal/uploads buffers that type, and a plugin
 * context allows one parser per type. */
export const FILE_STREAM_CONTENT_TYPE = "application/vnd.mullion.file-stream";

// ---------------------------------------------------------------------------
// routes/project-setup.ts — EXISTING_INSTRUCTIONS_MODES (issue #2316)
// ---------------------------------------------------------------------------
//
// What the scaffold's generation turn does with instruction content a repo
// already has outside Mullion's own regions: "keep" (leave it alone, the
// default), "report" (list what contradicts the committed conventions), or
// "restructure" (propose a rewritten AGENTS.md). One list: the backend's type,
// the route's JSON-schema enum and the frontend's type all derive from it, the
// PLACEMENT_MODES precedent above, so a fourth mode can't be added to one and
// silently missed by another.
export const EXISTING_INSTRUCTIONS_MODES = ["keep", "report", "restructure"] as const;
export type ExistingInstructionsMode = (typeof EXISTING_INSTRUCTIONS_MODES)[number];

/** A conflict the generation agent dropped on purpose (#2934). One list: the
 * parser, the CLAUDE.md reduction guard and the panel's type all derive from
 * it, so a new value cannot be accepted in one and ignored by another. */
export const DROP_DISPOSITIONS = ["dropped-obsolete", "not-carried"] as const;
export type DropDisposition = (typeof DROP_DISPOSITIONS)[number];

export function isDropDisposition(value: unknown): value is DropDisposition {
  return typeof value === "string" && (DROP_DISPOSITIONS as readonly string[]).includes(value);
}

/** Local branch reserved for a fork PR preview. */
export function forkPreviewBranch(prNumber: number): string {
  return `mullion/pr-${prNumber}`;
}

/** How long the server keeps a template scaffold preview. Shared with the
 * Scaffold panel so the two cannot drift (a panel that outlives the server
 * offers Apply on a 400; one that expires early discards a live preview). */
export const PREVIEW_TTL_MS = 15 * 60 * 1000;
/** How long it keeps an agent-generated one (and its finished job): it cost a
 * full agent turn and is easy to walk away from. */
export const GENERATED_PREVIEW_TTL_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// settings-types.ts — LOG_LEVELS / LogLevel (issue #2412)
// ---------------------------------------------------------------------------
//
// The server log levels Settings > Runtime offers. The frontend iterates the
// list (a runtime value), so it lives here rather than in a type-only file.
export const LOG_LEVELS = ["fatal", "error", "warn", "info", "debug", "trace"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

// ---------------------------------------------------------------------------
// cleanup-opt-ins.ts — OPT_IN_IDS / OptInId (issue #2412)
// ---------------------------------------------------------------------------
//
// Opt-ins for aggressive-cleanup sources that are not a directory under the
// home folder (those are cache-storage.ts's allowlist). Same two-sided rule:
// an id only runs when the request AND the stored settings
// (AppSettings.diskCleanup.optIns) both carry it. Adding a source means adding
// its id here and nothing else widens the set.
export const OPT_IN_IDS = [
  "docker-volumes",
  "android-system-images",
  // One per rebuildable directory type inside a kept worktree (#3949); ticking
  // one never enables another. `WORKTREE_ARTIFACT_OPT_INS` maps type -> id.
  "worktree-target",
  "worktree-src-tauri-target",
  "worktree-node-modules",
  "worktree-next",
  "worktree-turbo",
  "worktree-dist",
  "worktree-build",
] as const;
export type OptInId = (typeof OPT_IN_IDS)[number];

// ---------------------------------------------------------------------------
// worktree-artifacts.ts — the rebuildable directory types inside a worktree (#3949)
// ---------------------------------------------------------------------------
//
// The ids a client may name; the directory each stands for lives only in the
// backend's table, so no path ever comes from outside.
export const WORKTREE_ARTIFACT_IDS = [
  "target",
  "src-tauri-target",
  "node-modules",
  "next",
  "turbo",
  "dist",
  "build",
] as const;
export type WorktreeArtifactId = (typeof WORKTREE_ARTIFACT_IDS)[number];

export const WORKTREE_ARTIFACT_OPT_INS = {
  target: "worktree-target",
  "src-tauri-target": "worktree-src-tauri-target",
  "node-modules": "worktree-node-modules",
  next: "worktree-next",
  turbo: "worktree-turbo",
  dist: "worktree-dist",
  build: "worktree-build",
} as const satisfies Record<WorktreeArtifactId, OptInId>;

/** A worktree idle this many days (no commit, no file touched) is prunable. */
export const DEFAULT_WORKTREE_ARTIFACT_IDLE_DAYS = 7;

// The age limits Settings → Storage offers for the project-local Turborepo
// cache (0 clears everything not in use). The cache probe reports what each
// would free, so picking one updates the estimate without re-measuring.
export const TURBO_AGE_CHOICES_DAYS = [0, 1, 3, 7, 14, 30, 90] as const;

// ---------------------------------------------------------------------------
// task-rate-limit-park.ts — RATE_LIMIT_PARK_REASON (#2940, #3810)
// ---------------------------------------------------------------------------
//
// The failureReason `parkRateLimitedTask` writes when it parks a rate-limited
// worker `ready`. The card treats a past `rateLimitUntil` as still parked only
// while this reason is still on the row: a claim clears it, so a later failure
// that happens to carry a stale reset is not a park. One string, both sides.
export const RATE_LIMIT_PARK_REASON = "rate limited; held until the provider reset";

// ---------------------------------------------------------------------------
// task-file-overlap.ts — FILE_OVERLAP_HOLD_PREFIX (#4158)
// ---------------------------------------------------------------------------
//
// Starts the failureReason of a task held because another task is changing a
// file its issue names: a `ready` task that auto-claim holds, or a `claimed`
// one that dispatch holds (#4354). The card shows it, and the board gives such a
// task no queue number. One string, both sides.
export const FILE_OVERLAP_HOLD_PREFIX = "Held for file overlap: ";

// ---------------------------------------------------------------------------
// task-worker-slots.ts — WORKER_SLOT_WAIT_PREFIX (#4016, #4148)
// ---------------------------------------------------------------------------
//
// A capacity wait's failureReason starts with this. Distinct from every other
// hold (a blocker, an offline host) so the dispatcher can tell it apart; it
// also starts with the blocked hold's own "Waiting for " prefix, which that
// code must not mistake for its own (task-claim-dispatch.ts's blockedHold).
// The board keeps such a task's queue number. One string, both sides.
export const WORKER_SLOT_WAIT_PREFIX = "Waiting for a free worker slot on ";

// ---------------------------------------------------------------------------
// task-review-cap.ts — REVIEW_CAP_WAIT_PREFIX (#4239)
// ---------------------------------------------------------------------------
//
// The failureReason of a task held by `taskMaster.maxInReview`, followed by
// "<n> of <limit>)". A capacity wait like the one above, and it shares the
// blocked hold's "Waiting for " prefix in the same way.
export const REVIEW_CAP_WAIT_PREFIX = "Waiting for reviews to finish (";

// Issue #4215 — the wait of a task whose project is at its task limit.
export const PROJECT_SLOT_WAIT_DETAIL = "Waiting for a free task slot in this project";

/** Why a held host takes nothing (issue #4351): the placement exclusion, a
 * queued task's wait and a refused manual launch all say this. */
export function hostUpdatingReason(hostName: string): string {
  return `host ${hostName} is being updated`;
}

/** True for a capacity wait: a full host, a full project, the review limit or
 * a host being updated (not a failure). The reservation resolves or re-writes it. */
export function isSlotWaitDetail(reason: string | null | undefined): boolean {
  return (
    !!reason &&
    (reason === PROJECT_SLOT_WAIT_DETAIL ||
      reason.startsWith(WORKER_SLOT_WAIT_PREFIX) ||
      reason.startsWith(REVIEW_CAP_WAIT_PREFIX) ||
      (reason.startsWith("host ") && reason.endsWith(" is being updated")))
  );
}
