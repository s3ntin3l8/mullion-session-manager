import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { REVIEW_PROTOCOL_NOTE } from "../cli/review-protocol.mjs";
import { clampToBytes } from "./marked-region.js";
import type { WORKFLOW_CONVENTION_QUESTION_IDS } from "../shared/settings-defaults.js";
import type { WorkflowConventionQuestion } from "../shared/types.js";
export type { WorkflowConventionOption, WorkflowConventionQuestion } from "../shared/types.js";

/**
 * The self-review half of the code-review policy, its own constant so the
 * combined option below can pair it with the relay half without the two
 * texts drifting apart.
 */
const SELF_REVIEW_FRAGMENT = "Run a self-review pass on your own diff before declaring done.";

/**
 * The relay half (issue #1749): ask for a review through the review relay —
 * the one path every agent takes, for the first request and for every
 * re-request after fixes. The relay is what makes asking safe everywhere: it
 * refuses a pull request that already has a review in flight (including one
 * a repository's own workflow started) and a commit that was already
 * reviewed, so a repository that reviews on its own simply answers with a
 * refusal, and that refusal is the answer. A review comment that mentions
 * the review bot is the human path, never the agent's.
 *
 * The rule itself — one review at a time, how long it takes, where to look —
 * is REVIEW_PROTOCOL_NOTE, imported rather than restated:
 * scripts/check-review-protocol-sync.mjs asserts this file imports it.
 */
const BOT_REVIEW_ONCE_FRAGMENT =
  "Request an automated/bot review through the review relay (`mullion review`, or the " +
  "`request_review` tool) — once after opening the pull request, and again per head commit " +
  "after pushing fixes for a changes-requested review, then wait for it. A review comment that mentions the review bot is " +
  "for humans, not agents; if no relay is set up, tell the human instead. " +
  REVIEW_PROTOCOL_NOTE;

export const WORKFLOW_CONVENTION_QUESTIONS: readonly (WorkflowConventionQuestion & {
  id: (typeof WORKFLOW_CONVENTION_QUESTION_IDS)[number];
})[] = [
  {
    id: "branching",
    question: "Direct commits to the default branch, or always branch + PR?",
    options: [
      {
        id: "branch-pr",
        label: "Always branch + PR (recommended)",
        fragment: "Never commit directly to the default branch. Always branch and open a PR.",
      },
      {
        id: "direct-commit",
        label: "Direct commits to the default branch are fine",
        fragment: "Direct commits to the default branch are fine; branching is optional.",
      },
    ],
  },
  {
    id: "branchBase",
    question:
      "When branching, base off the local default branch, or the latest remote default branch (`git fetch` first)?",
    options: [
      {
        id: "remote",
        label: "Latest remote default branch (recommended)",
        fragment:
          'Branch off the latest remote default branch, never off your local one: `git fetch origin && git checkout -b <branch> origin/<default>`. A local default branch is routinely stale, which is what makes a PR show up as "out-of-date with the base branch" the moment it\'s opened.',
      },
      {
        id: "local",
        label: "Local default branch",
        fragment: "Branch off your local default branch.",
      },
    ],
  },
  // Issue #1203 (Phase 2 of the follow-up plan) — a refinement of the
  // branching question directly above: not WHERE you branch off, but
  // whether you also work in a dedicated checkout of that branch.
  // Deliberately not added to SCAFFOLD_DEFAULT_WORKFLOW_ANSWERS
  // (mullion-scaffold.ts) — imposing a worktree workflow on an arbitrary
  // scaffolded repo is exactly what that constant's own rationale comment
  // argues against; a project only gets this answer when its own install
  // actually configured it.
  {
    id: "worktrees",
    question: "Work in a dedicated git worktree per branch, or in the main checkout?",
    options: [
      {
        id: "worktree",
        label: "Dedicated worktree per branch (recommended)",
        fragment:
          "Work in a dedicated worktree per branch, under `.wt/<name>` (the branch name with `/` replaced by `-`, so the directory stays flat), off the latest remote default branch: " +
          "`git fetch origin && git worktree add .wt/<name> -b <branch> origin/<default>`. " +
          "A fresh worktree does not inherit installed dependencies — reinstall them there " +
          "before testing or building.",
      },
      {
        id: "main-checkout",
        label: "Work directly in the main checkout",
        fragment: "Work directly in the main checkout — no separate worktree per branch.",
      },
    ],
  },
  {
    id: "titleConvention",
    question:
      "Commit/PR title convention: freeform, or Conventional Commits prefix required (`feat:`, `fix:`, `chore:`, ...)?",
    options: [
      {
        id: "conventional-commits",
        label: "Conventional Commits prefix required",
        fragment:
          "Commit and PR titles need a Conventional Commits prefix (`feat:`, `fix:`, `chore:`, ...).",
      },
      {
        id: "freeform",
        label: "Freeform titles",
        fragment: "Commit and PR titles are freeform — no required prefix convention.",
      },
    ],
  },
  {
    id: "mergeStrategy",
    question:
      "Merge strategy: squash merge, merge commit (preserve individual commits), or rebase merge?",
    options: [
      {
        id: "squash",
        label: "Squash merge",
        fragment:
          "Squash-merge PRs — the PR title becomes the commit message on the default branch.",
      },
      {
        id: "merge-commit",
        label: "Merge commit (preserve individual commits)",
        fragment: "Merge with a merge commit, preserving each PR's individual commits.",
      },
      {
        id: "rebase",
        label: "Rebase merge",
        fragment: "Rebase-merge PRs onto the default branch.",
      },
    ],
  },
  {
    id: "preMergeRequirements",
    question:
      "Before merging, require: nothing special, green CI only, or green CI and at least one review approval?",
    options: [
      {
        id: "none",
        label: "Nothing special",
        fragment: "No specific requirement before merging.",
      },
      {
        id: "green-ci",
        label: "Green CI only",
        fragment: "Require green CI before merging.",
      },
      {
        id: "green-ci-and-review",
        label: "Green CI and at least one review approval",
        fragment: "Require green CI and at least one review approval before merging.",
      },
    ],
  },
  {
    id: "codeReview",
    question:
      "Code review process: none required, self-review your own diff before declaring done, request an automated/bot review (plain, or through the review relay: after opening, and again for each head commit that fixes a changes-requested review), or self-review plus a bot review?",
    options: [
      {
        id: "none",
        label: "None required",
        fragment: "No code review process is required.",
      },
      {
        id: "self-review",
        label: "Self-review your own diff before declaring done",
        fragment: SELF_REVIEW_FRAGMENT,
      },
      {
        id: "bot-review",
        label: "Request an automated/bot review",
        fragment: "Request an automated/bot review.",
      },
      {
        // The review-relay variant (issue #1749), offered as its own OPTION
        // rather than folded into the plain bot-review fragment: an install
        // without a review relay has no use for the protocol, and an install
        // that already answered "bot-review" must keep the text it has.
        id: "bot-review-once",
        label:
          "Request a review through the review relay — after opening, then per head commit that fixes a changes-requested review, then wait",
        fragment: BOT_REVIEW_ONCE_FRAGMENT,
      },
      {
        id: "both",
        label: "Both self-review and an automated/bot review",
        fragment:
          "Run a self-review pass on your own diff before declaring done, and also request an automated/bot review.",
      },
      {
        id: "self-review-and-bot-review-once",
        label:
          "Self-review, and a review through the review relay (re-requested only for changes-requested fixes)",
        fragment: `${SELF_REVIEW_FRAGMENT}\n\n${BOT_REVIEW_ONCE_FRAGMENT}`,
      },
    ],
  },
  {
    id: "reviewFeedback",
    question:
      "Addressing review feedback: just fix the code, or fix the code and reply to each inline comment via the GitHub API and resolve the thread via the GraphQL `resolveReviewThread` mutation (not just pushing a silent fix)?",
    options: [
      {
        id: "fix-only",
        label: "Just fix the code",
        fragment: "Addressing review feedback just means fixing the code.",
      },
      {
        id: "reply-and-resolve",
        label: "Fix the code, then reply to and resolve each comment",
        fragment:
          'Fixing the code is not enough to address review feedback — reply to each inline comment via the GitHub API, then resolve the thread via the GraphQL `resolveReviewThread` mutation, rather than pushing a silent fix. Reply with `gh api repos/{owner}/{repo}/pulls/<pr>/comments/<comment_id>/replies -f body="…"`; resolve with `gh api graphql -f query=\'mutation { resolveReviewThread(input: {threadId: "<thread_id>"}) { thread { isResolved } } }\'`, taking the thread id from a `reviewThreads` query on the pull request, not from the REST comment id.',
      },
    ],
  },
  {
    id: "deferredWork",
    question:
      "Deferred/descoped work: note it in the PR description only, or file a tracked issue for every deferred/blocked/descoped item, linked from the PR?",
    options: [
      {
        id: "pr-note",
        label: "Note it in the PR description only",
        fragment: "Deferred or descoped work is noted in the PR description only.",
      },
      {
        id: "tracked-issue",
        label: "File a tracked issue for every deferred item, linked from the PR",
        // THIS is the canonical, cross-project surface for the deferred-work
        // rule: the wizard renders it (buildWorkflowConventionsText), the
        // install's stored conventions text is re-derived from it, and
        // every scaffolded repo's AGENTS.md region carries it
        // (mullion-scaffold.ts's workflowConventionsSection).
        //
        // The stored text on an EXISTING install is a snapshot, so it picks
        // this wording up when the workflow-conventions wizard is re-run —
        // which is also what refreshes a project's AGENTS.md region, since
        // the setup apply replaces that region wholesale. So a repo does
        // NOT hand-edit its own AGENTS.md region to carry this sentence:
        // the region is rendered from the install's text, and the fragment
        // here is the one place this rule is written down.
        fragment:
          "File a tracked issue for anything a plan defers, blocks, or descopes, and link it from the PR (using the repository's issue template if it has one) — a footnote in a plan doc is not a durable record. Write each one as a spec an agent can implement on its own (scope, acceptance criteria), not as a note.",
      },
    ],
  },
  // Issue #2225 — how an agent files ANY issue (not only a deferral), its
  // own question rather than a rider on deferredWork's `tracked-issue`
  // option: a repo without epics or dependencies can decline it, and one
  // that notes deferrals in the PR description only can still take it.
  // Portable wording, like deferredWork: GitHub features, no Mullion-only
  // name (test/services/workflow-conventions.test.ts pins both).
  {
    id: "issueFiling",
    question:
      "Filing issues: freeform, or follow the repo's own conventions (its title style and existing scope names, the matching open epic, and GitHub's `blocked_by`)?",
    options: [
      {
        id: "repo-conventions",
        label: "Follow the repo's title style, scopes, epics and blocked_by (recommended)",
        fragment:
          "Title every issue you file the way this repo titles commits and PRs, reusing its existing scope names rather than coining new ones; attach it as a sub-issue to the matching open epic when one exists; and set GitHub's `blocked_by` dependency where one issue cannot start before another closes.",
      },
      {
        // An empty fragment adds no bullet (buildWorkflowConventionsText
        // skips it): "no extra guidance" means saying nothing.
        id: "freeform",
        label: "Freeform — no extra guidance",
        fragment: "",
      },
    ],
  },
  {
    id: "postMergeCleanup",
    question:
      "Post-merge cleanup: leave branches as-is, or delete the local and remote branch (and remove any associated worktree)?",
    options: [
      {
        id: "leave",
        label: "Leave branches as-is",
        fragment: "No specific post-merge cleanup is required.",
      },
      {
        id: "delete",
        label: "Delete the local and remote branch (and any worktree)",
        fragment:
          "After a merge, delete the local and remote branch and remove any associated worktree.",
      },
    ],
  },
  {
    id: "prePushChecks",
    question:
      "Pre-push checks: none required, or run lint/typecheck/test/format before every push?",
    options: [
      {
        id: "none",
        label: "None required",
        fragment: "No specific pre-push checks are required.",
      },
      {
        id: "full-gate",
        label: "Run lint/typecheck/test/format before every push",
        fragment: "Before pushing, run the full lint/typecheck/test/format gate.",
      },
    ],
  },
];

/**
 * Deterministic, pure assembly of the selected options' fragments into
 * a markdown bullet list (one `- ` item per non-empty fragment) — no I/O, no
 * agent, no network. `answers` maps a question id to the id of the option
 * selected for it; a question with no entry (or an unrecognized option id) is
 * silently skipped, not defaulted — an incomplete wizard run still produces
 * valid, if shorter, prose rather than guessing at an unanswered axis. A
 * recognized option whose fragment is empty (issueFiling's `freeform`) is an
 * accepted answer that adds no guidance, so it contributes no bullet either.
 * Questions are walked in WORKFLOW_CONVENTION_QUESTIONS's own fixed order, so
 * the output is stable across calls with the same `answers` regardless of key
 * insertion order in the object. Empty `answers`, answers matching nothing, or
 * answers that select only empty fragments return "".
 */
export function buildWorkflowConventionsText(answers: Record<string, string>): string {
  const fragments: string[] = [];
  for (const question of WORKFLOW_CONVENTION_QUESTIONS) {
    const selectedOptionId = answers[question.id];
    if (selectedOptionId === undefined) continue;
    const option = question.options.find((o) => o.id === selectedOptionId);
    // An empty fragment is an answer that adds no guidance (issueFiling's
    // `freeform`), not an empty bullet.
    if (!option || option.fragment === "") continue;
    fragments.push(option.fragment);
  }
  return fragments.map(toBullet).join("\n");
}

// One fragment is one markdown bullet, however many sentences or lines it
// has: continuation lines are indented two spaces so they stay inside the
// item (a blank line inside a fragment stays blank, not trailing spaces).
function toBullet(fragment: string): string {
  return `- ${fragment
    .split("\n")
    .map((line, i) => (i === 0 || line === "" ? line : `  ${line}`))
    .join("\n")}`;
}

// Phase 3 (drift detection, issue #1205, follow-up to #1201) — the SAME per-project
// opt-out resolution session-lifecycle.ts's own createSessionRecord uses
// for the per-session injection (`project.injectWorkflowConventions ?? true`
// gates whether the install-wide text applies at all), extracted as a pure
// function (no `app`/DB access — the caller resolves `globalText` itself,
// typically via `getStoredSettings(app.db).sessions.workflowConventionsText`)
// so routes/project-setup.ts's scaffold resolution and routes/projects.ts's
// drift check both derive "what SHOULD this project's conventions be right
// now" the identical way, rather than each route re-deriving its own
// slightly different version of the same opt-out logic.
export function resolveWorkflowConventionsText(
  injectWorkflowConventions: boolean | null,
  globalText: string,
): string {
  return (injectWorkflowConventions ?? true) ? globalText : "";
}

/** Cap on the injected text, mirroring project-briefing.ts's own
 * MAX_BRIEFING_BYTES posture (a defense-in-depth clamp on top of whatever
 * the Settings UI already lets an operator save) but sized for genuinely
 * longer, multi-paragraph policy prose rather than a short pinned note —
 * matches the "operator-authored config" bound project-tooling.ts's
 * skill/reviewerAgent columns already use (MAX_PROJECT_TOOLING_FIELD_BYTES,
 * project-tooling.ts). */
export const MAX_WORKFLOW_CONVENTIONS_BYTES = 8192;

/** Pure path builder (no I/O) for a session's own copy of the resolved
 * workflow-conventions text — mirrors sessionBriefingPath's role
 * (project-briefing.ts) so the `<id>.workflow-conventions.md` naming
 * convention lives in one place. hook-adapters/opencode.ts's prepareLaunch
 * does an existsSync check on this exact path. */
export function sessionWorkflowConventionsPath(sessionsDir: string, sessionId: string): string {
  return path.join(sessionsDir, `${sessionId}.workflow-conventions.md`);
}

/** Self-identifying header, mirroring buildSessionBriefingContent's role
 * for the pinned note (project-briefing.ts) — so a session reading this
 * file (or an opencode session that only sees it via `instructions`) knows
 * where the note came from and that it's an install-wide default, not a
 * per-project directive (a project's own AGENTS.md is what states THIS
 * project's conventions, and always wins on anything it says explicitly).
 * Exported for tests. */
export function buildSessionWorkflowConventionsContent(body: string): string {
  return `> This Mullion install's own workflow conventions, set in Settings → Agent context & skills. Applies across every project unless this one opted out. If this project's own AGENTS.md says something different, AGENTS.md wins — this is a default, not an override.\n\n${body}`;
}

/**
 * Writes a session's own copy of the resolved workflow-conventions text to
 * `sessionWorkflowConventionsPath(sessionsDir, sessionId)`, mode 0600.
 * Called from launch-plan.ts before applyHookAdapters, same ordering
 * requirement as writeSessionAgentGuide/writeSessionBriefing (the opencode
 * adapter's prepareLaunch does an existsSync check on this exact path).
 *
 * `text` is session-lifecycle.ts's createSessionRecord's already-fully-
 * resolved value: `undefined` when either this project opted out
 * (projects.injectWorkflowConventions === false) or the install has no
 * global text configured at all — see that function's own comment for the
 * exact resolution. `undefined` unlinks any stale per-session copy from a
 * previous spawn, the same "a note can be deleted/disabled between spawns
 * while a session id is reused across a dtach respawn" reasoning
 * writeSessionBriefing already documents.
 *
 * UNLIKE writeSessionBriefing, an empty string is treated exactly like
 * `undefined` here (no file written; a stale one is unlinked) rather than
 * as its own distinct, deliberately-injected state — Hermes review PR #893
 * made writeSessionBriefing's own empty-string case nullish-not-truthy
 * specifically because a project's pinned note has a real "select-all-
 * delete, then Save" UI action that must still push a body-less note. This
 * field has no equivalent action: "" is simply "no convention text
 * configured yet" (settings.ts's own DEFAULT_SETTINGS default), and the
 * issue's own gating rule is explicit — inject only when the global text is
 * non-empty AND the project hasn't opted out — so an empty resolved value
 * here always means "inject nothing," not "inject an empty note."
 *
 * Every failure logged-and-swallowed: this must never block a spawn.
 */
export function writeSessionWorkflowConventions(
  sessionsDir: string,
  sessionId: string,
  log: { error: (obj: unknown, msg: string) => void } = console,
  text?: string,
): void {
  const destPath = sessionWorkflowConventionsPath(sessionsDir, sessionId);
  if (text === undefined || text.length === 0) {
    try {
      unlinkSync(destPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        log.error(
          { err, sessionId },
          "failed to remove stale per-session workflow-conventions copy",
        );
      }
    }
    return;
  }
  const clamped = clampToBytes(
    text,
    MAX_WORKFLOW_CONVENTIONS_BYTES,
    "Settings → Agent context & skills",
  );
  const content = buildSessionWorkflowConventionsContent(clamped);
  try {
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(destPath, content, { mode: 0o600 });
  } catch (err) {
    log.error({ err, sessionId }, "failed to write per-session workflow-conventions copy");
  }
}

/** Cheap sync read of a session's own workflow-conventions copy, for
 * hooks.ts's SessionStart branch. `null` when absent or unreadable — both
 * are the ordinary "nothing to inject" outcome (opted out, or no global
 * text configured). */
export function readSessionWorkflowConventions(
  sessionsDir: string,
  sessionId: string,
): string | null {
  try {
    return readFileSync(sessionWorkflowConventionsPath(sessionsDir, sessionId), "utf8");
  } catch {
    return null;
  }
}
