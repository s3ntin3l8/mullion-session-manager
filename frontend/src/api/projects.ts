// Project CRUD/discovery + its directly project-scoped sub-resources: saved
// URLs (SavedUrlModal.tsx/store.ts) and agent-rules files (AgentRulesPanel.tsx)
// — both are always reached through a projectId path segment and have no
// other natural home in the domain list. Split out of the former flat
// frontend/src/api.ts (PR 22 of the refactoring roadmap).
import { request } from "./client.js";
import type {
  Project,
  CreateProjectDirOptions,
  CreateProjectPlacementOptions,
  CreateProjectResult,
  DiscoveredProject,
  DuplicateGroup,
  MergeCounts,
  HostCheckoutSuggestion,
  PlacementPreview,
  ProjectUrl,
  AgentRuleTarget,
} from "./types.js";
import type { Launcher, ScaffoldConflict } from "../../../src/shared/types.js";
import type { ExistingInstructionsMode, PlacementMode } from "../../../src/shared/constants.js";
export type { ScaffoldConflict } from "../../../src/shared/types.js";

export type { ExistingInstructionsMode };

/** The phases a background generation job moves through — mirrors
 * src/services/scaffold-generate-jobs.ts's GENERATE_JOB_PHASES 1:1. */
export type ScaffoldGenerateJobPhase =
  "preparing" | "agent" | "composing" | "done" | "failed" | "cancelled";

/** What a finished generation job produced: the same body the synchronous
 * /setup/generate returns, so a job's result can become the panel's preview
 * without a second call. */
export interface ScaffoldGenerateResult {
  previewId: string;
  diff: string;
  files: string[];
  hasAgentsOverride: boolean;
  agent?: string;
  sandboxed: boolean;
  canary?: boolean;
  possiblyGeneric?: boolean;
  missingCitedPaths?: { missing: number; cited: number };
  conflicts?: ScaffoldConflict[];
  droppedConflictLines?: number;
  possiblyLossy?: boolean;
  agentsMdSize?: { before: number; after: number };
}

/** A background generation job (issue #2429): the panel polls it for
 * progress and reattaches to it after the panel went away. */
export interface ScaffoldGenerateJob {
  jobId: string;
  slug: string;
  phase: ScaffoldGenerateJobPhase;
  // The agent whose turn is running (the server resolved it).
  agent: string;
  // What the turn does with instruction content already in the repo.
  mode: ExistingInstructionsMode;
  // Epoch ms — the panel measures its elapsed timer from THIS, so a
  // reopened panel shows the real time the job has been running.
  startedAt: number;
  finishedAt?: number;
  result?: ScaffoldGenerateResult;
  error?: { status: number; message: string };
}

/** True while the job is still running (not done, not failed) — mirrors
 * src/services/scaffold-generate-jobs.ts's isGenerateJobRunning. */
export function isGenerateJobRunning(phase: ScaffoldGenerateJobPhase): boolean {
  return phase === "preparing" || phase === "agent" || phase === "composing";
}

export const projectsApi = {
  listProjects: () => request<Project[]>("/api/projects"),

  // Issue #2148 — one project, the same shape as a row of listProjects(),
  // without the list's per-project work across every other project.
  getProject: (id: number) => request<Project>(`/api/projects/${id}`),

  // Issue #1726 / roadmap 8.12 — the placement PREVIEW: "where would a new
  // session land right now, and why?". The server runs the SAME decision
  // function the spawn path uses, so the answer cannot drift from what
  // would actually happen; it is a read and it announces nothing.
  //
  // Two shapes, one decision: the id-keyed one for a project that exists,
  // and the body-keyed one for the create-project modal, which asks BEFORE
  // the row is saved and therefore has no id to ask with.
  //
  // The id-keyed one takes the mode to ask ABOUT, because the question a UI
  // asks is "what would happen if this project were AUTO?" — usually NOT the
  // mode the project is stored as (turning the mode on is the point of the
  // control). Omit it and the server answers for the stored mode.
  getPlacementPreview: (id: number, placement?: PlacementMode, command?: string) => {
    // Issue #2240 — `command` makes the preview exclude hosts without its CLI.
    const params = new URLSearchParams();
    if (placement) params.set("placement", placement);
    if (command) params.set("command", command);
    const qs = params.toString();
    return request<PlacementPreview>(`/api/projects/${id}/placement-preview${qs ? `?${qs}` : ""}`);
  },

  previewPlacement: (opts: { hostId: string; placement: PlacementMode }) =>
    request<PlacementPreview>("/api/projects/placement-preview", {
      method: "POST",
      body: JSON.stringify(opts),
    }),

  createProject: (
    name: string,
    cwd: string,
    hostId?: string,
    // Issue #1723 / roadmap 8.9 — the placement opt-in rides in the same
    // bag, so #1726's UI does not have to widen this file again.
    opts?: CreateProjectDirOptions & CreateProjectPlacementOptions,
  ) =>
    request<CreateProjectResult>("/api/projects", {
      method: "POST",
      body: JSON.stringify({
        name,
        cwd,
        ...(hostId ? { hostId } : {}),
        ...(opts?.createDir ? { createDir: true } : {}),
        ...(opts?.gitInit ? { gitInit: true } : {}),
        ...(opts?.allowDuplicate ? { allowDuplicate: true } : {}),
        ...(opts?.placement ? { placement: opts.placement } : {}),
      }),
    }),

  updateProject: (
    id: number,
    patch: Partial<
      Pick<
        Project,
        | "name"
        | "cwd"
        | "devServerUrl"
        | "defaultAgent"
        | "defaultReviewAgent"
        | "mergeOnApprove"
        | "autoApprove"
        | "pushTaskBranchOnFailure"
        | "allowCrossProjectSpawn"
        | "crossProjectTargets"
        | "acceptsChildrenFrom"
        | "acceptsChildrenFromList"
        | "acceptsMessagesFrom"
        | "acceptsMessagesFromList"
        | "maxAutoReturnRounds"
        | "autoClaim"
        | "maxConcurrentTasks"
        | "priority"
        | "conventionalCommitTitles"
        | "autoTagRelease"
        | "injectAgentGuide"
        | "injectProjectBriefing"
        | "injectWorkflowConventions"
        | "suppressConventionsInjectionAfterScaffold"
        // Issue #1723 / roadmap 8.9 — the placement mode is writable too.
        | "placement"
        // Issue #1724 / roadmap 8.10 — the per-host cwd map is writable too.
        | "hostCwds"
        // Issue #2241 — the placement steering flags are writable too.
        | "placementConstraints"
        | "preProvision"
        // The per-project git identity override is writable too.
        | "gitIdentity"
        // Issue #2245 — the worktree/clone setup recipe is writable too.
        | "setupRecipe"
      >
    > & { autoFetch?: boolean | null } & CreateProjectDirOptions,
  ) =>
    request<CreateProjectResult>(`/api/projects/${id}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  // Issue #2231 — record a checkout on another host on an existing project
  // (what Discover's "Add as checkout of <project>" does).
  attachHostCheckout: (projectId: number, hostId: string, cwd: string) =>
    request<Project>(`/api/projects/${projectId}/host-checkouts`, {
      method: "POST",
      body: JSON.stringify({ hostId, cwd }),
    }),

  // Issue #2232 — groups of projects on one repo, and the merge action.
  // `refresh` forces a fresh read; otherwise the server answers from its cache.
  getProjectDuplicates: (opts?: { refresh?: boolean }) =>
    request<{ groups: DuplicateGroup[] }>(
      `/api/projects/duplicates${opts?.refresh ? "?refresh=1" : ""}`,
    ),

  mergeProject: (id: number, into: number) =>
    request<{ survivor: Project; counts: MergeCounts }>(`/api/projects/${id}/merge`, {
      method: "POST",
      body: JSON.stringify({ into }),
    }),

  deleteProject: (id: number) => request<void>(`/api/projects/${id}`, { method: "DELETE" }),

  discoverProjects: (hostId?: string) =>
    request<DiscoveredProject[]>(
      `/api/projects/discover${hostId ? `?hostId=${encodeURIComponent(hostId)}` : ""}`,
    ),

  // Issue #2090 — where this project already has a clone on other hosts. Read
  // only: it suggests, nothing is written (the dialog's "Detected: <path> · Use").
  getHostSuggestions: (projectId: number) =>
    request<{ hosts: HostCheckoutSuggestion[] }>(`/api/projects/${projectId}/host-suggestions`),

  listProjectActions: (projectId: number) =>
    request<Launcher[]>(`/api/projects/${projectId}/actions`),

  // Issue #431 — the full target list (all agents, both scopes), content
  // inlined for whatever exists. Never 204s — see routes/agent-rules.ts's
  // own comment on why the target LIST itself is never "not applicable",
  // only individual targets' `exists` flags are.
  listAgentRules: (projectId: number) =>
    request<AgentRuleTarget[]>(`/api/projects/${projectId}/agent-rules`),

  // `expectedMtimeMs` (null: no file when loaded) makes the write fail with 409
  // if the file changed on disk since; omitting it overwrites.
  writeProjectAgentRule: (
    projectId: number,
    targetId: string,
    content: string,
    expectedMtimeMs?: number | null,
  ) =>
    request<AgentRuleTarget>(
      `/api/projects/${projectId}/agent-rules/${encodeURIComponent(targetId)}`,
      { method: "PUT", body: JSON.stringify({ content, expectedMtimeMs }) },
    ),

  deleteProjectAgentRule: (projectId: number, targetId: string) =>
    request<void>(`/api/projects/${projectId}/agent-rules/${encodeURIComponent(targetId)}`, {
      method: "DELETE",
    }),

  // Issue: per-project Mullion briefing authored from the UI — a DB row
  // (project-tooling.ts), not a file, so unlike the agent-rules trio above
  // there's no target list and no host-branching to reflect: each field is
  // `null` when the project has no DB-authored content for it yet (the
  // ordinary case), never 404. PR-5 extended the row with `skill`/
  // `reviewerAgent` alongside `briefing` — GET returns all three together.
  getProjectTooling: (projectId: number) =>
    request<{ briefing: string | null; skill: string | null; reviewerAgent: string | null }>(
      `/api/projects/${projectId}/tooling`,
    ),

  writeProjectTooling: (projectId: number, briefing: string) =>
    request<{ briefing: string | null }>(`/api/projects/${projectId}/tooling`, {
      method: "PUT",
      body: JSON.stringify({ briefing }),
    }),

  // Deletes the row entirely — NOT the same as writing an empty string, see
  // deleteProjectBriefing's own doc comment (project-tooling.ts) for why:
  // this restores the project's own committed AGENTS.md/CLAUDE.md region,
  // if any, rather than overriding it with a blank briefing.
  deleteProjectTooling: (projectId: number) =>
    request<void>(`/api/projects/${projectId}/tooling`, { method: "DELETE" }),

  // PR-5 — same posture as the briefing trio above, independent field
  // (deleting the skill leaves briefing/reviewerAgent on the same row
  // untouched — see project-tooling.ts's clearToolingColumn).
  writeProjectSkill: (projectId: number, skill: string) =>
    request<{ skill: string | null }>(`/api/projects/${projectId}/tooling/skill`, {
      method: "PUT",
      body: JSON.stringify({ skill }),
    }),

  deleteProjectSkill: (projectId: number) =>
    request<void>(`/api/projects/${projectId}/tooling/skill`, { method: "DELETE" }),

  writeProjectReviewerAgent: (projectId: number, reviewerAgent: string) =>
    request<{ reviewerAgent: string | null }>(`/api/projects/${projectId}/tooling/reviewer-agent`, {
      method: "PUT",
      body: JSON.stringify({ reviewerAgent }),
    }),

  deleteProjectReviewerAgent: (projectId: number) =>
    request<void>(`/api/projects/${projectId}/tooling/reviewer-agent`, { method: "DELETE" }),

  // PR-6 — scaffolding Mullion's tooling as a committed PR (routes/
  // project-setup.ts). Preview is mandatory before apply: `previewId`
  // round-trips exactly what the backend computed and wrote into its own
  // scratch worktree, so apply can never act on options the user hasn't
  // actually seen the diff for.
  previewProjectSetup: (
    projectId: number,
    options: {
      slug: string;
      includeContributingPointer?: boolean;
      symlinkAgentsSkills?: boolean;
      includeDockConfig?: boolean;
      includeSkillAndReviewer?: boolean;
    },
  ) =>
    request<{
      previewId: string;
      diff: string;
      files: string[];
      hasAgentsOverride: boolean;
      ignoredPaths?: Array<{ path: string; rule: string }>;
    }>(`/api/projects/${projectId}/setup/preview`, {
      method: "POST",
      body: JSON.stringify(options),
    }),

  // The agent-assisted twin of previewProjectSetup (routes/project-setup.ts's
  // /setup/generate): runs a sandboxed, read-only agent turn over the repo
  // (up to ~5 minutes, rate limited to 5 per 10) and feeds what it wrote into
  // the same preview → apply flow, so the caller's diff view and
  // applyProjectSetup are shared. `refresh` is the explicit opt-in to
  // regenerating an already-committed skill/reviewer (otherwise a 409).
  generateProjectSetup: (
    projectId: number,
    options: {
      slug: string;
      includeContributingPointer?: boolean;
      symlinkAgentsSkills?: boolean;
      includeDockConfig?: boolean;
      includeSkillAndReviewer?: boolean;
      refresh?: Array<"skill" | "reviewer">;
      // What the turn does with instruction content already in the repo
      // outside Mullion's regions (absent = "keep").
      existingInstructions?: ExistingInstructionsMode;
    },
  ) =>
    request<{
      previewId: string;
      diff: string;
      files: string[];
      hasAgentsOverride: boolean;
      agent?: string;
      sandboxed: boolean;
      canary?: boolean;
      possiblyGeneric?: boolean;
      missingCitedPaths?: { missing: number; cited: number };
      conflicts?: ScaffoldConflict[];
      droppedConflictLines?: number;
      possiblyLossy?: boolean;
      agentsMdSize?: { before: number; after: number };
    }>(`/api/projects/${projectId}/setup/generate`, {
      method: "POST",
      body: JSON.stringify(options),
    }),

  // Issue #2429 — the BACKGROUND twin of generateProjectSetup: the agent
  // turn runs in the server's own job registry and the panel polls it, so
  // the work survives the panel being closed and the user sees progress
  // instead of a button that says "Generating…" for five minutes.
  //
  // POST /setup/generate/start validates synchronously — a bad slug is a
  // 400 and an already-committed skill/reviewer is a 409, exactly as the
  // synchronous route reports them — and then answers 202 with the job id
  // (the id of the job already running for this project, when there is one).
  startGenerateProjectSetup: (
    projectId: number,
    options: {
      slug: string;
      includeContributingPointer?: boolean;
      symlinkAgentsSkills?: boolean;
      includeDockConfig?: boolean;
      includeSkillAndReviewer?: boolean;
      refresh?: Array<"skill" | "reviewer">;
      existingInstructions?: ExistingInstructionsMode;
    },
  ) =>
    request<{ jobId: string }>(`/api/projects/${projectId}/setup/generate/start`, {
      method: "POST",
      body: JSON.stringify(options),
    }),

  // The job's current state: phase, the agent and mode it runs, when it
  // started, and — once it is done — the preview it produced.
  getGenerateJob: (projectId: number, jobId: string) =>
    request<ScaffoldGenerateJob>(
      `/api/projects/${projectId}/setup/generate/jobs/${encodeURIComponent(jobId)}`,
    ),

  // Stops a running job's agent turn; the server records it as cancelled.
  // 404 when the job is unknown or has already finished.
  cancelGenerateJob: (projectId: number, jobId: string) =>
    request<ScaffoldGenerateJob>(
      `/api/projects/${projectId}/setup/generate/jobs/${encodeURIComponent(jobId)}/cancel`,
      { method: "POST" },
    ),

  // The project's current job, running or finished (undefined/204 when the
  // server holds none) — how a reopened panel picks its work back up.
  getActiveGenerateJob: (projectId: number) =>
    request<ScaffoldGenerateJob | undefined>(`/api/projects/${projectId}/setup/generate/active`),

  // The project's newest live preview, so a page reload can recover a preview
  // the server still holds. undefined (204) when there is none.
  getActiveProjectSetupPreview: (projectId: number) =>
    request<
      | {
          previewId: string;
          diff: string;
          files: string[];
          hasAgentsOverride: boolean;
          slug: string;
          createdAt: number;
          generated?: boolean;
          agent?: string;
          sandboxed?: boolean;
          canary?: boolean;
          possiblyGeneric?: boolean;
          missingCitedPaths?: { missing: number; cited: number };
          instructionsMode?: ExistingInstructionsMode;
          conflicts?: ScaffoldConflict[];
          droppedConflictLines?: number;
          possiblyLossy?: boolean;
          agentsMdSize?: { before: number; after: number };
        }
      | undefined
    >(`/api/projects/${projectId}/setup/preview/active`),

  applyProjectSetup: (projectId: number, previewId: string) =>
    request<{
      ok: boolean;
      mode?: "pull-request" | "local-branch";
      prUrl?: string;
      prNumber?: number;
      branch?: string;
      detail?: string;
    }>(`/api/projects/${projectId}/setup/apply`, {
      method: "POST",
      body: JSON.stringify({ previewId }),
    }),

  listProjectUrls: (projectId: number) => request<ProjectUrl[]>(`/api/projects/${projectId}/urls`),

  listFavoriteUrls: () => request<ProjectUrl[]>("/api/browser-urls/favorites"),

  createProjectUrl: (projectId: number, label: string, url: string, favorite?: boolean) =>
    request<ProjectUrl>(`/api/projects/${projectId}/urls`, {
      method: "POST",
      body: JSON.stringify({ label, url, favorite }),
    }),

  updateProjectUrl: (
    projectId: number,
    urlId: number,
    patch: Partial<Pick<ProjectUrl, "label" | "url" | "favorite">>,
  ) =>
    request<ProjectUrl>(`/api/projects/${projectId}/urls/${urlId}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    }),

  deleteProjectUrl: (projectId: number, urlId: number) =>
    request<void>(`/api/projects/${projectId}/urls/${urlId}`, { method: "DELETE" }),

  reorderProjectUrls: (projectId: number, ids: number[]) =>
    request<void>(`/api/projects/${projectId}/urls/reorder`, {
      method: "PATCH",
      body: JSON.stringify({ ids }),
    }),

  // Issue #1034 — the manual re-check affordance in the project edit
  // modal. The auto-enable sweep (POST /api/projects/:id's create-time
  // call + the reconciler tick) is one-shot per project, gated by
  // `conventionalCommitTitlesResolvedAt`; this forces a fresh probe by
  // passing `ignoreStamp: true` server-side. The new stamp is what the
  // client uses to refetch the project row and surface the result inline.
  recheckReleasePlease: (projectId: number) =>
    request<{ ok: true; conventionalCommitTitlesResolvedAt: string | null }>(
      `/api/projects/${projectId}/release-please/recheck`,
      { method: "POST" },
    ),
};
