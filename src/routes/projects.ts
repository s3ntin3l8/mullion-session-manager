import { serializePreProvision, type PreProvision } from "../services/pre-provision.js";
import type { FastifyInstance } from "fastify";
import { GIT_IDENTITY_FIELD_MAX, serializeProjectGitIdentity } from "../services/git-identity.js";
import path from "node:path";
import { announceQueueChange } from "../services/task-events.js";
import {
  deleteProject,
  dockSessionIdsByProject,
  getProjectById,
  getWebhookRegistration,
  insertProject,
  listOtherProjectLocations,
  listProjectCwdsOnHost,
  listProjectIds,
  listProjects,
  listProjectsByName,
  listSessionsForProject,
  updateProject,
  type ProjectPatch,
  type ProjectRow,
} from "../services/project-store.js";
import { projectRowOut, projectSettingColumns } from "../services/project-fields.js";
import {
  PROJECT_SETTING_ENTRIES,
  emptyListedSetting,
  projectSettingSchemas,
  strictSettingProblem,
  type ProjectSettingsPatch,
} from "../shared/project-settings.js";
import {
  discoverCandidates,
  expandHome,
  type DiscoveredCandidate,
} from "../services/project-config.js";
import { getStoredSettings } from "../services/settings.js";
import { effectiveProjectsRoots } from "../services/host-settings.js";
import { metaAfterOperatorSave, serializeHostCwdsMeta } from "../services/host-cwds-meta.js";
import { ABSOLUTE_HOST_PATH_PATTERN, isStorablePath } from "../services/host-checkout-detect.js";
import {
  cancelDuplicateRefresh,
  refreshDuplicateGroupsInBackground,
} from "../services/project-merge.js";
import { findProjectByRepoIdentity, projectHasPath } from "../services/repo-identity.js";
import { hermesReviewAgentRefusal } from "../services/task-agent-resolve.js";
import { LOCAL_HOST_ID, getHostRow } from "../services/host-registry.js";
import { hasReachablePath } from "../services/agent-channel-tunnel.js";
import { MAX_HOST_CWDS, PLACEMENT_CAPABILITIES, PLACEMENT_PLATFORMS } from "../shared/constants.js";
import { getRemoteHostClient } from "../services/remote-host-client.js";

import { terminateSessionRows } from "../services/session-terminate-rows.js";

import { readGitBranch } from "../services/git-branch.js";
import { listExistingProjectRuleFileNames } from "../services/agent-rules.js";

import { runGitInit } from "../services/git-init.js";
import {
  assertProjectDir,
  createProjectDir,
  ProjectDirError,
  type ProjectDirIssue,
} from "../services/project-dir.js";

import { getIntegration, getToken } from "../services/github-integration.js";
import { maybeAutoEnableConventionalTitles } from "../services/project-release-please.js";

import { repoKey, resolveRepoKeys } from "../services/repo-key.js";
import {
  buildWebhookUrl,
  getWebhookSecret,
  registerProjectWebhook,
  unregisterHook,
} from "../services/github-webhook.js";

import { projectGitHubRoute } from "./project-github.js";
import { projectGitRoute } from "./project-git.js";
import { projectGitWritesRoute } from "./project-git-writes.js";
import { projectDockerRoute } from "./project-docker.js";
import { projectsPlacementRoute } from "./projects-placement.js";
import { projectsLaunchersRoute } from "./projects-launchers.js";
import { duplicateProjectReply, projectsCheckoutsRoute } from "./projects-checkouts.js";
import { isValidDevServerUrl, projectsDevStatusRoute } from "./projects-dev-status.js";
import { detectDevServerPortAcrossHosts } from "../services/dev-server-remote.js";
import { resolveWorkflowConventionsText } from "../services/workflow-conventions.js";
import { hashWorkflowConventionsSection } from "../services/mullion-scaffold.js";

import {
  parseHostCwds,
  parsePlacementConstraints,
  serializeHostCwds,
  serializePlacementConstraints,
} from "../services/placement.js";
import { listHosts } from "../services/host-registry.js";
import type { PlacementConstraintsBody, DiscoveredProject } from "../shared/types.js";
import { hostUnreachableText } from "../services/remote-host-errors.js";
export type { PlacementConstraintsBody, DiscoveredProject } from "../shared/types.js";
// Re-exported where it lived before #3690, for test/routes/ping-dev-server.test.ts.
export { pingDevServer } from "./projects-dev-status.js";

/** The per-project git identity override; `null` clears it. */
interface GitIdentityBody {
  name: string;
  email: string;
}

const GIT_IDENTITY_SCHEMA = {
  type: ["object", "null"],
  additionalProperties: false,
  required: ["name", "email"],
  properties: {
    name: { type: "string", minLength: 1, maxLength: GIT_IDENTITY_FIELD_MAX },
    email: { type: "string", minLength: 1, maxLength: GIT_IDENTITY_FIELD_MAX },
  },
} as const;

/** Issue #2241 — a project's placement steering flags (see schema.ts). */
const PLACEMENT_CONSTRAINTS_SCHEMA = {
  type: ["object", "null"],
  additionalProperties: false,
  // Replaced wholesale on PATCH, so a caller must state the platform and burst
  // fields: a partial object would silently reset the other one. `capabilities`
  // (issue #2306) is optional so a client that predates it keeps working; an
  // omitted list reads as none.
  required: ["platform", "allowBurst"],
  properties: {
    // An allow-list; empty = any platform.
    platform: {
      type: "array",
      items: { type: "string", enum: [...PLACEMENT_PLATFORMS] },
      maxItems: PLACEMENT_PLATFORMS.length,
      uniqueItems: true,
    },
    allowBurst: { type: "boolean" },
    // Host capabilities the project requires; empty = none.
    capabilities: {
      type: "array",
      items: { type: "string", enum: [...PLACEMENT_CAPABILITIES] },
      maxItems: PLACEMENT_CAPABILITIES.length,
      uniqueItems: true,
    },
    // Host ids (issue #4209); empty = any host. Duplicates are dropped on save,
    // and an unregistered id is refused by the handler.
    hosts: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 64 },
  },
} as const;

/** What the API accepts for `preProvision` (see pre-provision.ts). */
const PRE_PROVISION_SCHEMA = {
  anyOf: [
    { type: "null" },
    { type: "string", enum: ["none", "all"] },
    {
      type: "array",
      items: { type: "string", minLength: 1, maxLength: 128 },
      maxItems: MAX_HOST_CWDS,
      uniqueItems: true,
    },
  ],
} as const;

/** What a create and an update both take, beside the simple settings. */
interface ProjectFieldsBody {
  // Issue #1724 / roadmap 8.10 — where this project lives on OTHER hosts, as
  // `{ "<hostId>": "<absolute path ON THAT HOST>" }`. A host with no entry does
  // not have the project. `null` clears the map.
  hostCwds?: Record<string, string> | null;
  // Issue #2241 — placement steering flags; `null` clears them.
  placementConstraints?: PlacementConstraintsBody | null;
  // Checkouts to clone ahead of the first placement: "none" (default), "all", or host ids.
  preProvision?: PreProvision | null;
  gitIdentity?: GitIdentityBody | null;
  // Confirm-first directory creation (leaf-only — see project-dir.ts):
  // the initial request without this flag 400s with code PROJECT_DIR_MISSING
  // when `cwd` doesn't exist yet; the modal re-submits with `createDir:
  // true` once the user confirms.
  createDir?: boolean;
  // Only applied when this request actually created the directory
  // (createDir + a fresh dir, not an already-existing one).
  gitInit?: boolean;
  // Issue #2231 — skip the same-repo duplicate check (409 DUPLICATE_PROJECT).
  allowDuplicate?: boolean;
}

interface CreateProjectBody extends ProjectFieldsBody, Pick<ProjectSettingsPatch, "placement"> {
  name: string;
  cwd: string;
  hostId?: string;
}

interface UpdateProjectBody extends ProjectFieldsBody, ProjectSettingsPatch {
  name?: string;
  cwd?: string;
}

/**
 * The per-host cwd map's keys must name hosts we KNOW about.
 *
 * A typo in a host id would sit in the map forever: the host it names
 * would never become a placement candidate (so the map would look like it
 * did nothing), and if a host with that id were ever registered, it would
 * silently start being one — with a path meant for something else.
 *
 * Returns the offending host id, or null when the map is fine.
 */
/**
 * Whether a host is somewhere a project can be pinned: has a machine identity
 * or a connected/bound outbound channel. The same set the project modal offers.
 */
function isHostRegistered(
  app: FastifyInstance,
  host: { id: string; hasMachineIdentity: boolean },
): boolean {
  return host.hasMachineIdentity || hasReachablePath(app, host);
}

function unknownHostInCwds(
  app: FastifyInstance,
  map: Record<string, string> | null | undefined,
): string | null {
  if (map === null || map === undefined) return null;
  // A host with no machine identity (and so no channel) is not
  // somewhere a session can run, so a cwd keyed to one is as wrong as a typo.
  const known = new Set(
    listHosts(app)
      .filter((host) => host.id === LOCAL_HOST_ID || isHostRegistered(app, host))
      .map((host) => host.id),
  );
  for (const hostId of Object.keys(map)) {
    if (!known.has(hostId)) return hostId;
  }
  return null;
}

/** The 400 text for a host id `unknownHostInCwds` rejected: no identity, or unknown. */
function unknownHostMessage(app: FastifyInstance, hostId: string): string {
  const row = getHostRow(app, hostId);
  return row
    ? `hostCwds names host ${row.name}, which has no machine identity — re-pair it in Settings → Hosts`
    : `hostCwds names an unknown host: ${hostId}`;
}

/**
 * Issue #2231 — the existing project (other than `excludeProjectId`) that a
 * create/edit would duplicate: any of the given (host, path) checkouts is
 * already that project's, or has its git origin (compared against local
 * projects only: saving never waits on another host).
 */
async function findDuplicateProject(
  app: FastifyInstance,
  checkouts: { hostId: string; cwd: string }[],
  excludeProjectId?: number,
) {
  const originIndexRef = {};
  const rows = listProjects(app);
  for (const c of checkouts) {
    const match = await findProjectByRepoIdentity(app, {
      ...c,
      projects: rows,
      excludeProjectId,
      originIndexRef,
      localOnly: true,
    });
    if (match) return match.project;
  }
  return null;
}

/** The first `placementConstraints.hosts` id that is neither registered nor already stored. */
function unknownPlacementHost(
  app: FastifyInstance,
  hosts: readonly string[] | undefined,
  stored: readonly string[],
): string | null {
  const unknown = (hosts ?? []).find(
    (id) => id !== LOCAL_HOST_ID && !stored.includes(id) && !getHostRow(app, id),
  );
  return unknown ?? null;
}

const PROJECT_FIELDS_SCHEMA = {
  name: { type: "string", minLength: 1 },
  cwd: { type: "string", minLength: 1 },
  // Absolute paths, because each becomes a session's working directory on THAT
  // host: a relative one would resolve against the agent's own cwd.
  hostCwds: {
    type: ["object", "null"],
    additionalProperties: { type: "string", minLength: 1, pattern: ABSOLUTE_HOST_PATH_PATTERN },
    maxProperties: MAX_HOST_CWDS,
  },
  placementConstraints: PLACEMENT_CONSTRAINTS_SCHEMA,
  preProvision: PRE_PROVISION_SCHEMA,
  gitIdentity: GIT_IDENTITY_SCHEMA,
  createDir: { type: "boolean" },
  gitInit: { type: "boolean" },
  allowDuplicate: { type: "boolean" },
};

const createProjectSchema = {
  body: {
    type: "object",
    required: ["name", "cwd"],
    additionalProperties: false,
    properties: {
      ...PROJECT_FIELDS_SCHEMA,
      hostId: { type: "string", minLength: 1 },
      ...projectSettingSchemas("create"),
    },
  },
};

const updateProjectSchema = {
  body: {
    type: "object",
    additionalProperties: false,
    minProperties: 1,
    properties: { ...PROJECT_FIELDS_SCHEMA, ...projectSettingSchemas("update") },
  },
};

// Maps a ProjectDirError's discriminator to the 400 body's machine-readable
// `code` — the frontend keys its "Create folder" affordance off exactly
// PROJECT_DIR_MISSING (see CreateProjectModal.tsx) so a parent-missing typo
// is a dead end in the UI rather than offering to build a directory tree.
const PROJECT_DIR_ISSUE_CODES: Record<ProjectDirIssue, string> = {
  missing: "PROJECT_DIR_MISSING",
  "parent-missing": "PROJECT_PARENT_MISSING",
  "not-a-directory": "PROJECT_PATH_NOT_A_DIRECTORY",
  "parent-not-a-directory": "PROJECT_PARENT_NOT_A_DIRECTORY",
  symlink: "PROJECT_PATH_IS_SYMLINK",
  unreadable: "PROJECT_DIR_UNREADABLE",
  "create-failed": "PROJECT_DIR_CREATE_FAILED",
};

function projectDirErrorBody(err: ProjectDirError) {
  return {
    statusCode: 400,
    error: "Bad Request",
    message: err.message,
    code: PROJECT_DIR_ISSUE_CODES[err.issue],
  };
}

// Issue #442 — the two primary-side guards that run BEFORE delegating to a
// SessionBackend's deleteBranch/removeListedWorktree: both need the DB
// (tasks, sessions) and, for the live-session guard, app.pty — neither of
// which git-branch-delete.ts/git-worktree.ts have access to (deliberately
// kept DB-free and unit-testable standalone — see the plan's binding
// decision on why these guards live in the route, not the service).

/**
 * #490b — `enableWebhooks` only ever registers a hook for the projects
 * that exist at the moment it's called; a project added afterward gets no
 * hook and nothing detects it until the periodic reconciler's next pass
 * (up to `RECONCILE_INTERVAL_MS` later — see webhook-reconciler.ts). This
 * closes the common case immediately: called from the create/update
 * handlers below, a no-op whenever webhooks aren't enabled or the token/
 * secret aren't both available. Best-effort by design — `registerProjectWebhook`
 * itself never throws, logging and recording the failure instead (see its
 * own doc comment), so this never blocks the project create/update
 * response on a GitHub round trip failing.
 */
async function maybeRegisterProjectWebhook(
  app: FastifyInstance,
  row: { id: number; cwd: string; hostId: string },
): Promise<void> {
  try {
    if (!getIntegration(app).webhookEnabled) return;
    const token = getToken(app);
    const secret = getWebhookSecret(app);
    if (!token || !secret) return;

    const webhookUrl = buildWebhookUrl(app);
    // A cwd change can point this project at a different repo than the one
    // it was last registered against. Capture the old registration first —
    // if the repo really did change, its hook is now orphaned (still live
    // on GitHub, still delivering events, but for a repo nothing here
    // tracks anymore) and needs tearing down once the new repo is handled.
    const previous = getWebhookRegistration(app, row.id);

    await registerProjectWebhook(app, row, token, webhookUrl, secret);

    if (previous?.hookId) {
      const current = getWebhookRegistration(app, row.id);
      if (current && (current.owner !== previous.owner || current.repo !== previous.repo)) {
        await unregisterHook(token, previous.owner, previous.repo, webhookUrl).catch((err) => {
          app.log.warn(
            { err, projectId: row.id, owner: previous.owner, repo: previous.repo },
            "Could not unregister webhook for project's previous repo",
          );
        });
      }
    }
  } catch (err) {
    // Genuinely best-effort (see this function's own doc comment above):
    // a project create/update must never fail because the GitHub
    // integration subsystem is in a bad state.
    app.log.warn({ err, projectId: row.id }, "Could not register webhook for project");
  }
}

const DUPLICATE_PRIME_DELAY_MS = 30_000;

export async function projectsRoute(app: FastifyInstance) {
  // #2321 — who is acting decides the identity: a click by the user runs as
  // their connected account, never silently as the GitHub App. The App stays
  // with Task Master and unattended work (`resolveGitHubToken`).
  // detectedDevServerPort is derived, not persisted (see dev-server-detect.ts):
  // a project's own devServerUrl column is the sole authoritative value, this
  // is only ever a suggestion the frontend may offer to pre-fill it with.
  // Batched as one extra query across every returned project's active dock
  // sessions, rather than one query per project — this list is polled on
  // every dashboard refresh, so an N+1 here would cost real latency for a
  // feature nobody may even be using.
  //
  // currentBranch (issue #96) rides along on this same response rather than
  // a per-project fetch — it's cheap for a local project (git-branch.ts's
  // pure HEAD read) and, for a remote one, no worse than one extra
  // /internal/git-branch round trip per project on an already-polled list.
  // A single unreachable remote host degrades that project's own
  // currentBranch to null rather than failing the whole list — the same
  // "widget just doesn't render" posture as the /github and /git-status
  // routes below, just without a status code to express it through here.
  // Shared by GET /api/projects and GET /api/projects/:id so the two can never
  // drift: a single-project read is byte-for-byte a list row.
  async function serializeProjectRows(rows: ProjectRow[]) {
    // Phase 3 (drift detection, issue #1205, follow-up to #1201) — this install's own
    // conventions text, read ONCE for the whole list rather than per row:
    // it's install-wide, not per-project, so re-reading settings inside
    // the row loop below would just be N redundant reads of the same
    // value. Per-row resolution still differs by each project's own
    // injectWorkflowConventions opt-out — resolveWorkflowConventionsText
    // (the same pure function routes/project-setup.ts's own scaffold
    // resolution uses) applies that per row.
    const globalConventionsText = getStoredSettings(app.db).sessions.workflowConventionsText;

    const dockSessionIdsForProject = dockSessionIdsByProject(app);

    return Promise.all(
      rows.map(async (row) => {
        let currentBranch: string | null;
        // Issue #431 — the sidebar's rule-file indicator (which of
        // CLAUDE.md/AGENTS.md/AGENTS.override.md this project actually has
        // — issue #977: GEMINI.md dropped, agy's project-scope file is
        // AGENTS.md too), same "ride along on this already-polled list"
        // reasoning as currentBranch immediately above. A local project
        // does the cheap existsSync-only check directly; a remote one hits
        // the dedicated /internal/agent-rules/exists endpoint (Hermes
        // review, PR #458) — NOT /internal/agent-rules, which inlines full
        // content for all 12 targets (up to 512KB each) and would ship an
        // entire CLAUDE.md body on every sidebar mount for a names-only
        // need. A single unreachable remote host degrades that project's
        // own ruleFiles to an empty array, same "widget just doesn't
        // render" posture as currentBranch.
        let ruleFiles: string[];
        if (row.hostId === LOCAL_HOST_ID) {
          currentBranch = readGitBranch(row.cwd);
          ruleFiles = listExistingProjectRuleFileNames(row.cwd);
        } else if (app.hostHeartbeatTracker?.getHealth(row.hostId)?.status === "offline") {
          // Issue #2991: a host the heartbeat has marked offline is not asked
          // on every poll (each ask waits out the request timeout and logs a
          // failure); both fields degrade the same way a failed call would,
          // and the next poll after it is back fills them in. `degraded` and
          // `pending` hosts are still asked.
          currentBranch = null;
          ruleFiles = [];
        } else {
          // Hermes review, PR #458 — these two used to await in series,
          // doubling this row's own latency even though the outer
          // Promise.all already runs every OTHER row concurrently. Each
          // keeps its own independent try/catch (a host failing one must
          // not also fail the other) via .catch() instead of a shared one.
          //
          // getRemoteHostClient() itself throws SYNCHRONOUSLY for a missing
          // host row or one it cannot reach (round 5 review caught this: it had
          // been hoisted out here, so that throw rejected this row's whole
          // map callback and 500'd the entire GET /api/projects instead of
          // just this project's own currentBranch/ruleFiles degrading) — so
          // it needs its own try/catch too, not just the two requests.
          try {
            const client = getRemoteHostClient(app, row.hostId);
            [currentBranch, ruleFiles] = await Promise.all([
              client.git.branch(row.cwd).catch((err: unknown) => {
                app.log.warn(
                  { hostId: row.hostId, projectId: row.id, err },
                  "host unreachable, currentBranch unavailable",
                );
                return null;
              }),
              // Names-only — see remote-host-client.ts's own doc comment on
              // config.existingRuleFileNames for why this isn't
              // config.agentRules (full content, up to 512KB x 12 targets).
              client.config.existingRuleFileNames(row.cwd).catch((err: unknown) => {
                app.log.warn(
                  { hostId: row.hostId, projectId: row.id, err },
                  "host unreachable, ruleFiles unavailable",
                );
                return [];
              }),
            ]);
          } catch (err) {
            app.log.warn(
              { hostId: row.hostId, projectId: row.id, err },
              "could not resolve remote host client, currentBranch/ruleFiles unavailable",
            );
            currentBranch = null;
            ruleFiles = [];
          }
        }
        // Phase 3 (drift detection) — three states, never a fourth:
        // `null` conventionsHash means "never scaffolded" (a project that
        // was never scaffolded is not "drifted," it's simply unscaffolded
        // — a distinct state the UI must not conflate with staleness).
        // Otherwise, compare the stamped hash against what this install's
        // CURRENT settings would produce for this project right now,
        // through the exact same resolveWorkflowConventionsText +
        // hashWorkflowConventionsSection pair /setup/apply itself used to
        // stamp it — reusing both functions is what keeps this comparison
        // from ever silently diverging from what was actually committed.
        //
        // Hermes review, PR #1206 round 1 — an opted-out project
        // (`injectWorkflowConventions === false`) must never report
        // drifted, full stop, regardless of what its stamped hash happens
        // to be. That flag's own documented meaning is "this project's own
        // AGENTS.md is authoritative instead" — it has explicitly stopped
        // tracking this install's global text, so comparing its hash
        // against that text is comparing against a value it no longer
        // claims to follow. Without this short-circuit, a project scaffolded
        // while opted IN (real global text committed, hash stamped from
        // that text) and later opted OUT — by any path, not just a
        // since-removed one-click toggle — would flip to a false-positive
        // "drifted" the moment resolveWorkflowConventionsText starts
        // resolving it to "" instead: the stamped hash (of the real text)
        // would stop matching hash("") forever, and the drift banner's own
        // "re-run Preview and Apply" suggestion would then silently
        // overwrite that real, previously-committed text with the generic
        // SCAFFOLD_DEFAULT_WORKFLOW_ANSWERS stub on the next apply — a
        // data-loss bug. Gating on the opt-out flag here removes the
        // signal that would ever prompt that re-apply for such a project.
        const conventionsDrifted =
          (row.injectWorkflowConventions ?? true) &&
          row.conventionsHash !== null &&
          row.conventionsHash !==
            hashWorkflowConventionsSection(
              resolveWorkflowConventionsText(row.injectWorkflowConventions, globalConventionsText),
            );
        return {
          ...projectRowOut(row),
          currentBranch,
          ruleFiles,
          conventionsDrifted,
          // Issue #3427 — grouped by the host each dock SESSION runs on: this
          // process reads its own PtyManager, an agent host answers for the
          // sessions it holds (see services/dev-server-remote.ts).
          detectedDevServerPort: await detectDevServerPortAcrossHosts(
            app,
            dockSessionIdsForProject.get(row.id),
          ),
        };
      }),
    );
  }

  app.get("/api/projects", async () => {
    const rows = listProjectsByName(app);
    return serializeProjectRows(rows);
  });

  // One project, same serializer as a GET /api/projects row (issue #2148) — for
  // callers that need to re-read a single project without the list's per-row
  // work across every other project.
  app.get<{ Params: { id: string } }>("/api/projects/:id", async (request, reply) => {
    const projectId = Number(request.params.id);
    if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");
    const row = getProjectById(app, projectId);
    if (!row) return reply.notFound("Project not found");
    const [serialized] = await serializeProjectRows([row]);
    return serialized;
  });

  // A real filesystem scan (readdirSync + existsSync per candidate), so
  // rate-limited more tightly than the app-wide default in security.ts —
  // both apply (this doesn't disable the global one, just tightens it for
  // this specific route). CodeQL's js/missing-rate-limiting query flagged
  // this route as unprotected before this was added — a genuine false
  // positive (the global limiter already covered it, confirmed live: 429s
  // kicked in past RATE_LIMIT_MAX on a real running instance) since the
  // query can't trace a rate limiter registered globally from a separate
  // plugin file back to this handler, but an explicit route-level limit
  // both satisfies that check directly and is independently reasonable
  // given the cost of this specific handler.
  app.get<{ Querystring: { hostId?: string } }>(
    "/api/projects/discover",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const hostId = request.query.hostId ?? LOCAL_HOST_ID;

      let candidates: DiscoveredCandidate[];
      if (hostId === LOCAL_HOST_ID) {
        candidates = discoverCandidates(effectiveProjectsRoots(app));
      } else {
        if (!getHostRow(app, hostId)) return reply.notFound(`Unknown host ${hostId}`);
        try {
          candidates = await getRemoteHostClient(app, hostId).config.discover();
        } catch (err) {
          app.log.warn({ hostId, err }, "host unreachable, discovery unavailable");
          return reply.serviceUnavailable(hostUnreachableText(hostId, err));
        }
      }

      // Discovery is per-host (issue #26): a cwd on one host registering
      // as "already added" must never match a same-path project on a
      // different host, so the match key is (hostId, cwd), not cwd alone.
      const registeredCwds = new Set(listProjectCwdsOnHost(app, hostId));
      // Issue #2231 — a path mapped in ANOTHER project's hostCwds is
      // registered too, and a candidate whose path or origin matches a project
      // is reported with that project so the UI can attach instead of add.
      const allProjects = listProjects(app);
      const originIndexRef = {};

      const discovered: DiscoveredProject[] = [];
      for (const c of candidates) {
        const mapped = allProjects.some((p) => projectHasPath(p, hostId, c.cwd));
        const match = await findProjectByRepoIdentity(app, {
          hostId,
          cwd: c.cwd,
          origin: c.origin ?? null,
          originIndexRef,
          projects: allProjects,
        });
        discovered.push({
          ...c,
          isRegistered: registeredCwds.has(c.cwd) || mapped,
          ...(match
            ? {
                matchedProject: {
                  id: match.project.id,
                  name: match.project.name,
                  hostId: match.project.hostId,
                  reason: match.reason,
                },
              }
            : {}),
        });
      }
      return discovered;
    },
  );

  await projectsPlacementRoute(app);

  await projectsLaunchersRoute(app);

  await projectDockerRoute(app);

  await projectGitHubRoute(app);

  await projectGitRoute(app);

  await projectGitWritesRoute(app);

  // A project that appears, changes (cwd, host checkouts), disappears or merges
  // can change which projects share an origin: refresh the duplicate check.
  app.addHook("onResponse", async (request, reply) => {
    if (reply.statusCode >= 300 || !["POST", "PATCH", "PUT", "DELETE"].includes(request.method))
      return;
    if (/^\/api\/projects(\/\d+(\/merge)?)?$/.test(request.url.split("?")[0])) {
      refreshDuplicateGroupsInBackground(app);
    }
  });

  app.post<{ Body: CreateProjectBody }>(
    "/api/projects",
    { schema: createProjectSchema, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const {
        name,
        cwd,
        createDir,
        gitInit,
        hostCwds,
        placementConstraints,
        preProvision,
        gitIdentity,
        allowDuplicate,
      } = request.body;
      const badCwd = Object.entries(hostCwds ?? {}).find(([, c]) => !isStorablePath(c));
      if (badCwd) {
        return reply.badRequest(
          `hostCwds path for ${badCwd[0]} must be an absolute path without '..' segments`,
        );
      }
      const unknownHost = unknownHostInCwds(app, hostCwds);
      if (unknownHost !== null) {
        return reply.badRequest(unknownHostMessage(app, unknownHost));
      }
      const badHost = unknownPlacementHost(app, placementConstraints?.hosts, []);
      if (badHost !== null) {
        return reply.badRequest(`placementConstraints.hosts names an unknown host: ${badHost}`);
      }
      const hostId = request.body.hostId ?? LOCAL_HOST_ID;
      const targetHost = hostId !== LOCAL_HOST_ID ? getHostRow(app, hostId) : undefined;
      if (hostId !== LOCAL_HOST_ID && !targetHost) {
        return reply.badRequest(`Unknown hostId ${hostId}`);
      }
      // A host without a machine identity or connected channel is still waiting
      // for its agent: there is nowhere to run the project yet.
      if (
        targetHost &&
        !isHostRegistered(app, {
          id: targetHost.id,
          hasMachineIdentity: targetHost.machineCredentialEnc !== null,
        })
      ) {
        return reply.badRequest(
          `Host ${targetHost.name} has no machine identity — re-pair it in Settings → Hosts`,
        );
      }
      // A remote project's directory lives on the agent's own filesystem,
      // not this process's — validating/creating it here against the
      // *primary's* disk would be actively wrong. Out of scope until a
      // dedicated /internal/* agent endpoint exists.
      if (createDir && hostId !== LOCAL_HOST_ID) {
        return reply.code(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: `Mullion can't create a directory on host ${hostId} — create it there and try again.`,
          code: "PROJECT_DIR_REMOTE_UNSUPPORTED",
        });
      }
      // gitInit only has an effect when createDir also creates the
      // directory (see the block below) — without this, `gitInit: true`
      // alone silently does nothing and the response omits
      // `gitInitialized` entirely, giving the caller neither an error nor
      // a result to act on.
      if (gitInit && !createDir) {
        return reply.code(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "gitInit requires createDir.",
          code: "PROJECT_GIT_INIT_WITHOUT_CREATE_DIR",
        });
      }
      // The create-project modal's own placeholder is a literal `~/...`
      // path (ported from the design) — expand it the same way
      // PROJECTS_ROOTS/CRS_CONFIG_DIR already are, so a session spawned
      // against this project's cwd doesn't fail to resolve it. Only for
      // "local": a remote project's cwd expands against the *agent's* own
      // home dir, not this process's — see host-registry.ts/issue #26's
      // landmine #3 — so it's stored/forwarded raw instead.
      const resolvedCwd = hostId === LOCAL_HOST_ID ? path.resolve(expandHome(cwd)) : cwd;

      // Issue #2231 — refuse a second project for a repo that already has one,
      // BEFORE any directory is created. `allowDuplicate` is the deliberate
      // opt-out (a second checkout on the same host, a fork under one name).
      if (!allowDuplicate) {
        const duplicate = await findDuplicateProject(app, [
          { hostId, cwd: resolvedCwd },
          ...Object.entries(hostCwds ?? {}).map(([h, c]) => ({ hostId: h, cwd: c })),
        ]);
        if (duplicate) return duplicateProjectReply(reply, duplicate, "create");
      }

      // Validate (and, if confirmed, create) the directory BEFORE the row
      // is inserted, so a rejected/failed create never leaves an orphan
      // project row. CodeQL flags the mkdir this feeds as js/path-injection
      // since resolvedCwd derives from request.body.cwd — dismissed as a
      // false positive at this boundary, same as before: /api/projects is
      // the authenticated-primary boundary, and a caller who can reach it
      // can already spawn a session against an arbitrary cwd (full code
      // execution), which is strictly more powerful than mkdir on the same
      // path. Same trust model as internal.ts's resolveWithinRoots
      // docstring for session-spawn cwd. What's new is leaf-only creation
      // and pre-planted-symlink hardening — see project-dir.ts.
      let dirCreated = false;
      let gitInitialized = false;
      if (hostId === LOCAL_HOST_ID) {
        try {
          assertProjectDir(resolvedCwd);
        } catch (err) {
          if (!(err instanceof ProjectDirError)) throw err;
          if (err.issue !== "missing" || !createDir) {
            return reply.code(400).send(projectDirErrorBody(err));
          }
          try {
            dirCreated = createProjectDir(resolvedCwd);
          } catch (createErr) {
            if (!(createErr instanceof ProjectDirError)) throw createErr;
            return reply.code(400).send(projectDirErrorBody(createErr));
          }
          if (gitInit && dirCreated) {
            const result = await runGitInit(resolvedCwd);
            gitInitialized = result.success;
            if (!result.success) {
              app.log.warn({ cwd: resolvedCwd, err: result.error }, "git init failed");
            }
          }
        }
      }

      const created = insertProject(app, {
        name,
        cwd: resolvedCwd,
        hostId,
        // Issue #1724 — the per-host cwd map, serialized. Null/empty means
        // "this project lives on its own host and nowhere else".
        hostCwds: serializeHostCwds(hostCwds),
        // Issue #2241 — the steering flags; null/default flags store as null.
        placementConstraints: serializePlacementConstraints(placementConstraints),
        preProvision: serializePreProvision(preProvision),
        gitIdentity: serializeProjectGitIdentity(gitIdentity),
        ...projectSettingColumns(request.body),
      });
      await maybeRegisterProjectWebhook(app, created);
      // Runs after the webhook registration above (order doesn't matter
      // between the two — independent GitHub round trips, both best-effort)
      // so a fresh project whose repo already has release-please configured
      // gets Conventional Commits titles on from its very first task,
      // instead of everyone finding out only after a bad squash-merge title
      // silently drops out of a changelog. See project-release-please.ts's
      // own doc comment for the one-shot/human-wins contract.
      const withReleasePleaseDefault = await maybeAutoEnableConventionalTitles(app, created);
      reply.code(201);
      const response = projectRowOut(withReleasePleaseDefault);
      return createDir ? { ...response, dirCreated, gitInitialized } : response;
    },
  );

  await projectsCheckoutsRoute(app);

  // Partial update — a project's own edit modal reuses CreateProjectModal
  // pre-filled, submitting whichever of name/cwd changed. Applies the same
  // expandHome() tilde-expansion POST already does, so re-pointing a
  // project at a literal `~/...` path via edit resolves the same way an
  // initial create does, rather than silently producing an unspawnable cwd.
  app.patch<{ Params: { id: string }; Body: UpdateProjectBody }>(
    "/api/projects/:id",
    { schema: updateProjectSchema, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");

      const existing = getProjectById(app, projectId);
      if (!existing) return reply.notFound();

      const {
        name,
        cwd,
        devServerUrl,
        defaultReviewAgent,
        createDir,
        gitInit,
        hostCwds,
        placementConstraints,
        preProvision,
        gitIdentity,
        allowDuplicate,
      } = request.body;
      const strictProblem = strictSettingProblem(request.body);
      if (strictProblem) return reply.badRequest(strictProblem);
      // #2369 — naming Hermes as the default reviewer needs it set up first; the
      // resolver re-checks whenever a review agent is picked, since the setting
      // can change afterwards.
      const hermesRefusal = hermesReviewAgentRefusal(app, defaultReviewAgent);
      if (hermesRefusal) return reply.badRequest(hermesRefusal);
      // Issues #2123 / #2124 — the project lists must name real projects, and a
      // "listed" consent needs somebody on the list (an empty "listed" would be
      // "none" under another name).
      const referenced = PROJECT_SETTING_ENTRIES.flatMap(([setting, spec]) =>
        spec.type === "projects" ? ((request.body[setting] as number[] | null) ?? []) : [],
      );
      if (referenced.length > 0) {
        const known = new Set(listProjectIds(app));
        const unknown = referenced.find((id) => !known.has(id));
        if (unknown !== undefined) return reply.badRequest(`unknown project ${unknown}`);
        // A project's own id means nothing in either list (same-project children
        // never consult the rule), and would let "listed" pass its non-empty check
        // while accepting nobody.
        if (referenced.includes(projectId)) {
          return reply.badRequest("a project cannot list itself");
        }
      }
      const emptyList = emptyListedSetting({ ...projectRowOut(existing), ...request.body });
      if (emptyList) {
        return reply.badRequest(`'listed' needs at least one project in ${emptyList.list}`);
      }
      const badCwd = Object.entries(hostCwds ?? {}).find(([, c]) => !isStorablePath(c));
      if (badCwd) {
        return reply.badRequest(
          `hostCwds path for ${badCwd[0]} must be an absolute path without '..' segments`,
        );
      }
      const unknownHost = unknownHostInCwds(app, hostCwds);
      if (unknownHost !== null) {
        return reply.badRequest(unknownHostMessage(app, unknownHost));
      }
      const badHost = unknownPlacementHost(
        app,
        placementConstraints?.hosts,
        parsePlacementConstraints(existing.placementConstraints).hosts,
      );
      if (badHost !== null) {
        return reply.badRequest(`placementConstraints.hosts names an unknown host: ${badHost}`);
      }
      if (
        devServerUrl !== undefined &&
        devServerUrl !== null &&
        !isValidDevServerUrl(devServerUrl)
      ) {
        return reply.badRequest("devServerUrl must be a 1-65535 port or a valid http(s) URL");
      }
      // Same rationale as POST's own gitInit-requires-createDir guard.
      if (gitInit && !createDir) {
        return reply.code(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "gitInit requires createDir.",
          code: "PROJECT_GIT_INIT_WITHOUT_CREATE_DIR",
        });
      }
      if (createDir && cwd === undefined) {
        return reply.code(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: "createDir requires cwd.",
          code: "PROJECT_DIR_FLAG_WITHOUT_CWD",
        });
      }
      if (createDir && existing.hostId !== LOCAL_HOST_ID) {
        return reply.code(400).send({
          statusCode: 400,
          error: "Bad Request",
          message: `Mullion can't create a directory on host ${existing.hostId} — create it there and try again.`,
          code: "PROJECT_DIR_REMOTE_UNSUPPORTED",
        });
      }
      const resolvedCwd =
        cwd !== undefined && existing.hostId === LOCAL_HOST_ID
          ? path.resolve(expandHome(cwd))
          : cwd;

      const patch: ProjectPatch = {
        ...projectSettingColumns(request.body),
        ...(name !== undefined ? { name } : {}),
        ...(cwd !== undefined ? { cwd: resolvedCwd } : {}),
        ...(placementConstraints !== undefined
          ? { placementConstraints: serializePlacementConstraints(placementConstraints) }
          : {}),
        ...(preProvision !== undefined
          ? { preProvision: serializePreProvision(preProvision) }
          : {}),
        ...(gitIdentity !== undefined
          ? { gitIdentity: serializeProjectGitIdentity(gitIdentity) }
          : {}),
        ...(hostCwds !== undefined
          ? {
              hostCwds: serializeHostCwds(hostCwds),
              // Issue #2090 — saving the map is the operator's decision: a
              // removed host is declined (auto-detect never re-adds it),
              // every kept one stops being "auto-detected".
              hostCwdsMeta: serializeHostCwdsMeta(
                metaAfterOperatorSave(
                  { hostCwds: existing.hostCwds, meta: existing.hostCwdsMeta },
                  hostCwds ?? {},
                  new Set(listHosts(app).map((h) => h.id)),
                ),
              ),
            }
          : {}),
        // A human PATCHing this setting, on or explicitly off, must permanently
        // outrank the release-please auto-enable sweep
        // (project-release-please.ts), also before its first pass. See the
        // column's own doc comment in schema.ts.
        ...(request.body.conventionalCommitTitles !== undefined
          ? { conventionalCommitTitlesResolvedAt: new Date() }
          : {}),
      };
      // `{"createDir": false}` alone passes the schema's `minProperties: 1`
      // and writes no column, which the query builder throws on (a 500).
      if (Object.keys(patch).length === 0) {
        return reply.badRequest("The request changes no field of the project.");
      }

      // Issue #2231 — same duplicate check as POST, only for what actually
      // changes (the Edit modal always resends `cwd`), excluding this project.
      if (!allowDuplicate) {
        const changed: { hostId: string; cwd: string }[] = [];
        if (resolvedCwd !== undefined && resolvedCwd !== existing.cwd) {
          changed.push({ hostId: existing.hostId, cwd: resolvedCwd });
        }
        if (hostCwds) {
          const before = parseHostCwds(existing.hostCwds);
          for (const [h, c] of Object.entries(hostCwds)) {
            if (before[h] !== c) changed.push({ hostId: h, cwd: c });
          }
        }
        const duplicate = await findDuplicateProject(app, changed, projectId);
        if (duplicate) return duplicateProjectReply(reply, duplicate, "update");
      }

      // Validate/create BEFORE the row is updated — same ordering rationale
      // as POST. Skipped entirely when the cwd isn't actually changing: the
      // Edit modal always sends `cwd`, even when only the name changed, and
      // a project whose directory was since deleted must still be
      // renamable rather than getting stuck unable to save any edit.
      let dirCreated = false;
      let gitInitialized = false;
      if (
        cwd !== undefined &&
        existing.hostId === LOCAL_HOST_ID &&
        resolvedCwd !== undefined &&
        resolvedCwd !== existing.cwd
      ) {
        try {
          assertProjectDir(resolvedCwd);
        } catch (err) {
          if (!(err instanceof ProjectDirError)) throw err;
          if (err.issue !== "missing" || !createDir) {
            return reply.code(400).send(projectDirErrorBody(err));
          }
          try {
            dirCreated = createProjectDir(resolvedCwd);
          } catch (createErr) {
            if (!(createErr instanceof ProjectDirError)) throw createErr;
            return reply.code(400).send(projectDirErrorBody(createErr));
          }
          if (gitInit && dirCreated) {
            const result = await runGitInit(resolvedCwd);
            gitInitialized = result.success;
            if (!result.success) {
              app.log.warn({ cwd: resolvedCwd, err: result.error }, "git init failed");
            }
          }
        }
      }

      const updated = updateProject(app, projectId, patch);
      if (!updated) return reply.notFound();
      // #490b — a cwd change can point this project at a different repo
      // (or a repo for the first time), so re-run registration the same
      // way create does. `registerProjectWebhook`'s own PATCH-on-conflict
      // behavior (github-webhook.ts) means re-registering an unchanged
      // repo is a harmless no-op, not a duplicate hook.
      if (cwd !== undefined) await maybeRegisterProjectWebhook(app, updated);
      // #4490 — the queue order changed: tell the boards.
      if (request.body.priority !== undefined) announceQueueChange(app, updated.id);
      const response = projectRowOut(updated);
      return createDir ? { ...response, dirCreated, gitInitialized } : response;
    },
  );

  // Fully terminates every session under this project that may still be
  // running, each on its own host (master + program, not just our tracked
  // attach-client — see PtyManager.terminate()), before the row delete, whose
  // ON DELETE CASCADE only removes the DB rows.
  app.delete<{ Params: { id: string } }>("/api/projects/:id", async (request, reply) => {
    const projectId = Number(request.params.id);
    if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");

    const project = getProjectById(app, projectId);
    if (!project) return reply.notFound();

    await terminateSessionRows(app, listSessionsForProject(app, projectId));

    // #490b — best-effort: tear down this project's own webhook before
    // the row (and its cascade-deleted webhook_registrations record) is
    // gone. Reads owner/repo from the registration row itself, not a
    // fresh resolveRepoRef(project.cwd) — the project may already be
    // mid-delete on disk, and the registered repo is the one that
    // actually has the hook regardless of what the cwd resolves to now.
    const registration = getWebhookRegistration(app, projectId);
    // #2251 — unregisterHook deletes every Mullion hook on the repo, so it must
    // not run while another project on the same repo (compared lower-cased)
    // still relies on it. The deleted project's registration row cascades away
    // with the project either way.
    let hookShared = false;
    if (registration?.hookId) {
      const sharedKey = repoKey(registration);
      const others = listOtherProjectLocations(app, projectId);
      const keys = await resolveRepoKeys(app, others);
      // Fails closed: a project whose repo can't be resolved right now (host
      // unreachable, even past the import deferral window) may share the hook,
      // so it keeps the hook alive.
      hookShared = others.some((p) => {
        const r = keys.get(p.id);
        return !r || r.unresolved || r.key === sharedKey;
      });
      if (hookShared) {
        app.log.info(
          { projectId, owner: registration.owner, repo: registration.repo },
          "project delete: webhook kept, another project uses the same repo",
        );
      }
    }
    if (registration?.hookId && !hookShared) {
      const token = getToken(app);
      if (token) {
        await unregisterHook(
          token,
          registration.owner,
          registration.repo,
          buildWebhookUrl(app),
        ).catch((err) => {
          app.log.warn(
            { err, projectId, owner: registration.owner, repo: registration.repo },
            "project delete: best-effort webhook unregister failed",
          );
        });
      }
    }

    if (!deleteProject(app, projectId)) return reply.notFound();
    reply.code(204);
  });

  await projectsDevStatusRoute(app);

  // Production only (like system-resources' warm-up): prime the duplicate
  // cache a little after start, so remote hosts have connected and their
  // origins are readable, and a pre-existing duplicate rings the bell once.
  if (app.config.NODE_ENV === "production") {
    app.addHook("onReady", async () => {
      refreshDuplicateGroupsInBackground(app, DUPLICATE_PRIME_DELAY_MS);
    });
  }
  app.addHook("onClose", async () => cancelDuplicateRefresh(app));
}
