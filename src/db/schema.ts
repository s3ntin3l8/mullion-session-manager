import {
  sqliteTable,
  text,
  integer,
  uniqueIndex,
  index,
  foreignKey,
  primaryKey,
} from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";
import { pendingReviewReturnColumn } from "./pending-review-return.js";
// TASK_STATUSES/TaskStatus now physically live in src/shared/constants.ts
// (re-exported by the frontend too, from the same file — see
// frontend/src/api.ts's own re-export). Re-exported below so every existing
// backend importer of this module (task-state.ts, routes/tasks.ts, ...)
// keeps working unchanged.
// TASK_STATUSES is a runtime VALUE, not type-only, so this is a plain
// import, not `import type`.
import {
  HOST_IDENTITY_EVENT_KINDS,
  HOST_ROLES,
  PLACEMENT_MODES,
  TASK_STATUSES,
  type TaskStatus,
} from "../shared/constants.js";
import { AUTO_APPROVE_HOLD_REASONS } from "../shared/types.js";

export { TASK_STATUSES, type TaskStatus };

export const users = sqliteTable("users", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  // Stored encrypted at rest via EncryptionService when DB_ENCRYPTION_KEY is set.
  notes: text("notes"),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// A host a project's files (and therefore its sessions) live on — see issue
// #26. `id` is a stable slug ("local" is seeded by the migration and is the
// only host a `local`-role backend serves in-process; every other row is a
// remote agent reached over HTTP/WS via src/services/remote-host-client.ts).
//
// Issue #3619 — a host is reached only over its outbound channel and
// authenticated only by its machine identity (machine_credential_* below), so
// the row no longer stores an address (base_url) or a static per-host token
// (auth_token_enc); both columns were dropped without deleting any row. A row
// with no machine identity (an old manual-token or legacy-agent row) stays and
// is reported as `needsRepair` (host-registry.ts).
//
// Issue #245 / roadmap 7.1 — sessionIdEnc/sessionExpiresAt are the short-lived
// registration session an agent is issued with every registration. Since
// #3618 they authenticate nothing inbound: the expiry paces the agent's
// renewal and the id authenticates its best-effort deregister call. The id is
// still 32 random bytes encrypted at rest, like every credential here.
export const hosts = sqliteTable("hosts", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  sessionIdEnc: text("session_id_enc"),
  sessionExpiresAt: integer("session_expires_at", { mode: "timestamp" }),
  // Historical successful contact; live health remains in the heartbeat tracker.
  lastSeenAt: integer("last_seen_at", { mode: "timestamp" }),
  // "manual" (today's Settings -> Add host flow) | "enrolled" (agent-
  // initiated registration, #245). Null for every pre-#245 row and for
  // "local" — only ever set by the registration route itself.
  origin: text("origin"),
  // JSON-encoded agent-reported metadata (hostname, capabilities) from
  // registration — informational only, nothing in this app's own logic
  // reads it back out yet.
  agentMetadata: text("agent_metadata"),
  // Free-form, agent-reported ("darwin" | "linux" | "win32" | ...) —
  // informational only, same non-enforced posture as hosts.agentMetadata and
  // bridges.platform (issue #1721, roadmap 8.7). The agent self-reports it
  // at enrollment AND at renewal; an older agent build that does not send
  // it leaves this null, which is a legitimate state, not a defect.
  platform: text("platform"),
  // Issue #1725 / roadmap 8.11 — the DRAIN flag: this host is parked and
  // takes no new work.
  //
  // It is an INTENT, not an action: draining a host tells the placement
  // policy to stop choosing it. It terminates nothing — no session is
  // killed, no worktree removed, no agent contacted — and a drained host
  // stays perfectly usable for MANUAL placement.
  //
  // A column, so it survives a primary restart: the operator's decision to
  // park a machine must not quietly expire with the process.
  drained: integer("drained", { mode: "boolean" }).notNull().default(false),
  // Issue #2239 / epic #2228 — what the host is for: "main" (the primary,
  // `local` only), "worker" (default) or "burst" (not always on; kept out of
  // automatic placement, still reachable by an explicit target). The
  // migration sets `local` to "main".
  role: text("role", { enum: HOST_ROLES }).notNull().default("worker"),
  // Issue #4016 — the per-host cap on Task Master workers, ON TOP of the
  // global `maxConcurrent` one. Null = no per-host limit (every existing row);
  // the only valid non-null values are >= 1. Producer: PATCH /api/hosts/:id.
  // Consumer: the dispatch reservation (task-worker-slots.ts) and placement.
  maxConcurrentTasks: integer("max_concurrent_tasks"),
  // Issue #4205 — the share of this host's cores and memory that all its
  // background sessions get together, 10-100. Null = the default (70).
  backgroundCpuPercent: integer("background_cpu_percent"),
  backgroundMemoryPercent: integer("background_memory_percent"),
  // Issue #4345 — the most of this host's cores they may borrow while the rest
  // is idle, 10-100. Null = the default (90).
  backgroundCpuBorrowPercent: integer("background_cpu_borrow_percent"),
  // Issue #2568 / epic #2230 — the MACHINE CREDENTIAL: a long-lived,
  // renewable secret bound to this row's id, kept apart from the 24 h
  // registration session above. The agent persists {hostId, credential}
  // and re-registers with them, so identity is matched by host id. Mirrors bridges' session shape
  // (bridge-registry.ts): encrypted at rest, a previous credential kept for a
  // grace period so a lost renewal response cannot lock the agent out, and a
  // sliding expiry.
  machineCredentialEnc: text("machine_credential_enc"),
  machineCredentialPrevEnc: text("machine_credential_prev_enc"),
  // When the current credential replaced the previous one; bounds the grace.
  machineCredentialRotatedAt: integer("machine_credential_rotated_at", { mode: "timestamp" }),
  machineCredentialExpiresAt: integer("machine_credential_expires_at", { mode: "timestamp" }),
  // Set by POST /api/hosts/:id/revoke. Final: a revoked row can no longer be
  // claimed or deduped onto, so only a fresh enrollment (the operator
  // clearing the agent's state file) yields a new identity.
  machineCredentialRevokedAt: integer("machine_credential_revoked_at", { mode: "timestamp" }),
  // Issue #2597 — when this host's outbound agent channel first completed its
  // handshake. With machineCredentialRotatedAt it tells a paired host that
  // never took delivery of its credential from a healthy outbound-only one.
  channelFirstConnectedAt: integer("channel_first_connected_at", { mode: "timestamp" }),
  // Issue #3441 — when this host was approved for execution. Null means
  // "awaiting approval" (created via fleet-secret enrollment or a pairing code
  // minted by an automation token with requireApproval). Unapproved hosts are
  // excluded from placement and spawn targets and direct operations fail 409.
  approvedAt: integer("approved_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Issue #2449 / epic #2230 — one-time EXECUTION-HOST pairing codes. A code is
// a 10-minute, single-use bootstrap credential an operator generates in the
// dashboard and hands to the desktop Helper as a `mullion://pair` link.
// Redeeming it creates the `hosts` row and its machine identity (#2568) in one
// transaction. Its own table (not a half-built `hosts` row) so an unredeemed or
// abandoned code leaves no host behind. `redeemedHostId` is deliberately not a
// foreign key: deleting the host must not be blocked by, or cascade into, the
// audit trail of how it was paired.
export const hostPairings = sqliteTable("host_pairings", {
  id: text("id").primaryKey(),
  // SHA-256 (hex) of the code; the code itself is never stored, so redeem is
  // an indexed lookup instead of decrypting every candidate. Nulled once
  // redeemed-and-past-retry-window, expired or revoked.
  codeHash: text("code_hash"),
  expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
  // Free-form operator label ("Mac mini"), informational.
  label: text("label"),
  // Issue #3438 — when set, redeeming this code re-pairs the existing host
  // instead of creating a new row. Nullable; not a foreign key for the same
  // reason as `redeemedHostId`.
  targetHostId: text("target_host_id"),
  redeemedAt: integer("redeemed_at", { mode: "timestamp" }),
  redeemedHostId: text("redeemed_host_id"),
  // sha256 of the Helper's per-attempt request id. Lets a retried redeem whose
  // response was lost converge on the SAME host instead of minting a duplicate.
  redeemRequestHash: text("redeem_request_hash"),
  // Operator cancelled the code (or it was superseded); final.
  revokedAt: integer("revoked_at", { mode: "timestamp" }),
  // Issue #3440 — automation token that minted this pairing code (nullable:
  // operator-issued links have none). Not a FK so token pruning never breaks
  // the pairing audit trail.
  mintedByTokenId: text("minted_by_token_id"),
  // Copy of the minting token's requireApproval flag at mint time (read by
  // the approval gate in issue #3441).
  requireApproval: integer("require_approval", { mode: "boolean" }).notNull().default(false),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Issue #3440 — scoped bearer tokens (`mat_<64 hex>`) held by an automation
// controller (e.g. Ansible vault) to mint one-off pairing codes on
// POST /api/host-pairings. Never stored in plaintext (SHA-256 hex only).
export const automationTokens = sqliteTable(
  "automation_tokens",
  {
    id: text("id").primaryKey(),
    label: text("label").notNull(),
    secretHash: text("secret_hash").notNull(),
    // JSON-encoded array of AutomationTokenScope ("enroll" | "repair").
    scopes: text("scopes").notNull(),
    expiresAt: integer("expires_at", { mode: "timestamp" }).notNull(),
    allowedCidrs: text("allowed_cidrs"),
    requireApproval: integer("require_approval", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    lastUsedAt: integer("last_used_at", { mode: "timestamp" }),
    revokedAt: integer("revoked_at", { mode: "timestamp" }),
  },
  (table) => [uniqueIndex("automation_tokens_secret_hash_idx").on(table.secretHash)],
);

// Issue #3435 — audit trail for host identity lifecycle events (enrollment,
// claim, pairing, replacement of a live machine identity, revocation, and
// per-host token rotation). Never stores any credential, token, or code.
export const hostIdentityEvents = sqliteTable(
  "host_identity_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    // Nullable for pre-host events such as `code_minted` without a target
    // hostId (issue #3440). Null-host rows are audit-only in SQLite (not
    // returned by GET /api/hosts/:id/identity-events) and capped globally.
    hostId: text("host_id").references(() => hosts.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: HOST_IDENTITY_EVENT_KINDS }).notNull(),
    at: integer("at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    peer: text("peer"),
    // Informational label (e.g. automation token label on `code_minted`),
    // never a secret.
    label: text("label"),
    acknowledgedAt: integer("acknowledged_at", { mode: "timestamp" }),
  },
  (table) => [
    index("host_identity_events_host_at_idx").on(table.hostId, table.at),
    index("host_identity_events_ack_kind_at_idx").on(table.acknowledgedAt, table.kind, table.at),
  ],
);

// Issue #820 — a laptop/PC "helper" that dials OUT to the primary over
// `/ws/agent-bridge`, carrying its SSH agent's traffic to every host that
// needs it (see src/services/ssh-agent-mux.ts / ssh-agent-filter.ts and
// docs/ssh-agent.md's design plan). Deliberately its OWN table, not a row
// in `hosts` — a bridge is never a place sessions run (it has no baseUrl a
// PtyManager/RemoteHostClient would dial), it's the opposite direction
// (something that dials INTO the primary), so it doesn't belong in the
// same table as something project.hostId can point at.
//
// Two credential phases, mutually exclusive at any moment — never both a
// live pairing code AND a live session at once (redeemPairingCode clears
// the former the instant it issues the latter, same "one bootstrap
// credential, one rotating session" shape host-registry.ts's D1/D2 split
// uses for agent enrollment):
//   1. Pairing (bootstrap): `pairingSecretEnc`/`pairingExpiresAt`, issued
//      once from Settings, single-use, short TTL. Encrypted at rest the
//      same way `hosts.machineCredentialEnc` is (see EncryptionService) — not
//      hashed, since the redeem path needs the plaintext back to compare
//      via timingSafeTokenMatch against every candidate row, in a
//      constant-time-across-all-candidates shape (finding AS13).
//   2. Session (live): `sessionIdEnc`/`sessionSecretEnc`/
//      `sessionExpiresAt` — the bridge's actual inbound credential once
//      paired, renewed well before expiry the same way an enrolled host's
//      session is (agent-enrollment.ts's own renewal timer).
export const bridges = sqliteTable("bridges", {
  id: text("id").primaryKey(),
  // User-facing label — the helper's own reported hostname by default,
  // renamable from Settings. Null until the pairing code is redeemed (a
  // freshly-issued, not-yet-claimed pairing code has no helper to name
  // yet).
  name: text("name"),
  pairingSecretEnc: text("pairing_secret_enc"),
  pairingExpiresAt: integer("pairing_expires_at", { mode: "timestamp" }),
  sessionIdEnc: text("session_id_enc"),
  sessionSecretEnc: text("session_secret_enc"),
  sessionExpiresAt: integer("session_expires_at", { mode: "timestamp" }),
  // The session id a renewal just superseded. Stays valid (until the session
  // expiry) until the rotated id is first presented, so a renewal reply lost
  // in transit does not strand the helper (mullion-helper#76). Nulled on
  // first use of the current id, on pair, and on revoke.
  prevSessionIdEnc: text("prev_session_id_enc"),
  // Free-form, helper-reported ("darwin" | "win32" | ...) — informational
  // only, same non-enforced posture as hosts.agentMetadata.
  platform: text("platform"),
  lastSeenAt: integer("last_seen_at", { mode: "timestamp" }),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
  // Issue #1313 — user-set tiebreak order among multiple enrolled bridges.
  // Lower number = tried first, mirroring projectUrls.order's own
  // contiguous-reindex-on-reorder convention (PATCH /api/bridges/reorder).
  // Only a TIEBREAK, never an override, of ssh-agent-fanout.ts's pickBridge
  // health partition — see that function's own doc comment for why a
  // stale high-priority bridge must still lose to a healthy low-priority
  // one.
  priority: integer("priority").notNull().default(0),
});

// A project is just a folder new sessions get created in — now on a specific
// host (issue #26). Defaults to the seeded "local" host so every pre-#26 row
// backfills unambiguously — see the migration for why this FK isn't enforced
// at the SQLite level.
//
// The project's host is where the PROJECT's work lives: its cwd, its git
// operations, its files. It is NOT necessarily where a session of that
// project runs — since issue #1722 (roadmap 8.8) a session records the host
// it was actually spawned on, and a placement policy may put some of a
// project's sessions on one machine and some on another. Project-scoped
// operations keep resolving through THIS column; session-scoped ones
// resolve through `sessions.hostId` (see sessions' own comment).
//
// Issue #1723 / roadmap 8.9 — the PLACEMENT mode.
//
// "pinned" (the default) keeps today's behaviour EXACTLY: every session
// under the project runs on the project's own host (projects.hostId).
// "auto" opts the project into automatic placement: an eligible host is
// chosen per session (services/placement.ts's chooseHost) and recorded on
// the session row (sessions.hostId, issue #1722), so the choice is
// per-session and inspectable afterwards.
//
// Nothing changes for an existing project until someone turns it on —
// the column defaults to "pinned". A placement is an OPTIMIZATION, never
// a gate: when no host is eligible, the project's own host is used and
// the spawn succeeds anyway (see placement.ts's own fallback rule).
export const projects = sqliteTable("projects", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  cwd: text("cwd").notNull(),
  hostId: text("host_id")
    .notNull()
    .default("local")
    .references(() => hosts.id),
  // Issue #1723 / roadmap 8.9 — "pinned" (the default) or "auto"; see the
  // block comment above. The modes come from PLACEMENT_MODES (the shared
  // declaration every other spelling of them uses).
  placement: text("placement", { enum: PLACEMENT_MODES }).notNull().default("pinned"),
  // Issue #1724 / roadmap 8.10 — WHERE this project lives on OTHER hosts.
  //
  // A JSON object: `{ "<hostId>": "<absolute path>" }`. The project's own
  // host is NOT in it — `projects.cwd` IS its path there, and `projects.hostId`
  // is its host. This map is only for the hosts an "auto" project may be
  // PLACED on: a host with no entry here does not have the project, so it is
  // not a placement candidate (a session cannot run where its code is not).
  //
  // Nullable, and an absent/empty map means "this project lives on its own
  // host and nowhere else" — which is every project as of this migration, so
  // nothing changes until an operator fills it in.
  hostCwds: text("host_cwds"),
  // Issue #2241 — placement STEERING flags, a JSON object
  // `{ "platform": ["darwin", ...], "allowBurst": true, "hosts": [...] }`. They bound where
  // AUTOMATIC placement (Auto launches, unattended Task Master) may go:
  // `platform` is an allow-list (empty/absent = any), `allowBurst` lets "burst"
  // hosts (#2239) take Auto work (absent = false), `hosts` (#4209) is an
  // allow-list of host ids (absent = any). A task's `Platform:` /
  // `Host:` directive overrides them; an explicit launcher host is checked
  // against `platform` and `hosts`. Nullable: null = no flags, which is every project as of
  // this migration. Read it through `parsePlacementConstraints`.
  placementConstraints: text("placement_constraints"),
  // Pre-provisioning of Mullion-managed checkouts: JSON `"all"` or an array of
  // host ids whose checkout is materialized ahead of the first placement
  // (checkout-materialize.ts). Nullable: null = none, which is every project as
  // of this migration. Read it through `parsePreProvision`.
  preProvision: text("pre_provision"),
  // A per-project git identity override, a JSON object `{ "name": "...",
  // "email": "..." }`, beating settings.sessions.gitIdentity for this
  // project's sessions and Mullion's own commits in it. Nullable: null = use
  // the global identity (or none). Read it through `parseProjectGitIdentity`.
  gitIdentity: text("git_identity"),
  // Issue #2090 — bookkeeping for the DETECTED (not hand-entered) side of
  // `hostCwds`: a JSON object `{ "auto": ["<hostId>", ...], "declined":
  // ["<hostId>", ...] }`.
  //   - `auto`: hosts whose entry was filled in by the opt-in auto-detect
  //     sweep and not yet saved by an operator (drives the "auto-detected"
  //     badge in Edit project).
  //   - `declined`: hosts the operator removed an entry for — auto-detect
  //     never re-adds those (the one-click suggestion still shows them).
  // Nullable; null/absent means "no auto-filled and no declined hosts", which
  // is every project as of this migration.
  hostCwdsMeta: text("host_cwds_meta"),
  // Where this project's dev server listens — issue #28. A bare port
  // ("5173") or a full "scheme://host:port" URL; the preview proxy
  // (src/plugins/preview-proxy.ts) parses this to find the upstream.
  // IMPORTANT: for a remote-hosted project (hostId !== "local"), any host in
  // this value is never trusted or connected to — the proxy always forces
  // the destination to that agent's own loopback, forwarding only the
  // port (+ path) from here. Don't read a host out of this column and treat
  // it as reachable; it isn't part of the trust boundary (see the plan's
  // loopback-only two-hop design). Nullable: most projects have no dev
  // server, or haven't configured one yet.
  devServerUrl: text("dev_server_url"),
  autoFetch: integer("auto_fetch", { mode: "boolean" }),
  // Issue #884 — per-project override of the two global session-injection
  // settings (settings.sessions.injectAgentGuide/injectProjectBriefing,
  // settings.ts). Same nullable-column shape/precedent as autoFetch above:
  // null = inherit the global setting, true/false = explicit override.
  // Deliberately does NOT extend to sessions.injectMullionBundle — issue
  // #933 asked for exactly that and #933's own closing comment verifies why
  // it isn't just a matter of effort: codex.ts/agy.ts's managedInstall
  // writes into ONE shared root per CLI per host (~/.agents/skills,
  // ~/.gemini/config/skills), not a root per project, so there is nothing
  // project-scoped for a per-project value to vary — two projects on one
  // host with opposite values would fight over that single install on every
  // interleaved launch. Worse, since #1079 a project-level OFF would reach
  // claude-code.ts's/opencode.ts's managedInstall, which calls
  // removeBundleContentForCli and deletes that HOST-GLOBAL content (and its
  // ~/.mullion/bundle-sync.json manifest entries), breaking every other
  // project on the host, not just opting this one out. hook-adapters/
  // types.ts's projectSkill doc comment (issue #1083) documents the
  // identical wall from the delivery side, for the same reason. See these
  // two fields' own resolution: session-lifecycle.ts's createSessionRecord
  // resolves the effective boolean on the PRIMARY (where this table lives)
  // and threads it through the spawn body exactly like briefingOverride
  // already is — never read downstream via `app.db`, which is absent on a
  // multi-host agent-role process (the same constraint that shaped
  // briefingOverride's own design, plugins/hooks.ts's own comment).
  injectAgentGuide: integer("inject_agent_guide", { mode: "boolean" }),
  injectProjectBriefing: integer("inject_project_briefing", { mode: "boolean" }),
  // Issue #937 — per-project override of whether Mullion's GLOBAL workflow
  // conventions text (settings.sessions.workflowConventionsText) gets
  // injected into this project's sessions. Same nullable-column
  // shape/precedent as injectAgentGuide/injectProjectBriefing immediately
  // above: null/true = inject, false = don't. Deliberately NOT a text
  // column (unlike briefing above) — #937's own corrected design dropped a
  // per-project text override entirely: a project that wants to diverge
  // from the global convention text already has AGENTS.md for that, so
  // this column only ever has to decide inject-or-don't, never carry a
  // second copy of the text. Resolved the same way as
  // injectAgentGuide/injectProjectBriefing (`project.injectWorkflowConventions
  // ?? true`) — see session-lifecycle.ts's createSessionRecord — but unlike
  // those two, there is no matching global BOOLEAN setting to fall back to;
  // the global tier here is the TEXT itself (settings.ts), and an empty
  // global text is its own independent "nothing to inject" gate.
  injectWorkflowConventions: integer("inject_workflow_conventions", { mode: "boolean" }),
  // Phase 6 Task Master (6.2/#215) — optional per-project override of
  // launchers.defaultAgent for autonomous task claims. Nullable: unset
  // falls through to the global default. Resolution precedence (6.2's
  // claim route): an issue's own `Agent: <name>` line, then this column,
  // then settings.launchers.defaultAgent. Same nullable-column
  // shape/precedent as devServerUrl/autoFetch above — PATCH
  // /api/projects/:id treats `undefined` as "leave unchanged" and `null`
  // as "clear it."
  defaultAgent: text("default_agent"),
  // Issue #2245 — a shell command string (`sh -c`; Git Bash on Windows, capped at
  // SETUP_RECIPE_MAX_LENGTH) run in a freshly cut worktree or a freshly cloned
  // checkout, on the host that owns it, to install dependencies. Nullable: null
  // means no recipe, nothing runs. Per project, never inferred.
  setupRecipe: text("setup_recipe"),
  // Phase 6 Task Master (6.2/#215) — optional per-project advisory review
  // agent, spawned (in the worker's own worktree) when a task enters
  // "reviewing". Unlike defaultAgent there is no global-settings fallback
  // tier: a review agent is opt-in per project/task, not a new install-wide
  // default. Nullable: unset means "no review agent, human reviews
  // directly" — today's behavior, unchanged.
  defaultReviewAgent: text("default_review_agent"),
  // Merge-on-approve / auto-approve — both per-project only, no install-wide
  // tier, same posture as defaultReviewAgent above: whether a repo may merge
  // to its own main unattended is a property of that repo's branch
  // protection/CI/conventions, not of the Mullion install. Nullable,
  // null/false = off; default-off matters, since merging is outward-facing
  // and must not switch itself on for existing projects at upgrade.
  //
  // mergeOnApprove: approving a task (reviewing -> done) sets
  // tasks.mergeRequestedAt; task-reconciler.ts's processMergeRequests sweep
  // lands the merge asynchronously once GitHub allows it (see
  // docs/tasks-internals.md's Task -> PR promotion section).
  mergeOnApprove: integer("merge_on_approve", { mode: "boolean" }),
  // autoApprove: task-reconciler.ts's processAutoApprovals sweep approves a
  // "reviewing" task on its own once its review agent's last verdict is
  // approving (approved or approved-with-suggestions) AND CI on the PR head is green — see tasks.lastReviewVerdict.
  autoApprove: integer("auto_approve", { mode: "boolean" }),
  // Preserve task branches on origin when the worker exhausts its budget or parks.
  pushTaskBranchOnFailure: integer("push_task_branch_on_failure", { mode: "boolean" })
    .notNull()
    .default(false),
  // Issue #2110 — "coordinator" project. When on, this project's sessions may
  // spawn child sessions in OTHER projects (`spawn_child_session` with a
  // `project`). Per-project only and default-off (null/false), for the same
  // reason as mergeOnApprove above: it is the operator's explicit opt-in,
  // the way mapping a host under `hostCwds` is the opt-in for host targeting.
  // Every subprocess of a session inherits its token, so without this gate
  // one compromised or confused session could launch (unattended, with
  // `skipPermissions` inherited) agents in every registered repo.
  allowCrossProjectSpawn: integer("allow_cross_project_spawn", { mode: "boolean" }),
  // Issue #2123 — which projects a coordinator may reach: a JSON array of project
  // ids. Null (the default) means every project, so a coordinator set up under
  // #2110 behaves exactly as before; the toggle above still gates everything.
  // Stored non-empty (an empty selection is saved as null). A deleted project's
  // id stays in the list and simply matches nothing. See services/cross-project.ts.
  crossProjectTargets: text("cross_project_targets"),
  // Issue #2124 — the TARGET side: whether other projects' coordinators may start
  // children here. Null/"any" (the default) keeps today's behaviour; "none" refuses
  // them all; "listed" accepts only the projects in `acceptsChildrenFromList`
  // (JSON array of project ids). The refusal is the same 403 as for a project that
  // does not exist.
  acceptsChildrenFrom: text("accepts_children_from"),
  acceptsChildrenFromList: text("accepts_children_from_list"),
  // Issue #2270 — whether OTHER projects' coordinator sessions may send a message to
  // an already-running top-level session of this project (sessions.message). Unlike
  // acceptsChildrenFrom this is OFF by default: null means "none". "any" accepts
  // every coordinator project that can reach this one; "listed" only the projects in
  // `acceptsMessagesFromList` (JSON array of project ids). See services/cross-project.ts.
  acceptsMessagesFrom: text("accepts_messages_from"),
  acceptsMessagesFromList: text("accepts_messages_from_list"),
  // #772's roadmap follow-up — the per-project override of how many
  // automatic "reviewing -> in_progress" rounds a task may spend across its
  // lifecycle (tasks.autoReturnRounds/lastAutoReturnReason). Null means
  // "use the install-wide taskMaster.maxAutoReturnRounds setting"
  // (resolveMaxAutoReturnRounds, task-reconciler.ts; default 10), and 0 means
  // unlimited at either level — same nullable-override shape as
  // defaultAgent above, not the no-install-wide-tier posture
  // mergeOnApprove/autoApprove use: unlike merging, a round cap has a
  // sensible default that works for every project, so a global fallback is
  // useful here where it wasn't for those two.
  maxAutoReturnRounds: integer("max_auto_return_rounds"),
  // Issue #4215 — whether the auto-claim sweep picks up this project's ready
  // tasks. Null means on. Claiming by hand is never affected.
  autoClaim: integer("auto_claim", { mode: "boolean" }),
  // Issue #4215 — the most `in_progress` tasks of this project at once, on top
  // of the global and per-host limits. Null means no project limit.
  maxConcurrentTasks: integer("max_concurrent_tasks"),
  // #4490 — whose tasks go first within one `Priority:` level: "high" or "low",
  // null means normal. It lifts no limit or hold.
  priority: text("priority"),
  // #761 — opt-in per project, same no-install-wide-tier posture as
  // mergeOnApprove/autoApprove above: whether this repo's own commit
  // history follows Conventional Commits is a property of that repo's own
  // convention, not a Mullion-wide default. Null/false = off — the raw
  // task title is used as the PR title, today's unchanged behavior.
  conventionalCommitTitles: integer("conventional_commit_titles", { mode: "boolean" }),
  // Stamped the moment ANYONE — the release-please auto-enable sweep
  // (project-release-please.ts) OR a human PATCHing conventionalCommitTitles
  // directly — makes a deliberate decision for this project. Its PRESENCE,
  // not the value of conventionalCommitTitles itself, is what makes the
  // sweep one-shot: conventionalCommitTitles alone can't distinguish "never
  // decided" from "explicitly set to false" — both are a stored `0`.
  //
  // Deliberately stamped on a human PATCH too, not just the sweep — a human
  // who turns this off (or on) BEFORE the sweep has ever run for their
  // project must still win permanently. Without this, an explicit
  // conventionalCommitTitles: false PATCH made before the sweep's first
  // pass would look identical to "never decided," and the next reconciler
  // tick would silently flip it back on, overriding a choice the human just
  // made. See routes/projects.ts's PATCH handler and
  // maybeAutoEnableConventionalTitles.
  //
  // Null = nobody has ever decided for this project — the sweep is still
  // free to. The sweep also stamps on a negative detection (no
  // release-please found), so it only ever probes a given project once.
  conventionalCommitTitlesResolvedAt: integer("conventional_commit_titles_resolved_at", {
    mode: "timestamp",
  }),
  // #744 — per-project only, no install-wide tier, same posture as
  // mergeOnApprove/autoApprove/conventionalCommitTitles above: whether
  // a task's merged PR should automatically trigger a release-please run
  // is a property of that repo's release workflow, not a Mullion-wide
  // default. Null/false = off; default-off matters since an unattended
  // release trigger is outward-facing and must not silently enable itself
  // for existing projects at upgrade.
  autoTagRelease: integer("auto_tag_release", { mode: "boolean" }),
  // Issue #1082(a) — the scaffold slug this project was last scaffolded
  // under (mullion-scaffold.ts's `slug`, which names
  // `.claude/skills/<slug>/SKILL.md` and `.claude/agents/<slug>-reviewer.md`
  // — see that module's own `ScaffoldOptions.slug` doc comment). Nullable:
  // most projects have never been scaffolded. Set by
  // routes/project-setup.ts's `/setup/apply` handler, at the point it
  // actually commits the scaffold's files into a real worktree — never
  // invented independently here, and never by a user PATCH. Historically
  // (pre-issue #1098) this column was also what session-lifecycle.ts's
  // createSessionRecord read to decide whether a committed scaffold file
  // already exists for THIS project, before deciding whether to still
  // inject the DB-authored project_tooling.skill/.reviewerAgent copy live.
  // As of #1098, createSessionRecord no longer reads this column at all —
  // it scans `.claude/skills/*/SKILL.md` on disk directly (see that
  // function's own comment on discoverCommittedScaffold), because a
  // single stamped slug can desync from which slug's files are actually
  // committed under concurrent re-scaffolds. This column is now write-only:
  // still stamped on every `/setup/apply`, as an audit trail of the most
  // recently applied scaffold slug, but nothing reads it back. Overwritten
  // (not merged) on every successful apply, so a project re-scaffolded
  // under a different slug tracks whichever slug was MOST RECENTLY
  // committed — which is exactly the value that's no longer trustworthy
  // enough to gate injection on alone.
  //
  // `/setup/apply` requires a live preview record, and (as of PR #1102)
  // `/setup/preview` no longer 501s for a remote-hosted project. PR #1134
  // (issue #1101) then removed `/setup/generate`'s own `hostId !==
  // LOCAL_HOST_ID` 501 guard too, routing its agent-turn spawn to the
  // owning host the same way #895's read/write/diff/commit path already
  // was — so none of the three `/setup/*` routes 501 for a remote-hosted
  // project anymore. A remote-hosted project CAN now reach `/setup/apply`
  // and get a non-null `slug` stamped, same as a local-hosted one — and its
  // committed scaffold files live on ITS OWN filesystem, not the primary's
  // (see session-lifecycle.ts's discoverCommittedScaffoldOnHost, issue
  // #1124).
  slug: text("slug"),
  // Phase 3 (drift detection, issue #1205, follow-up to #1201) — a hash of the EXACT
  // `workflowConventionsSection(...)` string /setup/apply committed into
  // this project's own AGENTS.md, stamped at the same moment as `slug`
  // above. Nullable: null means "never scaffolded" — a project that has
  // never been scaffolded is not "drifted," it's simply unscaffolded, a
  // distinct third state from "up to date" and "stale." The drift check
  // (routes/project-setup.ts) re-derives
  // `workflowConventionsSection(currentSettingsText)` at READ time and
  // compares to this column — reusing the same function at both stamp and
  // check time is what keeps the two from silently diverging. Overwritten
  // (not merged) on every successful apply, same posture as `slug`.
  conventionsHash: text("conventions_hash"),
  // Issue #1208, the properly-scoped follow-up to PR #1206's reverted
  // post-apply checkbox. Deliberately a SECOND, independent signal from
  // `injectWorkflowConventions` above — that flag means "this project's own
  // AGENTS.md is authoritative instead" and feeds text RESOLUTION
  // (resolveWorkflowConventionsText / resolveScaffoldWorkflowConventionsText
  // both fold it to "", which falls back to SCAFFOLD_DEFAULT_WORKFLOW_ANSWERS
  // — that's the exact footgun #1206 round 1 hit). This column means
  // something narrower: "stop double-delivering the same text per session,
  // because the committed AGENTS.md already carries it" — it must never
  // affect what text gets resolved or hashed. Load-bearing invariant: this
  // column appears in NONE of resolveWorkflowConventionsText,
  // resolveScaffoldWorkflowConventionsText, or the conventionsDrifted
  // computation (routes/projects.ts) — only in session-lifecycle.ts's
  // spawn-time injection gate and the UI. A project with this column set
  // must still report conventionsDrifted: true after the install's global
  // text changes, unlike a project opted out via injectWorkflowConventions.
  // Nullable, no default: null/false = inject as before (today's behavior
  // for every existing row); true = suppress.
  suppressConventionsInjectionAfterScaffold: integer(
    "suppress_conventions_injection_after_scaffold",
    { mode: "boolean" },
  ),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// A slug->target registry for the subdomain preview proxy (issue #28). Each
// row maps an opaque, random `slug` (the "preview-<slug>" subdomain label —
// never a decodable/encoded target, which would be an SSRF amplifier) to
// either a project's dev server or an arbitrary external URL. `kind:
// "project"` upserts one row per (`projectId`, `branch`) (the unique index
// below enforces this — SQLite treats multiple NULL `projectId`s as distinct,
// so it only constrains the "project" rows, never "external" ones);
// `kind: "external"` gets one row per registered URL. See
// src/routes/previews.ts and src/plugins/preview-proxy.ts.
// Named destinations are runtime project settings, independent of dock.json.
export const projectPreviewTargets = sqliteTable("project_preview_targets", {
  id: text("id").primaryKey(),
  projectId: integer("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  destination: text("destination").notNull(),
  connectionOrigin: text("connection_origin", { enum: ["project", "primary"] })
    .notNull()
    .default("project"),
  order: integer("order").notNull().default(0),
});

export const previews = sqliteTable(
  "previews",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    slug: text("slug").notNull().unique(),
    kind: text("kind", { enum: ["project", "external", "target"] }).notNull(),
    projectId: integer("project_id").references(() => projects.id, { onDelete: "cascade" }),
    targetId: text("target_id").references(() => projectPreviewTargets.id, { onDelete: "cascade" }),
    externalUrl: text("external_url"),
    // Issue #2007 — the session whose dev server this project preview is
    // serving, written when that session's detected dev-server port is
    // accepted (routes/sessions.ts, dev-server/accept). The checkout preview
    // is one row per project, so this is the most recent accepter. NULL means
    // "unbound": external previews never have one, and neither does a
    // remote-hosted project's checkout preview (dev-server detection is
    // local-only), which resolves its branch through the project checkout on
    // its host. The branch the checkout preview reports is derived from it
    // (routes/previews.ts withBranches). A branch preview binds the dock
    // session it started instead. SET NULL, not CASCADE: deleting the session
    // must not delete the preview slug.
    sessionId: integer("session_id").references(() => sessions.id, { onDelete: "set null" }),
    // Issues #2016/#2018 — the branch a BRANCH-SCOPED preview serves: a dock
    // session running the project's preview control in a `dock-preview-*`
    // worktree of that branch (services/branch-preview.ts). The empty string
    // is the sentinel for the project-checkout preview above, and NOT NULL is
    // deliberate: the unique index below is on (project_id, branch), and
    // SQLite treats NULLs as distinct, so a nullable branch would let a
    // project accumulate any number of checkout previews.
    branch: text("branch").notNull().default(""),
    // The port the branch preview's dev server was told to bind (its `PORT`
    // env var). Set only on a branch preview; NULL means the proxy targets
    // the project's devServerUrl, as it always has.
    upstreamPort: integer("upstream_port"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("previews_project_id_branch_unique")
      .on(table.projectId, table.branch)
      .where(sql`${table.kind} = 'project'`),
    uniqueIndex("previews_target_id_unique").on(table.targetId),
  ],
);

// One row per terminal session. `status` records user intent (has this been
// explicitly killed?), not live process state — whether a session's dtach
// attach-client is actually running right now is only known by PtyManager,
// in-memory, in whichever Node process currently holds it; routes merge the
// two rather than trusting this column alone for "is it alive."
export const sessions = sqliteTable(
  "sessions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    // Issue #1722 / roadmap 8.8 — the host THIS session lives on: written
    // ONCE at creation (the same host the spawn was routed to) and never
    // changed — migrating a running session between hosts is explicitly out
    // of scope. A session's host is what makes a project able to have some
    // sessions on one machine and some on another (the placement half,
    // #1723-#1727).
    //
    // NULLABLE, and that is the whole backward-compatibility story: NULL
    // means "inherit the project's host", so every pre-existing row keeps
    // resolving to exactly the host it resolved to before — unambiguously,
    // with no backfill and no drift. resolveSessionHostId()
    // (src/services/session-live-info.ts) implements that fallback.
    //
    // The reference to `hosts.id` is declared here for typing and
    // documentation and is NOT enforced at the SQLite level — the same
    // trade-off `projects.hostId` makes (see the migration for why).
    // host_id is always server-set, never user input.
    hostId: text("host_id").references(() => hosts.id),
    // Issue #1724 / roadmap 8.10 — WHY this session is on the host it is on.
    //
    // The placement decision's own reason, in words: "least loaded: mgmt at
    // 1.2 load on 12 cores (0.10 per core)", or "no eligible host — fell back
    // to the project's host dev-01". A placement a user cannot explain is a
    // placement they will not trust, so the reason is kept with the row
    // rather than only in the server log (the log is where it comes from;
    // this is where it can be read back).
    //
    // NULLABLE: NULL means "nothing was decided here" — a session created
    // before placement existed. A pinned project now records its own reason
    // ("pinned to the project's host ..."), so NULL no longer means pinned.
    // Those older rows are unaffected.
    placementReason: text("placement_reason"),
    // Issue #1964 — the git worktree this session OWNS, when Mullion cut one
    // for it: the launcher's "isolate" toggle (#271), a child spawned with
    // `--isolate` (#1951) and `promote_to_worktree`. Recorded so that after the
    // session ends there is something that knows the directory (`cwd`) is
    // Mullion's to reclaim — a session row alone cannot say it: `cwd` is just a
    // path, and the branch name is not recoverable from it.
    //
    // NULL = this session owns no worktree: an ordinary session, a dock
    // preview (cleaned up by its own tracking, git-worktree.ts) and every Task
    // Master session (the task owns its worktree and reclaims it itself).
    //
    // `worktreeRepoCwd` is the repository the worktree was cut FROM, on the
    // session's host — `git worktree remove` has to run there, not in the
    // worktree being removed.
    worktreeBranch: text("worktree_branch"),
    // Issue #2245 — the project's setup recipe ran for this session's fresh
    // worktree: "running" | "ok" | "failed" | "timeout". NULL = no recipe ran
    // (none configured, or the tree was not freshly cut). The log is on the
    // session's host at `setupLogPath` (<sessionsDir>/<id>.setup.log). A failed
    // recipe never blocks or kills the session; it only flags it.
    setupStatus: text("setup_status"),
    setupLogPath: text("setup_log_path"),
    // Issue #3588 — "no-recipe": a dock session started in a fresh worktree or
    // another host's checkout that has a lockfile, for a project with no setup
    // recipe, so nothing installed its dependencies. Drives a one-time hint
    // when it fails to start (and in Edit project). NULL = nothing to say.
    setupHint: text("setup_hint"),
    // Issue #3588 — a dock session that exited on its own keeps its last
    // output and exit code here (captured by the reconciler before the scope
    // and its in-memory scrollback are torn down and its preview worktree
    // removed), so the preview proxy and the Dock can still say why it died.
    // NULL for every other session, and while it runs.
    lastOutput: text("last_output"),
    lastExitCode: integer("last_exit_code"),
    worktreeRepoCwd: text("worktree_repo_cwd"),
    // When the worktree directory was removed (the branch is always kept).
    // NULL while it still exists.
    worktreeReclaimedAt: integer("worktree_reclaimed_at", { mode: "timestamp" }),
    // Why the last reclaim attempt left the worktree in place: "dirty",
    // "conflicts", "unpushed", "in-use", "still-running", "branch-missing", "status-failed",
    // "remove-failed".
    // NULL before any attempt and once reclaimed. Rides on the session row
    // (`GET /api/sessions`), so a leftover can be found without a new surface.
    worktreeKeptReason: text("worktree_kept_reason"),
    // When the last reclaim attempt ran, whatever its outcome (including "the
    // host could not be asked", which records nothing else). The sweep orders by
    // it, least recently tried first, so sessions stuck on a dead host or a
    // dirty tree cannot crowd out the ones that have not been tried yet.
    worktreeLastAttemptAt: integer("worktree_last_attempt_at", { mode: "timestamp" }),
    // Cosmetic label the user can rename; falls back to `command` when unset.
    name: text("name"),
    // True only once the user has explicitly renamed this session (PATCH
    // /api/sessions/:id) — NOT set by launch-time name patterns (see
    // CommandPalette's expandSessionNamePattern), which leave this false so a
    // live OSC title update (issue #69) is still free to override them. Once
    // true, the frontend pins the tab title against further OSC updates.
    nameLocked: integer("name_locked", { mode: "boolean" }).notNull().default(false),
    // Shell command line to run, e.g. "claude", "codex", "bash" — see the
    // plan's CLI-agnostic design; PtyManager treats this as an opaque string.
    command: text("command").notNull(),
    // Issue #957 — the resolved opencode model the session is configured
    // to use, recorded by createSessionRecord at spawn time for display
    // in the session header. Source priority: tasks.model -> issue `Model:`
    // line -> settings.opencode.defaultModel -> null (opencode fallback).
    model: text("model"),
    // Issue #958 — same shape as `model` above, for opencode's `small_model`
    // config key (used for lightweight tasks like title generation).
    smallModel: text("small_model"),
    // Optional override of the parent project's cwd — lets a launcher/action
    // (src/services/project-config.ts) or dock control target a subdirectory
    // (e.g. a monorepo package) without needing its own project row. Falls
    // back to the parent project's cwd when unset (see sessions.ts).
    cwd: text("cwd"),
    // "dock" sessions are spawned from a project's dock controls (persistent
    // monitors — dev server, git status, logs; see project-config.ts's
    // resolveProjectDock) rather than a one-shot launcher/manual "+ Session."
    // Kept in the same table (same PtyManager lifecycle either way) but
    // discriminated so the redesign can render them in a separate dock region
    // instead of the normal per-project session inventory.
    kind: text("kind", { enum: ["terminal", "dock"] })
      .notNull()
      .default("terminal"),
    // #2494 — for a `kind: "dock"` session, the id of the dock control
    // (`.crs/dock.json` controls[].id) it was launched from. Lets the server
    // find "the running session of control X" without matching command text.
    // Null for terminal sessions and for dock sessions started before this.
    dockControlId: text("dock_control_id"),
    // "exited" (distinct from the user-initiated "killed") means the program
    // ended on its own — user typed `exit`, the process crashed — and was
    // caught by the reconciler in session-reconciler.ts rather than an
    // explicit DELETE /api/sessions/:id. Fixes the M2-era gap where such a
    // session left a stale dtach socket with status still "active" forever,
    // so the next getOrCreate() would silently bootstrap a fresh program
    // under the same id.
    status: text("status", { enum: ["active", "killed", "exited"] })
      .notNull()
      .default("active"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    lastAttachedAt: integer("last_attached_at", { mode: "timestamp" }),
    // #4487 — set with "killed" while the host has not confirmed the stop;
    // session-stop-owed.ts retries until it does. NULL = nothing owed.
    stopPendingSince: integer("stop_pending_since", { mode: "timestamp" }),
    skipPermissions: integer("skip_permissions", { mode: "boolean" }).notNull().default(false),
    // #2211 — the spawner asked for a prompting child; kept so restore and
    // promote launch it the same way (HookAdapterContext.promptsOn).
    promptsOn: integer("prompts_on", { mode: "boolean" }).notNull().default(false),
    // Phase 5 (Track B, issue #193 5.3b) — set only for a session an agent
    // spawned via sessions.spawn_child, never by a launcher/dock/promote. One
    // level of nesting only (createSessionRecord rejects a parent that is
    // itself a child), so this is never a chain to walk. `set null`, not
    // `cascade`, matching tasks.sessionId/sessionEvents.sessionId above: a
    // child session is a real, independent session and must survive its
    // parent's deletion (killSession's cascade:"detach" default relies on
    // exactly this FK behavior) rather than being destroyed alongside it.
    // The FK itself is declared below via the table-level `foreignKey()`
    // helper (drizzle's own non-deprecated recommendation for this shape),
    // not a column-level `.references()` — verified empirically that
    // drizzle-kit's ALTER-TABLE-ADD-COLUMN generator drops the `onDelete`
    // action for a SELF-referencing FK either way (it emits a bare
    // `REFERENCES sessions(id)` with no `ON DELETE` clause), unlike every
    // other (cross-table) FK in this file. The generated migration is
    // hand-edited to add it back — see that file's own comment, same
    // "documented hand-edit for a drizzle-kit/SQLite limitation" precedent
    // as `0008_lovely_xavin.sql`.
    parentSessionId: integer("parent_session_id"),
    // Issue #1624 — a one-shot UI placement hint set at creation by
    // sessions.spawn_child's `open` option: "open this session's panel to the
    // right of / below its parent". Purely advisory — the backend never
    // touches workspaces.layout; the frontend consumes it the first time it
    // sees the (live) child. A stale value on an old row is harmless, since
    // only newly appearing children are ever acted on.
    openHint: text("open_hint", { enum: ["right", "below"] }),
    // #1339 — JSON-encoded TerminalPalette the session was started with
    // (services/session-start-palette.ts). Inherited by a child spawned without
    // one; exposed to clients only as `startTheme`. Null when none was known.
    startPalette: text("start_palette"),
    // JSON-encoded `Record<string, string>` (issue #822) — extra env vars
    // injected into this session at spawn, on top of whatever a dock
    // control or direct API caller set at creation. Persisted (not just
    // passed through spawn opts) for the same reason MULLION_HOOK_TOKEN
    // is (see pty-manager.ts's loadOrCreateHookToken): a session's dtach
    // master can outlive the Mullion process, and a re-bootstrap on
    // reattach (Session.spawnInternal) must rebuild the exact same launch
    // plan, not a launch-time-only one that silently loses this the
    // moment the server restarts. Nullable — most sessions set none.
    // Same JSON-as-text convention as `workspaces.layout`/`settings.data`.
    env: text("env"),
    // #2804 — the Task Master task that spawned this session (worker, review or
    // rebase worker), set once at creation by createSessionRecord when its caller
    // passes `taskId`. Lets the reconciler's sweep tell a task's session from one
    // a human opened in the same worktree. Deliberately no FK: a task can be
    // deleted, and the sweep reads a missing task as "no task links this
    // session". NULL for every manual session and for rows predating the column.
    taskId: integer("task_id"),
    // #4628 — which GitHub identity the session's own git/gh acts as, decided
    // once at creation (services/session-github-role.ts) so it outlives the
    // task, the parent and a restart. NULL only on rows predating the column.
    githubRole: text("github_role", { enum: ["manual", "worker", "reviewer"] }),
    // #3982 — the session asked to be told when its pull request needs it (CI failed,
    // conflicts, a review, new comments, merged or closed). Set by the session itself
    // (`sessions.watch_pr`) or through PATCH /api/sessions/:id; the poller's
    // `services/pr-watch-notifier.ts` reads it. Never set on a Task Master session
    // (its own loop handles that). `watchPrWakes` counts the wake-ups queued since
    // the watch was last turned on, so the cap survives a restart.
    watchPr: integer("watch_pr", { mode: "boolean" }).notNull().default(false),
    watchPrWakes: integer("watch_pr_wakes").notNull().default(0),
    // #3985 — consecutive automatic usage-limit resumes delivered for this session
    // with no completed turn (or human input) in between. Stopped at 3; persisted so
    // the cap survives a restart and the message queue's 1-hour finished-row pruning.
    autoResumeAttempts: integer("auto_resume_attempts").notNull().default(0),
    // Set by the reconciler (and only there) when it flips a row to "exited"
    // because the HOST REBOOTED under the session — its persisted host boot id
    // differs from the current one — rather than the program ending on its own.
    // `status` stays "exited": this is a second fact about the same row, not a
    // new status every consumer would have to learn. It makes the row offer
    // POST /api/sessions/:id/restore, which relaunches it as a replacement
    // session. NULL for every other exit and for rows predating the column.
    interruptedAt: integer("interrupted_at", { mode: "timestamp" }),
    // The agent CLI's own conversation id, captured with `interruptedAt`
    // BEFORE terminate() deletes the session's state file (the only place it
    // lives). What the restore resumes; NULL when the CLI never reported one.
    restoreAgentSessionId: text("restore_agent_session_id"),
    // Issue #3990 — set only when this session was created by
    // POST /api/sessions/:id/handoff. Grants this session ONE read-only
    // permission: reading the source session's transcript via
    // sessions.transcript (get_session_transcript). Deliberately separate from
    // parentSessionId so it carries no child permissions, no kill cascade, and
    // is not inherited by this session's children or by a later handoff.
    transcriptSourceSessionId: integer("transcript_source_session_id"),
    // Issue #4193 — launched with the background limits. A restore, promote or
    // handoff replacement has no parent, so only this says so. Read it through
    // `runsInBackground`, which also covers children from before the column.
    background: integer("background", { mode: "boolean" }).notNull().default(false),
  },
  (table) => [
    index("sessions_task_id_idx").on(table.taskId),
    foreignKey({
      columns: [table.parentSessionId],
      foreignColumns: [table.id],
    }).onDelete("set null"),
    // Perf audit finding A3 — SQLite does not auto-index FK columns, and
    // every project-scoped session query (routes/sessions.ts's list/lookup
    // paths, the ON DELETE CASCADE from projects) filters/joins on this
    // column. Without it, every one of those is a full table scan.
    index("sessions_project_id_idx").on(table.projectId),
    // Issue #1223 — DB-level, defense-in-depth guard for the same
    // (projectId, composeProject) identity that project-docker.ts's in-process
    // `withStackLock` mutex (issue #1182) already serializes within one
    // process. The mutex can't protect a second backend process (or any
    // future `kind: "dock"` insert that bypasses it) against creating a
    // second concurrently-active `docker-stack:<composeProject>` session —
    // this index is what closes that gap. Scoped to exactly the
    // `docker-stack:` name prefix `stackSessionName()`/
    // `findActiveStackSession()` already use as this identity, NOT all
    // `kind: 'dock'` rows — a `docker-logs:<containerName>` row (the
    // per-service log-stream sessions, a wholly separate check-then-create-
    // free path with its own churn) must stay ungoverned by this index, or
    // a routine log-stream toggle could 500 on an unrelated unique
    // violation. This index intentionally tolerates a stale `active` row
    // left behind by a not-yet-reconciled dead process (session-reconciler.ts's
    // sweep lags 5s-1h) — a caller that hits SQLITE_CONSTRAINT_UNIQUE here
    // is expected to re-run the same liveness check
    // `findActiveStackSession` already trusts (`app.pty.isMasterAliveState`),
    // flip the stale row to `exited` if it's actually dead, and retry the
    // insert once (see `createSessionRecord`'s `unique-conflict` result
    // variant and `startStackSession`'s handling of it) — never treat the
    // violation itself as proof the existing row is the right one to reuse.
    uniqueIndex("sessions_stack_identity_unique")
      .on(table.projectId, table.name)
      .where(sql`kind = 'dock' AND status = 'active' AND name LIKE 'docker-stack:%'`),
  ],
);

// One row per Android device Mullion has been asked to manage — either an
// emulator (AVD) instance it spawns itself, or a physical device (a phone)
// it has connected to over adb wireless debugging. `status` records INTENT
// (has this been explicitly stopped?), not live process state — same split
// as `sessions` above: whether an emulator's systemd scope is actually
// alive right now, or a phone is actually reachable over adb right now, is
// only known by DeviceManager, in-memory, in whichever Node process
// currently holds it; routes merge the two rather than trusting this
// column alone.
//
// `kind` distinguishes the two, and the columns below split accordingly:
// an emulator has an `avdName` (never a bare `serial` — its serial is
// synthesized as `emulator-<port>`) and Mullion owns spawning it inside a
// systemd scope; a physical device has a `serial` (the adb TCP address,
// `host:port`) and no `avdName`, `port`, or scope — Mullion never spawns
// it, only calls `adb connect` against an address the user already paired.
// A killed physical row does NOT disconnect the phone from the host's adb
// server (that server's connection state is shared with the user's own
// tooling, outside Mullion's ownership) — see DeviceManager.kill()'s own
// comment.
export const devices = sqliteTable(
  "devices",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    hostId: text("host_id")
      .notNull()
      .default("local")
      .references(() => hosts.id),
    // Optional association with a project — e.g. so a project's "Build &
    // Run" action can target this device by default. Nullable: like an
    // external `previews` row, one emulator can serve every project on the
    // host, not just one.
    projectId: integer("project_id").references(() => projects.id, { onDelete: "cascade" }),
    // Cosmetic label the user can rename; falls back to `avdName`/`serial`
    // when unset.
    name: text("name"),
    // Which platform's engine runs this device (#1943). `kind`, `avdName`,
    // `serial` and `port` below stay Android-shaped (adb + scrcpy); an iOS
    // Simulator is identified by `udid` instead. Every row that predates this
    // column is an Android one, which is the default it reads back as.
    platform: text("platform", { enum: ["android", "ios"] })
      .notNull()
      .default("android"),
    kind: text("kind", { enum: ["emulator", "physical"] })
      .notNull()
      .default("emulator"),
    // The Simulator's UDID (`xcrun simctl list`), set only for `platform:
    // "ios"` — null for an Android device, which is identified by `avdName` or
    // `serial`.
    udid: text("udid"),
    // The AVD name passed to `emulator -avd <avdName>`. Only set for
    // `kind: "emulator"` — null for a physical device.
    avdName: text("avd_name"),
    // The adb TCP address ("host:port") a physical device was connected
    // at, passed to `adb connect <serial>`/used as its adb serial
    // directly. Only set for `kind: "physical"` — null for an emulator
    // (whose serial is always `emulator-<port>`, synthesized rather than
    // stored).
    serial: text("serial"),
    // The adb port Device.spawn() allocated for this AVD's `emulator-<port>`
    // serial — set once, immediately, by DeviceManagerOptions.onPortAssigned
    // (see that field's own comment on why immediately rather than after
    // boot succeeds). Null until a device has spawned at least once. This
    // is the durable record `DeviceManager.getOrCreate()`'s reattach path
    // needs to recover a restart-surviving scope's serial — see that
    // method's own comment. Always null for `kind: "physical"` — a
    // physical device has no emulator port pool slot to reserve; see
    // readActiveDevicePorts()'s own filter in src/plugins/device.ts.
    port: integer("port"),
    status: text("status", { enum: ["active", "killed"] })
      .notNull()
      .default("active"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [index("devices_project_id_idx").on(table.projectId)],
);

// Phase 3, issue #182 — records which project browser (src/services/
// browser-manager.ts's BrowserManager, #179) a session's browser pane(s)
// are bound to, so the agent automation API (#183) can target "this
// session's browser" without the caller naming a project id, and so a
// session's close can tear down the browser it was using (#182's own
// wording — see src/services/session-browsers.ts for what actually happens,
// since BrowserManager pools one Chromium instance per *project*, shared
// across every session in it: closing one session's binding only closes
// the underlying browser once no other session still references it).
// One row per session (`uniqueIndex` below) rather than the roadmap's
// literal "multiple browser panes per session, targeted by index" — there
// is exactly one Page per project's pooled browser today, so a second
// binding row for the same session would have nothing distinct to point
// at; upserted on each /ws/browser/:sessionId connect (routes/browser.ts).
export const sessionBrowsers = sqliteTable(
  "session_browsers",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    sessionId: integer("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    lastAttachedAt: integer("last_attached_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    // Issue #2448 — the execution target (host + checkout) this session's
    // browser was bound to when it was first attached, so a later focus or
    // placement change never re-points an open panel or automation at another
    // checkout's browser. Both NULL on a row written before targets existed:
    // that is the explicit legacy mapping to the project's default target
    // (project host, project checkout) — see services/session-browsers.ts.
    targetHostId: text("target_host_id"),
    targetCheckoutRoot: text("target_checkout_root"),
    // Issue #2672 — the preview endpoint within that checkout (the pool key's
    // third part), so closing the session rebuilds the SAME target it opened.
    // Issue #2688 — "" = fixed with no endpoint (the legacy value). NULL on a
    // remote host's row = not fixed yet: the spawn-time binding exists so the
    // session end can close the browser, but the endpoint is decided when the
    // browser is first used (services/browser-target.ts). NULL on a local
    // host's row (or a pre-#2688 row) reads as "no endpoint".
    targetEndpoint: text("target_endpoint"),
  },
  (table) => [uniqueIndex("session_browsers_session_id_unique").on(table.sessionId)],
);

// Issue #2641 — a remote target's browser the primary failed to close (host
// offline, agent too old, request error). One row per target, so a close the
// primary could not deliver is retried with backoff instead of leaking the
// browser on that host; `gaveUpAt` marks a leak the retries stopped chasing,
// which the Hosts view reports. `forget` asks the host to also delete the
// target's storage state (a removed checkout).
export const pendingBrowserCloses = sqliteTable(
  "pending_browser_closes",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    hostId: text("host_id").notNull(),
    checkoutRoot: text("checkout_root").notNull(),
    endpoint: text("endpoint").notNull().default(""),
    legacy: integer("legacy", { mode: "boolean" }).notNull().default(false),
    forget: integer("forget", { mode: "boolean" }).notNull().default(false),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    nextAttemptAt: integer("next_attempt_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    gaveUpAt: integer("gave_up_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("pending_browser_closes_target_unique").on(
      table.projectId,
      table.hostId,
      table.checkoutRoot,
      table.endpoint,
    ),
  ],
);

// Phase 3, issue #184 — a named cookie profile imported from the operator's
// real Chrome/Firefox browser on this same host, applied to a project's
// pooled Playwright browser (BrowserManager, #179) on launch so it starts
// already-authenticated. `cookiesEnc` holds app.encryption.encryptJson(...)
// of a Playwright-shaped cookie array (see src/services/browser-cookie-
// import.ts) — same encrypted-at-rest convention as hosts.machineCredentialEnc
// (src/services/host-registry.ts). One row per (projectId, label) — "label"
// is the operator-chosen name ("work" vs "personal") the roadmap's
// "support multiple profiles" asks for; re-importing the same label
// upserts/refreshes it ("re-import on demand" — cookies expire) rather than
// accumulating duplicate rows.
export const browserCookies = sqliteTable(
  "browser_cookies",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    browser: text("browser", { enum: ["chrome", "firefox"] }).notNull(),
    cookiesEnc: text("cookies_enc").notNull(),
    cookieCount: integer("cookie_count").notNull().default(0),
    importedAt: integer("imported_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("browser_cookies_project_id_label_unique").on(table.projectId, table.label),
  ],
);

// TASK_STATUSES/TaskStatus imported and re-exported near the top of this
// file (see that import's own comment) — see src/shared/constants.ts for
// the full lifecycle-vocabulary doc comment (Phase 6 Task Master, 6.9/#233).

// Phase 6 Task Master (6.9/#233, hardening the Phase 2.5 Thin Slice's
// #214/#227) — one row per task, the Mullion-local hub the roadmap's Task
// Model & Task Board section specifies: GitHub is a synced durable
// projection of a task (when one is linked), not the board's backend. A
// task can be created locally with no GitHub issue at all (issueNumber/
// htmlUrl nullable — see below) or ingested from a labeled issue by the
// watcher (src/services/task-watcher.ts). `status` gained a full lifecycle
// in 6.2 (backlog -> ready -> claimed -> in_progress -> reviewing ->
// done/failed — see TASK_STATUSES/task-state.ts); render/ordering
// (boardOrder) and runtime state (worktreePath/branchName/sessionId/
// reviewSessionId) are local-only tiers with no GitHub representation, per
// the roadmap's three-tiers-of-task-state framing.
export const tasks = sqliteTable(
  "tasks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    // Nullable (6.9): a chat-created or backlog-groomed local task has no
    // GitHub issue. Verified empirically that SQLite's unique index below
    // treats NULLs as distinct, so any number of local tasks per project
    // coexist freely alongside deduped GitHub-linked ones — no partial
    // index needed.
    issueNumber: integer("issue_number"),
    title: text("title").notNull(),
    body: text("body"),
    // Nullable alongside issueNumber (6.9) — same "no issue, no URL" case.
    htmlUrl: text("html_url"),
    // Free text, not a DB enum — see TASK_STATUSES above for the closed
    // TypeScript union route/service code validates against
    // (task-state.ts's canTransition). A DB-level enum would need a
    // migration every time a state is added; this column already survived
    // one vocabulary change (pending/claimed -> the full lifecycle) without
    // one, by design.
    status: text("status").notNull().default("backlog"),
    // Local-only render/ordering tier (roadmap's Task Model & Task Board
    // section) — column position / drag order within a status. Deliberately
    // never encoded into `status` itself; never pushed to GitHub.
    boardOrder: integer("board_order").notNull().default(0),
    // #4228 — a person dropped the card here: among Ready and queued tasks,
    // these sort by `boardOrder`, ahead of automatic positions. A trigger
    // (the migration) clears it on every change of status.
    placedByHand: integer("placed_by_hand", { mode: "boolean" }).notNull().default(false),
    // #4228 — when the task was marked "Do next"; see shared/task-queue-order.ts.
    // The same trigger clears it once the task has left the queue for good.
    doNextAt: integer("do_next_at", { mode: "timestamp_ms" }),
    // #4619 — this task builds its whole epic (task-feature-hold.ts holds the
    // sub-issues). A trigger clears it when the task is cancelled.
    featureMode: integer("feature_mode", { mode: "boolean" }).notNull().default(false),
    // #4620 — what a feature build's orchestrator declared, and the waits it is
    // in (task-feature-turn.ts). All cleared by a trigger when the task leaves
    // `in_progress`. `featureStopAt` set: it waits for a person.
    featureStopKind: text("feature_stop_kind", { enum: ["plan", "preview", "question"] }),
    featureStopNote: text("feature_stop_note"),
    featureStopAt: integer("feature_stop_at", { mode: "timestamp_ms" }),
    // `mullion task done`; counts only for the worker round it was called in.
    featureDoneAt: integer("feature_done_at", { mode: "timestamp_ms" }),
    // #4622 — set once, after the feature's pull request merged and the merged
    // parts' sub-issues were closed (task-feature-finish.ts).
    featureFinishedAt: integer("feature_finished_at", { mode: "timestamp_ms" }),
    // When Mullion last typed into the orchestrator: a turn that ended before
    // this is not evaluated again.
    featurePromptedAt: integer("feature_prompted_at", { mode: "timestamp_ms" }),
    // Set: waiting out a rate limit until then. `featureLimitSeenAt` is the
    // failure already handled, so one failure is prompted once.
    featureLimitUntil: integer("feature_limit_until", { mode: "timestamp_ms" }),
    featureLimitSeenAt: integer("feature_limit_seen_at", { mode: "timestamp_ms" }),
    // #4629 — a feature build's orchestrator has ended its turn, so it holds no
    // worker slot (task-slot-refresh.ts).
    featureWorkerIdle: integer("feature_worker_idle", { mode: "boolean" }).notNull().default(false),
    // Set once claimed — links this task to the currently/most-recently
    // spawned worker session. Cascades to null (not delete) on session
    // removal since the task record itself should survive a killed session
    // for history/debugging.
    //
    // #772 — a normal transition that supersedes or ends this link
    // (approve, give-up, retry, the force re-seed behind an auto-return
    // round) now kills the OLD session first, before writing the new value
    // or nulling this column. Before that fix, the old session was simply
    // left running — no path in the task lifecycle ever terminated it once
    // this pointer moved on, so it lingered indefinitely as a live process
    // with no task attached to it. See task-approve.ts's cleanupTaskSessions
    // and task-retry.ts's enqueueRetry for the two call sites that touch this
    // column directly.
    sessionId: integer("session_id").references(() => sessions.id, { onDelete: "set null" }),
    // Claimed-task-never-starts-a-turn fix — whether the worker's most
    // recent spawn (claim/auto-claim/retry) actually delivered an initial
    // prompt as argv (see task-claim.ts's own doc comment on why this moved
    // off stashSeed's SessionStart `additionalContext`, which injects
    // context but never submits a turn). Previously this existed only as
    // the claim/retry HTTP response's own `seedDelivered` field — real at
    // the moment of the call, but invisible on any later view of the task
    // (a page reload, another tab, the reconciler's own log line). Null
    // means "never claimed" (a `ready`/`backlog` task); every claim/retry
    // spawn sets this true/false alongside sessionId, mirroring
    // reviewSeedDelivered below (added for the review agent by #487, before
    // the worker side had the same "invisible after the fact" gap).
    seedDelivered: integer("seed_delivered", { mode: "boolean" }),
    // 6.2 — the optional advisory review agent's session (see the Review
    // agent design decision). Independent lifecycle from sessionId: it's
    // spawned fresh each time a task enters "reviewing" and never resumed
    // across a reject cycle.
    //
    // #772 — every fresh "-> reviewing" entry now kills the OLD review
    // session (task-reconciler.ts) before nulling this column, same
    // reasoning as sessionId's own comment above. A reject-and-re-review
    // cycle previously orphaned the prior round's review session with no
    // task row pointing at it at all — strictly less recoverable than
    // sessionId's own equivalent gap, since there was no pointer left to
    // even find it by.
    reviewSessionId: integer("review_session_id").references(() => sessions.id, {
      onDelete: "set null",
    }),
    // #487 — mirrors the worker claim's own `seedDelivered` signal above for
    // the review agent, which HAD no such signal at the time: it's spawned
    // unconditionally, and its prompt is silently skipped when the resolved
    // command's adapter can't receive one (e.g. OpenCode, or any
    // KNOWN_AGENTS entry with no adapter at all). Null means "no review
    // agent was spawned for this task" (most tasks); a spawn always sets
    // this true/false alongside reviewSessionId, so a promptless review
    // session is visible on the row instead of only in a server log line.
    reviewSeedDelivered: integer("review_seed_delivered", { mode: "boolean" }),
    // #738 follow-up — the review-agent spawn moved out of the `→
    // reviewing` transition (task-reconciler.ts's `processPendingReviewSpawns`,
    // a separate pass gated on `reviewSessionId IS NULL`) so it can hold
    // until CI reports on the PR's head commit instead of spawning before
    // the PR even exists. That split needs its own concurrency guard: this
    // column is a CAS claim written immediately before the spawn's own I/O
    // (`createSessionRecord`), gated on `status = "reviewing" AND
    // reviewSessionId IS NULL AND reviewSpawnClaimedAt IS NULL`, so a human
    // hitting Reject/Give-up mid-spawn can't race a second claim into
    // existence. That gate also, deliberately, does not protect the CAS
    // claim's OWN final write — Reject/Give-up/Approve CAS on `status`
    // alone and know nothing of this column, so one landing while
    // `createSessionRecord` itself is in flight still wins; the claim's
    // final write re-checks `status = "reviewing"` too and discards
    // (terminates) an orphaned spawn rather than recording it. Reset to
    // null alongside `reviewSessionId` on every fresh `→ reviewing` entry (a
    // second review round needs its own claim), and cleared back to null on
    // a failed spawn attempt so the next tick retries. A claim left non-null
    // by a process crash mid-spawn — nothing else ever clears it — is
    // reclaimed once it's older than `REVIEW_SPAWN_CLAIM_STALE_MS`
    // (task-reconciler.ts), rather than the task losing its reviewer
    // forever to a redeploy that happened at the wrong instant.
    reviewSpawnClaimedAt: integer("review_spawn_claimed_at", { mode: "timestamp" }),
    // Review-feedback loop — the review agent's own findings, read from the
    // round-suffixed file it wrote (see task-prompt.ts's
    // taskReviewFindingsPath) once its session reaches "finished". Appended
    // across rounds under a `## Round N` header (never replaced), so a
    // round-1 finding stays visible even after a round-2 review reuses
    // reviewSessionId for its own, newer session. Null means no findings
    // have been ingested yet — could be a task with no review agent
    // configured, one still running, or one that genuinely found nothing.
    reviewFindings: text("review_findings"),
    // How many times this task has already driven an automatic
    // "reviewing -> in_progress" round back to the worker — not just from a
    // changes-requested review verdict anymore (#772's roadmap follow-up):
    // see `lastAutoReturnReason` below for the full trigger vocabulary.
    // Bounded by the resolved cap (`resolveMaxAutoReturnRounds`: the project's
    // `maxAutoReturnRounds`, else the install-wide
    // `taskMaster.maxAutoReturnRounds`; 0 = unlimited) — previously hardcoded
    // to a single round
    // (`reviewRounds < 1`) — and, once incremented, NEVER reset — not by
    // Retry, not by a human Reject — so a task's auto-return budget is
    // spent once per lifecycle no matter how many times a human sends it
    // back around by hand. The TS property was renamed from `reviewRounds`
    // to `autoReturnRounds` to match; the underlying SQL column stays
    // `review_rounds` deliberately — every other migration in this repo is
    // a purely additive `ALTER TABLE ... ADD`, and a genuine column rename
    // risks drizzle-kit treating it as a drop-and-add against a live DB.
    autoReturnRounds: integer("review_rounds").notNull().default(0),
    // Which trigger most recently drove an auto-return round — distinct
    // from the verdict itself (`lastReviewVerdict`, below), since not every
    // trigger is a review verdict. Null until the first auto-return.
    lastAutoReturnReason: text("last_auto_return_reason", {
      enum: ["review", "ci", "pr-comment", "suggestions", "conflict"],
    }),
    // Set when a "suggestions" round (an APPROVED review that left only
    // suggestions) returns to `reviewing`: the approving verdict still holds
    // for the head the worker just pushed, so NO review agent is spawned and
    // the task goes straight to the CI / auto-approve gates. Cleared at
    // every site that clears the review fields for a genuine re-review
    // (the `in_progress -> reviewing` transition when a review is wanted,
    // processReviewingTasks' ingest). Null means the verdict, if any, was
    // earned by a review of the current head.
    approvalCarriedAt: integer("approval_carried_at", { mode: "timestamp" }),
    // The reviewSessionId whose findings have already been read and acted
    // on (comment posted, review_findings appended, auto-return decided) —
    // NOT the same question autoReturnRounds answers. A task can sit in
    // "reviewing" for a long time with its review agent finished and ZERO
    // findings (nothing to auto-return for), and the reconciler polls every
    // "reviewing" task on every tick; without this marker that task would
    // be re-ingested (and re-commented) on every single tick forever. Null
    // means the current reviewSessionId's output hasn't been processed yet.
    reviewFindingsIngestedSessionId: integer("review_findings_ingested_session_id"),
    // #2369 — the review handle for an external reviewer (Hermes), whose review
    // is an HTTP run rather than a local session, so it has no sessions row to
    // point reviewSessionId at. `reviewRunId` is the run (or an `unsent:` marker
    // when dispatch gave up — see task-reconciler.ts); `reviewRunIngestedId` is
    // the run whose verdict has been ingested, the counterpart of
    // reviewFindingsIngestedSessionId (equal to reviewRunId means "verdict is
    // in"); `reviewRunDispatchedAt` anchors the poll's give-up window;
    // `reviewRunHeadSha` is the PR head the run was asked to review. All four
    // are nulled wherever the session columns are, so a re-armed review
    // dispatches a fresh run.
    reviewRunId: text("review_run_id"),
    reviewRunDispatchedAt: integer("review_run_dispatched_at", { mode: "timestamp" }),
    reviewRunHeadSha: text("review_run_head_sha"),
    reviewRunIngestedId: text("review_run_ingested_id"),
    // #4096 — a review run that ended because the review provider is rate-limited
    // (an outage, not a verdict). `reviewProviderLimitedRunId` names the run;
    // the limit is active only while it equals `reviewRunId`, so a fresh run
    // (or a cleared handle) supersedes it without a separate reset.
    // `reviewProviderResetAt` is the reset time the provider's message carried
    // (null when it carried none). `reviewProviderRetriedResetAt` is the reset
    // time of the window the automatic retry already spent its one attempt on:
    // a retry fires only for a reset strictly later than it.
    reviewProviderLimitedRunId: text("review_provider_limited_run_id"),
    // #4610 — the same hold for a reviewer that runs as a session: names the held
    // review session. Equal to `reviewSessionId`, this task's review is held;
    // set with no review at all, the task waits for that session's limit.
    reviewProviderLimitedSessionId: integer("review_provider_limited_session_id"),
    reviewProviderResetAt: integer("review_provider_reset_at", { mode: "timestamp" }),
    reviewProviderRetriedResetAt: integer("review_provider_retried_reset_at", {
      mode: "timestamp",
    }),
    // Task 259314's investigation (issue #1038) — the moment the machine
    // genuinely stopped acting on this task's own initiative, as opposed to
    // autoReturnRounds merely reaching the resolved cap. The two are NOT the
    // same instant: autoReturnTask bumps autoReturnRounds to the cap value
    // at the START of the task's LAST permitted round (the worker is still
    // running, and the review that follows it still spawns unconditionally
    // — see processPendingReviewSpawns, which has no cap check by design,
    // since that final review is the only thing telling a human what's
    // still broken). Deriving "needs a human" from autoReturnRounds alone
    // made the board claim the machine had stopped while it was still
    // actively working the branch. This column is the ground truth
    // instead: null means either not capped, or capped but the machine
    // hasn't announced it yet (worker still finishing, or the confirming
    // review still in flight); non-null means nothing further happens on
    // its own — genuinely safe for a human to touch the branch.
    //
    // Hermes review (PR #1040) — set whenever a capped task's review round
    // is durably ingested (processReviewingTasks, gated on `capReached`
    // alone), NOT only when that round wanted another round
    // (verdict "changes-requested"): a capped task whose FINAL review comes
    // back clean or inconclusive is just as genuinely parked — nothing
    // auto-returns a non-"changes-requested" verdict either way — but a
    // narrower gate left that case unannounced forever. Only THAT site
    // (and the two external-event cap-notice sites, CI/PR-comment) can post
    // an actual "needs a human" GitHub comment alongside the write, since
    // only they know they're at the cap; the ingest write on a clean/
    // inconclusive final round sets this column with no comment to match —
    // the column tracks "stopped," not "a specific comment landed." Set
    // BEFORE any GitHub comment post at the three cap-notice sites in
    // task-reconciler.ts (not after — a crash between the two must leave
    // the banner correct, not stuck on "in flight" forever), and cleared at
    // every site that puts the task back into motion (autoReturnTask, the
    // Reject route, the reviewing<->in_progress transitions, claim, retry).
    autoReturnCapAnnouncedAt: integer("auto_return_cap_announced_at", { mode: "timestamp" }),
    // WHY the machine stopped, written in the same write as
    // `autoReturnCapAnnouncedAt` above (which stays the "stopped" signal):
    // `cap` — the round cap was reached; `no-progress` — the worker came back
    // from a changes-requested round without pushing anything; `finding-persisted`
    // — the reviewer marked the same earlier finding still open on two
    // consecutive rounds. Only meaningful while the announce stamp is set (a
    // stale value is harmless and the board ignores it), and cleared wherever
    // that stamp is. Three more reasons are tied to `mergeError` instead and
    // do NOT need the stamp: `rebase-exhausted` — the auto-rebase budget is
    // spent and the PR still conflicts; `blocked-threads` — the merge is
    // blocked on unresolved review conversations Mullion did not open; and
    // `ci-status-stalled` — a non-Actions status stayed pending on a green
    // head (see below).
    // `review-post-failed` also needs no stamp: an approving review could not be
    // posted to GitHub; it holds auto-approve and auto-merge and is cleared by the
    // next review ingest.
    // Those are set with the merge error, cleared wherever it is cleared and
    // when the task merges (task-merge-human.ts).
    // `pr-closed` — an approved (`done`) task's PR was closed WITHOUT merging
    // (task-pr-closed.ts). Set with a mergeError; only a merge clears it (a
    // re-armed merge sweep that finds the PR still closed must not re-announce,
    // and restores a mergeError that "Merge now" blanked).
    // `ci-status-stalled` — #2904: a non-Actions status (codecov's
    // `codecov/patch`) stayed `pending` past the stall window on a head whose
    // Actions checks are all green, and the coverage upload was re-run twice
    // without the status ever resolving. Set with a mergeError; it is a
    // merge-tied reason like the two above it (the merge is what the stall
    // holds), so it lives and dies with that mergeError.
    needsHumanReason: text("needs_human_reason", {
      enum: [
        "cap",
        "no-progress",
        "finding-persisted",
        "rebase-exhausted",
        "blocked-threads",
        "review-post-failed",
        "pr-closed",
        "ci-status-stalled",
        // The PR has more review comments than could all be read, so the task
        // is not approved or merged automatically. Merge-tied, like the above.
        "review-comments-incomplete",
        // The base branch changed a workflow file the PR changes too, so GitHub
        // refuses Mullion's merge. Merge-tied, like the above.
        "workflow-merge",
        // A cancelled check holds an approved task's merge and re-running it
        // did not help or could not be done (task-merge-cancelled.ts). Merge-tied.
        "merge-check-cancelled",
        "ci-unfixable",
        "ci-still-red",
        // #3604 — a required check was CANCELLED on the head (not red), and
        // re-running its Actions run did not clear it.
        "ci-cancelled",
        // A code-scanning check is red on the head: only a human can triage
        // the alerts. A review-loop reason, parked like `ci-still-red`.
        "code-scanning-alerts",
        // The review ended without a verdict even after its one automatic
        // re-arm (`flagExhaustedInconclusiveReviews`); set with the announce
        // stamp, cleared by Retry review, a human push or a later verdict.
        "review-inconclusive",
        // #3234 — the provider quota resets beyond `rateLimitMaxParkHours`, so
        // the worker was not parked; set with the task `failed`, the reset in
        // `rateLimitUntil` and the provider text in `rateLimitMessage`.
        "rate-limited",
        "worker-not-started",
        // #3553 — a follow-up round reached reviewing with uncommitted work
        // the worker was asked to commit and did not. Cleared when a later
        // auto-approve finds the tree clean.
        "dirty-worktree",
        // #4523 — the worktree left the task's branch and could not be put
        // back; `ciHoldNote` says where it is and what to do. Nothing is pushed,
        // reviewed or started until it is on the branch again.
        "off-branch",
        // Review dispatch is held while the worktree and PR heads diverge.
        "head-diverged",
        // #4327, #4488 — the worker could not be restarted for an auto-return
        // after repeated tries with the host reachable.
        "review-return-failed",
        // #4620 — a feature build's orchestrator waits for a person
        // (`featureStopKind`/`featureStopNote` say what for).
        "feature-stop",
      ],
    }),
    // #4327, #4488 — an auto-return whose worker restart failed; it spaces and
    // counts the retries (task-review-return.ts). Null otherwise.
    pendingReviewReturn: pendingReviewReturnColumn("pending_review_return"),
    // `ci-unfixable` — the worker was returned for a red check and declared, in
    // its `task-<id>.ci-unfixable.<head>` file, that no change to this PR can fix
    // it (an upstream advisory with no patched release, an outside service down);
    // `ci-still-red` — it came back without pushing and re-runs of the failed
    // jobs did not clear the check, or could not be made. Both are review-loop reasons: they are set
    // with the announce stamp above, cleared where it is cleared, and a human
    // push re-arms the task. `ciHoldNote` carries the check names and, for
    // `ci-unfixable`, the worker's sanitised reason. `ci-cancelled` (#3604) is
    // the same park for a check whose latest run was CANCELLED, after re-runs of
    // the run that owns it did not clear it; `ciHoldNote` names the checks.
    // `code-scanning-alerts`'s note names the checks and their output titles.
    // `off-branch` (#4523) keeps its note here too: where the worktree is and
    // what to do about it.
    ciHoldNote: text("ci_hold_note"),
    // `ci-unfixable` only: the open issue in the task's own repo that tracks the
    // root cause the worker cited as `Tracked in #N` (confirmed through the API
    // before it is stored). The parked task resumes when it closes as completed
    // (`task-ci-blocker.ts`); cleared with `ciHoldNote`. Null for every other park.
    ciBlockerIssue: integer("ci_blocker_issue"),
    // What the red check's log says it was (`ci-failure-classifier.ts`): `timeout`
    // or `infrastructure`, with the sentence for the card in `ciFailureCause`. Set
    // by the same park that writes `ciHoldNote`, cleared with it; null for a real
    // failure, which keeps the generic text.
    ciFailureKind: text("ci_failure_kind", { enum: ["timeout", "infrastructure"] }),
    ciFailureCause: text("ci_failure_cause"),
    // The head a human's "Re-run failed jobs" was spent on: one request per head
    // (claimed before the GitHub call), a new head reads as unspent.
    ciManualRerunHeadSha: text("ci_manual_rerun_head_sha"),
    // JSON `HeadDivergenceInfo` written when review dispatch parks a task on
    // `head-diverged` (patch-identity check via `git cherry`). Cleared when the
    // heads match or the remote head is adopted.
    headDivergence: text("head_divergence"),
    // The PR head a human chose "Merge anyway" on while only NON-required checks
    // were red. `attemptMerge`'s `unstable` arm merges only while this equals the
    // PR's current head, so a later push voids it. Never read by the `blocked`
    // arm: a red REQUIRED check is not overridable.
    mergeOverrideHeadSha: text("merge_override_head_sha"),
    // How often the merge sweep refreshed the branch because the base changed
    // one of the PR's files after its checks ran (task-merge-stale-base.ts).
    // Capped, so two such PRs cannot keep refreshing each other; cleared by a
    // recorded merge or a return to the worker.
    staleBaseRefreshes: integer("stale_base_refreshes").notNull().default(0),
    // The push of a reviewing task held until an approved task that changes the
    // same files has merged (task-ahead-hold.ts). `startedAt` stays after the
    // hold ends: it says this worker round (`reviewingAt`) already had one.
    aheadHoldStartedAt: integer("ahead_hold_started_at", { mode: "timestamp" }),
    aheadHoldEndedAt: integer("ahead_hold_ended_at", { mode: "timestamp" }),
    aheadHoldTaskId: integer("ahead_hold_task_id"),
    // The card's line; null when no hold is on.
    aheadHoldNote: text("ahead_hold_note"),
    // Issue #1039 — the PR head SHA a review round's ingested findings were
    // actually about, recorded at every ingest write alongside
    // reviewFindingsIngestedSessionId above (task-reconciler.ts's
    // processReviewingTasks). The one thing this exists to answer: has a
    // human pushed a fix directly to the branch since the last review, on a
    // task that's capped and parked (autoReturnCapAnnouncedAt non-null)?
    // reannounceCappedTasksAfterHumanPush (task-reconciler.ts) compares this
    // against the PR's current head SHA (read from the existing
    // github-pr-poller.ts cache, `getPRsStatus` — no extra GitHub API call)
    // and, on a mismatch, clears autoReturnCapAnnouncedAt/reviewSessionId to
    // earn exactly one more genuine review — WITHOUT incrementing
    // autoReturnRounds, since the human did the work, not the worker. Never
    // cleared elsewhere: unlike autoReturnCapAnnouncedAt, a stale value here
    // is self-correcting (the very next ingest overwrites it), not a signal
    // that needs resetting on every resume path.
    lastReviewedHeadSha: text("last_reviewed_head_sha"),
    // #4630 — the head the last review with a verdict covered: the delta base
    // of the follow-up review. Only ingestReviewOutcome writes it, because
    // lastReviewedHeadSha is also stamped with heads no review has read (a
    // human-push re-arm, a CI park). Null means unknown: a full review.
    reviewCoveredHeadSha: text("review_covered_head_sha"),
    // #3807 — the commit the current worker spell was seeded against. Written
    // by autoReturnTask when the round is seeded, and by Reject and a human
    // Retry when a human starts the next spell (neither clears
    // lastAutoReturnReason). A Retry that resumes a branch writes it at
    // dispatch, from the resumed worktree and before the session is spawned,
    // because the failed spell may have committed past the previous
    // baseline. A branchless Retry and Start fresh clear it: those discard
    // the checkout, and a fresh claim at baseSha must not inherit the
    // abandoned spell's head.
    // Not by ingest, the inconclusive flag, or a human-push re-arm: those
    // rewrite lastReviewedHeadSha (the head a review covered, or a later
    // push), so that column is not a round-start baseline on the reading
    // side. A rate-limited round's "did this spell add a commit?" check
    // compares the
    // worktree to this, not to lastReviewedHeadSha. Null on a seeded round
    // means the head was not recorded; callers fail open rather than guess
    // baseSha. A first attempt with no recorded head compares to baseSha;
    // a recorded head is read either way.
    // Rolled back with the rest of a failed re-seed. Not surfaced: the board
    // has no use for it, same posture as a column the route does not select.
    roundStartHeadSha: text("round_start_head_sha"),
    // This round answers a review verdict or a human's "Send back", so it has
    // to add a commit. It stays set while the task is parked for adding none
    // (services/task-unchanged-round.ts).
    roundOwesCommit: integer("round_owes_commit", { mode: "boolean" }).notNull().default(false),
    // #4626 — a human pushed to a parked task's branch and the review of that
    // push has no verdict yet. Set by reannounceCappedTasksAfterHumanPush, and by
    // a late push of the worker's own commits to a parked task (#4570). While
    // set, the verdict is not judged against the worker round before the push.
    // Cleared by the next conclusive verdict, and by the handoff of any worker
    // round that runs first. Not surfaced to the board.
    humanPushRearmed: integer("human_push_rearmed", { mode: "boolean" }).notNull().default(false),
    // The parked worker's final message, cut short; plain text the agent wrote,
    // so it is never rendered as markup or sent to GitHub.
    workerLastMessage: text("worker_last_message"),
    // #757 — the newest GitHub PR review comment (from an unresolved thread,
    // excluding Mullion's own review bot) already acted on by an auto-return
    // round. Prevents re-triggering a round for a comment already answered:
    // a comment thread stays "unresolved" from GitHub's own perspective
    // until a human clicks Resolve, so without this cursor the SAME
    // unresolved thread would drive a fresh round on every reconcile tick
    // forever. Null means no PR-comment round has ever fired for this task.
    // Advanced only after a round actually starts (autoReturnTask returns
    // `{ ok: true }`) — never on a lost CAS race, so a losing attempt
    // doesn't silently skip comments a later, successful attempt still
    // needs to see.
    lastPrReviewCommentAt: integer("last_pr_review_comment_at", { mode: "timestamp" }),
    // 6.2/6.8 — durable record of the task's worktree, set at claim time.
    // Previously this existed only as sessions.cwd, with nothing marking it
    // as a worktree or naming its owning task; 6.8's cleanup (clean-check
    // gated removal, boot-time orphan prune) and 6.7's push both need it,
    // and sessions.cwd alone doesn't survive the worker session's own
    // removal.
    worktreePath: text("worktree_path"),
    // 6.2/6.7/6.8 — the branch git actually created for this task, with
    // shape `mullion/task-<id>-<slug>` (see git-worktree.ts's
    // deriveTaskBranchName for the single source of truth and the
    // namespace regex it matches). The id is in the name for uniqueness
    // (issueNumber is nullable, so a name derived from it would collide
    // every local task onto `mullion/task-null`); the title slug makes
    // the branch self-describing in `git branch` and on the GitHub PR
    // header, and is frozen at claim time — see deriveTaskBranchName's
    // doc comment for why renaming on a title edit would break retry.
    // Recorded here so cleanup/push never have to re-derive it.
    branchName: text("branch_name"),
    // Issue #3229 — the branches this task's "Start fresh" ABANDONED, and the
    // hosts they were abandoned on: JSON
    // `[{"hostId":"macbook","branch":"mullion/task-7-foo"}]`, oldest first.
    //
    // A "Start fresh" (issue #3194) abandons a waiting retry's preserved
    // branch: it stays on the host that owns it, with the worker's commits,
    // and the task is re-queued as a NEW claim. The branch NAME is
    // deterministic, so that new claim would derive the very name the
    // abandoned branch still holds — and its orphan-clear would delete it,
    // destroying the only copy of those commits. This column is the record
    // that stops it: the claim path derives a name that differs from every
    // name listed here (see git-worktree.ts's deriveTaskBranchName), and
    // clearOrphanedTaskWorktree never deletes a branch it names.
    //
    // Written ONLY by task-start-fresh.ts (appended to, never rewritten),
    // read by the claim path and by the orphan-clear's guard. It is a list
    // rather than a single name because a task can be started fresh more than
    // once, and each of those branches is equally worth keeping.
    abandonedBranches: text("abandoned_branches"),
    // #491 — the resolved commit SHA the worktree was actually branched
    // from, captured at claim time (local-hosted projects only — remote
    // projects branch from the literal "HEAD" and this stays null, same
    // boundary #484 draws elsewhere). A SHA, not a symbolic ref like
    // "origin/main": the ref moves as the default branch advances, so
    // storing the symbolic form and re-resolving it later for a diff-stat
    // would silently diff against a base the branch was never actually cut
    // from. Preserved (not cleared) across retry, since retry resumes the
    // same branch from the same original base.
    baseSha: text("base_sha"),
    // Explicit per-task implementation agent override (nullable: falls back to
    // issue directive -> project.defaultAgent -> global settings).
    agent: text("agent"),
    // Explicit per-task review agent override (nullable: falls back to
    // issue directive -> project.defaultReviewAgent; "none" disables review).
    reviewAgent: text("review_agent"),
    // 6.2/6.7 — the resolved launch command actually used for the worker
    // session (task.agent -> issue `Agent:` line -> projects.defaultAgent ->
    // settings.launchers.defaultAgent), recorded once at claim time so the
    // panel can show which agent a task ran under without re-deriving
    // precedence after any of those inputs later change.
    agentCommand: text("agent_command"),
    // Issue #957 — the resolved opencode model the worker actually ran
    // under (tasks.model -> issue `Model:` line -> settings.opencode.defaultModel),
    // recorded once at claim time for display in the panel, same posture as
    // `agentCommand` above. `null` means opencode's own fallback (priority
    // 3/4 — last-used or first model) ran.
    model: text("model"),
    // Issue #958 — same shape as `model` above, for opencode's `small_model`
    // config key. Recorded at claim time alongside `model`.
    smallModel: text("small_model"),
    // Issue #2491 — the user's own model choices from the task detail panel,
    // kept apart from `model`/`smallModel` above (the value RESOLVED at claim
    // time, overwritten on every claim) so a choice stays distinguishable from
    // the record of what ran. They are the top tier of task-model-resolve.ts's
    // chain; `null` = no task-level choice, fall through to the issue-body
    // directive, project and install defaults. `reviewerModel` is the same
    // choice for the review agent (it has no resolved-record twin).
    modelOverride: text("model_override"),
    smallModelOverride: text("small_model_override"),
    reviewerModel: text("reviewer_model"),
    // Issue #1954 — where the task REQUIRES its worker to run: the `Platform:`
    // / `Host:` directives of the issue body, resolved at dispatch and stored
    // as JSON (`{"platform":"darwin"}`, `{"hostId":"…"}` or both). Recorded
    // beside `agentCommand` so the requirement a past placement honoured (or
    // was refused for) can be read back, even after the issue body changes.
    // `null` = the task asked for nothing: placement is the usual policy.
    placementRequirement: text("placement_requirement"),
    // The operator's per-task host choice (Task Details → Host), editable while
    // the task is not yet claimed, like `agent` / `modelOverride`. A host id;
    // `null` = no choice, placement follows the issue body and the project.
    // At claim it REPLACES the issue body's `Host:` line (its `Platform:` /
    // `Capability:` lines still apply) — task-placement-resolve.ts's
    // `effectivePlacementRequirement`. Cleared when the host is deleted.
    hostOverride: text("host_override"),
    // 6.7 — the durable "linked PR" field from the roadmap's Tier-1
    // (durable/shareable) list. Set once Task -> PR promotion succeeds.
    prUrl: text("pr_url"),
    // Draft-PR-at-review — the PR number alongside prUrl, needed to look the
    // PR back up (comment on it, mark it ready for review) without parsing
    // it out of prUrl. Set at the same time as prUrl, whether that's the
    // reconciler opening a draft at "-> reviewing" or approve's own
    // fallback create path for a task claimed before this shipped. Doubles
    // as the idempotency check for both: a second "-> reviewing" (after an
    // auto-returned review round) or a second approve attempt sees this
    // already set and pushes new commits to the existing PR instead of
    // creating another one.
    prNumber: integer("pr_number"),
    // #761 — the agent-supplied Conventional Commits title (worker writes it
    // to a sessionsDir-relative file as part of its finish contract; see
    // taskCommitTitlePath's own doc comment, task-prompt.ts), validated and
    // ingested at the same "-> reviewing" transition openDraftPRForTask runs
    // from, so the draft PR's very first create call already has it.
    // Nullable: absent (project doesn't opt in via
    // projects.conventionalCommitTitles), or malformed (didn't match the
    // Conventional Commits pattern) — either way task-promote.ts falls back
    // to the raw task title, never blocking promotion on this.
    prTitle: text("pr_title"),
    // Merge-on-approve — the durable *intent* to merge this task's PR, set
    // when approve runs on a project with mergeOnApprove on (or by a manual
    // "Merge now"/"Retry merge" click). Bounds task-reconciler.ts's
    // processMergeRequests sweep candidate set: without this column, rollout
    // would retroactively try to merge every historically-approved PR.
    // Cleared once the PR is merged (or found already merged/closed) — the
    // rate limiter (backoff between attempts) is intentionally in-memory
    // only, not durable, same reasoning as retryStrandedDraftPRs' own
    // draftPrRetryBackoff.
    mergeRequestedAt: integer("merge_requested_at", { mode: "timestamp" }),
    // Merge-on-approve — the last merge-sweep failure reason (conflicts with
    // main, checks blocked, no token, ...), surfaced in the task drawer. A
    // separate column from githubSyncError, which clearGithubSyncError would
    // otherwise clobber independently of this sweep's own state.
    mergeError: text("merge_error"),
    // `mergeError` is a hold that needs nobody (running checks, a rebase in
    // progress), not a failure. Written by recordMergeError and cleared wherever
    // `mergeError` is.
    mergeWaiting: integer("merge_waiting", { mode: "boolean" }).notNull().default(false),
    // JSON `MergeBlockedThreads` (task-merge-human.ts): which foreign review
    // threads block the merge, written with `needsHumanReason =
    // "blocked-threads"`. Only meaningful while that reason is set; null when
    // the thread list was unavailable (the generic message stands).
    mergeBlockedThreads: text("merge_blocked_threads"),
    // #4647 — a human approved over a non-approving verdict and chose to have
    // Mullion's own review threads resolved. Written by the approve route in the
    // same write that sets `done`; cleared on send-back, on reopen and when a
    // review is ingested. Auto-approve never sets it.
    openThreadsAccepted: integer("open_threads_accepted", { mode: "timestamp" }),
    // #758 — how many times the merge sweep has spawned a worker to resolve
    // a real conflict (`dirty` mergeableState) with the base branch. A
    // deliberately SEPARATE counter/cap from `autoReturnRounds` above: this
    // never transitions the task out of `done` (there is no outgoing edge
    // from `done` — task-state.ts), so `autoReturnTask`'s CAS-on-"reviewing"
    // mechanism doesn't apply here, only the same shape (bounded counter,
    // give-up once spent). A lifetime count: only a human Reject or Retry,
    // or a conflict return that made progress (#4353, bounded), resets it to 0;
    // a merge/rebase-clearing path must not. See `attemptAutoRebase`
    // (task-reconciler.ts) for the cap.
    rebaseAttempts: integer("rebase_attempts").notNull().default(0),
    // Continuation nudges typed into a worker whose turn ended with no commits,
    // and when the last one was typed (task-nudge.ts). Only meaningful while
    // `lastNudgedAt >= claimedAt` — every re-entry into in_progress restamps
    // `claimedAt`, which retires an older spell's count without a reset write.
    nudgeCount: integer("nudge_count").notNull().default(0),
    lastNudgedAt: integer("last_nudged_at", { mode: "timestamp" }),
    lastStallNudgedAt: integer("last_stall_nudged_at", { mode: "timestamp" }),
    // #4352 — times this rebase attempt or conflict round was sent back
    // because the branch still conflicted with the freshly fetched base
    // (task-base-conflict.ts). Cleared when a new attempt or round starts.
    baseConflictRepeats: integer("base_conflict_repeats").notNull().default(0),
    // When the last conflict-round follow-up was typed (primary clock), and
    // the `workFinishedAt` of the turn it answered (worker host clock, ms).
    baseConflictRepeatAt: integer("base_conflict_repeat_at", { mode: "timestamp" }),
    baseConflictRepeatTurnEnd: integer("base_conflict_repeat_turn_end"),
    // A worker that lost its connection to the model provider
    // (task-connection-lost.ts): attempts typed, when the last one was, the
    // error being answered, and whether it still waits for an attempt. The
    // count is only meaningful while `connectionRetryAt >= claimedAt`.
    connectionRetryCount: integer("connection_retry_count").notNull().default(0),
    connectionRetryAt: integer("connection_retry_at", { mode: "timestamp_ms" }),
    connectionLostAt: integer("connection_lost_at", { mode: "timestamp_ms" }),
    connectionLostDetail: text("connection_lost_detail"),
    connectionRetryPending: integer("connection_retry_pending", { mode: "boolean" })
      .notNull()
      .default(false),
    // #758 — set when an auto-rebase worker is spawned, read back on the
    // next merge-sweep tick to decide "is an attempt already in flight" —
    // NOT session-exited detection, because a Task Master worker is told to
    // stay running after it finishes (see buildTaskMasterPreamble), so a
    // still-"active" session is the COMMON case for a finished attempt, not
    // a signal one is still working. A timestamp older than
    // REBASE_ATTEMPT_STALE_MS is treated as abandoned, mirroring
    // REVIEW_SPAWN_CLAIM_STALE_MS's own reclaim reasoning. Cleared once the
    // merge sweep leaves the `dirty` state (clearMergeState). The review
    // hold-back it drives ends early, too: once the PR is mergeable again and
    // the rebase worker's `workFinishedAt` (#1735 — "work done", not "turn
    // ended") is newer than this stamp with a derived `finished` status, the
    // reviewing sweep clears it. Session status alone was never safe (a
    // finished worker stays "active"); `workFinishedAt` is the signal.
    rebaseStartedAt: integer("rebase_started_at", { mode: "timestamp" }),
    // The PR head when the auto-rebase worker was spawned: the record of that
    // attempt. The judge (settleRapidRebaseExit) reads it while
    // `rebaseStartedAt` is set, and task-rebase-push.ts while a finished rebase
    // may still be unpushed (#4260), so it can outlive the judgement.
    rebaseSpawnHeadSha: text("rebase_spawn_head_sha"),
    // The tip of the PR's base branch when that worker was spawned. A rebase
    // pushed after its attempt window must contain it (task-rebase-push.ts, #4260).
    // Null: unknown, then the current tip is required instead.
    rebaseSpawnBaseSha: text("rebase_spawn_base_sha"),
    // The head Mullion last pushed to the task's branch, and when (every push
    // goes through task-push-record.ts). Null: not pushed since this was added,
    // or the host's agent could not say. task-late-commits.ts leases its push on
    // this commit, so a head somebody else pushed is never overwritten.
    lastPushedHeadSha: text("last_pushed_head_sha"),
    lastPushedAt: integer("last_pushed_at", { mode: "timestamp_ms" }),
    // #4660 — `rebasedHeadSha` is what the merge sweep's own rebases made of the
    // reviewed head `rebasedFromReviewedSha`: the reviewed work, as long as the
    // latter still equals lastReviewedHeadSha.
    rebasedFromReviewedSha: text("rebased_from_reviewed_sha"),
    rebasedHeadSha: text("rebased_head_sha"),
    // Rebase attempts that ended within RAPID_EXIT_MS without moving the PR
    // head. Refunded from `rebaseAttempts` until the cap, so a dead agent does
    // not spend the real attempts.
    rebaseAbortedAttempts: integer("rebase_aborted_attempts").notNull().default(0),
    // Rebase attempts refunded because the worker landed a mergeable head that
    // main then outran, plus conflict returns that reset the attempts after
    // making progress (#4353). Capped (MAX_REBASE_OUTRUNS) so neither can loop.
    rebaseOutrunCount: integer("rebase_outrun_count").notNull().default(0),
    // Whether the last `conflict` auto-return got the branch onto a newer base
    // (#4353, task-conflict-return.ts). Null: not judged yet. True: it did, so
    // `rebaseAttempts` was reset and a later conflict counts as a new one.
    // False: it did not, or `rebaseOutrunCount` is spent. Cleared when the next
    // conflict return starts.
    conflictReturnProgress: integer("conflict_return_progress", { mode: "boolean" }),
    // Whether the head a rebase worker pushed contained the default branch's
    // tip at that moment: the base is fetched first, then an ancestry check
    // on the worker's host (task-rebase-ancestry.ts). True: the push was a
    // clean rebase onto the then-current tip, so settleRapidRebaseExit
    // refunds the finished attempt even when the PR later reads conflicting
    // or cannot be read. False: the push did not contain the tip (conflicts
    // left unresolved, or the base moved before the push). Null: unknown —
    // every row from before this column, and a fetch or ancestry check that
    // could not run (fail open: never recorded as true). Cleared when a new
    // attempt is spawned and wherever rebaseAttempts is reset.
    rebasePushContainedBaseTip: integer("rebase_push_contained_base_tip", { mode: "boolean" }),
    // The outage that interrupted the current rebase attempt (#4285,
    // task-rebase-outage.ts): its worker's host was unreachable, or GitHub's
    // rate limit stopped Mullion. Such an attempt is given back if the PR head
    // never moved. Cleared like the attempt's other markers; kept when the
    // give-backs are spent, for the park message.
    rebaseInterruptedBy: text("rebase_interrupted_by", {
      enum: ["host-unreachable", "github-rate-limit"],
    }),
    // The PR head a red-CI auto-return last sent to the worker. A red check on
    // this SAME head means the worker came back without pushing a fix (a lost
    // runner or abandoned job is not something code can change), so Mullion
    // re-runs the failed jobs itself and then parks the task, instead of
    // spending another round per sweep tick on an identical prompt.
    ciReturnHeadSha: text("ci_return_head_sha"),
    // Re-runs of the failed Actions jobs on `ciReturnHeadSha` (capped by
    // MAX_CI_RERUNS_PER_HEAD); reset whenever a new head is returned.
    ciRerunCount: integer("ci_rerun_count").notNull().default(0),
    // #3604 — the head a CANCELLED check's Actions run was re-run on, and how
    // many times. Separate from `ciRerunCount` above: no worker is returned for
    // a cancelled check (it is not red), so nothing would reset that counter,
    // and stamping `ciReturnHeadSha` would stop a later red check on the same
    // head from returning the worker. The count belongs to this head column: a
    // different head reads as 0.
    ciCancelledRerunHeadSha: text("ci_cancelled_rerun_head_sha"),
    ciCancelledRerunCount: integer("ci_cancelled_rerun_count").notNull().default(0),
    // #2904 — the head a coverage RE-UPLOAD was requested for, and how many
    // were requested on it. A DELIBERATELY separate counter from
    // `ciRerunCount` above: that one counts re-runs of a RED check on a head
    // the worker was already returned for, and it is reset to 0 whenever the
    // worker is returned again — which is not this case at all. Here the
    // worker is NOT being sent back (nothing in the diff can fix a status
    // Codecov never posted), so the count has to survive on its own: capped
    // per head, and a NEW head resets it (the counter belongs to the head
    // column below, not to the task).
    coverageReuploadHeadSha: text("coverage_reupload_head_sha"),
    coverageReuploadCount: integer("coverage_reupload_count").notNull().default(0),
    // When the last coverage re-upload was REQUESTED on that head (#2904).
    // Durable, so the "at least 20 minutes apart" spacing survives a restart
    // instead of being spent again the moment Mullion comes back up.
    coverageReuploadAt: integer("coverage_reupload_at", { mode: "timestamp" }),
    // A red NON-required check that first ran after approve (a check that skips
    // draft PRs runs for the first time on the un-draft at approve): the head a
    // fix worker was spawned for on the `done` task, and how many were spawned
    // over the task's life (task-post-approve-ci-fix.ts). One per head, capped
    // per task, so a check no change fixes ends at the "Held" + "Merge anyway"
    // path instead of looping.
    postApproveCiFixHeadSha: text("post_approve_ci_fix_head_sha"),
    postApproveCiFixAttempts: integer("post_approve_ci_fix_attempts").notNull().default(0),
    // A `claimed` row that is a queued RETRY: when a slot frees, the dispatch
    // sweep resumes the preserved branch instead of cutting a fresh worktree.
    resumeQueued: integer("resume_queued", { mode: "boolean" }).notNull().default(false),
    // #4408 — which dispatch holds a sessionless `in_progress` reservation.
    // Written by the two reservations (task-claim-dispatch.ts,
    // task-claim-retry.ts), cleared by their final write and `release()`, and
    // read by task-stranded-dispatch.ts after a server stop in between.
    dispatchReservation: text("dispatch_reservation", { enum: ["claim", "retry"] }),
    // Suggestions-round workers that ended within RAPID_EXIT_MS with the PR
    // head unchanged.
    suggestionsRapidExits: integer("suggestions_rapid_exits").notNull().default(0),
    // Not before this moment is a rapid-exit worker (rebase or suggestions)
    // spawned or re-seeded again.
    rapidExitRetryAfter: integer("rapid_exit_retry_after", { mode: "timestamp" }),
    // The seed prompt of the running suggestions round, kept so a rapid exit
    // can be re-seeded with the same text after the backoff.
    suggestionsSeedPrompt: text("suggestions_seed_prompt"),
    // #3809 / #3841 — the prompt of the running auto-return or Reject round:
    // a rate-limit park's resume reads it to replay the interrupted round.
    // Set by `autoReturnTask` (restored on its failed-re-seed rollback) and
    // by the Reject route. Consumer: `dispatchQueuedRetry`
    // (task-claim.ts), which spawns with this text instead of the retry
    // prompt and keeps `approvalCarriedAt`. Deliberately NOT cleared by
    // `claimTask`'s reservation of a kept branch (which clears
    // `failureReason`/`rateLimitUntil`, the only other park signs), nor by
    // the resume itself — a resumed round can be parked again. Cleared when
    // the round ends (`handoffInProgressWorker`, the suggestions-budget
    // hand-off), if Reject fails to re-seed, and by a failed-task Retry
    // (`enqueueRetry`), "Start fresh" and a fresh claim (no kept branch).
    // Null on rows from before the column.
    resumeSeedPrompt: text("resume_seed_prompt"),
    // #4165 — the auto-return reason `resumeSeedPrompt` belongs to, so a park
    // resume picks that round's model. Null for a Reject's seed. Only read
    // beside a non-null seed, so clearing the seed need not clear this.
    resumeRoundReason: text("resume_round_reason", {
      enum: ["review", "ci", "pr-comment", "suggestions", "conflict"],
    }),
    // #744 — durable intent to cut a release covering this task, armed by
    // task-reconciler.ts's attemptMerge the moment this task's OWN PR
    // actually merges (case "clean" only — never on "already-done", which
    // also covers a PR closed WITHOUT merging; see that call site's own
    // comment). Per-task, not per-project, so the failure surfaces on the
    // task the way mergeError does; task-reconciler.ts's
    // processReleaseRequests sweep groups armed tasks BY project, so N tasks
    // landing in a burst coalesce into ONE release, not N. Gated on
    // projects.autoTagRelease — see that column's own doc comment.
    releaseRequestedAt: integer("release_requested_at", { mode: "timestamp" }),
    // #744 — the last autorelease-sweep failure for this task (no release
    // workflow configured, release PR blocked/dirty/behind, no write token,
    // ...), surfaced in the task drawer. A separate column from mergeError
    // (that sweep is already done by the time this one runs) and from
    // githubSyncError (clearGithubSyncError would otherwise clobber it
    // independently of this sweep's own state) — same reasoning mergeError
    // itself already documents relative to githubSyncError above.
    releaseError: text("release_error"),
    // Auto-approve — the review agent's most recently ingested verdict
    // ("approved" | "approved-with-suggestions" | "changes-requested" | "inconclusive";
    // rows written before the rename hold "clean", read as "approved"), written alongside
    // reviewFindingsIngestedSessionId in task-reconciler.ts's
    // processReviewingTasks. Durable because auto-approve's gate needs to
    // read it back later, not just at ingestion time — re-parsing the
    // rendered reviewFindings prose is not a gate worth betting a merge on.
    lastReviewVerdict: text("last_review_verdict"),
    // That review's findings no round has taken up yet (#4511): written with the
    // verdict, cleared by the round autoReturnTask starts for them. Internal:
    // app.ts strips it from responses.
    openReviewPoints: text("open_review_points"),
    // #3348 — a Hermes run that did not complete (its turn cap) was ingested
    // like a finished one, so `lastReviewVerdict` can read "approved" while
    // areas were `not-checked`. Written in the same ingest as the verdict,
    // and only for that run: a session review that exits after writing
    // findings is a supported completion and stays eligible for auto-approve.
    // Null on rows written before this column; only `true` holds the gate.
    lastReviewUnfinished: integer("last_review_unfinished", { mode: "boolean" }),
    // Why the auto-approve sweep is holding this approved task
    // (task-auto-approve-hold.ts). Cleared by a trigger on a status or verdict
    // change (the `tasks_clear_auto_approve_hold` migration): a future table
    // rebuild must recreate it. A new PR head clears it from the sweep.
    autoApproveHold: text("auto_approve_hold", { enum: AUTO_APPROVE_HOLD_REASONS }),
    // The PR head the hold applies to: the live one the sweep's visit read. The
    // poller's cache only fills an empty value where the visit read no head;
    // a null one takes the live head on a later `clearHoldOnNewHead`.
    autoApproveHoldHeadSha: text("auto_approve_hold_head_sha"),
    // Durable "this round's review post has not landed on GitHub yet" marker:
    // a JSON `PendingReviewPost` (task-github-sync.ts) holding everything a
    // retry needs to re-post the round — the findings file is gone by then.
    // Written by processReviewingTasks' ingest write (same statement as
    // lastReviewVerdict, so the verdict is never visible without it), cleared
    // by the successful post, or by a permanent failure (which is recorded in
    // githubSyncError) or the marker's age limit. While set, auto-approve and
    // the merge sweep do not act on an approving verdict, and the board shows
    // the review as waiting to be posted. A dedicated column, not
    // githubSyncError: that one is overwritten and cleared by unrelated
    // GitHub writes (task-promote.ts), which would silently drop the marker.
    reviewPostPending: text("review_post_pending"),
    // Task 409707 — when `lastReviewVerdict` above was last written, stamped
    // in the SAME ingest write. Exists only to anchor the inconclusive-review
    // re-arm sweep's grace window (`reannounceInconclusiveReviewsAfterGrace`,
    // task-reconciler.ts): a review agent that goes silently idle mid-review
    // (no `errorState`, so `isRateLimitGraceActive` never engages — see that
    // function's own doc comment) previously landed on `lastReviewVerdict =
    // "inconclusive"` with no automatic path back, because
    // `reviewFindingsIngestedSessionId` latches permanently against the
    // stalled session. `updatedAt` can't stand in for this: it bumps on
    // every unrelated write to the row (drizzle's `$onUpdate`), not just a
    // verdict ingest.
    lastReviewVerdictAt: integer("last_review_verdict_at", { mode: "timestamp" }),
    // #2252 — the `lastReviewVerdictAt` value whose "approved, needs your
    // approval" push was already sent (notifyApprovalsAwaitingHuman). Compared
    // against the column, not a clock: both are second-resolution timestamps,
    // and a new verdict rewrites `lastReviewVerdictAt`, which re-arms the push.
    approvalNotifiedVerdictAt: integer("approval_notified_verdict_at", { mode: "timestamp" }),
    // Task 409707 — bounds `reannounceInconclusiveReviewsAfterGrace` to a
    // small, fixed number of automatic re-arm attempts per review round, so
    // a genuinely-broken review adapter that goes idle-with-no-signal on
    // every attempt can't loop forever burning fresh review sessions with no
    // human in the loop. Deliberately NOT the same counter as
    // `autoReturnRounds`: an inconclusive verdict never calls `autoReturnTask`
    // (see `processReviewingTasks`'s own `wantsAutoReturn` gate, which
    // requires `verdict === "changes-requested"`), so `autoReturnRounds`
    // never advances on a repeatedly-inconclusive review and can't be reused
    // as this bound. Reset to 0 at the one site that starts a genuinely fresh
    // review round (`task-reconciler.ts`'s `in_progress -> reviewing`
    // transition) — same reasoning as `autoReturnCapAnnouncedAt`'s reset
    // there — so a later round's own stall gets its own automatic attempt.
    inconclusiveReviewRearmCount: integer("inconclusive_review_rearm_count").notNull().default(0),
    // Retired dead weight — PR #989's sequential-review-phase design (issues
    // #981/#982/#991, closed as superseded) used these two columns to
    // sequence a task's PR undraft around an external, GitHub-Actions-
    // triggered reviewer's convergence. Retired: such a workflow now
    // excludes Task Master's own branches from its automatic trigger
    // entirely (see docs/tasks-internals.md's "External review workflows"), so there
    // is no external reviewer left to sequence with. No code reads or
    // writes these anymore. Left in place rather than dropped — this repo's
    // migrations are additive-only by convention (no prior DROP COLUMN
    // exists), and `tasks` has an inbound FK from `sessions`; two unused
    // nullable columns are inert. See the PR that retired the code that
    // used them.
    externalReviewRequestedAt: integer("external_review_requested_at", { mode: "timestamp" }),
    externalReviewNote: text("external_review_note"),
    // 6.4/6.9 — intended as part of the Tier-1 durable subset, but NOT
    // actually synced today and always null in practice: nothing in src/
    // ever writes this column. The assignee flow is write-only in the other
    // direction — task-github-sync.ts calls github-write.ts's setAssignees
    // once on claim with the integration's own login, and never reads it
    // back. The column is selected into GET /api/tasks and rendered in
    // TaskDetail.tsx, so it's plumbed end-to-end and just never populated.
    // See docs/tasks.md's Known limitations.
    assignee: text("assignee"),
    // 6.2 — why a task went to "failed" (session exited before completion,
    // budget exceeded, spawn failed) — surfaced on the task row and in the
    // panel rather than only in server logs. Deliberately NOT reused for a
    // GitHub sync/promotion failure (#485): this column is also written by
    // reject (routes/tasks.ts) with the human's feedback text on an
    // in_progress task, and only rendered in the UI when
    // status is "failed" or "cancelled" — a sync error here would be both invisible on
    // any other status and capable of clobbering live reject feedback. See
    // githubSyncError below instead.
    failureReason: text("failure_reason"),
    // Diagnostic snapshot taken when the no-commits gate fails a task
    // (task-failure-diagnostics.ts): scrollback tail, agent/model, runtime,
    // git status, salvage outcome, last session events. Kept on the row so it
    // outlives the worktree and session. Capped and secret-redacted before it
    // is stored; null for every other failure reason.
    failureDiagnostics: text("failure_diagnostics"),
    // #485 — the most recent GitHub sync (task-github-sync.ts) or promotion
    // (task-promote.ts) failure, e.g. an under-scoped token's 403. Null
    // means "no known sync problem," not "never synced" — cleared on the
    // next successful sync for this task so it always reflects current
    // state, not history. Independent of failureReason/status: a task can
    // be happily in_progress while its GitHub sync is silently broken, and
    // this is the only durable, UI-visible record of that (previously only
    // a server log line, invisible even during promotion despite docs
    // claiming otherwise).
    githubSyncError: text("github_sync_error"),
    // The GitHub issue status (Backlog/Todo/In progress/In review, as an
    // `IssueStatusKey`) Mullion last wrote or last saw on the issue
    // (task-issue-status.ts). It's the echo guard for the GitHub → Mullion
    // direction: only a status that differs from this one is a human's move.
    // Without it, GitHub's default Backlog on a fresh issue would demote every
    // newly imported `ready` task. Null: never synced (a task from before this
    // column, or a repo without issue statuses).
    githubStatusSeen: text("github_status_seen"),
    // #1015 follow-up (PR #1027, Hermes review) — durable record of the
    // most recent `rate_limit` stop_failure observed for this task. Lives
    // on the task row so it survives `PtyManager.clearStaleErrorIfOlderThan`
    // (pty-manager.ts:3274, default `staleErrorSeconds` = 1800s/30min),
    // which TTL-clears the session's in-memory `errorState`/`errorAt`/
    // `errorDetail` — a stop_failure never sets `lastTurnEndedAt`, so a
    // cleared session derives to a non-`api_error`/non-`finished` status
    // and would otherwise fail the outer `(finished || api_error)` gate
    // in task-reconciler.ts, stranding the task in_progress even with
    // `rateLimitGraceMinutes` set high. With this column, the grace
    // window is anchored to the task itself and works for any value up
    // to its 1440-min cap regardless of `staleErrorSeconds`.
    //
    // Set by task-rate-limit-grace.ts's `recordRateLimitEvent` from both
    // the worker and review-agent reconcile paths the moment they observe
    // `info.errorDetail === "rate_limit"`; every observed event restarts
    // the window (matches the user mental model of "a fresh rate_limit
    // resets the clock"). Never explicitly cleared by the reconciler —
    // `status: "failed"` or a Retry that resets the task effectively
    // retires it. Nullable, no default: `null` = "no active rate_limit
    // grace," which is the safe default for every pre-existing row.
    lastRateLimitAt: integer("last_rate_limit_at", { mode: "timestamp" }),
    // #2940 — a parked task stays `ready` until this time, then may be claimed.
    // Null means it is not parked. Not `dispatchHeld`: that give-up is hours, and a weekly reset is longer.
    rateLimitUntil: integer("rate_limit_until", { mode: "timestamp" }),
    // #3234 — the provider's own message for the latest rate_limit stop_failure
    // (agy: "... Resets in 102h16m12s."), kept beside lastRateLimitAt because the
    // session's in-memory copy is TTL-cleared. Written by parkRateLimitedTask (the
    // park and the beyond-cap give-up) and shown on the card, and by
    // holdRateLimitedRebase (task-auto-rebase.ts), where its presence is what words
    // an auto-rebase hold as a rate limit. Cleared on (re)claim, on an auto-rebase
    // spawn, and wherever `rapidExitRetryAfter` is cleared (a suggestions round
    // seeded, an in_progress -> reviewing write).
    rateLimitMessage: text("rate_limit_message"),
    // #667 — dependency-aware auto-claim. Snapshot of GitHub's
    // `issue_dependencies_summary.total_blocked_by`, written on every
    // ingest (rides the `listLabeledIssues` list response for free — see
    // github.ts's TaskIssue). Deliberately NULLABLE, not
    // `NOT NULL DEFAULT 0`: null means "not yet observed" — a GitHub-linked
    // task whose dependency state has never been read (fresh webhook
    // ingest, a pre-#667 row, a sweep that hasn't reached it yet) must read
    // as unresolved/fail-closed, not as verified-zero. A local task
    // (issueNumber null) never gets this written and so always reads
    // "clear" — see task-dependencies.ts's dependencyGate table.
    dependencyCount: integer("dependency_count"),
    // JSON array of this task's currently-OPEN blockers (owner/repo/number/
    // title/htmlUrl), resolved via GET .../dependencies/blocked_by. Null =
    // never resolved, or the last resolution attempt failed (fail-closed,
    // same as a null dependencyCount). "[]" = resolved, zero open blockers.
    // See task-dependencies.ts.
    blockedBy: text("blocked_by"),
    // When blockedBy was last successfully resolved — drives the re-check
    // TTL in task-watcher.ts's autoClaimReadyTasks (avoids re-fetching
    // blockers on every sweep once webhooks or a recent check already
    // settled them).
    blockedByCheckedAt: integer("blocked_by_checked_at", { mode: "timestamp" }),
    // #701 — GitHub sub-issue hierarchy. parentIssueNumber/parentIssueRepo
    // ride the same listLabeledIssues response dependencyCount does (GitHub's
    // `parent_issue_url`, present on the plain issues-list response — no
    // extra call, verified live during planning against branchdam). Null
    // means "no parent OR never observed" — the two are indistinguishable
    // and deliberately so: unlike dependencyCount, nothing gates a claim
    // decision on this, it's a display concern only, so there's no
    // fail-closed reasoning to preserve.
    parentIssueNumber: integer("parent_issue_number"),
    // "owner/repo" of the PARENT, not necessarily this task's own project
    // repo — GitHub allows a cross-repo parent, and the title-fill pass
    // (task-watcher.ts's fillParentIssueTitles) needs the parent's own repo
    // to fetch against, not the child's.
    parentIssueRepo: text("parent_issue_repo"),
    // Denormalised onto every child row sharing a parent (e.g. 4 siblings
    // duplicate one phase title) rather than a separate cache table —
    // matches this repo's "just store what GitHub gave us" posture, and
    // staleness here is purely cosmetic. NOT part of the free ride: title
    // isn't on the list response, so this is filled lazily by
    // fillParentIssueTitles, one GitHub call per distinct parent, and
    // invalidated by upsertIssueTask only when the parent identity itself
    // changes (see that function's own comment).
    parentIssueTitle: text("parent_issue_title"),
    // GitHub's `sub_issues_summary` — also free on the same response. Only
    // meaningful when this task is ITSELF someone's parent, which requires
    // the parent to also carry the task label; on the reference install
    // none currently do, so this renders on zero cards today (documented,
    // not a bug).
    subIssueTotal: integer("sub_issue_total"),
    subIssueCompleted: integer("sub_issue_completed"),
    // The PARENT (epic) issue's own state and sub-issue summary, denormalised
    // onto every child like parentIssueTitle. Filled and refreshed by
    // task-watcher's refreshParentIssueMeta, one GitHub call per distinct
    // parent per throttle window. Null = not fetched yet. This is what the
    // board's epic filter reads for "closed / total" and for hiding closed
    // epics; the child's own subIssueTotal above says nothing about its parent.
    parentIssueState: text("parent_issue_state"),
    parentSubIssueTotal: integer("parent_sub_issue_total"),
    parentSubIssueCompleted: integer("parent_sub_issue_completed"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
    // The queue-then-dispatch split (rate-limit-storm fix) — stamped the
    // moment a task enters "claimed" (manual claim/retry unconditionally,
    // auto-claim only when it believes there's room), i.e. when the task
    // joins the queue. `claimedAt` below is stamped separately, only once a
    // worker session actually spawns — so a task that sits queued for hours
    // isn't force-failed by the budget reaper the instant it starts (that
    // reaper measures from `claimedAt`, never `queuedAt`). Never cleared
    // once set; a queued-then-dispatched task keeps this as a lifecycle
    // audit timestamp distinct from "when did its current spell start."
    queuedAt: integer("queued_at", { mode: "timestamp" }),
    // Issue #1997/#2006 — when the CURRENT run of failed (or held) dispatch
    // attempts began. Stamped by the first attempt that fails while the task
    // sits "claimed" and kept by every later one; cleared when a worker
    // spawns and when the task is (re-)enqueued. The dispatcher gives up on a
    // task that has been failing for 6 hours, and the board shows "since".
    // A column, not the dispatcher's in-memory backoff map: a redeploy must
    // not restart the give-up clock.
    dispatchFailingSince: integer("dispatch_failing_since", { mode: "timestamp" }),
    // Issue #2006 — the task is queued because its REQUIRED host is not
    // eligible right now (task-claim.ts's holdClaim), as opposed to a dispatch
    // attempt that failed. Set by holdClaim; cleared with every other write of
    // the failing run (a failed attempt, a successful dispatch, enqueue,
    // retry, the give-up). A real flag rather than a reading of
    // `failureReason`'s wording, because three behaviours hang off it: the
    // auto-claim pacing (a held task is waiting for a HOST, not a slot), the
    // give-up's worktree clear, and dropping a stale hold.
    dispatchHeld: integer("dispatch_held", { mode: "boolean" }).notNull().default(false),
    // Issue #4016 — the host whose per-host worker cap this `in_progress` task
    // occupies. Written in the SAME transaction as the claimed -> in_progress
    // reservation (the session row does not exist yet then, so it cannot be
    // derived from `sessions.host_id`) and cleared whenever the task leaves
    // `in_progress` (task-state.ts's recordTaskTransition). Null = holds no
    // host slot (every row that predates this column).
    workerHostId: text("worker_host_id"),
    // An issue filed by this install's own GitHub App bot is not trusted to run
    // unattended (an agent may have copied an outsider's text into it), so it is
    // ingested as `backlog` + "proposed" and only a human Approve makes it
    // claimable. null = an ordinary task. "approved" pins the body the human
    // saw in `approvedBodySha`; a later body edit puts it back to "proposed".
    proposalState: text("proposal_state"),
    approvedBodySha: text("approved_body_sha"),
    // Issue #4170 — how it was approved (the transition's `via`); null for
    // rows approved before this column, all by a human.
    approvedVia: text("approved_via"),
    // The task whose worker filed this issue (task-follow-up.ts). No foreign
    // key: it is history, and a deleted origin just stops being eligible.
    originTaskId: integer("origin_task_id"),
    // JSON string[] of lint errors holding a follow-up back from auto-approval.
    proposalLintFindings: text("proposal_lint_findings"),
    // Issue #3194 — the host a QUEUED RETRY is waiting for: the host its
    // worker ran on, whose preserved branch the retry resumes. Set while the
    // retry waits for that host (the original is offline and the branch is not
    // on origin, so there is nowhere else to run it); null whenever the task
    // is not waiting for a host.
    //
    // It says WHICH host the retry waits for — and that is all it says. The
    // board card and the task sidebar offer the "Start fresh" action against
    // it (the operator's way out of a wait that never ends), and the task
    // records which host owns it now.
    retryHostId: text("retry_host_id"),
    // Issue #3194 — the preserved branch is CONFIRMED to be only on the host
    // `retryHostId` names: GitHub's 404 for the branch's ref, so the work
    // exists nowhere else. THAT is what exempts the wait from the
    // dispatcher's 6-hour give-up (task-dispatch.ts): failing the task would
    // free nothing — the commits stay on that host, with the work.
    //
    // A SEPARATE flag from `retryHostId` on purpose: the two answer different
    // questions. `retryHostId` says where the retry waits (and so whether
    // "Start fresh" is offered); this says whether the branch is provably
    // stranded there (and so whether the wait may run past the give-up). A
    // wait whose origin state could NOT be confirmed waits for a host too —
    // it offers "Start fresh" — but its branch may well be on origin, so the
    // give-up still applies to it. Folding the two into one column took that
    // escape away from exactly the projects whose origin can never be
    // confirmed (a local-only repository, a project with no GitHub token).
    //
    // Issue #3232 — the confirmation SURVIVES a degraded lookup while the
    // wait lasts: a sweep whose origin lookup could not be made (a 502, a
    // rate limit, a missing token) says nothing about the branch, so it
    // leaves this column alone instead of withdrawing the confirmation — the
    // give-up would then fire on the lookup's failure rather than on the
    // wait's own clock. The column is cleared when the wait ends (the retry
    // starts, or "Start fresh" re-queues the task).
    retryStrandedOnHost: integer("retry_stranded_on_host", { mode: "boolean" })
      .notNull()
      .default(false),
    // Workflow-change approval gate: a task whose branch edits
    // `.github/workflows/` is not pushed under the App's ordinary token.
    // `workflowChange` is JSON `{ sha, files }` — the head commit and the
    // workflow files that changed — set while the push is held for the
    // operator; null when nothing is waiting. `workflowApprovedSha` is the
    // head commit the operator approved, and the only one the elevated
    // `workflows: write` token may be minted for: any new commit voids it.
    workflowChange: text("workflow_change"),
    workflowApprovedSha: text("workflow_approved_sha"),
    // Stamped at DISPATCH (the reservation transaction that flips
    // "claimed" -> "in_progress"), not at claim/retry/enqueue time — see
    // queuedAt above. Null while a task sits queued with no session yet.
    claimedAt: integer("claimed_at", { mode: "timestamp" }),
    // #4559 — the time used of the current spell's budget, and the last
    // successful check of the worker's host that it was counted up to. Reset
    // wherever `claimedAt` is set; see services/task-budget.ts.
    budgetUsedMs: integer("budget_used_ms").notNull().default(0),
    budgetCheckedAt: integer("budget_checked_at", { mode: "timestamp_ms" }),
    // 6.2 — lifecycle audit + the input to the per-task time-budget
    // deadline math (see task-reconciler.ts).
    startedAt: integer("started_at", { mode: "timestamp" }),
    reviewingAt: integer("reviewing_at", { mode: "timestamp" }),
    completedAt: integer("completed_at", { mode: "timestamp" }),
    // #1015 (archive) — a FACT, not user-visible state: this task's own PR
    // actually merged. Recorded at every place Mullion already observes a
    // PR's merge state (no new poller) — the `pull_request closed` webhook,
    // and attemptMerge's "already-done"/"clean" branches (task-reconciler.ts)
    // — so it's set whether the merge happened through Mullion or by hand on
    // github.com. Deliberately separate from archivedAt below: a merged task
    // can be un-archived (the user wants it back on the board) without this
    // column lying about whether its PR actually merged.
    mergedAt: integer("merged_at", { mode: "timestamp" }),
    // #1015 (archive) — orthogonal to `status`, not a new status value: a
    // `done`/`failed` task the user (or auto-archive, once mergedAt is set on
    // a done task) has asked to stop showing on the board by default.
    // Keeping this separate from status preserves the done-vs-failed
    // distinction and the prNumber -> task linkage PR-comment re-ingest
    // depends on, and means every existing `status === "done"` branch in the
    // services needs no auditing. Unarchive clears only this column, never
    // mergedAt.
    archivedAt: integer("archived_at", { mode: "timestamp" }),
    // #4337 — this task ended `done` as superseded: its branch held nothing
    // beyond the base, so there is nothing to merge; or (#4516) another merged
    // PR closed its issue, and `supersededLeftoverFiles` says what became of
    // its own PR. Set by `endReviewingTask`, task-pr-closed.ts and
    // task-landed-elsewhere.ts; cleared when the task leaves `done` or records
    // a merge. Null = not superseded this way. Not `supersededAt` below, which
    // marks a copy displaced by a project merge.
    endedSupersededAt: integer("ended_superseded_at", { mode: "timestamp" }),
    // #4516 — the merged PR that closed this task's issue instead of its own.
    // Null when unknown. Cleared wherever `endedSupersededAt` is.
    supersededByPrNumber: integer("superseded_by_pr_number"),
    // #4516 — a superseded task's own leftover PR: null = not yet compared with
    // the base, 0 = settled (closed or merged), above 0 = left open because
    // merging it would still change that many files, -1 = Mullion is closing it
    // and its comment is not posted yet.
    supersededLeftoverFiles: integer("superseded_leftover_files"),
    // #2292 — this copy was superseded by a project merge
    // (project-merge.ts's `mergeProjects`): another task now owns the issue,
    // so this row must never start a worker of its own. A durable marker
    // rather than a reading of `failureReason`'s wording (the `dispatchHeld`
    // column above sets that precedent — a real flag, because several
    // behaviours hang off it), and deliberately NOT the same thing as
    // `archivedAt`: a merge archives the copy, but a human can Unarchive it
    // (which clears only `archivedAt`), and the fact that a merge superseded
    // it does not change when the row is unhidden. `enqueueRetry` refuses a
    // marked task outright (it would otherwise resume the copy's branch and
    // spawn a duplicate worker for work another task already owns). Null =
    // "not superseded" — the safe default for every pre-existing row.
    supersededAt: integer("superseded_at", { mode: "timestamp" }),
    // #4636 — why the PR cannot be merged, one safe line, for a task neither the
    // auto-approve nor the merge sweep reads. Display only; written and cleared
    // by `task-pr-blocked.ts` alone, together with `prBlockedKind`. Null when
    // nothing was found to block it.
    prBlockedNote: text("pr_blocked_note"),
    // `code-scanning` only when every red check is a code-scanning one.
    prBlockedKind: text("pr_blocked_kind", {
      enum: ["checks", "code-scanning", "conflict", "threads"],
    }),
  },
  // De-dup mechanism for the watcher's poll sweep: insert-or-ignore/update
  // per (project, issue) rather than a "last-seen cursor" — see #214's
  // original design and #217/6.4's insert-or-update extension. NULLs are
  // distinct under this index (verified against SQLite directly), so it
  // only ever constrains GitHub-linked rows, never local ones.
  (table) => [
    uniqueIndex("tasks_project_id_issue_number_unique").on(table.projectId, table.issueNumber),
    // #4484 — GET /api/tasks/stats reads the tasks merged in a period.
    index("tasks_merged_at_idx").on(table.mergedAt),
  ],
);

// A single-row table holding the whole Settings-modal preferences blob as
// opaque JSON (see src/services/settings.ts for the actual shape/defaults) —
// same "backend stores/replays an opaque value" philosophy as
// `workspaces.layout`. Singleton by convention (id is always 1); a settings
// row simply doesn't exist until the first PATCH, at which point
// src/routes/settings.ts upserts it.
export const settings = sqliteTable("settings", {
  id: integer("id").primaryKey(),
  data: text("data").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// A single credential per external provider (today: "github", the primary
// PAT/OAuth/App identity, and — #737 — "github-reviewer", a second App-only
// identity) — issue #27. `provider` is the primary key rather than an
// autoincrement id since there's exactly one account connected per provider
// at a time (device flow yields one user token; per-project tokens would
// need a different shape entirely) — and, since #737, so a second identity
// is just a second row under this same table, not a schema change. The
// "github-reviewer" row only ever populates the App-only columns below
// (`githubAppId`/`githubAppPrivateKeyEnc`/`githubAppKeyRotatedAt`) — it has
// no PAT/OAuth token, login, scopes, or webhook config of its own; see
// `GITHUB_REVIEWER_PROVIDER`, src/services/github-integration.ts.
// `authTokenEnc` is encrypted at rest via EncryptionService (same convention
// as `hosts.machineCredentialEnc`/`users.notes`) when DB_ENCRYPTION_KEY is set — see
// src/services/github-integration.ts. `login`/`scopes` are cached from the
// token-validation response purely for display (Settings -> Integrations);
// never treat them as authoritative for authorization decisions.
export const integrations = sqliteTable("integrations", {
  provider: text("provider").primaryKey(),
  authTokenEnc: text("auth_token_enc"),
  tokenType: text("token_type", { enum: ["pat", "oauth"] }),
  login: text("login"),
  scopes: text("scopes"),
  webhookEnabled: integer("webhook_enabled", { mode: "boolean" }).notNull().default(false),
  webhookSecretEnc: text("webhook_secret_enc"),
  connectedAt: integer("connected_at", { mode: "timestamp" }),
  // #489 — an optional GitHub App, configured independently of the PAT/
  // OAuth token above. When present, both Task Master's own write paths
  // (sync, promote, push, issue ingest) and the base GitHub integration's
  // reads (repo-status widget, PR/CI poller) mint a short-lived installation
  // token scoped to the single repo in question — write-permissioned for
  // the former, read-permissioned for the latter — instead of using the
  // shared install-wide token above. Either flavor falls back to
  // authTokenEnc when the App isn't configured, isn't installed on a given
  // owner, or a mint fails. Webhook registration is the one exception that
  // always uses authTokenEnc: a GitHub App doesn't create per-repo hooks, so
  // there's no App-token path for it to begin with. `githubAppPrivateKeyEnc`
  // is a PEM, encrypted at rest the same way authTokenEnc/webhookSecretEnc
  // are.
  //
  // #737 — on the "github-reviewer" row, these same three columns hold a
  // SEPARATE App's credentials, used only to submit gating PR reviews
  // (`resolveReviewerToken`). That row has deliberately no PAT fallback —
  // see `resolveReviewerToken`'s own doc comment for why falling back would
  // defeat the entire mechanism.
  githubAppId: text("github_app_id"),
  githubAppPrivateKeyEnc: text("github_app_private_key_enc"),
  // #514 — stamped by setGitHubApp on every successful PUT (initial
  // configure or rotation), nulled by clearGitHubApp alongside the other
  // two App columns. Purely a display value (Settings -> Integrations
  // shows "Key set <date>") — resolveGitHubToken and the token cache never
  // read it. Pre-migration/never-configured rows are null; render nothing,
  // not "unknown."
  githubAppKeyRotatedAt: integer("github_app_key_rotated_at", { mode: "timestamp" }),
  // The App's slug (`GET /app`), saved when the credential is verified so the
  // task watcher can tell which issue author is this install's own bot
  // (`<slug>[bot]`) without a network call per sweep. Null for rows configured
  // before this column existed (resolved lazily by resolveOwnBotLogin in
  // services/github-integration.ts) and
  // nulled by clearGitHubApp.
  githubAppSlug: text("github_app_slug"),
});

// #490b — per-project webhook registration record. Distinct from
// `integrations.webhookEnabled` above (the single install-wide on/off
// switch): this is what makes `webhookRegisteredCount` in
// `GitHubIntegrationSummary` report something real (it was hardcoded `0`
// before this table existed — nothing persisted a per-repo registration
// count for it to read), and what the reconciler diffs the project list
// against to detect a project that never got a hook (added after
// `enableWebhooks` last ran, or whose registration attempt failed). One
// row per project, not per repo — a project's remote can change, so this
// can't be derived from the project row alone. `hookId` is GitHub's own
// webhook id, null while unregistered/failed; `lastError` records the most
// recent registration failure (cleared on success) so a persistently
// unregistrable project (e.g. token lost hook-admin scope) is diagnosable
// without a server-log dig. Cascade-deletes with its project.
export const webhookRegistrations = sqliteTable(
  "webhook_registrations",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    owner: text("owner").notNull(),
    repo: text("repo").notNull(),
    hookId: integer("hook_id"),
    registeredAt: integer("registered_at", { mode: "timestamp" }),
    lastError: text("last_error"),
    // #667 — which version of github-webhook.ts's registered `events` array
    // this hook was last (re-)registered against. NOT NULL DEFAULT 0 so
    // every pre-existing row starts below WEBHOOK_EVENTS_VERSION, which is
    // exactly what makes webhook-reconciler.ts re-run registration for an
    // already-healthy hook once, the only way an event-list change (e.g.
    // adding "issue_dependencies") ever reaches an install that registered
    // before it shipped — the reconciler otherwise only touches projects
    // with no hook at all. Stamped by upsertWebhookRegistration on every
    // successful registration.
    eventsVersion: integer("events_version").notNull().default(0),
  },
  (table) => [uniqueIndex("webhook_registrations_project_id_unique").on(table.projectId)],
);

// Saved URLs per project — quick-access bookmarks in the built-in browser
// (issue #109). `favorite` flags a URL to also surface in the command
// palette's Integrations section. Cascade-deleted when its project is removed.
export const projectUrls = sqliteTable("project_urls", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  projectId: integer("project_id")
    .notNull()
    .references(() => projects.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  url: text("url").notNull(),
  favorite: integer("favorite", { mode: "boolean" }).notNull().default(false),
  order: integer("order").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Issue: per-project Mullion briefing, authored from the UI rather than a
// committed file — the DB-backed producer for the spawn-time
// briefingOverride channel PR #892 wired through (see
// CreateSessionOptions.briefingOverride's own doc comment, pty-manager.ts).
// One row per project, upserted via PUT /api/projects/:id/tooling.
// Issue #942 redesigned `briefing` from a full, precedence-based
// alternate/override of a project's committed AGENTS.md region into a
// short, live, ALWAYS-ADDITIVE pinned note: no precedence, no file
// scanning. AGENTS.md is read natively by every CLI and is never
// re-injected or competed with — when this column is set, its value is
// pushed on top of whatever AGENTS.md already said; clearing it
// (project-tooling.ts's deleteProjectBriefing, NOT just writing an empty
// string) simply stops pushing anything extra. Same autoincrement-id +
// unique-index-on-project_id shape as webhookRegistrations above, not
// projectId-as-primary-key, for consistency with the rest of this file's
// per-project 1:1 tables.
//
// PR-5 (per-project skills/reviewer, issue: apply Mullion tooling to other
// repos) added `skill`/`reviewerAgent` alongside `briefing` on the SAME row
// rather than a second table — all three are per-project, UI-authored,
// spawn-time-resolved Mullion tooling, and a project may set any subset
// independently (e.g. a reviewer subagent with no custom briefing). That's
// why `briefing` is nullable here even though it wasn't originally: a row
// can now exist for skill/reviewerAgent alone. project-tooling.ts's
// clear-a-field helper only deletes the ROW once every column is null again
// — clearing one field never discards the other two.
export const projectTooling = sqliteTable(
  "project_tooling",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    // `skill`/`reviewerAgent` below are capped at
    // MAX_PROJECT_TOOLING_FIELD_BYTES (project-tooling.ts); `briefing` (the
    // pinned note, issue #942) has its own much smaller
    // MAX_PROJECT_BRIEFING_FIELD_BYTES — kept in sync with
    // internal-schemas.ts's spawnSessionSchema `briefingOverride`/
    // `projectSkill`/`projectReviewerAgent` maxLength by hand, the same
    // "duplicated rather than imported across a DB-schema/DB-less-agent-
    // schema boundary" posture internal-schemas.ts's own header comment
    // documents for MAX_SESSION_ENV_ENTRIES/MAX_SESSION_ENV_VALUE_LENGTH.
    briefing: text("briefing"),
    // Raw SKILL.md content (YAML frontmatter + Markdown body) for a
    // project-specific Claude Code/opencode skill — composed into a
    // per-session bundle by hook-adapters/mullion-bundle.ts's
    // composeClaudeSessionBundle (Claude Code's --plugin-dir) and
    // opencode.ts's prepareLaunch (skills.paths). codex/agy have no
    // equivalent ephemeral channel (see the plan's per-CLI coverage table);
    // the UI surfaces those two as "requires repo setup" (PR-6).
    skill: text("skill"),
    // Raw subagent Markdown content (Claude Code's own `name`/`description`/
    // `tools`/`model` frontmatter shape, matching .claude/agents/
    // mullion-reviewer.md's own format — the starter template this is
    // meant to be edited from). Composed into the same per-session Claude
    // Code plugin dir as `skill` above. opencode.ts's prepareLaunch
    // TRANSLATES this (deriveOpenCodeReviewerAgentFile) rather than writing
    // it verbatim — opencode's own `agent/<name>.md` config schema hard-
    // rejects Claude Code's `tools:`/`model:` frontmatter shape at config-
    // load time (verified empirically this session: `Expected object |
    // undefined, got "Read, Grep, Glob, Bash" tools`, not a soft failure —
    // the whole session fails to start). codex/agy have no subagent concept
    // at all.
    reviewerAgent: text("reviewer_agent"),
    updatedAt: integer("updated_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [uniqueIndex("project_tooling_project_id_unique").on(table.projectId)],
);

// A collapsible named sidebar section that workspaces can optionally belong
// to — vision item #4 (cmux workspace groups). Deliberately simpler than
// cmux's own model: no "anchor workspace" owning the group header, just a
// plain container a workspace references by id. Orthogonal to `projects`
// (which group *sessions* by folder) — see the plan for why these two
// grouping axes are intentionally separate.
export const groups = sqliteTable("groups", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  icon: text("icon"),
  color: text("color"),
  collapsed: integer("collapsed", { mode: "boolean" }).notNull().default(false),
  position: integer("position").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// Issue #213 (roadmap 4.7) — one row per `NotificationEvent` (see
// src/services/pty-manager.ts), mirrored to disk by src/plugins/event-store.ts
// so a session's notification history survives past its in-memory ring
// buffer (EVENTS_MAX = 100, FIFO-evicted) and process restarts. Opt-in via
// settings.sessions.eventPersistence (default off) — except `stop_failure`
// rows, which are stored either way so a rate-limit park can read the
// provider reset (#3984). Every other kind stays unstored while the setting
// is off. The retention sweeps still apply to whatever was stored.
//
// Issue #213 cross-host capture: as of remote-event-subscriber.ts, this table
// also holds events from every enrolled agent host, not just sessions this
// process itself spawned — see event-store.ts's own doc comment. The unique
// index below on (session_id, seq, ts, kind) is what makes that safe: a
// remote subscription replays its buffered events on every reconnect
// (REPLAY_MAX_EVENTS in events.ts), and this index lets insertSessionEvents
// use onConflictDoNothing() to silently drop the replayed duplicates rather
// than re-inserting them. NULL session_id (orphaned rows, onDelete: "set
// null" below) is NOT deduped by this index — SQLite treats NULLs as
// distinct in a UNIQUE index — but that's fine: orphaning happens strictly
// after insert, so a row can only reach NULL after already being counted
// once, and the age/count sweeps still bound orphan growth independently.
export const sessionEvents = sqliteTable(
  "session_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    // `set null`, not `cascade` — same tradeoff `tasks.sessionId` above
    // documents ("the task record itself should survive a killed session
    // for history/debugging"), applying at least as strongly to a history
    // feature: the whole point is to outlive the session (and even the
    // project, since there's no project FK here at all — only the
    // retention sweep below bounds growth long-term). Cascade would be
    // tidier but would silently destroy the history the moment a project
    // is deleted, defeating the point of this table. foreign_keys is ON
    // for this connection (see db/client.ts), so this constraint is
    // actually enforced at runtime, not just declared.
    sessionId: integer("session_id").references(() => sessions.id, { onDelete: "set null" }),
    // Per-session sequence number from NotificationEvent.seq — monotonic
    // within a session, not globally unique (two different sessions both
    // legitimately have a seq:1; see that field's own doc comment in
    // pty-manager.ts).
    seq: integer("seq").notNull(),
    // Deliberately plain text, not a SQL enum matching NotificationEvent's
    // "kind" union (15+ members already and still growing) — same reasoning
    // `tasks.status` uses: a DB-level enum would need a migration every
    // time a new kind is added.
    kind: text("kind").notNull(),
    // Raw epoch milliseconds, mirroring NotificationEvent.ts (Date.now())
    // directly — deliberately NOT Drizzle's `mode: "timestamp"` (which
    // every other timestamp column in this file uses), because that mode
    // is second-granularity by this file's own convention, and truncating
    // to seconds here would introduce a unit mismatch against the
    // in-memory event objects this table mirrors. Don't "fix" this to
    // match the rest of the file — it's intentionally different.
    ts: integer("ts").notNull(),
    // Opaque JSON blob (JSON.stringify(event.payload)) — same
    // "backend service is the only thing that parses this" convention as
    // `settings.data`/`workspaces.layout` above.
    payload: text("payload"),
  },
  (table) => [
    // The query path's typical filter (a session's events, in time order).
    index("session_events_session_id_ts_idx").on(table.sessionId, table.ts),
    // Reconnect-replay dedupe for remote-event-subscriber.ts — see this
    // table's own doc comment above for why (session_id, seq, ts, kind) is
    // the right dedupe key and what it does NOT cover.
    uniqueIndex("session_events_dedupe_idx").on(table.sessionId, table.seq, table.ts, table.kind),
    // Perf audit finding A3 — event-history.ts's sweepOldSessionEvents runs
    // `WHERE ts < ?` with no session_id predicate, hourly, over the whole
    // table. The composite index above is useless for that query (its
    // leftmost column is session_id, so a ts-only filter can't use it) —
    // this standalone index is what the sweep actually needs.
    index("session_events_ts_idx").on(table.ts),
  ],
);

// A workspace is a named, saved dockview layout — the cmux-style "tab" that
// groups a whole split arrangement of terminals, not a single terminal. The
// backend treats `layout` as an opaque JSON blob (dockview's own
// api.toJSON()/fromJSON() shape, including each panel's params.sessionId) —
// same philosophy as `sessions.command` being an opaque string. Nullable
// because a freshly created workspace has no layout yet (empty dockview grid).
export const workspaces = sqliteTable("workspaces", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  layout: text("layout"),
  // Nullable: an ungrouped workspace is the common case. `set null` on
  // delete so removing a group leaves its former members ungrouped rather
  // than deleting them — a group is pure view metadata, same philosophy as
  // this table's own hard-delete (see workspaces.ts).
  groupId: integer("group_id").references(() => groups.id, { onDelete: "set null" }),
  position: integer("position").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// #3033 — a session opened in a workspace on the fold (800-1099px) or the
// phone, waiting for a desktop client to add its pane. The fold and the phone
// never write `workspaces.layout` (a device-local view, see the frontend's
// useWorkspacePersistence), so the open is recorded here and the desktop
// client, which does save the layout, adds the pane with its own dockview API
// and acknowledges it (deletes the row). The backend never reads the layout
// for this: it only stores which session, in which workspace, beside which
// reference session. One row per (workspace, session): opening it again on
// the fold before the desk applied it just updates the reference.
export const workspacePendingOpens = sqliteTable(
  "workspace_pending_opens",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    workspaceId: integer("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    sessionId: integer("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    // The session the new one replaced in its half on the fold (or on the
    // phone's single pane); the desktop places the new pane beside it.
    referenceSessionId: integer("reference_session_id").references(() => sessions.id, {
      onDelete: "set null",
    }),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("workspace_pending_opens_workspace_session_unique").on(
      table.workspaceId,
      table.sessionId,
    ),
    // killSession drops a session's opens by session alone.
    index("workspace_pending_opens_session_idx").on(table.sessionId),
  ],
);

// #3537 — projects pinned to a workspace. While that workspace is active the
// sidebar tree, the right sidebar's project picker, and the Dock (#4014) keep
// listing them, even with nothing of theirs tiled. Per workspace and
// server-side, unlike the Dock's "+ Add project" pins (global, per-browser
// localStorage). Stored beside the layout, not inside it:
// `workspaces.layout` stays an opaque blob. Either side's delete removes the
// pin; project-merge.ts re-points pins onto the surviving project.
export const workspacePinnedProjects = sqliteTable(
  "workspace_pinned_projects",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    workspaceId: integer("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    position: integer("position").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("workspace_pinned_projects_workspace_project_unique").on(
      table.workspaceId,
      table.projectId,
    ),
    // The project-side cascade and project-merge.ts look pins up by project.
    index("workspace_pinned_projects_project_idx").on(table.projectId),
  ],
);

// #95 prerequisite — a single, auto-generated VAPID keypair for Web Push,
// not an env var: src/plugins/env.ts's @fastify/env schema has `required: []`
// (every var optional-with-default), so an env-var-only VAPID design would be
// a silently-disabled feature for anyone who doesn't read the docs. Generated
// on first subscribe via web-push's generateVAPIDKeys() and persisted here —
// see src/services/push-store.ts. Singleton row (id=1, enforced at the
// service layer, not a DB constraint — same convention as this file's other
// single-row tables). `privateKeyEnc` follows the `_enc`-suffix convention
// integrations.authTokenEnc/webhookSecretEnc establish for secrets at rest,
// decrypted via app.encryption. `publicKey` is public key material, not a
// credential — stored plaintext, same as pushSubscriptions.p256dhKey below.
export const pushKeys = sqliteTable("push_keys", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  publicKey: text("public_key").notNull(),
  privateKeyEnc: text("private_key_enc").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// #95 prerequisite — one row per browser PushSubscription (endpoint +
// per-subscription keys), registered via POST /api/push/subscribe. Deliberately
// its own table, not a column on `settings` — GET /api/settings returns its
// whole blob to every client on hydrate, and a push credential (even just
// this table's auth key) has no business being handed back to the browser
// that already holds it locally. `p256dhKey` is public key material (safe
// plaintext, matches pushKeys.publicKey above); `authKeyEnc` is the shared
// secret and follows the same `_enc` convention. `endpoint` is unique per
// subscription (one row per device/browser installation); `lastSuccessAt`/
// `lastFailureAt` support a future Settings device list and are otherwise
// unused by delivery logic — a 404/410 send response deletes the row outright
// rather than accumulating failures (see push-delivery.ts, issue #95).
export const pushSubscriptions = sqliteTable(
  "push_subscriptions",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    endpoint: text("endpoint").notNull(),
    p256dhKey: text("p256dh_key").notNull(),
    authKeyEnc: text("auth_key_enc").notNull(),
    userAgent: text("user_agent"),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    lastSuccessAt: integer("last_success_at", { mode: "timestamp" }),
    lastFailureAt: integer("last_failure_at", { mode: "timestamp" }),
  },
  (table) => [uniqueIndex("push_subscriptions_endpoint_unique").on(table.endpoint)],
);

// #2999 — the audit trail for a code-scanning alert dismissed from a blocked
// task (POST /api/tasks/:id/blocking-alerts/:alertNumber/dismiss). Tasks have
// no other audit table. A row is written after GitHub accepted the PATCH, so
// it records a dismissal that really happened; `threadResolved` is false when
// the thread reply or resolve that follows failed (the dismissal stands).
// `fetchPriorDismissals` merges these in, so a dismissal on a still-unmerged
// PR branch shows up as prior art before GitHub's own list would.
export const codeScanningDismissals = sqliteTable(
  "code_scanning_dismissals",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taskId: integer("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    repo: text("repo").notNull(), // owner/repo
    prNumber: integer("pr_number").notNull(),
    alertNumber: integer("alert_number").notNull(),
    ruleId: text("rule_id").notNull(),
    path: text("path"),
    reason: text("reason").notNull(),
    comment: text("comment").notNull(),
    dismissedBy: text("dismissed_by"),
    threadResolved: integer("thread_resolved", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    index("code_scanning_dismissals_task_idx").on(table.taskId),
    index("code_scanning_dismissals_rule_idx").on(table.repo, table.ruleId),
  ],
);

// Issue #3588 — the last successful setup-recipe run in a checkout that is
// not a fresh worktree (a project's checkout on another host), keyed by the
// fingerprint of its lockfiles. A dock start there re-runs the recipe only
// when the fingerprint differs from this one (or none was recorded), not on
// every start.
export const setupStamps = sqliteTable(
  "setup_stamps",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    hostId: text("host_id").notNull(),
    cwd: text("cwd").notNull(),
    lockfileHash: text("lockfile_hash").notNull(),
    ranAt: integer("ran_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("setup_stamps_checkout_idx").on(table.projectId, table.hostId, table.cwd),
  ],
);

// #4004 — the history block sent under a Hermes idempotency key. Hermes
// rejects a repeat whose body differs, and this block is part of that body.
// The in-memory copy (review-history.ts) does not survive a restart or an
// eviction, so the block that was sent is stored here. Old rows are dropped.
export const reviewSentHistory = sqliteTable(
  "review_sent_history",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    idempotencyKey: text("idempotency_key").notNull(),
    history: text("history").notNull(),
  },
  (table) => [uniqueIndex("review_sent_history_key_unique").on(table.idempotencyKey)],
);

// Issue #3969 — the durable agent/human/system message queue behind
// `sessions.message` (src/services/session-message-queue.ts). Timestamps are epoch ms.
// No foreign keys: a message and its status outlive either session's row. A row left
// `delivering` by a crash is never retyped; the queue refuses it at startup.
export const sessionMessages = sqliteTable(
  "session_messages",
  {
    id: text("id").primaryKey(),
    // "agent" | "human" | "system"
    source: text("source").notNull().default("agent"),
    fromSessionId: integer("from_session_id"),
    fromLabel: text("from_label"),
    targetSessionId: integer("target_session_id").notNull(),
    text: text("text").notNull(),
    // "queued" | "delivering" | "delivered" | "expired" | "refused" | "cancelled"
    status: text("status").notNull().default("queued"),
    reason: text("reason"),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    finishedAt: integer("finished_at"),
    notBefore: integer("not_before"),
  },
  (table) => [
    index("session_messages_status_idx").on(table.status),
    index("session_messages_target_idx").on(table.targetSessionId, table.status),
  ],
);

// Issue #4152 — one row per targeted handoff whose outcome is not settled yet,
// naming everything that attempt may own on the target host, so it can be
// confirmed or cleaned up after a disconnect or a restart
// (src/services/session-handoff-recovery.ts). Deleted once settled. No foreign
// keys: cleanup must outlive the project's and the session's rows.
export const sessionHandoffs = sqliteTable("session_handoffs", {
  // Also the import seed, so the branch and directory names are known up front.
  id: text("id").primaryKey(),
  projectId: integer("project_id").notNull(),
  hostId: text("host_id").notNull(),
  repoCwd: text("repo_cwd").notNull(),
  branch: text("branch").notNull(),
  worktreePath: text("worktree_path"),
  sessionId: integer("session_id"),
  // "pending" | "aborting"
  state: text("state").notNull().default("pending"),
  // Epoch ms. Before this, a request may still be running on the target, so
  // finding nothing there is not final.
  settleAt: integer("settle_at").notNull(),
});

// Issue #4176 — token usage of one Task Master session, one row per session.
// Inserted at spawn (what the session is for), filled in from the agent CLI's
// transcript as its turns end. `taskId` has no FK, like sessions.taskId.
export const sessionUsage = sqliteTable(
  "session_usage",
  {
    sessionId: integer("session_id")
      .primaryKey()
      .references(() => sessions.id, { onDelete: "cascade" }),
    taskId: integer("task_id"),
    role: text("role", { enum: ["worker", "reviewer", "other"] }).notNull(),
    roundReason: text("round_reason", {
      enum: ["claim", "review", "suggestions", "ci", "pr-comment", "conflict", "rebase", "retry"],
    }).notNull(),
    agent: text("agent").notNull(),
    model: text("model"),
    inputTokens: integer("input_tokens").notNull().default(0),
    cacheCreationInputTokens: integer("cache_creation_input_tokens").notNull().default(0),
    cacheReadInputTokens: integer("cache_read_input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    // session-usage.ts's UsageState as JSON; null until the first read.
    cursor: text("cursor"),
    updatedAt: integer("updated_at", { mode: "timestamp" }),
    // Issue #4177 — when the session left "active". Written only by the
    // `session_usage_set_ended_at` trigger (its migration), so every writer of
    // `sessions.status` is covered. Null while it runs, for rows from before the
    // trigger, and after a reboot (the real end time is not known then).
    endedAt: integer("ended_at", { mode: "timestamp" }),
  },
  (table) => [index("session_usage_task_idx").on(table.taskId)],
);

// Issue #4221 — a docs/nit review suggestion an approval left unapplied
// (task-collected-nits.ts). `sweepIssueNumber` is null until a sweep issue
// covers it. `taskId` has no FK: the nit outlives its task.
export const collectedNits = sqliteTable(
  "collected_nits",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    taskId: integer("task_id").notNull(),
    prNumber: integer("pr_number"),
    prUrl: text("pr_url"),
    // Null for a PR comment that is not anchored to a line.
    file: text("file"),
    line: integer("line"),
    kind: text("kind", { enum: ["docs", "nit"] }).notNull(),
    text: text("text").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull(),
    sweepIssueNumber: integer("sweep_issue_number"),
  },
  (table) => [
    index("collected_nits_project_idx").on(table.projectId),
    index("collected_nits_task_idx").on(table.taskId),
  ],
);

// Issue #4170 — "the worker of task N created this issue", held until the
// watcher ingests the issue (task-follow-up.ts).
export const taskIssueOrigins = sqliteTable(
  "task_issue_origins",
  {
    issueUrl: text("issue_url").notNull(),
    originTaskId: integer("origin_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    reportedAt: integer("reported_at", { mode: "timestamp" }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.issueUrl, table.originTaskId] })],
);

// #4490 — epics a person marked "Do next", by the epic issue's repo
// ("owner/name", lower case) and number; see shared/task-queue-order.ts.
export const epicMarks = sqliteTable(
  "epic_marks",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    repo: text("repo").notNull(),
    issueNumber: integer("issue_number").notNull(),
    markedAt: integer("marked_at", { mode: "timestamp_ms" }).notNull(),
  },
  (table) => [uniqueIndex("epic_marks_epic_idx").on(table.repo, table.issueNumber)],
);

export const TASK_PART_STATES = ["planned", "working", "review", "merged", "dropped"] as const;

// #4621 — the parts a feature build's orchestrator splits its epic into. Each is
// built by one child session and arrives as a pull request into the task's own
// branch. Written by task-parts.ts and task-part-push.ts.
export const taskParts = sqliteTable(
  "task_parts",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    taskId: integer("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    // The orchestrator's own name for the part; unique within its task.
    key: text("key").notNull(),
    title: text("title").notNull(),
    issueNumber: integer("issue_number"),
    state: text("state", { enum: TASK_PART_STATES }).notNull().default("planned"),
    sessionId: integer("session_id").references(() => sessions.id, { onDelete: "set null" }),
    // The branch Mullion cut for the child, never one the child named.
    branch: text("branch"),
    prNumber: integer("pr_number"),
    prUrl: text("pr_url"),
    // The title the child last asked for, reused when an approval pushes for it.
    prTitle: text("pr_title"),
    // As `tasks.workflowChange` / `tasks.workflowApprovedSha`, for this branch.
    workflowChange: text("workflow_change"),
    workflowApprovedSha: text("workflow_approved_sha"),
    // When `branch` was deleted on origin (after the merge, or with the task).
    branchDeletedAt: integer("branch_deleted_at", { mode: "timestamp_ms" }),
    // #4629 — the part's child is in a turn, so it holds a worker slot.
    childWorking: integer("child_working", { mode: "boolean" }).notNull().default(false),
    // A child was refused for want of a slot, since then. `slotNeeds` is what
    // its launch needs of a host (task-child-slots.ts), as JSON.
    slotWaitSince: integer("slot_wait_since", { mode: "timestamp_ms" }),
    slotNeeds: text("slot_needs"),
    // The orchestrator was told a slot is free: it is held on that host for
    // this part for a while (task-slot-usage.ts).
    slotOfferedAt: integer("slot_offered_at", { mode: "timestamp_ms" }),
    slotOfferedHostId: text("slot_offered_host_id"),
  },
  (table) => [
    uniqueIndex("task_parts_task_key_idx").on(table.taskId, table.key),
    index("task_parts_session_idx").on(table.sessionId),
  ],
);
