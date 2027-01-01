import { paletteSchema } from "./terminal-palette.js";
import { AGENT_CLI_IDS } from "../shared/agent-clis.js";
import type { McpServerEntry } from "../shared/types.js";
import type { TerminalPalette } from "../services/terminal-query-reply.js";
import type { BrowserTarget } from "../services/browser-manager.js";
import type { SessionGithubAuth } from "../services/session-github-token.js";
import type { PromoteDecision } from "../shared/promote-decision.js";
import { DEFAULT_GENERATION_TIMEOUT_MS } from "../services/scaffold-generate.js";
import { MAX_PROJECTS_ROOTS } from "../services/agent-projects-roots.js";
// The device id pattern is the device wire contract's (services/device-wire.ts):
// the `device` stream over the outbound channel validates its `id` with the
// same one, so the two transports cannot drift on what a device id is.
import { DEVICE_ID_PATTERN } from "../services/device-wire.js";

// The JSON Schema bodies/params for `internalRoutes` (internal.ts) — the
// DB-less agent's own token-gated API. Extracted from internal.ts, which
// used to carry ~450 lines of hand-written schema literals plus a parallel
// `interface XBody` for each one, kept in sync by hand. See
// test/routes/internal-schemas.test.ts for the byte-identical-output
// regression guard this extraction depends on — Fastify's ajv defaults to
// `removeAdditional: true`, which SILENTLY STRIPS an unknown property under
// `additionalProperties: false` instead of rejecting it (see internal.ts's
// own comment on POST /internal/sessions for where that bit in practice), so
// a schema that changes shape during a refactor like this one can fail
// silently rather than loudly.

// The pattern itself lives in src/services/session-limits.ts, with the env
// bounds the agent-side spawn schema enforces: this file is DB-less and
// dependency-free by design, and it used to DUPLICATE those two numbers
// "kept in sync by hand" because the canonical home pulled in the primary's
// DB schema. There is no reason for that any more.
import { SESSION_ID_PATTERN } from "../services/session-limits.js";
export { SESSION_ID_PATTERN };
export const SESSION_ID_SCHEMA = {
  type: "string",
  minLength: 1,
  pattern: SESSION_ID_PATTERN.source,
} as const;

// The `{ params: { id } }` shape repeated across ~7 routes in internal.ts
// (terminate, review-gate, scrollback, stash-seed, promote, browser action,
// browser find) — factored out once these were all found byte-identical.
/** A session's browser target on the wire (spawn body, `browser-target` push). */
export const BROWSER_TARGET_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["projectId", "hostId", "checkoutRoot", "legacy"],
  properties: {
    projectId: { type: "integer" },
    hostId: { type: "string", minLength: 1, maxLength: 256 },
    checkoutRoot: { type: "string", minLength: 1, maxLength: 4096 },
    // Issue #2672 — the preview endpoint within the checkout. An agent without
    // the "browser-endpoints" operation (#2688) strips it, so the primary
    // never sends one to it.
    endpoint: { type: "string", maxLength: 256 },
    legacy: { type: "boolean" },
  },
} as const;

// Issue #3200 — the agent's device routes. Ids are the primary's numeric
// `devices.id`, as a string.
export const DEVICE_ID_PARAMS_SCHEMA = {
  type: "object",
  required: ["id"],
  properties: { id: { type: "string", pattern: DEVICE_ID_PATTERN } },
} as const;

export const DEVICE_KIND_SCHEMA = { type: "string", enum: ["emulator", "physical"] } as const;

export const DEVICE_SPAWN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["id", "kind", "avdName", "serial", "label", "port", "reservedPorts"],
  properties: {
    id: { type: "string", pattern: DEVICE_ID_PATTERN },
    kind: DEVICE_KIND_SCHEMA,
    avdName: { type: ["string", "null"], maxLength: 256 },
    serial: { type: ["string", "null"], maxLength: 256 },
    label: { type: ["string", "null"], maxLength: 256 },
    port: { type: ["integer", "null"], minimum: 1, maximum: 65535 },
    platform: { type: "string", enum: ["android", "ios"] },
    udid: { type: ["string", "null"], maxLength: 256 },
    reservedPorts: {
      type: "array",
      maxItems: 1024,
      items: { type: "integer", minimum: 1, maximum: 65535 },
    },
  },
} as const;

export const DEVICE_TERMINATE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["kind"],
  properties: { kind: DEVICE_KIND_SCHEMA, platform: { type: "string", enum: ["android", "ios"] } },
} as const;

export const DEVICE_PAIR_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["pairingAddress", "pairingCode"],
  properties: {
    pairingAddress: { type: "string", minLength: 1, maxLength: 256 },
    // 6: the typed code; 10: a QR pairing password (#3745).
    pairingCode: { type: "string", minLength: 6, maxLength: 10 },
  },
} as const;

export const SIMULATOR_CREATE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "deviceTypeId", "runtimeId"],
  properties: {
    name: { type: "string", minLength: 1, maxLength: 64 },
    deviceTypeId: { type: "string", minLength: 1, maxLength: 256 },
    runtimeId: { type: "string", minLength: 1, maxLength: 256 },
  },
} as const;

export interface AvdCreateBody {
  name: string;
  systemImage: string;
  deviceProfile: string;
  sdcardSize?: string;
  ramSize?: string;
  dataPartitionSize?: string;
}

export const AVD_CREATE_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["name", "systemImage", "deviceProfile"],
  properties: {
    name: { type: "string", minLength: 1, maxLength: 256 },
    systemImage: { type: "string", minLength: 1, maxLength: 256 },
    deviceProfile: { type: "string", minLength: 1, maxLength: 256 },
    sdcardSize: { type: "string", maxLength: 32 },
    ramSize: { type: "string", maxLength: 32 },
    dataPartitionSize: { type: "string", maxLength: 32 },
  },
} as const;

export const SESSION_ID_PARAMS_SCHEMA = {
  type: "object",
  required: ["id"],
  properties: {
    id: SESSION_ID_SCHEMA,
  },
} as const;

// The env bounds live in src/services/session-limits.ts now (see the note
// above SESSION_ID_PATTERN) — the same numbers session-lifecycle.ts and
// routes/sessions.ts enforce. Exported so internal.ts's `/internal/ws/attach`
// preValidation enforces the identical bound on the query-string `env` it
// parses by hand (that route takes no JSON body, so it can't reuse this
// schema object directly).
import {
  MAX_SESSION_ENV_ENTRIES,
  MAX_SESSION_ENV_VALUE_LENGTH,
} from "../services/session-limits.js";
export { MAX_SESSION_ENV_ENTRIES, MAX_SESSION_ENV_VALUE_LENGTH };

export interface SpawnSessionBody {
  /** #3175 — attach to a surviving session only; 409 instead of launching. */
  reattachOnly?: boolean;
  /** #3175 — with `reattachOnly`: replay a dropped turn end at/after this ms epoch. */
  replayStopSince?: number;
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
  // The agent CLI's conversation id to reopen (restore after a reboot). An
  // older agent strips it, so the primary requires the launch option first.
  resumeAgentSessionId?: string;
  projectId?: number;
  // Issue #822 — see CreateSessionBody.env's own doc comment
  // (session-lifecycle.ts).
  env?: Record<string, string>;
  // Issue: per-project briefing storage / #942 (pinned note) — see
  // CreateSessionOptions.briefingOverride's own doc comment
  // (pty-manager.ts). Bounded (unlike initialPrompt/seedPrompt above,
  // which carry unbounded issue/task text): this is operator-authored
  // configuration — see the schema's own maxLength below for why it's
  // deliberately looser than project-tooling.ts's current save-time cap.
  briefingOverride?: string;
  // Issue #937 — see CreateSessionOptions.workflowConventionsText's own
  // doc comment (pty-manager.ts). Already resolved on the primary
  // (gating both the project's injectWorkflowConventions column and the
  // global text's non-emptiness), same "operator-authored, bounded"
  // posture as briefingOverride above — see the schema's own maxLength
  // below.
  workflowConventionsText?: string;
  // PR-5 — see CreateSessionOptions.projectSkill/projectReviewerAgent's own
  // doc comments (pty-manager.ts). Same "operator-authored, bounded"
  // posture as briefingOverride above — see the schema's own maxLength
  // below for the exact bound and why it differs in derivation from
  // briefingOverride's.
  projectSkill?: string;
  projectReviewerAgent?: string;
  // Issue #884 — see CreateSessionOptions.injectAgentGuide/
  // injectProjectBriefing's own doc comments (pty-manager.ts). Already
  // resolved to a definite boolean on the primary; no maxLength needed,
  // just a boolean type below.
  injectAgentGuide?: boolean;
  injectProjectBriefing?: boolean;
  // Issue #1089 — see CreateSessionOptions.injectMullionBundle's own doc
  // comment (pty-manager.ts). Already resolved to a definite boolean on the
  // primary; no maxLength needed, just a boolean type below, same as
  // injectAgentGuide/injectProjectBriefing above.
  injectMullionBundle?: boolean;
  // See CreateSessionOptions.mcpConfirm (session-types.ts): primary-resolved,
  // an older agent strips it and the session never asks.
  mcpConfirm?: boolean;
  // See CreateSessionOptions.claudeNoChrome (session-types.ts).
  claudeNoChrome?: boolean;
  // See CreateSessionOptions.leanLaunch (session-types.ts).
  leanLaunch?: boolean;
  // See CreateSessionOptions.signCommits (session-types.ts).
  signCommits?: boolean;
  // See CreateSessionOptions.mcpServers (session-types.ts): primary-resolved,
  // `${VAR}` unresolved; validated again by the adapters. An older agent
  // strips it and the session launches without the extra servers.
  mcpServers?: Record<string, McpServerEntry>;
  // Set ONLY by Task Master spawn sites (task-claim.ts /
  // task-reconciler.ts / task-reseed.ts) to flag an unattended worker
  // session, which the opencode and codex adapters use to deny superpowers
  // skills that gate on a human in the loop (brainstorming / writing-plans /
  // finishing-a-development-branch). See CreateSessionOptions.taskId's own
  // doc comment (pty-manager.ts) for the full rationale — same posture
  // as injectAgentGuide/injectProjectBriefing above: a primary-resolved
  // value forwarded verbatim to a remote agent host. Spawn-time only, no
  // maxLength needed (a positive integer).
  taskId?: number;
  // See CreateSessionOptions.background (session-types.ts).
  background?: boolean;
  // The resolved git identity (project override, else the global setting) —
  // see CreateSessionOptions.gitIdentity (session-types.ts). Bounded like any
  // other free-text value forwarded from the primary.
  gitIdentity?: { name: string; email: string };
  // Issue #2639 — the session's browser target, resolved on the primary; an
  // older agent strips it and its hook-socket browser then has no target.
  browserTarget?: BrowserTarget;
  // #2246 — the session's GitHub credential, resolved on the primary (see
  // session-github-token.ts). Held in the agent's memory only; an older agent
  // strips it and the session's git/gh simply have no Mullion token.
  githubAuth?: SessionGithubAuth;
  // Issue #1337 — opencode model overrides forwarded from spawn_child_session
  // MCP tool. When omitted and parentSessionId is set on the public POST
  // /api/sessions route, the parent session's model/smallModel are inherited.
  model?: string;
  smallModel?: string;
}

// The wire shape of SessionGithubAuth (session-github-token.ts), shared by the
// spawn body and the refresh route below. A token is at most a few hundred
// bytes; the bounds are generous but finite like any forwarded free text.
const SESSION_GITHUB_AUTH_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["mode"],
  properties: {
    mode: { type: "string", enum: ["manual", "task"] },
    token: { type: "string", minLength: 1, maxLength: 1024 },
    username: { type: "string", minLength: 1, maxLength: 256 },
    expiresAt: { type: "integer", minimum: 0 },
    hint: { type: "string", maxLength: 1024 },
  },
} as const;

/** PUT /internal/sessions/:id/github-auth — the primary re-sending a session's
 * token before it expires. */
export const sessionGithubAuthSchema = {
  params: SESSION_ID_PARAMS_SCHEMA,
  body: SESSION_GITHUB_AUTH_SCHEMA,
};

export const spawnSessionSchema = {
  body: {
    type: "object",
    required: ["id", "cwd", "command", "cols", "rows"],
    additionalProperties: false,
    properties: {
      id: SESSION_ID_SCHEMA,
      cwd: { type: "string", minLength: 1 },
      command: { type: "string", minLength: 1 },
      cols: { type: "integer", minimum: 1 },
      rows: { type: "integer", minimum: 1 },
      skipPermissions: { type: "boolean" },
      promptsOn: { type: "boolean" },
      // #3175 — see SpawnSessionBody.reattachOnly. An older agent strips both.
      reattachOnly: { type: "boolean" },
      replayStopSince: { type: "integer", minimum: 0 },
      // Task Master's initial-turn prompt — no maxLength, same posture as
      // the existing `seed` field's own schema comment a few hundred lines
      // down (worktree create's promote flow): an issue body/task spec can
      // legitimately run long.
      initialPrompt: { type: "string" },
      // Ends up in the CLI's command line: shell-quoted there, but a leading
      // `-` would still be read as an option, so it is refused here too.
      resumeAgentSessionId: { type: "string", minLength: 1, maxLength: 512, pattern: "^[^-]" },
      // Issue #678 — the promote flow's seed prompt, carried alongside the
      // spawn request (rather than only via the separate stash-seed route
      // below) so an adapter with no live hook round trip to deliver it
      // through (opencode) can read it from HookAdapterContext at launch
      // time. No maxLength, same posture as initialPrompt above.
      seedPrompt: { type: "string" },
      projectId: { type: "integer" },
      env: {
        type: "object",
        // +1: the primary adds HOST_MICROPHONE_ENV_KEY on top of a full caller env.
        maxProperties: MAX_SESSION_ENV_ENTRIES + 1,
        additionalProperties: { type: "string", maxLength: MAX_SESSION_ENV_VALUE_LENGTH },
      },
      // Issue: per-project briefing storage / #942 (pinned note) — unlike
      // initialPrompt/seedPrompt above (arbitrary issue/task text with no
      // sane upper bound), this is operator-authored config resolved on
      // the primary. Deliberately NOT tied to project-tooling.ts's current
      // save-time cap (MAX_PROJECT_BRIEFING_FIELD_BYTES, 512) — #942
      // shrunk that cap from the OLD 8192-byte one with no data migration
      // ("single-user install, just change the behavior" — see the
      // issue's own body), so a row saved before this change can still be
      // up to 8192 bytes. This wire-level bound stays at that old, more
      // permissive size so a stale row doesn't hard-fail spawning on a
      // REMOTE host (this schema gates POST /internal/sessions, the only
      // path that validates this value before writeSessionBriefing's own
      // clamp ever runs) — the local/primary path already degrades
      // gracefully via that clamp regardless of this bound. Every NEW save
      // is already far under this via the write-side cap; this is purely
      // legacy-data headroom, not the current authoring limit.
      briefingOverride: { type: "string", maxLength: 8192 },
      // Issue #937 — mirrors project-tooling.ts's
      // MAX_PROJECT_TOOLING_FIELD_BYTES-style bound (see
      // workflow-conventions.ts's own MAX_WORKFLOW_CONVENTIONS_BYTES,
      // sized for multi-paragraph policy prose rather than a short pinned
      // note).
      workflowConventionsText: { type: "string", maxLength: 8192 },
      // PR-5 — unlike briefingOverride's maxLength above (derived from
      // project-briefing.ts's own post-clamp/header-prepend file-write cap,
      // a different pipeline these two fields never go through), this
      // mirrors project-tooling.ts's MAX_PROJECT_TOOLING_FIELD_BYTES
      // directly — the DB write-side cap this value was read from is
      // already exactly this size, so there's no separate headroom
      // calculation to duplicate here.
      projectSkill: { type: "string", maxLength: 8192 },
      projectReviewerAgent: { type: "string", maxLength: 8192 },
      injectAgentGuide: { type: "boolean" },
      injectProjectBriefing: { type: "boolean" },
      // Issue #1089 — see the interface's own doc comment above.
      injectMullionBundle: { type: "boolean" },
      mcpConfirm: { type: "boolean" },
      claudeNoChrome: { type: "boolean" },
      leanLaunch: { type: "boolean" },
      signCommits: { type: "boolean" },
      // Shape and bounds are enforced by parseMcpServers (shared/mcp-servers.ts)
      // where it is used; this only caps the size of what is accepted.
      mcpServers: { type: "object", maxProperties: 32, additionalProperties: { type: "object" } },
      // Issue #1337 — opencode model overrides forwarded from spawn_child_session
      // MCP tool. When omitted and parentSessionId is set on the public POST
      // /api/sessions route, the parent session's model/smallModel are inherited.
      model: { type: "string" },
      smallModel: { type: "string" },
      // Spawn-time-only Task Master marker, forwarded verbatim from
      // SessionTarget (remote-host-client.ts) on the wire. See
      // CreateSessionOptions.taskId's own doc comment (pty-manager.ts) for
      // why the value is just `number` and there's no further min/max
      // bound — it's an opaque positive task id, not a user-controlled
      // field.
      taskId: { type: "integer" },
      background: { type: "boolean" },
      githubAuth: SESSION_GITHUB_AUTH_SCHEMA,
      // #2857 — the creating dashboard's palette; an older agent strips it.
      palette: paletteSchema,
      browserTarget: BROWSER_TARGET_SCHEMA,
      gitIdentity: {
        type: "object",
        additionalProperties: false,
        required: ["name", "email"],
        properties: {
          name: { type: "string", minLength: 1, maxLength: 256 },
          email: { type: "string", minLength: 1, maxLength: 256 },
        },
      },
    },
  },
};

export interface LiveStatusBody {
  ids: string[];
  idleThresholdMs: number;
  sessionProjectIds?: Record<string, number>;
}

export const liveStatusSchema = {
  body: {
    type: "object",
    required: ["ids", "idleThresholdMs"],
    additionalProperties: false,
    properties: {
      ids: { type: "array", items: SESSION_ID_SCHEMA },
      idleThresholdMs: { type: "integer", minimum: 0 },
      sessionProjectIds: {
        type: "object",
        additionalProperties: { type: "integer" },
      },
    },
  },
};

export interface LivenessBody {
  ids: string[];
}

export const livenessSchema = {
  body: {
    type: "object",
    required: ["ids"],
    additionalProperties: false,
    properties: {
      ids: { type: "array", items: SESSION_ID_SCHEMA },
    },
  },
};

export const restoreInfoSchema = livenessSchema;

export const terminateSchema = {
  params: SESSION_ID_PARAMS_SCHEMA,
};

// Issue #1951 follow-up — the primary editing this agent's project roots
// (PUT /internal/projects-roots). `roots: null` removes the saved override.
// The count and per-entry length are bounded here; whether each entry is a
// safe, existing directory is validateProjectsRoots' job (a schema cannot stat).
export interface ProjectsRootsBody {
  roots: string[] | null;
}
export const projectsRootsSchema = {
  body: {
    type: "object",
    required: ["roots"],
    additionalProperties: false,
    properties: {
      roots: {
        anyOf: [
          { type: "null" },
          {
            type: "array",
            minItems: 1,
            maxItems: MAX_PROJECTS_ROOTS,
            items: { type: "string", minLength: 1, maxLength: 1024 },
          },
        ],
      },
    },
  },
} as const;

// Untyped: applyHostSettings checks each value, and one bad value must not stop
// the others.
export const hostSettingsSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    properties: { browserEnabled: {}, emulatorGpu: {}, projectsRoots: {} },
  },
} as const;

// Issue #1951 — `sessions.prompt` / `sessions.wait_for_output` for a child on
// this host, proxied by the primary. The text bound is a character count (the
// primary has already enforced MAX_PROMPT_BYTES in bytes, which is never
// smaller); the route re-checks the bytes itself.
export const promptSchema = {
  params: SESSION_ID_PARAMS_SCHEMA,
  body: {
    type: "object",
    required: ["text", "submit"],
    additionalProperties: false,
    properties: {
      text: { type: "string", minLength: 1, maxLength: 32_768 },
      submit: { type: "boolean" },
      holdForHumanTyping: { type: "boolean" },
    },
  },
} as const;

export interface WaitOutputBody {
  match: string;
  regex: boolean;
  timeoutMs: number;
  afterOffset?: number;
  afterSeq?: number;
}
export const waitOutputSchema = {
  params: SESSION_ID_PARAMS_SCHEMA,
  body: {
    type: "object",
    required: ["match", "regex", "timeoutMs"],
    additionalProperties: false,
    properties: {
      match: { type: "string", minLength: 1, maxLength: 256 },
      regex: { type: "boolean" },
      timeoutMs: { type: "integer", minimum: 1 },
      afterOffset: { type: "integer", minimum: 0 },
      afterSeq: { type: "integer", minimum: 0 },
    },
  },
} as const;

export interface ReviewGateBody {
  decision: "approved" | "denied";
  reason?: string;
  /** Issue: correlate concurrent permission gates — see sessions.ts's own
   * reviewGateSchema for the full rationale (this mirrors it for the
   * agent-side counterpart route). */
  gateId?: string;
}

// Issue #178 — the agent-side counterpart of POST /api/sessions/:id/review-gate.
export const reviewGateSchema = {
  params: SESSION_ID_PARAMS_SCHEMA,
  body: {
    type: "object",
    required: ["decision"],
    additionalProperties: false,
    properties: {
      decision: { type: "string", enum: ["approved", "denied"] },
      reason: { type: "string" },
      gateId: { type: "string" },
    },
  },
};

// Shared field fragments for the twelve-ish GitWorktree*/git-*-family body
// schemas below, which differ from each other only in which of this small,
// stable field set is required vs optional. `overrides` lets one call site
// diverge on a single field's constraint — e.g. gitWorktreeCreateSchema's
// OPTIONAL `branchName` deliberately has no `minLength` (an absent value is
// fine; an explicitly-empty one is also left to downstream sanitization),
// unlike every REQUIRED use of the same field name below — without forking
// the field into a second dict entry.
type FieldSchema = Record<string, unknown>;

const fullCommitSha = { type: "string", pattern: "^[a-f0-9]{40}(?:[a-f0-9]{24})?$" };

const GIT_FIELD_DEFS = {
  cwd: { type: "string", minLength: 1 },
  worktreePath: { type: "string", minLength: 1 },
  parentCwd: { type: "string" },
  branch: { type: "string", minLength: 1 },
  branchName: { type: "string", minLength: 1 },
  baseRef: { type: "string", minLength: 1 },
  seed: { type: "string", minLength: 1 },
  name: { type: "string", minLength: 1 },
  token: { type: "string", minLength: 1 },
  expectedRemoteSha: fullCommitSha,
  sourceSha: fullCommitSha,
  // Managed clones are https-only (git-clone.ts); the service re-checks.
  url: { type: "string", minLength: 1, maxLength: 2048 },
  force: { type: "boolean" },
  fromSubdirectory: { type: "boolean" },
  // Issue #3194 — the worktree-resume route's "fetch the branch from origin
  // when this host does not have it" flag (a task retry re-placed onto this
  // host). A boolean like `force` above, and optional everywhere it is not
  // listed as required.
  fromOrigin: { type: "boolean" },
  copyWorktreeInclude: { type: "boolean" },
  finishRemovalPaths: {
    type: "array",
    items: { type: "string", minLength: 1 },
    maxItems: 200,
  },
  orphanPaths: {
    type: "array",
    items: { type: "string", minLength: 1 },
    // Issue #283 — capped at 200, the same "bound it, don't silently
    // truncate the caller's intent" posture as MAX_READBACK_CHECKS_PER_SWEEP
    // elsewhere in this phase; a project with more orphans than that in one
    // sweep is unusual enough to warrant investigation, not a bigger cap.
    maxItems: 200,
  },
  // Issue #895 — repo-relative paths to read scaffold-tracked content from
  // (routes/project-setup.ts's readExistingFiles). Bounded the same way
  // orphanPaths above is: mullion-scaffold.ts's own scaffoldableRelPaths
  // never emits more than a handful of paths per slug, so 200 is generous
  // headroom, not a real limit any caller approaches.
  paths: {
    type: "array",
    items: { type: "string", minLength: 1 },
    maxItems: 200,
  },
  // Issue #895 — the ScaffoldEntry[] shape mullion-scaffold.ts's
  // computeScaffold produces (`{path, kind: "file", contents} | {path,
  // kind: "symlink", target}`), duplicated here rather than imported: this
  // file is the agent's own DB-less schema module (see its header comment)
  // and mullion-scaffold.ts pulls in project-config.ts/skill-name.ts, which
  // this module has no business depending on just to reuse one type. Kept
  // deliberately loose (`contents`/`target` both optional strings, not a
  // schema-level oneOf keyed on `kind`) — the route handler itself validates
  // the kind-specific field is actually present before touching disk, the
  // same "ajv shape is a first filter, not the whole guard" posture this
  // file's other array-of-object fields (orphanPaths) already take.
  entries: {
    type: "array",
    items: {
      type: "object",
      required: ["path", "kind"],
      additionalProperties: false,
      properties: {
        path: { type: "string", minLength: 1 },
        kind: { type: "string", enum: ["file", "symlink"] },
        contents: { type: "string" },
        target: { type: "string" },
      },
    },
    // mullion-scaffold.ts's computeScaffold emits at most ~9 entries per
    // slug (AGENTS.md/CLAUDE.md/CONTRIBUTING.md/skill/reviewer/skill
    // mirror/codex reviewer mirror (issue #943)/dock config) — 50 is
    // generous headroom, not a real limit any caller approaches.
    maxItems: 50,
  },
  // Issue #895 — commitWipChanges' own optional commit message override
  // (git-worktree.ts); left unbounded like every other free-text field in
  // this file (briefingOverride is the one exception, bounded because it's
  // OPERATOR-authored persistent config — this is a one-shot commit
  // message, not stored config).
  message: { type: "string" },
  // Issue #4378 — commit/rebase without signing (a task's, unless
  // `taskMaster.signCommits` is on). An older agent strips it.
  unsigned: { type: "boolean" },
  // The git identity for that commit (project override, else global),
  // resolved on the primary. Same shape as spawnSessionSchema's.
  gitIdentity: {
    type: "object",
    additionalProperties: false,
    required: ["name", "email"],
    properties: {
      name: { type: "string", minLength: 1, maxLength: 256 },
      email: { type: "string", minLength: 1, maxLength: 256 },
    },
  },
  // Issue #895 — writeHostFiles' explicit opt-in to staging every change in
  // `cwd` via `git add -A` after writing (host-files.ts's own doc comment
  // on why this is a named, explicit flag rather than baked in unconditionally).
  stage: { type: "boolean" },
  // Issue #3229 — the branches the task row records as ABANDONED (a "Start
  // fresh" left them on this host, with the worker's commits). The
  // clear-orphan route never deletes one of them. Optional everywhere it is
  // not listed as required, so an older primary's request is unaffected.
  abandonedBranchNames: {
    type: "array",
    items: { type: "string", minLength: 1 },
    maxItems: 50,
  },
  // Issue #4422 — the setup worktree to check, and whether its branch is about
  // to be removed with it.
  keep: { type: "boolean" },
  // Issue #1896 — the clone REPAIR's explicit opt-in. Without it the agent
  // returns the read-only PLAN of what the repair would do; with it the
  // repair runs (it moves files inside .git/objects and rewrites the
  // worktree indexes), so it must never be implied.
  confirm: { type: "boolean" },
  // Issue #1672 — the guarded branch create/rebase. Ref names, validated
  // again (isPlainBranchName) by git-branch-ops.ts before any git argv.
  startPoint: { type: "string", minLength: 1, maxLength: 255 },
  onto: { type: "string", minLength: 1, maxLength: 255 },
  checkout: { type: "boolean" },
  // Issue #3068 — the checkout the primary guarded for a per-branch Pull
  // (null: checked out nowhere). Compared by pullBranch, never run in.
  expectedWorktree: { type: ["string", "null"] },
  // Issue #3428 — a branch preview's agent-side prep. `fastForward` brings an
  // existing local branch up to origin (a PR's head); `path` is the
  // dock-preview worktree to clear, re-guarded agent-side; `taken` is the
  // primary's per-host port inventory, bounded like every array here.
  fastForward: { type: "boolean" },
  prNumber: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
  path: { type: "string", minLength: 1 },
  taken: {
    type: "array",
    items: { type: "integer", minimum: 1, maximum: 65535 },
    maxItems: 4096,
  },
  // Issue #3620 — the dock checkout's opt-in to git's stderr on a failure.
  reportFailure: { type: "boolean" },
} satisfies Record<string, FieldSchema>;

type GitFieldName = keyof typeof GIT_FIELD_DEFS;

function schemaFor(spec: {
  required: GitFieldName[];
  optional?: GitFieldName[];
  overrides?: Partial<Record<GitFieldName, FieldSchema>>;
}) {
  const properties: Record<string, FieldSchema> = {};
  for (const field of [...spec.required, ...(spec.optional ?? [])]) {
    properties[field] = spec.overrides?.[field] ?? GIT_FIELD_DEFS[field];
  }
  return {
    body: {
      type: "object",
      required: spec.required,
      additionalProperties: false,
      properties,
    },
  };
}

export interface GitWorktreeCreateBody {
  cwd: string;
  baseRef: string;
  seed: string;
  branchName?: string;
  copyWorktreeInclude?: boolean;
}

// Issue #271 — the agent-side counterpart of the primary's worktree-creation
// flows (launcher toggle, promote). No maxLength on seed/branchName: both
// pass through git-worktree.ts's own sanitizeRefComponent, which truncates
// and collapses unsafe characters regardless of input length before either
// ever reaches a `git` argv.
export const gitWorktreeCreateSchema = schemaFor({
  required: ["cwd", "baseRef", "seed"],
  optional: ["branchName", "copyWorktreeInclude"],
  overrides: { branchName: { type: "string" } },
});

export interface GitWorktreeRemoveBody {
  worktreePath: string;
  parentCwd?: string;
}

// Issue #283 — the agent-side counterpart of removeWorktreeIfClean, for a
// remote-hosted task's cleanup-on-done/failed step.
export const gitWorktreeRemoveSchema = schemaFor({
  required: ["worktreePath"],
  optional: ["parentCwd"],
});

export interface GitWorktreeCheckoutBody {
  cwd: string;
  branch: string;
  copyWorktreeInclude?: boolean;
  /** Issue #3620 — answer a git failure with `CheckoutWorktreeFailure`
   * (git's stderr) instead of null. Opt-in: an older primary reads any
   * truthy answer as a worktree. */
  reportFailure?: boolean;
}

// Issue #345 — the agent-side counterpart of checkoutBranchWorktree, for a
// remote-hosted project's dock-preview flow (an EXISTING branch, detached
// HEAD — distinct from gitWorktreeCreateSchema above, which creates a new
// branch from a baseRef).
export const gitWorktreeCheckoutSchema = schemaFor({
  required: ["cwd", "branch"],
  optional: ["copyWorktreeInclude", "reportFailure"],
});

export interface GitWorktreeForceRemoveBody {
  worktreePath: string;
  parentCwd?: string;
}

// Issue #345 — the agent-side counterpart of removeWorktree (--force,
// unlike gitWorktreeRemoveSchema above which is the never-force
// removeWorktreeIfClean). A dock-preview worktree running an HMR dev server
// is almost always dirty, so the safe path can't be reused here.
export const gitWorktreeForceRemoveSchema = schemaFor({
  required: ["worktreePath"],
  optional: ["parentCwd"],
});

export interface GitWorktreeSyncBody {
  worktreePath: string;
  branch: string;
}

// Issue #345 — the agent-side counterpart of syncWorktree (the
// worktreeRefresh live-sync tick's `git reset --hard`), for a remote-hosted
// project's dock-preview worktree.
export const gitWorktreeSyncSchema = schemaFor({
  required: ["worktreePath", "branch"],
});

export interface GitWorktreeClearOrphanBody {
  cwd: string;
  worktreePath: string;
  branchName: string;
  /** Issue #3229 — the branches the task row records as abandoned. */
  abandonedBranchNames?: string[];
}

// Issue #283 — the agent-side counterpart of clearOrphanedTaskWorktree,
// task-claim.ts's pre-claim step. `branchName` is required (unlike the
// create route's optional one) — this route always deletes it when a
// removal succeeds, so an absent value would silently no-op the half of
// this route that actually matters for the retry-collision it exists to fix.
//
// Issue #3229 — `abandonedBranchNames` is optional: the branches a "Start
// fresh" abandoned are never deleted here, and an agent that never heard of
// the field simply has nothing to protect.
export const gitWorktreeClearOrphanSchema = schemaFor({
  required: ["cwd", "worktreePath", "branchName"],
  optional: ["abandonedBranchNames"],
});

export interface GitWorktreePruneBody {
  cwd: string;
  orphanPaths: string[];
  /** #2220 — the entries of `orphanPaths` a cut-off removal may be finished for. */
  finishRemovalPaths?: string[];
}

// Issue #283 — the agent-side counterpart of pruneWorktrees.
export const gitWorktreePruneSchema = schemaFor({
  required: ["cwd", "orphanPaths"],
  optional: ["finishRemovalPaths"],
});

export interface GitBranchDeleteBody {
  cwd: string;
  name: string;
  force?: boolean;
  fromSubdirectory?: boolean;
}

// Issue #442 — the agent-side counterpart of deleteBranch, for a
// remote-hosted project's Source Control manual branch-management UI.
export const gitBranchDeleteSchema = schemaFor({
  required: ["cwd", "name"],
  optional: ["force", "fromSubdirectory"],
});

export interface GitWorktreeRemoveListedBody {
  cwd: string;
  worktreePath: string;
  force?: boolean;
}

// Issue #442 — the agent-side counterpart of removeListedWorktree: unlike
// /internal/git-worktree/remove above, not scoped to task worktrees — the
// validity gate is membership in this agent's own `git worktree list`.
export const gitWorktreeRemoveListedSchema = schemaFor({
  required: ["cwd", "worktreePath"],
  optional: ["force"],
});

export interface GitWorktreePruneMetadataBody {
  cwd: string;
}

// Issue #442 — the agent-side counterpart of pruneWorktreeMetadata (`git
// worktree prune`, not pruneWorktrees' task-worktree sweeper above).
export const gitWorktreePruneMetadataSchema = schemaFor({
  required: ["cwd"],
});

export interface LeftoverWorktreesQuery {
  cwd: string;
  name?: string;
}

export const leftoverWorktreesSchema = {
  querystring: {
    type: "object",
    required: ["cwd"],
    properties: { cwd: { type: "string" }, name: { type: "string" } },
  },
} as const;

export interface LeftoverWorktreeRemoveBody {
  cwd: string;
  name: string;
  force?: boolean;
}

export const leftoverWorktreeRemoveSchema = schemaFor({
  required: ["cwd", "name"],
  optional: ["force"],
  overrides: { force: { type: "boolean" } },
});

export interface GitPullBody {
  cwd: string;
}

// Issue #745 — the agent-side counterpart of runGitPull for a remote-hosted
// project's fast-forward git pull.
export const gitPullSchema = schemaFor({
  required: ["cwd"],
});

export interface GitPullFinishBody {
  cwd: string;
  confirm?: string[];
}

// Issue #4549 — finishes a cut-off pull. Not schemaFor: `confirm` is a list of
// file names with no useful cap (a pull can write thousands).
export const gitPullFinishSchema = {
  body: {
    type: "object",
    required: ["cwd"],
    additionalProperties: false,
    properties: {
      cwd: GIT_FIELD_DEFS.cwd,
      confirm: { type: "array", items: { type: "string" } },
    },
  },
};

export interface GitCheckoutBody {
  cwd: string;
  branch: string;
}

// Issue #1672 — the agent-side counterparts of git-branch-ops.ts's guarded
// checkout / create / rebase, for a remote-hosted project's Git view.
export const gitCheckoutSchema = schemaFor({
  required: ["cwd", "branch"],
});

export interface GitBranchCreateBody {
  cwd: string;
  name: string;
  startPoint: string;
  checkout?: boolean;
}

export const gitBranchCreateSchema = schemaFor({
  required: ["cwd", "name", "startPoint"],
  optional: ["checkout"],
});

export interface GitRebaseBody {
  cwd: string;
  onto?: string;
}

export const gitRebaseSchema = schemaFor({
  required: ["cwd"],
  optional: ["onto"],
});

export interface GitRebaseRemoteBody {
  cwd: string;
  branch: string;
  onto: string;
}

export const gitRebaseRemoteSchema = schemaFor({
  required: ["cwd", "branch", "onto"],
});

export interface GitBranchPullBody {
  cwd: string;
  branch: string;
  expectedWorktree?: string | null;
}

export const gitBranchPullSchema = schemaFor({
  required: ["cwd", "branch"],
  optional: ["expectedWorktree"],
});

export interface GitPushBody {
  cwd: string;
  branch: string;
  token: string;
}

export interface GitRepairBody {
  cwd: string;
  /** Absent or false: return the plan, touch nothing. True: run the repair. */
  confirm?: boolean;
}

// Issue #1896 — the agent-side counterpart of the clone repair, for a
// remote-hosted project's clone.
export const gitRepairSchema = schemaFor({
  required: ["cwd"],
  optional: ["confirm"],
});

// #484 — the agent-side counterpart of pushBranch, for a remote-hosted
// task's promotion. `token` is never logged (see the route's own comment)
// and is only ever echoed back redacted, via pushBranch's own redact().
export const gitPushSchema = schemaFor({
  required: ["cwd", "branch", "token"],
});

export const gitPushComparedSchema = schemaFor({
  required: ["cwd", "branch", "token", "expectedRemoteSha", "sourceSha"],
});

export interface GitCloneBody {
  url: string;
  name: string;
  token?: string;
}

// Mullion-owned checkout root — the agent-side half of cloneHostCheckout. `name`
// is one path segment (the repo name), so it can never carry a separator or
// a leading dot out of the first PROJECTS_ROOTS entry. `token` is optional (a
// public repo needs none) and, like git-push's, only ever echoed back redacted.
export const gitCloneSchema = schemaFor({
  required: ["url", "name"],
  optional: ["token"],
  overrides: {
    name: {
      type: "string",
      minLength: 1,
      maxLength: 100,
      pattern: "^[A-Za-z0-9_][A-Za-z0-9._-]*$",
    },
  },
});

export interface GitWorktreeResumeBody {
  cwd: string;
  branchName: string;
  // Issue #3194 — fetch the branch from origin when this host does not have
  // it: a retry re-placed onto this host resumes the branch FROM origin.
  fromOrigin?: boolean;
  unsigned?: boolean;
}

// #484 — the agent-side counterpart of resumeTaskWorktree, for Retry
// (#483) on a remote-hosted task.
export const gitWorktreeResumeSchema = schemaFor({
  required: ["cwd", "branchName"],
  optional: ["fromOrigin", "unsigned"],
});

export interface ReadFilesBody {
  cwd: string;
  paths: string[];
}

// Issue #895 — the agent-side counterpart of readHostFiles (host-files.ts),
// for a remote-hosted project's scaffold preview/apply (routes/project-
// setup.ts).
export const readFilesSchema = schemaFor({
  required: ["cwd", "paths"],
});

export interface GitLockfilesBody {
  cwd: string;
}

// Issue #3594 — the agent-side counterpart of listTrackedLockfiles
// (tracked-lockfiles.ts). `cwd` is the only input: the lockfile names are the
// agent's own list, so a caller cannot turn this into a general file listing.
export const gitLockfilesSchema = schemaFor({
  required: ["cwd"],
});

export interface ScaffoldScanBody {
  cwd: string;
}

// Issue #1124 — the agent-side counterpart of session-lifecycle.ts's
// discoverCommittedScaffoldOnHost, for a remote-hosted project's committed-
// scaffold gate (createSessionRecord). Deliberately not a general
// directory-listing primitive (that would be a directory-listing oracle
// reachable over the wire) — `cwd` is the only input; the route always runs
// the SAME discoverCommittedScaffold local scan session-lifecycle.ts's own
// LOCAL_HOST_ID path calls directly, just against this agent's own
// filesystem.
export const scaffoldScanSchema = schemaFor({
  required: ["cwd"],
});

export interface ScaffoldEntryBody {
  path: string;
  kind: "file" | "symlink";
  contents?: string;
  target?: string;
}

export interface WriteFilesBody {
  cwd: string;
  entries: ScaffoldEntryBody[];
  stage?: boolean;
}

// Issue #895 — the agent-side counterpart of writeHostFiles (host-files.ts).
export const writeFilesSchema = schemaFor({
  required: ["cwd", "entries"],
  optional: ["stage"],
});

export interface GitCommitWipBody {
  cwd: string;
  message?: string;
  gitIdentity?: { name: string; email: string };
  unsigned?: boolean;
}

// Issue #895 — the agent-side counterpart of commitWipChanges
// (git-worktree.ts), for a remote-hosted project's scaffold apply.
export const gitCommitWipSchema = schemaFor({
  required: ["cwd"],
  optional: ["message", "gitIdentity", "unsigned"],
});

export interface GitResyncStaleBody {
  cwd: string;
  branch: string;
}

// The agent-side counterpart of resyncStaleWorktree (git-worktree.ts), for a
// task worktree on a remote host that an outside rebase left stale.
export const gitResyncStaleSchema = schemaFor({
  required: ["cwd", "branch"],
  optional: [],
});

export interface GitRetireSetupWorktreeBody {
  cwd: string;
  worktreePath: string;
  branch: string;
  keep: boolean;
}

export const gitRetireSetupWorktreeSchema = schemaFor({
  required: ["cwd", "worktreePath", "branch", "keep"],
  optional: [],
});

export interface GitEnsureBranchBody {
  cwd: string;
  branch: string;
  fastForward?: boolean;
}

// Issue #3428 — the agent-side counterpart of ensureLocalBranch
// (git-worktree.ts), for a remote project's branch preview.
export const gitEnsureBranchSchema = schemaFor({
  required: ["cwd", "branch"],
  optional: ["fastForward"],
});

export interface GitFetchForkPreviewBranchBody {
  cwd: string;
  prNumber: number;
}

export const gitFetchForkPreviewBranchSchema = schemaFor({ required: ["cwd", "prNumber"] });

export interface WorktreeClearStaleBody {
  cwd: string;
  path: string;
}

// Issue #3428 — the agent-side counterpart of clearStalePreviewWorktree
// (git-worktree.ts): `path` must name a dock-preview worktree directly under
// `cwd`'s `.mullion-worktrees`, checked again by the handler.
export const worktreeClearStaleSchema = schemaFor({
  required: ["cwd", "path"],
});

export interface PreviewPortBody {
  taken: number[];
}

// Issue #3428 — a free loopback port on the agent for a branch preview's dev
// server, avoiding the ports the primary already bound or reserved there.
export const previewPortSchema = schemaFor({ required: ["taken"] });

export interface RunGenerationTurnBody {
  cwd: string;
  slug: string;
  baseRef: string;
  agentCommand: string;
  prompt: string;
  timeoutMs: number;
}

// Issue #1101 — the agent-side counterpart of scaffold-generate.ts's
// generateScaffoldContent/runGenerationTurnInScratchWorktree, for a
// remote-hosted project's `/setup/generate`. Not built via schemaFor above
// (a distinct field set from the cwd/path-shaped git primitives) — a plain
// literal schema, same posture as bundleSyncRemoveSchema/
// promoteDecisionSchema below.
//
// `prompt` maxLength: buildGenerationPrompt's own output (scaffold-
// generate.ts) is dominated by a few KB of fixed instruction text plus up
// to three DB-seed sections (skill/reviewerAgent/briefing), each already
// capped at MAX_PROJECT_TOOLING_FIELD_BYTES/legacy-briefing size (8192
// bytes — see spawnSessionSchema's own projectSkill/projectReviewerAgent/
// briefingOverride fields above, the same save-time caps these seed values
// were read from) — so a realistic worst case is ~3*8192 plus a few KB of
// fixed text, comfortably under 32768. 65536 (64KiB) gives roughly 2x
// headroom above that realistic worst case without being unbounded.
//
// `timeoutMs` maximum: bounded at DEFAULT_GENERATION_TIMEOUT_MS (5 minutes)
// — the same value every current production caller already sends
// (generateScaffoldContent's own `opts.timeoutMs ?? DEFAULT_GENERATION_TIMEOUT_MS`).
// Without this, nothing would stop a future caller from forwarding a larger
// value here while RemoteHostClient.sessions.runGenerationTurn's own network
// timeout (GENERATION_TURN_REQUEST_TIMEOUT_MS, remote-host-sessions.ts — a
// FIXED 420s, sized off this same 5-minute constant plus a fixed worktree/
// network margin) stays put — the primary's own HTTP request could then
// abort and report the host unreachable/the turn failed while the agent's
// execFile call for THIS request was still legitimately running under its
// own, larger budget. Capping the wire value at the same constant the
// client's own timeout budget is derived from keeps that relationship
// enforced structurally rather than by convention alone.
export const runGenerationTurnSchema = {
  body: {
    type: "object",
    required: ["cwd", "slug", "baseRef", "agentCommand", "prompt", "timeoutMs"],
    additionalProperties: false,
    properties: {
      cwd: { type: "string", minLength: 1 },
      slug: { type: "string", minLength: 1, maxLength: 64 },
      baseRef: { type: "string", minLength: 1 },
      agentCommand: { type: "string", minLength: 1 },
      prompt: { type: "string", minLength: 1, maxLength: 65536 },
      timeoutMs: { type: "integer", minimum: 1, maximum: DEFAULT_GENERATION_TIMEOUT_MS },
    },
  },
};

// Issue #2245 — POST /internal/run-setup: run a project's setup recipe in a
// freshly cut worktree / cloned checkout on THIS agent. `logKey` names the log
// file (`<sessionsDir>/<logKey>.setup.log`), so it is a filename stem, never a
// path. The run's timeout is fixed server-side, not a request field.
export const runSetupSchema = {
  body: {
    type: "object",
    required: ["cwd", "recipe", "logKey"],
    additionalProperties: false,
    properties: {
      cwd: { type: "string", minLength: 1 },
      recipe: { type: "string", minLength: 1, maxLength: 4096 },
      logKey: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" },
    },
  },
};

export interface RunSetupBody {
  cwd: string;
  recipe: string;
  logKey: string;
}

export const setupLogQuerySchema = {
  querystring: {
    type: "object",
    required: ["logKey"],
    additionalProperties: false,
    properties: { logKey: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$" } },
  },
};

export interface BundleSyncRemoveBody {
  disabled: boolean;
}

// Issue #1089 — the agent-side counterpart of routes/bundle-sync.ts's own
// POST /api/bundle-sync/remove fan-out (via agent-bundle-state.ts's
// removeHostBundle/RemoteHostClient config.removeAgentBundle). Not built via
// schemaFor above (that helper's field family is the cwd/path-shaped git
// primitives; this is a single, unrelated boolean) — a plain literal
// schema instead, same posture as promoteDecisionSchema just below.
export const bundleSyncRemoveSchema = {
  body: {
    type: "object",
    required: ["disabled"],
    additionalProperties: false,
    properties: {
      disabled: { type: "boolean" },
    },
  },
} as const;

export type PromoteDecisionBody = PromoteDecision;

// Issue #271 — mirrors reviewGateSchema's shape for the accepted/declined
// union (see shared/promote-decision.ts's PromoteDecision). Not built via schemaFor
// above (a different field set — decision/worktreePath/newSessionId/reason —
// not the git-path family), and used bare (not `{ body: ... }`) since its
// one call site combines it with SESSION_ID_PARAMS_SCHEMA under a shared
// `schema: { params, body }` object rather than spreading a body-only const.
export const promoteDecisionSchema = {
  type: "object",
  required: ["decision"],
  properties: {
    decision: { type: "string", enum: ["accepted", "declined"] },
    worktreePath: { type: "string" },
    newSessionId: { type: "integer" },
    reason: { type: "string" },
  },
} as const;

// Mirrors routes/dock-config.ts's own writeDockConfigSchema exactly —
// deliberately thin (see that file's own comment on why: Fastify's ajv
// defaults to `removeAdditional: true`, which SILENTLY STRIPS an unknown
// property under `additionalProperties: false` instead of rejecting it, so
// per-control shape validation is left entirely to validateDockConfig
// against the untouched raw array). Kept as a second literal copy rather
// than a shared export for the same reason agentRuleWriteBodySchema just
// below is its own copy rather than imported from routes/agent-rules.ts.
export const writeDockConfigBodySchema = {
  body: {
    type: "object",
    required: ["controls"],
    additionalProperties: false,
    properties: {
      controls: { type: "array", items: { type: "object" } },
      expectedMtimeMs: { type: ["number", "null"] },
    },
  },
};

// Mirrors routes/agent-rules.ts's own writeRuleSchema — Hermes review, PR
// #458: this route had no body schema at all, so a missing/malformed
// `content` field threw a raw TypeError inside writeAgentRule (undefined
// isn't a string) instead of Fastify's usual 400.
export const agentRuleWriteBodySchema = {
  body: {
    type: "object",
    required: ["content"],
    additionalProperties: false,
    properties: {
      content: { type: "string" },
      expectedMtimeMs: { type: ["number", "null"] },
    },
  },
};

// Mirrors routes/skills.ts's own toggleSkillSchema exactly — see that
// file's header for why this is body-only ({agent, name, enabled}), no
// path params.
export const toggleSkillBodySchema = {
  body: {
    type: "object",
    required: ["agent", "name", "enabled"],
    additionalProperties: false,
    properties: {
      agent: { type: "string", enum: AGENT_CLI_IDS },
      name: { type: "string", minLength: 1 },
      enabled: { type: "boolean" },
    },
  },
};

export interface ProjectFilesListBody {
  cwd: string;
  path?: string;
}

// Project file editor — the agent-side counterpart of routes/project-
// files.ts. Hand-written (not schemaFor): these carry fields the shared
// git-field table has no entry for. Same additionalProperties:false
// discipline as every schema above.
export const projectFilesListSchema = {
  body: {
    type: "object",
    required: ["cwd"],
    additionalProperties: false,
    properties: { cwd: { type: "string" }, path: { type: "string", maxLength: 4096 } },
  },
};

export interface ProjectFilesReadBody {
  cwd: string;
  path: string;
}

export const projectFilesReadSchema = {
  body: {
    type: "object",
    required: ["cwd", "path"],
    additionalProperties: false,
    properties: { cwd: { type: "string" }, path: { type: "string", maxLength: 4096 } },
  },
};

export interface ProjectFilesWriteBody {
  cwd: string;
  path: string;
  content: string;
  expectedMtimeMs?: number;
  create?: boolean;
}

export const projectFilesWriteSchema = {
  body: {
    type: "object",
    required: ["cwd", "path", "content"],
    additionalProperties: false,
    properties: {
      cwd: { type: "string" },
      path: { type: "string", maxLength: 4096 },
      content: { type: "string" },
      expectedMtimeMs: { type: "number" },
      create: { type: "boolean" },
    },
  },
};

export interface ProjectFilesPathBody {
  cwd: string;
  path: string;
}

export const projectFilesPathSchema = projectFilesReadSchema;

export interface ProjectFilesRenameBody {
  cwd: string;
  from: string;
  to: string;
}

export const projectFilesRenameSchema = {
  body: {
    type: "object",
    required: ["cwd", "from", "to"],
    additionalProperties: false,
    properties: {
      cwd: { type: "string" },
      from: { type: "string", maxLength: 4096 },
      to: { type: "string", maxLength: 4096 },
    },
  },
};

export interface ProjectFilesSearchBody {
  cwd: string;
  query: string;
}

export const projectFilesSearchSchema = {
  body: {
    type: "object",
    required: ["cwd", "query"],
    additionalProperties: false,
    properties: { cwd: { type: "string" }, query: { type: "string", maxLength: 200 } },
  },
};

// Untyped on purpose: ajv would coerce "50" to 50, so the handler checks.
export const backgroundPoolBodySchema = {
  body: {
    type: "object",
    required: ["cpuPercent", "memoryPercent"],
    additionalProperties: false,
    properties: { cpuPercent: {}, memoryPercent: {}, borrowPercent: {} },
  },
};
