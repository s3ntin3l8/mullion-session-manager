import { EXISTING_INSTRUCTIONS_MODES } from "../shared/constants.js";
import { removeCheckoutForced } from "../services/checkout-removal.js";
import type { FastifyInstance, FastifyReply } from "fastify";
import { getProjectById, setProjectScaffoldStamp } from "../services/project-records.js";
import { resolveGitIdentity } from "../services/git-identity.js";
import { existsSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { LOCAL_HOST_ID } from "../services/host-registry.js";
import {
  computeScaffold,
  conventionsUseWtDirectory,
  isValidScaffoldSlug,
  InvalidScaffoldSlugError,
  MissingRegionPlaceholderError,
  scaffoldSkillPath,
  scaffoldReviewerPath,
  hashWorkflowConventionsSection,
  SCAFFOLD_REGION_START,
  SCAFFOLD_REGION_END,
  type ScaffoldOptions,
} from "../services/mullion-scaffold.js";
import { extractMarkedRegion } from "../services/marked-region.js";
import { deriveWorktreePath, type CreateWorktreeResult } from "../services/git-worktree.js";
import { resolveBackend } from "../services/session-backend.js";
import {
  resolveHostBaseRef,
  resolveHostGitStatus,
  resolveHostFileDiff,
  commitHostWipChanges,
  retireHostSetupWorktree,
  resolveRepoRef,
  pushHostBranch,
} from "../services/host-git.js";
import {
  readHostFiles,
  readHostRealPaths,
  writeHostFiles,
  type IgnoredPath,
} from "../services/host-files.js";
import { HostRequestError } from "../services/remote-host-client.js";
import { isOutcomeUnknown, unknownOutcomeText } from "../services/remote-host-errors.js";
import { PathEscapeError, resolveWithin } from "../services/safe-path.js";
import { getToken } from "../services/github-integration.js";
import { createPullRequest, findPullRequestByHead } from "../services/github-write.js";
import { GitHubApiError } from "../services/github.js";
import { getStoredSettings } from "../services/settings.js";
import { resolveWorkflowConventionsText } from "../services/workflow-conventions.js";
import {
  readProjectSkill,
  readProjectReviewerAgent,
  readProjectBriefing,
} from "../services/project-tooling.js";
import {
  buildInvocation,
  generateScaffoldContent,
  UnsupportedGenerationAgentError,
  GenerationWorktreeError,
  GenerationSpawnError,
  GenerationOutputError,
  type GeneratedScaffoldContent,
  type ExistingInstructionsMode,
  type ScaffoldConflict,
} from "../services/scaffold-generate.js";
import {
  isPreviewExpired,
  startGenerateJob,
  getGenerateJob,
  getActiveGenerateJob,
  getInFlightGenerateJob,
  cancelGenerateJob,
  sweepExpiredGenerateJobs,
  deleteGenerateJobByPreviewId,
  holdSetupWorktree,
  releaseSetupWorktree,
  type GenerateJob,
  type GenerateJobOutcome,
  type RunningGenerateJobPhase,
  type AgentsMdSize,
  type ScaffoldGenerateResponse,
} from "../services/scaffold-generate-jobs.js";

// Issue: apply Mullion tooling to other repos, Layer 3 (PR-6) — the
// zero-repo-change delivery mechanisms PR-1 through PR-5 built only ever
// apply automatically; a project that actually wants a committed briefing
// region, skill, and reviewer subagent (shared with the team via git,
// discoverable by codex/agy which have no ephemeral overlay — see the
// plan's per-CLI coverage table) needs those files scaffolded into its own
// repo. This route reuses the Task Master promote path end to end
// (createWorktree -> write -> commit -> push (git-push.ts) ->
// github-write.ts's createPullRequest, with task-promote.ts's
// 422-then-findPullRequestByHead recovery) rather than inventing a second
// "write files to a repo and open a PR" pipeline — github-write.ts has no
// content-write API at all, so local-worktree-then-push is the only route,
// and it happens to be the one that yields a real, reviewable diff for free.
//
// `/setup/preview`, `/setup/apply`, AND `/setup/generate` all work for both
// local AND remote-hosted projects now (issue #895, then #1101) — worktree
// creation/removal/branch-deletion already dispatched per host via
// SessionBackend (session-backend.ts, issue #271/#484); #895 added the
// missing piece host-git.ts's own header used to flag as absent:
// reading/writing arbitrary scaffold file content, diffing a written file,
// and committing it, all on whichever host actually owns the project's
// checkout (host-files.ts's readHostFiles/writeHostFiles, host-git.ts's
// resolveHostFileDiff/commitHostWipChanges).
//
// `/setup/generate` needed a SEPARATE fix on top of #895's (issue #1101):
// unlike preview/apply, it doesn't just read/write file content, it spawns
// a real agent CLI turn (scaffold-generate.ts's generateScaffoldContent).
// That spawn now runs on whichever host actually owns the project's
// checkout too — a new `/internal/run-generation-turn` route
// (routes/internal.ts) runs the SAME sandboxed create-worktree/spawn/
// teardown logic (scaffold-generate.ts's runGenerationTurnInScratchWorktree)
// on the remote agent's own filesystem instead of the primary's.
//
// Preview and apply are split, per the plan's own "pure function, current
// contents in, target contents out" framing: preview creates (or reuses) a
// scratch worktree, writes computeScaffold's output into it, and diffs the
// result against that worktree's own HEAD via git-diff.ts (a fresh
// worktree's checked-out files ARE "current contents", so writing new
// content over them and diffing against HEAD is exactly the diff a human
// would see git-add and commit) — reusing git-diff.ts rather than a
// separate string-vs-string differ this repo doesn't otherwise have.
// Apply's own request carries back the exact previewId that write produced
// so a stale preview (the underlying repo changed between preview and
// apply) can't be blindly re-applied — a template preview is kept 15 minutes, an
// agent-generated one 24 hours (isPreviewExpired).

const SETUP_RATE_LIMIT = { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } };

// Issue #956 — deliberately its OWN, much stricter bucket, not a share of
// SETUP_RATE_LIMIT above. Preview/apply are a cheap, pure-function
// worktree-diff pass; `/setup/generate` spawns a real agent turn (real
// tokens, real time, real spend) — a different cost class entirely, and
// one where 10/min would let a single confused client burn a lot of money
// before anyone notices. `@fastify/rate-limit` scopes a per-route `config.
// rateLimit` override to that route alone by default (verified against
// this route file's own preview/apply, which already run two independent
// 10/min buckets off the exact same SETUP_RATE_LIMIT object with no
// cross-talk), so a distinct config object here is sufficient for a
// genuinely separate bucket — no custom keyGenerator needed. `max: 5` is
// one of the values app.ts's own assertNoRateLimitMaxCollision comment
// already enumerates as a per-route limiter's max elsewhere in this repo
// ("5/10/20/30/60/90/120/1000") — reusing a documented value here
// rather than introducing a new one that comment would need updating for.
// Sharing that number with another route's own limiter is fine regardless
// (that check only compares a per-route max against `RATE_LIMIT_MAX`, the
// global default, never between two different routes' own limiters).
const GENERATE_RATE_LIMIT = { config: { rateLimit: { max: 5, timeWindow: "10 minutes" } } };
// Issue #2429 — polling routes (`generate/jobs/:jobId`, `generate/active`) get
// their own bucket (120/min) because `SETUP_RATE_LIMIT` (10/min) would be
// exceeded by 2-second progress polling.
const GENERATE_POLL_RATE_LIMIT = { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } };

const generateSchema = {
  body: {
    type: "object",
    required: ["slug"],
    additionalProperties: false,
    properties: {
      slug: { type: "string", minLength: 1, maxLength: 64 },
      includeContributingPointer: { type: "boolean" },
      symlinkAgentsSkills: { type: "boolean" },
      includeDockConfig: { type: "boolean" },
      // Issue #2473 — see ScaffoldOptions.includeSkillAndReviewer.
      includeSkillAndReviewer: { type: "boolean" },
      // Issue #1082(c) — diff-aware refresh. Absent/empty means today's
      // conservative default (never overwrite an already-committed file);
      // naming a target here is the caller's explicit opt-in to discarding
      // whatever hand-edits it carries past the original scaffold. Same
      // "explicit opt-in to a destructive-ish action" shape as this repo's
      // own git-branch-delete/git-worktree-remove `force?: boolean` body
      // flags (projects.ts) — a plain, named, defaulted-off field, not a
      // new confirmation protocol invented for this one route.
      refresh: {
        type: "array",
        items: { type: "string", enum: ["skill", "reviewer"] },
        maxItems: 2,
        uniqueItems: true,
      },
      // Issue #2316 — what the generation turn does with instruction content
      // that already exists outside Mullion's own regions. Absent means
      // "keep" (leave it alone), the historical behavior.
      existingInstructions: { type: "string", enum: [...EXISTING_INSTRUCTIONS_MODES] },
    },
  },
};

const previewSchema = {
  body: {
    type: "object",
    required: ["slug"],
    additionalProperties: false,
    properties: {
      slug: { type: "string", minLength: 1, maxLength: 64 },
      // Issue #942 — see ScaffoldOptions.includeContributingPointer's own
      // doc comment (mullion-scaffold.ts).
      includeContributingPointer: { type: "boolean" },
      symlinkAgentsSkills: { type: "boolean" },
      includeDockConfig: { type: "boolean" },
      // Issue #2473 — see ScaffoldOptions.includeSkillAndReviewer.
      includeSkillAndReviewer: { type: "boolean" },
    },
  },
};

const applySchema = {
  body: {
    type: "object",
    required: ["previewId"],
    additionalProperties: false,
    properties: {
      previewId: { type: "string", minLength: 1 },
    },
  },
};

// Issue #895 — PathEscapeError/resolveWithin moved to services/safe-path.ts
// so routes/internal.ts's own /internal/read-files and /internal/write-files
// handlers (the agent-side implementation of a remote host's own local
// read/write) can apply the identical containment guard. Re-exported here
// so test/routes/project-setup.test.ts's existing import path
// (`../../src/routes/project-setup.js`) keeps working unchanged.
export { PathEscapeError };

// Hermes review, PR #1200 round 1 (W1) — mirrors session-lifecycle.ts's
// createSessionRecord resolution exactly (`resolvedInjectWorkflowConventions`/
// `resolvedWorkflowConventionsText`): a project that has explicitly opted out
// of the per-session injection (`injectWorkflowConventions === false` —
// schema.ts's own column comment: "this project's own AGENTS.md is
// authoritative instead") must not have this install's global text committed
// into that same AGENTS.md either, or "committed == injected" — this
// module's whole design premise since issue #1201 — becomes false for
// exactly that project, and the ProjectSetupPanel's own disclosure ("the
// same text already injected into every session on this project") would be
// lying to that project's user. `null`/`true` (the default) still resolves
// the global text, same as the per-session path's own `?? true`. Returns
// `""`, never `undefined`: computeScaffold's own workflowConventionsSection
// already treats an empty string as "fall back to
// SCAFFOLD_DEFAULT_WORKFLOW_ANSWERS," the exact same fallback the opted-out
// project would have gotten before this whole feature existed.
function resolveScaffoldWorkflowConventionsText(
  app: FastifyInstance,
  project: { injectWorkflowConventions: boolean | null },
): string {
  return resolveWorkflowConventionsText(
    project.injectWorkflowConventions,
    getStoredSettings(app.db).sessions.workflowConventionsText,
  );
}

// Every path computeScaffold can ever emit, read up front so preview always
// sees the CURRENT on-disk content (a previous scaffold's own output,
// hand-edited content, or nothing) rather than assuming a fresh repo.
// Includes the `.agents/skills/<slug>` mirror (file or symlink form,
// mode-dependent) and `.crs/dock.json` too — Hermes review, PR #896 round
// 2: computeScaffold now skips regenerating the starter skill/reviewer/
// dock-config once something's already there, so their existence has to
// actually be probed here, not just the region-upsert targets.
function scaffoldableRelPaths(slug: string, options: ScaffoldOptions): string[] {
  const withSkillAndReviewer = options.includeSkillAndReviewer !== false;
  const paths = [
    "AGENTS.md",
    // Issue #942 (this restructure) — CLAUDE.md is unconditional, same
    // reasoning as AGENTS.md above (not opt-in like CONTRIBUTING.md below):
    // without this, readScaffoldableFiles below never sees a real repo's own
    // CLAUDE.md, computeScaffold treats it as absent, and the apply path
    // would silently OVERWRITE a real, possibly 200-line CLAUDE.md with a
    // scaffold-only `@AGENTS.md` import file instead of upserting into it.
    "CLAUDE.md",
    ...(withSkillAndReviewer
      ? [
          path.join(".claude", "skills", slug, "SKILL.md"),
          path.join(".claude", "agents", `${slug}-reviewer.md`),
          options.symlinkAgentsSkills
            ? path.join(".agents", "skills", slug)
            : path.join(".agents", "skills", slug, "SKILL.md"),
          // Issue #943 — the codex reviewer mirror is ALWAYS a plain file, even
          // under symlinkAgentsSkills (unlike the skill mirror above): a symlink
          // needs a same-shape source to point at, and
          // `.claude/agents/<slug>-reviewer.md` (Claude Code subagent
          // frontmatter) isn't the same shape as codex's SKILL.md target, so
          // there's no symlink-mode variant to branch on here.
          path.join(".agents", "skills", `${slug}-reviewer`, "SKILL.md"),
        ]
      : []),
  ];
  if (options.includeDockConfig) paths.push(path.join(".crs", "dock.json"));
  // Read so computeScaffold can offer the missing mirror ignore line when it
  // covers only one of `.claude/` and `.agents/` (a file mirror only).
  if (withSkillAndReviewer && !options.symlinkAgentsSkills) paths.push(".prettierignore");
  // Issue #942 — without this, readScaffoldableFiles below never sees a real
  // repo's CONTRIBUTING.md, computeScaffold treats it as absent, and the
  // apply path would silently OVERWRITE a real Code-of-Conduct/dev-setup
  // file with a pointer-only one instead of upserting into it.
  if (options.includeContributingPointer) paths.push("CONTRIBUTING.md");
  // The worktree convention's `.wt/` ignore: read so an existing .gitignore is
  // upserted into, never overwritten (same reasoning as CONTRIBUTING.md above).
  if (conventionsUseWtDirectory(options.workflowConventionsText)) paths.push(".gitignore");
  // Issue #1201 — read-only. Codex reads AGENTS.override.md INSTEAD OF
  // AGENTS.md when it exists (agent-rules.ts's own precedence table), and
  // computeScaffold deliberately never writes to it (same posture as
  // GEMINI.md's own retired mirror option, #978). Without this, a target
  // repo that has one would have its Workflow Conventions land in
  // AGENTS.md and codex would silently never see them. computeScaffold has
  // no branch keyed on this path at all — it is read purely so the route
  // can surface a warning in the preview response, never to feed a write
  // decision.
  paths.push("AGENTS.override.md");
  return paths;
}

/** A remote agent answering 400 refused the request itself (a path a link
 * leads out of the worktree), so it stays a client error here too. */
function hostRefusalStatus(failure: { reason: string; status?: number }): 400 | 500 {
  return failure.reason === "unreachable" && failure.status === 400 ? 400 : 500;
}

/** Reads `relPaths`' current content off whichever host owns `cwd` —
 * `readHostFiles` (host-files.ts, issue #895) directly for both local AND
 * remote-hosted projects now, replacing this route's own former
 * local-only `readFileSync` loop. `ok: false` here means the HOST itself
 * couldn't be read at all (unreachable, or an old agent build predating
 * #895's `/internal/read-files` route) — a real error the caller must
 * surface, distinct from any individual path being absent (which
 * `readHostFiles`'s own `HostFileMap` already represents as a missing key,
 * per mullion-scaffold.ts's "missing key = doesn't exist yet" convention). */
async function readScaffoldableFiles(
  app: FastifyInstance,
  hostId: string,
  cwd: string,
  relPaths: string[],
): Promise<
  | { ok: true; files: Record<string, string | undefined> }
  | { ok: false; status: 400 | 500; message: string }
> {
  let result;
  try {
    result = await readHostFiles(app, hostId, cwd, relPaths);
  } catch (err) {
    // A link in the repository leads out of the worktree (issue #4420).
    if (err instanceof PathEscapeError) return { ok: false, status: 400, message: err.message };
    throw err;
  }
  if (!result.ok) {
    return {
      ok: false,
      status: hostRefusalStatus(result),
      message:
        result.reason === "unsupported"
          ? "This host's agent build doesn't support reading scaffold files yet — update the agent build (see issue #895)."
          : `Could not read scaffold files from this host: ${result.detail}`,
    };
  }
  return { ok: true, files: result.value };
}

/** Issue #1082(c) — the ONLY mechanism that makes a refresh actually
 * overwrite an already-committed file: computeScaffold's own "create once,
 * never overwrite" rule (mullion-scaffold.ts) keys entirely off whether
 * `existingFiles[path] !== undefined`, so the sole way to make it emit a
 * fresh entry for a path it would otherwise treat as "leave alone" is to
 * make that path look absent to it — without touching computeScaffold's
 * own rule (which every non-refresh caller, preview included, still
 * depends on staying conservative by default). Returns a NEW null-prototype
 * record (same defensive posture as readScaffoldableFiles above, for the same
 * CodeQL js/remote-property-injection reasoning — `refreshedPaths` here are
 * always scaffoldSkillPath/scaffoldReviewerPath's own slug-derived output,
 * but cloning this way costs nothing and keeps the guard uniform) rather
 * than mutating the caller's own `existingFiles`, which
 * generateScaffoldContent's hasSkill/hasReviewer/hasScaffoldRegion
 * parameters must keep reading unmodified (see the route's own comment on
 * why those booleans are computed BEFORE this function ever runs). */
function withoutRefreshedPaths(
  existingFiles: Record<string, string | undefined>,
  refreshedPaths: string[],
): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = Object.create(null);
  for (const key of Object.keys(existingFiles)) {
    if (!refreshedPaths.includes(key)) result[key] = existingFiles[key];
  }
  return result;
}

/** Reuses a previous preview's own scratch worktree ONLY when `liveSlugPreview`
 * (an unexpired preview record for this exact project+slug, from the
 * `previews` map) confirms it's still the CURRENT preview-before-apply
 * window — e.g. the user tweaked an option and clicked Preview again.
 * Otherwise, a worktree already sitting at the predicted path is stale
 * (either already applied — its HEAD now holds the scaffold commit itself,
 * so diffing against that HEAD would show "no changes" even though the
 * project's real base branch has since moved on — or an abandoned/expired
 * preview) and is removed via git-worktree.ts's own removeWorktree (proper
 * `git worktree remove` + prune, not a bare `rmSync` that would leave
 * dangling `.git/worktrees/` metadata behind) before a fresh one is
 * created — and, since removing the worktree does NOT also delete the
 * branch it had checked out, the stale `mullion/<seed>` branch is deleted
 * too: createWorktree always creates a FRESH branch of that exact name
 * (`git worktree add -b <branch> ...`, never reusing an existing one), so
 * leaving the old branch behind would make that call fail with "a branch
 * named ... already exists" the very next time this runs. Hermes review,
 * PR #896, round 1.
 *
 * Issue #4422 — before anything is written over or removed, the owning host
 * checks the worktree (retireSetupWorktree): hand edits, or a check that
 * cannot be made, refuse the request, and a branch with unpushed commits is
 * renamed out of the way first (`keptBranch`).
 *
 * Issue #895 — worktree create/remove/branch-delete now go through
 * `resolveBackend(app, hostId)` (session-backend.ts) instead of calling
 * git-worktree.ts's local-only functions directly, so this works for a
 * remote-hosted project's own filesystem the same way it always has for
 * local ones (SessionBackend already dispatched these three per host,
 * issue #271/#484 — #895 is what makes the REST of this route's own
 * read/write/diff/commit steps catch up to that).
 *
 * Unlike host-git.ts's dispatchers, SessionBackend's remote methods don't
 * wrap a network/protocol failure into a result value — they let
 * HostUnreachableError/HostRequestError propagate (session-lifecycle.ts's
 * resolveWorktreeCwd has the identical gap and the identical fix; mirrored
 * here rather than imported since that function's own `WorktreeIntent`
 * shape and "baseRef already known present" precondition don't fit this
 * call site's reuse-or-create flow). Without this try/catch, an unreachable
 * remote host during `createWorktree` would throw all the way out of this
 * route as a bare 500 instead of the same `{created:false, reason, detail}`
 * shape every OTHER creation failure here already produces. */
async function reuseOrCreateWorktree(
  app: FastifyInstance,
  projectId: number,
  hostId: string,
  cwd: string,
  seed: string,
  liveSlugPreview: PreviewRecord | null,
): Promise<
  | (CreateWorktreeResult & { keptBranch?: string; refused?: never })
  | { refused: { status: 400 | 500; message: string } }
> {
  const predictedPath = deriveWorktreePath(cwd, seed);
  const backend = resolveBackend(app, hostId);
  // Outside the try: a failure after the rename must still report it.
  let keptBranch: string | undefined;
  try {
    const pathExists = await pathExistsOnHost(app, hostId, predictedPath);
    const reuse = liveSlugPreview?.worktreePath === predictedPath && pathExists;
    if (pathExists) {
      const checked = await retireHostSetupWorktree(
        app,
        hostId,
        cwd,
        predictedPath,
        `mullion/${seed}`,
        !reuse,
      );
      const refused = setupWorktreeRefusal(checked, predictedPath);
      if (refused) return { refused };
      if (checked.ok && checked.value.outcome === "replaceable") {
        keptBranch = checked.value.keptBranch;
      }
    }
    if (reuse) return { created: true, path: predictedPath, branch: `mullion/${seed}` };
    if (pathExists) {
      await removeCheckoutForced(app, {
        projectId,
        hostId,
        worktreePath: predictedPath,
        parentCwd: cwd,
      });
      await backend.deleteBranch(cwd, `mullion/${seed}`, { force: true });
    }
    const baseRefResult = await resolveHostBaseRef(app, hostId, cwd);
    const baseRef =
      baseRefResult.ok && baseRefResult.value.baseRef ? baseRefResult.value.baseRef : "HEAD";
    const created = await backend.createWorktree(cwd, baseRef, seed);
    return { ...created, keptBranch };
  } catch (err) {
    // Same HostRequestError/other-throw split as resolveWorktreeCwd's own
    // doc comment: a rejection (the agent is up and refused the request)
    // is a persistent condition, not a transient network blip.
    if (err instanceof HostRequestError) {
      app.log.warn({ hostId, err }, "reuseOrCreateWorktree: host rejected the request");
      return { created: false, reason: "host-rejected", detail: err.message, keptBranch };
    }
    app.log.warn({ hostId, err }, "reuseOrCreateWorktree: host unreachable");
    return {
      created: false,
      // #2621 — a create that may have landed is not "unreachable": say so.
      reason: isOutcomeUnknown(err) ? "host-outcome-unknown" : "host-unreachable",
      detail: err instanceof Error ? err.message : String(err),
      keptBranch,
    };
  }
}

/** Why the setup worktree at `worktreePath` must be left as it is, if it must. */
function setupWorktreeRefusal(
  checked: Awaited<ReturnType<typeof retireHostSetupWorktree>>,
  worktreePath: string,
): { status: 400 | 500; message: string } | null {
  const unchecked = `The existing setup worktree at ${worktreePath} was left as it is, because it could not be checked`;
  if (!checked.ok) {
    const status = checked.reason === "unsupported" ? 400 : 500;
    return { status, message: `${unchecked}: ${checked.detail}` };
  }
  if (checked.value.outcome === "check-failed") {
    return { status: 500, message: `${unchecked}: ${checked.value.detail}` };
  }
  if (checked.value.outcome === "hand-edits") {
    return {
      status: 400,
      message: `The setup worktree at ${worktreePath} holds changes made by hand (uncommitted, or commits on a detached HEAD), so it was left as it is. Commit them to a branch or remove them, then preview again.`,
    };
  }
  return null;
}

/** Whether `p` already exists on whichever host owns it — `existsSync`
 * directly for `LOCAL_HOST_ID` (byte-identical to this route's own
 * pre-#895 behavior), or, for a remote host, whether `resolveHostGitStatus`
 * reports it as a git repo. The two aren't perfectly equivalent (a stray
 * non-repo directory at `p` reads `true` locally but `false` remotely — see
 * this function's own review note) but `p` here is always a predicted
 * `setup-<slug>` scratch-worktree path this route itself creates via
 * `git worktree add`, never an arbitrary caller-supplied path — the only
 * thing that can ever legitimately exist there is a worktree (hence a git
 * repo, `isGitRepo`'s own `.git` check succeeds for a worktree's `.git`
 * FILE just as it does for a real checkout's `.git` directory), so this
 * divergence is not expected to matter in practice. There's no cheap,
 * already-dispatched "does this path exist" primitive to use instead — this
 * reuses resolveHostGitStatus rather than adding a new host-git.ts
 * primitive just for an existence check. */
async function pathExistsOnHost(app: FastifyInstance, hostId: string, p: string): Promise<boolean> {
  if (hostId === LOCAL_HOST_ID) return existsSync(p);
  const result = await resolveHostGitStatus(app, hostId, p);
  return result.ok && result.value.isRepo;
}

interface PreviewRecord {
  projectId: number;
  worktreePath: string;
  branch: string;
  slug: string;
  createdAt: number;
  // Phase 3 (drift detection) — the resolved
  // ScaffoldOptions.workflowConventionsText this preview/generate call
  // actually used (resolveScaffoldWorkflowConventionsText's own return
  // value, empty string when opted out or unconfigured — see that
  // function's own doc comment). Read back unchanged at apply time to
  // stamp projects.conventionsHash, rather than re-resolving settings
  // there: settings can change inside this record's own TTL window, and
  // stamping a hash for text that was never actually the text committed
  // would make the drift badge wrong from the moment it ships. Same
  // "resolved once, read back unchanged" posture as `slug` itself.
  workflowConventionsText: string;
  // Issue #2316 — true when this preview came from /setup/generate in a mode
  // that rewrites instruction files (report/restructure). Its worktree then
  // holds content (a rewritten AGENTS.md, moved CONTRIBUTING.md text) that a
  // later request with different options must NOT read back as "the repo's
  // current files" — see ensureSetupWorktree's `fresh`.
  rewroteInstructions?: boolean;
  // Issue #2473 — whether this preview's scaffold included the skill and
  // reviewer. A reused worktree still holds (and has staged) the files of the
  // other setting, so a request that flips it starts from a clean checkout.
  includeSkillAndReviewer: boolean;
  // What /setup/preview or /setup/generate answered with, kept so
  // GET /setup/preview/active can hand the same payload back to a client that
  // lost it (page reload). Issue #2478.
  snapshot: PreviewSnapshot;
}

/** The preview payload a client renders — the shared shape of the
 * preview/generate responses (minus the generate-only fields on a template
 * preview), plus what the panel needs to label it. */
interface PreviewSnapshot {
  previewId: string;
  diff: string;
  files: string[];
  hasAgentsOverride: boolean;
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
  agentsMdSize?: AgentsMdSize;
  keptBranch?: string;
  /** Issue #2473 — scaffold targets the project's `.gitignore` matches, which
   * were force-added anyway. Absent when nothing is ignored. */
  ignoredPaths?: IgnoredPath[];
}

// The unpushed setup branch last renamed out of the way, per project and slug
// (#4422). Named in every preview until one is applied, so a request that fails
// after the rename does not lose the news.
const keptBranches = new Map<string, string>();

// In-memory only, primary-only, short-lived — a preview is a "here's what
// would happen" artifact for one interactive UI session, not durable state
// (same posture as hooks.ts's pending-gate map or pty-manager's stashSeed:
// ephemeral server-side state a restart is fine to drop). Evicted lazily on
// access rather than a timer. The leftover worktree list asks which worktrees
// they use through holdSetupWorktree (scaffold-generate-jobs.ts).
const previews = new Map<string, PreviewRecord>();

function deletePreview(previewId: string): void {
  const record = previews.get(previewId);
  if (record) releaseSetupWorktree(record.worktreePath);
  previews.delete(previewId);
  deleteGenerateJobByPreviewId(previewId);
}

function sweepExpiredPreviews(now = Date.now()): void {
  sweepExpiredGenerateJobs(now);
  for (const [previewId, record] of previews) {
    if (
      isPreviewExpired(
        { createdAt: record.createdAt, generated: Boolean(record.snapshot.generated) },
        now,
      )
    ) {
      deletePreview(previewId);
    }
  }
}

function getLivePreview(previewId: string): PreviewRecord | null {
  sweepExpiredPreviews();
  return previews.get(previewId) ?? null;
}

/** Finds an unexpired preview already covering this exact project+slug —
 * reuseOrCreateWorktree's own signal for "still the same preview-before-
 * apply window" vs. "stale, remove and start fresh" (see that function's
 * own doc comment). A linear scan over `previews`, not a secondary index:
 * this map is small (one entry per in-flight interactive preview) and
 * short-lived, so the O(n) cost here is never worth a second data
 * structure to keep in sync. */
function findNewestLivePreview(projectId: number): PreviewRecord | null {
  sweepExpiredPreviews();
  let newest: PreviewRecord | null = null;
  for (const record of previews.values()) {
    if (record.projectId !== projectId) continue;
    if (!newest || record.createdAt >= newest.createdAt) newest = record;
  }
  return newest;
}

function findLiveSlugPreview(projectId: number, slug: string): PreviewRecord | null {
  sweepExpiredPreviews();
  for (const record of previews.values()) {
    if (record.projectId !== projectId || record.slug !== slug) continue;
    return record;
  }
  return null;
}

// Issue #956 — `/setup/preview` and the new `/setup/generate` (which is,
// per the issue's own framing, "extending the apply step's existing
// worktree/diff/PR machinery, not replacing it") share the exact same
// tail: stand up (or reuse) the `setup-<slug>` scratch worktree, run
// computeScaffold against its current contents, write the resulting
// entries, diff them, and stash a PreviewRecord so the existing `/setup/
// apply` route can commit/push/PR it completely unchanged. The only thing
// `/setup/generate` does differently is pass a non-empty `options.generated`
// through — computeScaffold and everything below it neither knows nor
// cares where that content came from (see mullion-scaffold.ts's own doc
// comment on why that has to stay true). Split into `ensureSetupWorktree`
// + `finishPreview` (rather than one function) so `/setup/generate` can
// read `existingFiles` — hence hasSkill/hasReviewer/hasScaffoldRegion —
// from the SAME worktree instance that goes on to decide computeScaffold's
// entries, instead of a second, independent read against `project.cwd`
// that could answer a different question (a feature branch checked out,
// an uncommitted local edit, ...) than the one the scratch worktree's own
// resolved base ref actually reflects.
type PreviewComputation =
  | {
      ok: true;
      previewId: string;
      diff: string;
      files: string[];
      // Issue #1201 — true when the target repo already has its own
      // AGENTS.override.md. computeScaffold never writes to that path
      // (codex reads it INSTEAD OF AGENTS.md), so this is purely
      // informational — the caller surfaces it as a warning, the preview
      // diff itself is unaffected.
      hasAgentsOverride: boolean;
      ignoredPaths?: IgnoredPath[];
      keptBranch?: string;
      /** The AGENTS.md this preview writes, in bytes (restructure only). */
      agentsMdAfterBytes?: number;
    }
  | { ok: false; status: 400 | 500; message: string };

interface ReadyWorktree {
  path: string;
  branch: string;
  keptBranch?: string;
}

// Also avoids standing up two worktrees for one `/setup/generate` call:
// `reuseOrCreateWorktree` would otherwise see a path that exists but isn't
// a KNOWN live preview (no PreviewRecord registered yet on a first call)
// and remove+recreate it.
// A record's worktree is reused only while it is this fresh, even for a
// generated record that is kept longer: its base ref ages with it. Its own
// literal, deliberately NOT derived from PREVIEW_TTL_MS, so raising a TTL never
// widens how old a reused worktree can be.
const RECENT_WORKTREE_REUSE_MS = 15 * 60 * 1000;

async function ensureSetupWorktree(
  app: FastifyInstance,
  project: { cwd: string; hostId: string },
  projectId: number,
  slug: string,
  opts: { fresh?: boolean; includeSkillAndReviewer?: boolean } = {},
): Promise<
  { ok: true; worktree: ReadyWorktree } | { ok: false; status: 400 | 500; message: string }
> {
  const seed = `setup-${slug}`;
  const liveSlugPreview = findLiveSlugPreview(projectId, slug);
  // Issue #2316 — a reused worktree carries the previous request's uncommitted
  // writes, and existingFiles is read from it. That is deliberate for a plain
  // re-preview (toggling a checkbox keeps the window), but a generate turn
  // that rewrote instruction files would leak into the next request: switch
  // the radio from "Restructure" back to "Leave it" and the restructured
  // AGENTS.md would still be committed, and assessRewrite would compare
  // against the previous rewrite instead of the real original. So a generate
  // always starts from a clean checkout of the base ref, and so does any
  // request that follows a generate which rewrote instructions. Older preview
  // records for the slug are dropped with the worktree they pointed at, so an
  // old previewId can never apply content it was not computed for.
  const replace =
    opts.fresh ||
    liveSlugPreview?.rewroteInstructions ||
    // A day-old generated record still points at its worktree, but that
    // worktree's base ref is old: only a recent one is worth reusing.
    (liveSlugPreview != null &&
      Date.now() - liveSlugPreview.createdAt > RECENT_WORKTREE_REUSE_MS) ||
    (liveSlugPreview !== null &&
      liveSlugPreview.includeSkillAndReviewer !== (opts.includeSkillAndReviewer !== false));
  const worktreeResult = await reuseOrCreateWorktree(
    app,
    projectId,
    project.hostId,
    project.cwd,
    seed,
    replace ? null : liveSlugPreview,
  );
  // A refusal keeps the records, so the live preview can still be applied.
  if (worktreeResult.refused) return { ok: false, ...worktreeResult.refused };
  if (replace) {
    for (const [id, record] of previews) {
      if (record.projectId === projectId && record.slug === slug) deletePreview(id);
    }
  }
  const keptKey = `${projectId}:${slug}`;
  if (worktreeResult.keptBranch) keptBranches.set(keptKey, worktreeResult.keptBranch);
  if (!worktreeResult.created || !worktreeResult.path || !worktreeResult.branch) {
    return {
      ok: false,
      status: 500,
      message:
        worktreeResult.detail ?? `Could not create a scratch worktree (${worktreeResult.reason})`,
    };
  }
  const { path: worktreePath, branch } = worktreeResult;
  // Held for the longer lifetime: a generation may run before there is a record.
  holdSetupWorktree(worktreePath, true);
  return {
    ok: true,
    worktree: { path: worktreePath, branch, keptBranch: keptBranches.get(keptKey) },
  };
}

// Issue #956 — the shared tail of both `/setup/preview` and `/setup/
// generate`: given an already-standing `setup-<slug>` worktree and the
// `existingFiles` read from it, run computeScaffold, write the resulting
// entries, diff them, and stash a PreviewRecord so `/setup/apply` can
// commit/push/PR it completely unchanged. Issue #895 — write and diff now
// go through host-files.ts/host-git.ts's dispatchers instead of this
// route's own local-only fs/git calls, so this works for a remote-hosted
// `worktree.path` (an agent's own filesystem) the same way it always has
// for a local one.
async function finishPreview(
  app: FastifyInstance,
  hostId: string,
  projectId: number,
  options: ScaffoldOptions,
  worktree: ReadyWorktree,
  existingFiles: Record<string, string | undefined>,
  rewroteInstructions = false,
): Promise<PreviewComputation> {
  // The paths a committed link could join into one (mullion-scaffold.ts). A
  // link out of the worktree was already refused by the read of existingFiles.
  const realPaths = await readHostRealPaths(app, hostId, worktree.path, [
    "AGENTS.md",
    "CLAUDE.md",
    ...(options.includeSkillAndReviewer !== false
      ? [path.join(".claude", "skills", options.slug), path.join(".agents", "skills", options.slug)]
      : []),
  ]);
  if (!realPaths.ok) {
    return {
      ok: false,
      status: hostRefusalStatus(realPaths),
      message: `Could not read scaffold files from this host: ${
        realPaths.reason === "unsupported" ? "unsupported" : realPaths.detail
      }`,
    };
  }
  let entries;
  try {
    entries = computeScaffold(existingFiles, options, realPaths.value);
  } catch (err) {
    if (err instanceof InvalidScaffoldSlugError)
      return { ok: false, status: 400, message: err.message };
    // An agent body that slipped past the parser without a placeholder: the
    // turn's output can't be used, which is a server-side failure, not a bad
    // request.
    if (err instanceof MissingRegionPlaceholderError)
      return { ok: false, status: 500, message: err.message };
    throw err;
  }
  // `stage: true` — `git diff HEAD` never shows an untracked file, staged
  // or not — every entry here is brand new (or a mirror the target repo
  // never had before), so without staging them first the diff below would
  // silently return null for every single one and the preview would show
  // an empty diff. commitWipChanges (apply) does its own equivalent
  // staging pass regardless of what's already staged.
  let writeResult;
  try {
    writeResult = await writeHostFiles(app, hostId, worktree.path, entries, { stage: true });
  } catch (err) {
    if (err instanceof PathEscapeError) return { ok: false, status: 400, message: err.message };
    throw err;
  }
  if (!writeResult.ok) {
    return {
      ok: false,
      status: hostRefusalStatus(writeResult),
      message:
        writeResult.reason === "unsupported"
          ? "This host's agent build doesn't support writing scaffold files yet — update the agent build (see issue #895)."
          : `Could not write scaffold files to this host: ${writeResult.detail}`,
    };
  }

  const ignoredPaths = writeResult.value?.ignored ?? [];

  const diffs = await Promise.all(
    entries.map(async (entry) => {
      if (entry.kind === "symlink") return null;
      const diffResult = await resolveHostFileDiff(app, hostId, worktree.path, entry.path);
      // Best-effort, same as getFileDiff's own never-throws contract — a
      // diff that couldn't be fetched (host went unreachable between the
      // write above and this read) degrades to "no diff shown for this
      // file" rather than failing the whole preview; the write itself
      // already succeeded and is what apply will actually commit.
      return diffResult.ok ? diffResult.value : null;
    }),
  );
  const diff = diffs.filter((d): d is string => Boolean(d)).join("\n");

  const previewId = randomUUID();
  // Every record for a slug shares its one scratch worktree, which now holds
  // THIS preview's content: an earlier previewId must not apply it (it used to
  // expire within minutes; a generated one is kept for a day).
  for (const [id, record] of previews) {
    if (record.projectId === projectId && record.slug === options.slug) deletePreview(id);
  }
  holdSetupWorktree(worktree.path, options.generated !== undefined);
  previews.set(previewId, {
    projectId,
    worktreePath: worktree.path,
    branch: worktree.branch,
    slug: options.slug,
    createdAt: Date.now(),
    // Both call sites (`/setup/preview`, `/setup/generate`) always resolve
    // this via resolveScaffoldWorkflowConventionsText before reaching here
    // — the `?? ""` only guards ScaffoldOptions's own optional typing, it's
    // never actually reached with undefined in practice.
    workflowConventionsText: options.workflowConventionsText ?? "",
    ...(rewroteInstructions ? { rewroteInstructions: true } : {}),
    includeSkillAndReviewer: options.includeSkillAndReviewer !== false,
    snapshot: {
      previewId,
      diff,
      files: entries.map((entry) => entry.path),
      hasAgentsOverride: existingFiles["AGENTS.override.md"] !== undefined,
      ...(ignoredPaths.length > 0 ? { ignoredPaths } : {}),
      ...(worktree.keptBranch ? { keptBranch: worktree.keptBranch } : {}),
    },
  });

  // Always first; under its real path when a link joins it with CLAUDE.md.
  const agentsMdEntry = entries[0];
  return {
    ok: true,
    previewId,
    diff,
    files: entries.map((entry) => entry.path),
    hasAgentsOverride: existingFiles["AGENTS.override.md"] !== undefined,
    ...(ignoredPaths.length > 0 ? { ignoredPaths } : {}),
    ...(worktree.keptBranch ? { keptBranch: worktree.keptBranch } : {}),
    ...(rewroteInstructions && agentsMdEntry.kind === "file"
      ? { agentsMdAfterBytes: Buffer.byteLength(agentsMdEntry.contents) }
      : {}),
  };
}

async function computeAndStorePreview(
  app: FastifyInstance,
  project: { cwd: string; hostId: string },
  projectId: number,
  options: ScaffoldOptions,
): Promise<PreviewComputation> {
  const ensured = await ensureSetupWorktree(app, project, projectId, options.slug, {
    includeSkillAndReviewer: options.includeSkillAndReviewer,
  });
  if (!ensured.ok) return ensured;
  const relPaths = scaffoldableRelPaths(options.slug, options);
  const read = await readScaffoldableFiles(app, project.hostId, ensured.worktree.path, relPaths);
  if (!read.ok) return { ok: false, status: read.status, message: read.message };
  return finishPreview(app, project.hostId, projectId, options, ensured.worktree, read.files);
}

type GenerateRequestBody = {
  slug: string;
  refresh?: Array<"skill" | "reviewer">;
  existingInstructions?: ExistingInstructionsMode;
} & Omit<ScaffoldOptions, "slug">;

interface PreparedScaffoldGeneration {
  options: ScaffoldOptions;
  existingInstructions: ExistingInstructionsMode;
  worktree: ReadyWorktree;
  existingFiles: Record<string, string | undefined>;
  hasSkill: boolean;
  hasReviewer: boolean;
  hasScaffoldRegion: boolean;
  refreshSkill: boolean;
  refreshReviewer: boolean;
  nothingToRegenerate: boolean;
  agentCommand: string;
}

type PrepareScaffoldGenerationResult =
  | { ok: true; prepared: PreparedScaffoldGeneration }
  | { ok: false; status: 400 | 409 | 500; message: string };

/** Synchronous preparation shared by `/setup/generate` and `/setup/generate/start`:
 * stands up (or reuses) the scratch worktree, reads current scaffoldable files,
 * checks the 409 "skill and reviewer already exist" conflict, and resolves and
 * validates the generating agent command. */
async function prepareScaffoldGeneration(
  app: FastifyInstance,
  project: { id: number; cwd: string; hostId: string; defaultAgent: string | null },
  projectId: number,
  options: ScaffoldOptions,
  body: GenerateRequestBody,
): Promise<PrepareScaffoldGenerationResult> {
  // Stood up (or reused) FIRST, and its own `existingFiles` read used
  // for both the hasSkill/hasReviewer/hasScaffoldRegion decision below
  // AND, later, computeScaffold's own entries — one worktree, one
  // read, one consistent answer to "does a committed file already
  // exist" (see ensureSetupWorktree's own doc comment: a second,
  // independent read against `project.cwd` could answer a DIFFERENT
  // question if the live checkout and the scratch worktree's resolved
  // base ref ever disagree).
  const existingInstructions = body.existingInstructions ?? "keep";
  const ensured = await ensureSetupWorktree(app, project, projectId, options.slug, {
    fresh: existingInstructions !== "keep",
    includeSkillAndReviewer: options.includeSkillAndReviewer,
  });
  if (!ensured.ok) return ensured;
  const relPaths = scaffoldableRelPaths(options.slug, options);
  // Issue #2316 — a restructure may append moved text to CONTRIBUTING.md,
  // which must be read so the append is an upsert into the real file and
  // never an overwrite of it (same reasoning as scaffoldableRelPaths').
  if (existingInstructions === "restructure" && !relPaths.includes("CONTRIBUTING.md")) {
    relPaths.push("CONTRIBUTING.md");
  }
  const read = await readScaffoldableFiles(app, project.hostId, ensured.worktree.path, relPaths);
  if (!read.ok) return { ok: false, status: read.status, message: read.message };
  const existingFiles = read.files;
  const hasSkill = existingFiles[scaffoldSkillPath(options.slug)] !== undefined;
  const hasReviewer = existingFiles[scaffoldReviewerPath(options.slug)] !== undefined;
  const hasScaffoldRegion =
    extractMarkedRegion(
      existingFiles["AGENTS.md"] ?? "",
      SCAFFOLD_REGION_START,
      SCAFFOLD_REGION_END,
    ) !== null;

  // Issue #1082(c) — `refresh` is the caller's explicit, per-target
  // opt-in to regenerating an already-committed file (see the schema's
  // own doc comment above). Computed from the RAW request body, not
  // re-derived from hasSkill/hasReviewer, so naming a target that
  // doesn't exist yet is simply a no-op (computeScaffold already
  // creates a missing file unconditionally — nothing left to "refresh"
  // there).
  const refreshTargets = new Set(body.refresh ?? []);
  const refreshSkill = refreshTargets.has("skill");
  const refreshReviewer = refreshTargets.has("reviewer");

  // Issue #956 review follow-up, narrowed by issue #1082(c) — this used
  // to be an unconditional 409 whenever both files already existed,
  // since computeScaffold's own "create once, never overwrite" rule
  // (mullion-scaffold.ts) would silently throw away generation's entire
  // output for them, wasting a real agent turn (real tokens, real time,
  // real spend) for nothing but the AGENTS.md region. Naming either
  // target in `refresh` is the caller's explicit signal that THIS turn
  // is worth spending on — the short-circuit below now only fires when
  // nothing was asked to change, which is the one case a real refresh
  // path doesn't need to touch at all.
  // Issue #2316 — an instructions-only pass (report/restructure) is worth
  // the turn even when nothing else would be regenerated.
  const excludeSkillAndReviewer = options.includeSkillAndReviewer === false;
  if (excludeSkillAndReviewer && existingInstructions === "keep") {
    // Issue #2473 — with no skill, reviewer or pointer paragraph there is
    // nothing for an agent to write; Preview already gives the full result.
    return {
      ok: false,
      status: 409,
      message:
        "Nothing to generate: the skill and reviewer are excluded, so the scaffold has no " +
        "agent-written content. Use Preview, or choose how to handle existing instructions.",
    };
  }
  const nothingToRegenerate =
    excludeSkillAndReviewer || (hasSkill && hasReviewer && !refreshSkill && !refreshReviewer);
  if (nothingToRegenerate && existingInstructions === "keep") {
    return {
      ok: false,
      status: 409,
      message:
        `.claude/skills/${options.slug}/SKILL.md and .claude/agents/${options.slug}-reviewer.md ` +
        // "already exist" — NOT "are already committed": `hasSkill`/
        // `hasReviewer` come from the scratch worktree's OWN working
        // tree (readScaffoldableFiles), which a reused, still-uncommitted
        // preview window (reuseOrCreateWorktree's own doc comment) can
        // already show as present even before `/setup/apply` ever
        // commits anything — mullion-reviewer review, issue #1082(c).
        "already exist — generation only replaces placeholder content, it never " +
        'overwrites an existing file by default. Pass refresh: ["skill"] and/or ' +
        '["reviewer"] in the request body to explicitly regenerate one or both.',
    };
  }

  // Issue #956 — "resolve via the existing chain, project.defaultAgent
  // ?? settings.launchers.defaultAgent". Deliberately NOT
  // task-agent-resolve.ts's resolveAgentCommand: that helper also
  // parses an issue body's `Agent:` directive (meaningless here, there
  // is no issue) and falls back to `settings.taskMaster.defaultAgent`
  // — a DIFFERENT install-wide tier (settings.ts) than the one this
  // issue explicitly names.
  const agentCommand = project.defaultAgent ?? getStoredSettings(app.db).launchers.defaultAgent;
  try {
    buildInvocation(agentCommand, "");
  } catch (err) {
    if (err instanceof UnsupportedGenerationAgentError) {
      return { ok: false, status: 400, message: err.message };
    }
    throw err;
  }

  return {
    ok: true,
    prepared: {
      options,
      existingInstructions,
      worktree: ensured.worktree,
      existingFiles,
      hasSkill,
      hasReviewer,
      hasScaffoldRegion,
      refreshSkill,
      refreshReviewer,
      nothingToRegenerate,
      agentCommand,
    },
  };
}

/** Runs the agent turn and composes the resulting preview from a prepared
 * generation context. Used by both `runScaffoldGeneration` (synchronous route)
 * and `POST /setup/generate/start` (background job runner). */
async function executeScaffoldGeneration(
  app: FastifyInstance,
  project: { id: number; cwd: string; hostId: string },
  projectId: number,
  prepared: PreparedScaffoldGeneration,
  onPhase?: (phase: RunningGenerateJobPhase) => void,
  signal?: AbortSignal,
): Promise<GenerateJobOutcome> {
  const {
    options,
    existingInstructions,
    worktree,
    existingFiles,
    hasSkill,
    hasReviewer,
    hasScaffoldRegion,
    refreshSkill,
    refreshReviewer,
    nothingToRegenerate,
    agentCommand,
  } = prepared;

  onPhase?.("agent");
  let generated: GeneratedScaffoldContent;
  try {
    generated = await generateScaffoldContent({
      app,
      hostId: project.hostId,
      cwd: project.cwd,
      slug: options.slug,
      agentCommand,
      signal,
      seed: {
        skill: readProjectSkill(app.db, project.id),
        reviewerAgent: readProjectReviewerAgent(app.db, project.id),
        briefing: readProjectBriefing(app.db, project.id),
      },
      hasSkill,
      hasReviewer,
      hasScaffoldRegion,
      existingInstructions,
      conventionsText: options.workflowConventionsText,
      originalAgentsMd: existingFiles["AGENTS.md"],
      originalClaudeMd: existingFiles["CLAUDE.md"],
      // Issue #2320 — nothing of the skill or reviewer would be written,
      // so the turn is not asked for them.
      instructionsOnly: nothingToRegenerate && existingInstructions !== "keep",
      // Issue #2473 — also no pointer paragraph to write.
      excludeSkillAndReviewer: options.includeSkillAndReviewer === false,
      // Issue #1133 — this primary's own opt-out; only takes effect for
      // a LOCAL_HOST_ID project (generateScaffoldContent's own doc
      // comment). A remote-hosted project's own
      // /internal/run-generation-turn handler reads the REMOTE agent's
      // config for this instead, independently.
      sandbox: app.config.MULLION_SCAFFOLD_GENERATE_SANDBOX_ENABLED,
    });
  } catch (err) {
    if (err instanceof UnsupportedGenerationAgentError) {
      return { ok: false, status: 400, message: err.message };
    }
    if (err instanceof GenerationWorktreeError) {
      return { ok: false, status: 500, message: err.message };
    }
    if (err instanceof GenerationSpawnError || err instanceof GenerationOutputError) {
      return { ok: false, status: 502, message: err.message };
    }
    throw err;
  }

  // A cancel that landed as the turn finished: composing is not
  // interruptible, so bail before `finishPreview` registers a preview for a
  // job the user already cancelled. The job registry ignores this outcome.
  if (signal?.aborted) {
    return { ok: false, status: 499, message: "Generation was cancelled" };
  }

  onPhase?.("composing");
  // Issue #1082(c) — the refreshed target(s), and ONLY those, are
  // stripped from the view computeScaffold's write pass sees; every
  // other path (including a non-refreshed skill/reviewer that already
  // exists) is left exactly as `existingFiles` reported it, so
  // computeScaffold's own "create once, never overwrite" rule leaves it
  // untouched. `hasSkill`/`hasReviewer` above were already computed off
  // the UNMODIFIED `existingFiles` — generateScaffoldContent's seed
  // logic (does a DB draft still apply?) must reflect what's actually
  // PRESENT right now (committed, or just an uncommitted write from a
  // reused preview window — see the 409 message's own comment above),
  // not what this request is about to overwrite.
  const refreshedPaths: string[] = [];
  if (refreshSkill) refreshedPaths.push(scaffoldSkillPath(options.slug));
  if (refreshReviewer) refreshedPaths.push(scaffoldReviewerPath(options.slug));
  const writeExistingFiles = withoutRefreshedPaths(existingFiles, refreshedPaths);

  const result = await finishPreview(
    app,
    project.hostId,
    projectId,
    { ...options, generated },
    worktree,
    writeExistingFiles,
    existingInstructions !== "keep",
  );
  if (!result.ok) {
    return { ok: false, status: result.status, message: result.message };
  }
  // Hermes review, PR #1200 round 1 (suggestion) — `hasAgentsOverride`
  // is computed and returned here, same as `possiblyGeneric` below, so
  // /setup/generate's response has the identical shape to /setup/preview's
  // plus the generation-only fields. ProjectSetupPanel's "Generate with
  // agent" button reads all of them.
  const response: ScaffoldGenerateResponse = {
    previewId: result.previewId,
    diff: result.diff,
    files: result.files,
    agent: agentCommand,
    sandboxed: generated.sandboxed,
    canary: generated.canary,
    hasAgentsOverride: result.hasAgentsOverride,
    ...(result.ignoredPaths ? { ignoredPaths: result.ignoredPaths } : {}),
    ...(result.keptBranch ? { keptBranch: result.keptBranch } : {}),
  };
  if (generated.possiblyGeneric) {
    response.possiblyGeneric = true;
    if (generated.missingCitedPaths) response.missingCitedPaths = generated.missingCitedPaths;
  }
  // Issue #2316 — present only for the mode that produced them.
  if (generated.conflicts) response.conflicts = generated.conflicts;
  if (generated.droppedConflictLines) {
    response.droppedConflictLines = generated.droppedConflictLines;
  }
  if (generated.possiblyLossy) response.possiblyLossy = true;
  // Context-budget signal: only a restructure rewrites AGENTS.md.
  if (existingInstructions === "restructure" && result.agentsMdAfterBytes !== undefined) {
    response.agentsMdSize = {
      before: Buffer.byteLength(existingFiles["AGENTS.md"] ?? ""),
      after: result.agentsMdAfterBytes,
    };
  }
  const record = previews.get(result.previewId);
  if (record) {
    record.snapshot = {
      ...response,
      generated: true,
      instructionsMode: existingInstructions,
    };
  }
  return { ok: true, response };
}

/** Issue #2429 — extracted body of `/setup/generate` (after request validation)
 * returning `{ ok: true, response } | { ok: false, status, message }`. */
async function runScaffoldGeneration(
  app: FastifyInstance,
  project: { id: number; cwd: string; hostId: string; defaultAgent: string | null },
  projectId: number,
  options: ScaffoldOptions,
  body: GenerateRequestBody,
  onPhase?: (phase: RunningGenerateJobPhase) => void,
): Promise<GenerateJobOutcome> {
  onPhase?.("preparing");
  const prepared = await prepareScaffoldGeneration(app, project, projectId, options, body);
  if (!prepared.ok) return prepared;
  return executeScaffoldGeneration(app, project, projectId, prepared.prepared, onPhase);
}

function sendGenerateOutcome(reply: FastifyReply, outcome: GenerateJobOutcome) {
  if (outcome.ok) return outcome.response;
  switch (outcome.status) {
    case 400:
      return reply.badRequest(outcome.message);
    case 409:
      return reply.conflict(outcome.message);
    case 502:
      return reply.badGateway(outcome.message);
    default:
      return reply.internalServerError(outcome.message);
  }
}

function serializeGenerateJob(job: GenerateJob) {
  return {
    jobId: job.id,
    slug: job.slug,
    phase: job.phase,
    agent: job.agent,
    mode: job.mode,
    startedAt: job.startedAt,
    ...(job.finishedAt !== undefined ? { finishedAt: job.finishedAt } : {}),
    ...(job.result !== undefined ? { result: job.result } : {}),
    ...(job.error !== undefined ? { error: job.error } : {}),
  };
}

function sendPreviewComputation(reply: FastifyReply, result: PreviewComputation) {
  if (!result.ok) {
    return result.status === 400
      ? reply.badRequest(result.message)
      : reply.internalServerError(result.message);
  }
  return {
    previewId: result.previewId,
    diff: result.diff,
    files: result.files,
    hasAgentsOverride: result.hasAgentsOverride,
    ...(result.ignoredPaths ? { ignoredPaths: result.ignoredPaths } : {}),
    ...(result.keptBranch ? { keptBranch: result.keptBranch } : {}),
  };
}

export async function projectSetupRoute(app: FastifyInstance) {
  function getProjectOr404(projectId: number) {
    const project = getProjectById(app.db, projectId);
    return project ?? null;
  }

  app.post<{
    Params: { id: string };
    Body: { slug: string } & Omit<ScaffoldOptions, "slug">;
  }>(
    "/api/projects/:id/setup/preview",
    { ...SETUP_RATE_LIMIT, schema: previewSchema },
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");
      const project = getProjectOr404(projectId);
      if (!project) return reply.notFound();
      // Issue #895 — no longer gated to LOCAL_HOST_ID: computeAndStorePreview
      // reads/writes/diffs scaffold content on whichever host owns
      // `project.cwd` via host-files.ts/host-git.ts's dispatchers, which
      // work identically for a local or remote-hosted project.

      const options: ScaffoldOptions = {
        slug: request.body.slug,
        includeContributingPointer: request.body.includeContributingPointer,
        symlinkAgentsSkills: request.body.symlinkAgentsSkills,
        includeDockConfig: request.body.includeDockConfig,
        includeSkillAndReviewer: request.body.includeSkillAndReviewer,
        // Issue #1201 — this install's own Settings → Sessions conventions
        // text, so the committed AGENTS.md Workflow Conventions section
        // matches what's already injected into every session on this
        // project, rather than computeScaffold's own fixed defaults
        // silently outranking it. Empty string when nothing's configured
        // yet, or when this project has opted out of the injection
        // (resolveScaffoldWorkflowConventionsText's own doc comment) —
        // computeScaffold's own fallback takes over from there either way.
        workflowConventionsText: resolveScaffoldWorkflowConventionsText(app, project),
      };
      if (!isValidScaffoldSlug(options.slug)) {
        return reply.badRequest(`"${options.slug}" is not a safe slug`);
      }

      const result = await computeAndStorePreview(app, project, projectId, options);
      return sendPreviewComputation(reply, result);
    },
  );

  app.post<{
    Params: { id: string };
    Body: GenerateRequestBody;
  }>(
    "/api/projects/:id/setup/generate",
    { ...GENERATE_RATE_LIMIT, schema: generateSchema },
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");
      const project = getProjectOr404(projectId);
      if (!project) return reply.notFound();
      // Issue #1101 — no longer gated to LOCAL_HOST_ID: generateScaffoldContent
      // now spawns the generation agent's CLI turn on whichever host owns
      // `project.cwd`, the same way preview/apply's read/write/diff/commit
      // steps already do (issue #895).

      const options: ScaffoldOptions = {
        slug: request.body.slug,
        includeContributingPointer: request.body.includeContributingPointer,
        symlinkAgentsSkills: request.body.symlinkAgentsSkills,
        includeDockConfig: request.body.includeDockConfig,
        includeSkillAndReviewer: request.body.includeSkillAndReviewer,
        // Issue #1201 — same resolution as /setup/preview above; must
        // match it exactly, since finishPreview's "preview and apply are
        // provably the same bytes" guarantee (mullion-scaffold.ts's own
        // header) depends on both call sites resolving this identically.
        workflowConventionsText: resolveScaffoldWorkflowConventionsText(app, project),
      };
      if (!isValidScaffoldSlug(options.slug)) {
        return reply.badRequest(`"${options.slug}" is not a safe slug`);
      }

      const outcome = await runScaffoldGeneration(app, project, projectId, options, request.body);
      return sendGenerateOutcome(reply, outcome);
    },
  );

  app.post<{
    Params: { id: string };
    Body: GenerateRequestBody;
  }>(
    "/api/projects/:id/setup/generate/start",
    { ...GENERATE_RATE_LIMIT, schema: generateSchema },
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");
      const project = getProjectOr404(projectId);
      if (!project) return reply.notFound();

      const options: ScaffoldOptions = {
        slug: request.body.slug,
        includeContributingPointer: request.body.includeContributingPointer,
        symlinkAgentsSkills: request.body.symlinkAgentsSkills,
        includeDockConfig: request.body.includeDockConfig,
        includeSkillAndReviewer: request.body.includeSkillAndReviewer,
        workflowConventionsText: resolveScaffoldWorkflowConventionsText(app, project),
      };
      if (!isValidScaffoldSlug(options.slug)) {
        return reply.badRequest(`"${options.slug}" is not a safe slug`);
      }

      sweepExpiredPreviews();
      const inFlight = getInFlightGenerateJob(projectId);
      if (inFlight) {
        return reply.code(202).send({ jobId: inFlight.id });
      }

      const prepared = await prepareScaffoldGeneration(
        app,
        project,
        projectId,
        options,
        request.body,
      );
      if (!prepared.ok) {
        return sendGenerateOutcome(reply, prepared);
      }

      const { job } = startGenerateJob({
        projectId,
        slug: options.slug,
        agent: prepared.prepared.agentCommand,
        mode: prepared.prepared.existingInstructions,
        log: app.log,
        run: ({ setPhase, signal }) =>
          executeScaffoldGeneration(app, project, projectId, prepared.prepared, setPhase, signal),
      });
      return reply.code(202).send({ jobId: job.id });
    },
  );

  app.get<{ Params: { id: string; jobId: string } }>(
    "/api/projects/:id/setup/generate/jobs/:jobId",
    GENERATE_POLL_RATE_LIMIT,
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");
      const project = getProjectOr404(projectId);
      if (!project) return reply.notFound();

      sweepExpiredPreviews();
      const job = getGenerateJob(request.params.jobId);
      if (!job || job.projectId !== projectId) return reply.notFound();
      return serializeGenerateJob(job);
    },
  );

  app.post<{ Params: { id: string; jobId: string } }>(
    "/api/projects/:id/setup/generate/jobs/:jobId/cancel",
    GENERATE_POLL_RATE_LIMIT,
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");
      const project = getProjectOr404(projectId);
      if (!project) return reply.notFound();

      const job = cancelGenerateJob(request.params.jobId, projectId);
      if (!job) return reply.notFound();
      return reply.code(202).send(serializeGenerateJob(job));
    },
  );

  app.get<{ Params: { id: string } }>(
    "/api/projects/:id/setup/generate/active",
    GENERATE_POLL_RATE_LIMIT,
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");
      const project = getProjectOr404(projectId);
      if (!project) return reply.notFound();

      sweepExpiredPreviews();
      const job = getActiveGenerateJob(projectId);
      if (!job) return reply.code(204).send();
      return serializeGenerateJob(job);
    },
  );

  // Issue #2478 — the project's newest live preview, so a client that lost
  // its previewId (page reload) can recover it. `createdAt` lets it apply the
  // same expiry the server does.
  app.get<{ Params: { id: string } }>(
    "/api/projects/:id/setup/preview/active",
    GENERATE_POLL_RATE_LIMIT,
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");
      const project = getProjectOr404(projectId);
      if (!project) return reply.notFound();

      const record = findNewestLivePreview(projectId);
      if (!record) return reply.code(204).send();
      return { ...record.snapshot, slug: record.slug, createdAt: record.createdAt };
    },
  );

  app.post<{ Params: { id: string }; Body: { previewId: string } }>(
    "/api/projects/:id/setup/apply",
    { ...SETUP_RATE_LIMIT, schema: applySchema },
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");
      const project = getProjectOr404(projectId);
      if (!project) return reply.notFound();

      const record = getLivePreview(request.body.previewId);
      if (!record || record.projectId !== projectId) {
        return reply.badRequest("This preview has expired or doesn't exist — run preview again");
      }

      // Issue #895 — routed through commitHostWipChanges (host-git.ts)
      // instead of calling git-worktree.ts's local-only commitWipChanges
      // directly: `record.worktreePath` lives on whichever host actually
      // owns `project.cwd`, which this route's own preview/generate steps
      // already write scaffold content to via host-files.ts's
      // writeHostFiles — committing it must run on that SAME host, not
      // unconditionally against this process's own local filesystem (where
      // a remote project's worktree path wouldn't even exist).
      const commitResult = await commitHostWipChanges(
        app,
        project.hostId,
        record.worktreePath,
        `chore: scaffold Mullion integration (${record.slug})`,
        resolveGitIdentity(project.gitIdentity, getStoredSettings(app.db).sessions.gitIdentity),
      );
      if (!commitResult.ok) {
        return reply.internalServerError(
          commitResult.reason === "unsupported"
            ? "This host's agent build doesn't support committing scaffold changes yet — update the agent build (see issue #895)."
            : commitResult.reason === "outcome-unknown"
              ? unknownOutcomeText("the commit", commitResult.detail)
              : `Could not commit the scaffold branch: ${commitResult.detail}`,
        );
      }
      if (!commitResult.value.committed && commitResult.value.error) {
        return reply.internalServerError(commitResult.value.error);
      }

      // Issue #1082(a) — stamped here, not earlier: this is the point the
      // scaffold's files actually get committed (to the scratch worktree,
      // pushed as a PR or left as a local branch below — see
      // schema.ts's own doc comment on `projects.slug` for why that's still
      // "actually writes files" for this column's purposes even before a
      // PR merges). Sourced from `record.slug` (the previewed/applied
      // slug), never re-read from the request body, since this route has no
      // body field of its own beyond `previewId`.
      //
      // Phase 3 (drift detection) — conventionsHash stamped in the SAME
      // update, from `record.workflowConventionsText` (resolved once at
      // preview/generate time, read back unchanged here — see
      // PreviewRecord's own doc comment for why re-resolving live settings
      // at this point would be wrong) run through the identical
      // workflowConventionsSection composition computeScaffold itself used
      // to build the committed region. Reusing that exact function is what
      // lets the drift check later compare like for like.
      setProjectScaffoldStamp(app.db, projectId, {
        slug: record.slug,
        conventionsHash: hashWorkflowConventionsSection(record.workflowConventionsText),
      });

      // An applied preview has reported its kept branch.
      keptBranches.delete(`${projectId}:${record.slug}`);

      const repoRef = await resolveRepoRef(app, project);
      if (!repoRef) {
        deletePreview(request.body.previewId);
        return {
          ok: true,
          mode: "local-branch",
          branch: record.branch,
          detail: "No GitHub remote detected — committed locally, push it yourself when ready.",
        };
      }

      // #2321 — applying a scaffold is the user's action: push as their account.
      const token = getToken(app);
      if (!token) {
        deletePreview(request.body.previewId);
        return {
          ok: true,
          mode: "local-branch",
          branch: record.branch,
          detail: "No GitHub account connected — committed locally, push it yourself when ready.",
        };
      }

      const pushResult = await pushHostBranch(
        app,
        project.hostId,
        record.worktreePath,
        record.branch,
        token,
      );
      if (!pushResult.ok || !pushResult.value.ok) {
        const detail = !pushResult.ok
          ? pushResult.reason
          : (pushResult.value.detail ?? "push failed");
        return reply.internalServerError(`Could not push the scaffold branch: ${detail}`);
      }

      const baseRefResult = await resolveHostBaseRef(app, project.hostId, project.cwd);
      const baseRefRaw =
        baseRefResult.ok && baseRefResult.value.baseRef ? baseRefResult.value.baseRef : "main";
      const base = baseRefRaw.startsWith("origin/")
        ? baseRefRaw.slice("origin/".length)
        : baseRefRaw;

      try {
        const pr = await createPullRequest(token, repoRef.owner, repoRef.repo, {
          title: `chore: scaffold Mullion integration (${record.slug})`,
          head: record.branch,
          base,
          body: `Adds a Mullion briefing region to AGENTS.md, a CLAUDE.md @AGENTS.md import (Claude Code does not read AGENTS.md natively — the import is what loads it), ${record.includeSkillAndReviewer ? "a project skill, a reviewer subagent, " : ""}and (if opted in) a CONTRIBUTING.md pointer — scaffolded by Mullion's setup flow, not hand-written. Review and edit the placeholder sections before merging.`,
        });
        deletePreview(request.body.previewId);
        return { ok: true, mode: "pull-request", prUrl: pr.htmlUrl, prNumber: pr.number };
      } catch (err) {
        if (err instanceof GitHubApiError && err.statusCode === 422) {
          const existing = await findPullRequestByHead(
            token,
            repoRef.owner,
            repoRef.repo,
            `${repoRef.owner}:${record.branch}`,
          ).catch(() => null);
          if (existing) {
            deletePreview(request.body.previewId);
            return {
              ok: true,
              mode: "pull-request",
              prUrl: existing.htmlUrl,
              prNumber: existing.number,
            };
          }
        }
        const detail = err instanceof Error ? err.message : String(err);
        return reply.internalServerError(`Could not open a pull request: ${detail}`);
      }
    },
  );
}

// Exposes resolveWithin directly so a test can prove its own containment
// guard actually rejects an escape attempt — same "GitHub Advanced
// Security" test-exposure precedent as dock-config.ts's own
// `__testing = { resolveDockConfigPath }`.
export const __testing = { resolveWithin };
