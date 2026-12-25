/**
 * Task Master prompt construction — the single place every spawned Task
 * Master agent's initial prompt is built.
 *
 * Before this module the four spawn sites (`task-claim.ts`'s claim and
 * retry, `task-reconciler.ts`'s review agent, `routes/tasks.ts`'s reject
 * re-seed) each assembled their own inline template literal, and the worker
 * ones were literally `${task.title}\n\n${task.body}` — the issue text and
 * nothing else. That left the agent to guess a completion contract it
 * cannot see from inside the worktree, and several of the rules are
 * counter-intuitive enough that guessing reliably goes wrong:
 *
 * - Ending the turn IS the completion signal. It's purely observed — the
 *   Stop hook maps to `progress:{phase:"done"}`, which latches
 *   `lastTurnEndedAt`, which makes `deriveSessionStatus` report `finished`,
 *   which is what `task-reconciler.ts` waits for to move `in_progress →
 *   reviewing`. There is no marker to write, tool to call, or endpoint to
 *   hit. (Verified for all three agents that can actually be claimed:
 *   claude-code via `mapClaudeCodeStop`, codex via `mapCodexStop`, agy via
 *   `mapAgyEvent`'s `case "Stop"` — all in hooks/forwarder-core.mjs.)
 * - But exiting the process is the opposite of finishing:
 *   `session-reconciler.ts` fails any task still `claimed`/`in_progress`
 *   whose session died. "Stop talking" and "quit" look identical from
 *   inside the agent and could not be further apart from outside it.
 * - An outstanding background job suppresses `finished` entirely
 *   (`session-status.ts` gates it on `outstandingBackgroundTasks === 0`),
 *   so the task silently rides its budget out instead of reaching review.
 * - Untracked files block approval exactly as hard as uncommitted edits —
 *   `task-promote.ts` refuses a `dirty-tree`, and `git status --porcelain`
 *   counts untracked as dirty. A leftover scratch file is enough.
 *
 * None of that is in `docs/agent-guide.md`, in an MCP tool, or in a CLI
 * subcommand, so the prompt is the only channel that reaches every agent.
 * Deliberately a plain string builder with no Fastify/DB dependency: the
 * callers already hold everything it needs, and keeping it pure is what
 * makes the wording directly unit-testable.
 */

import path from "node:path";

import { getAdapterDelegationHint } from "./hook-adapters/index.js";
import type { DelegationContext } from "./hook-adapters/delegation.js";
import {
  FOCUS_NOTE_PREFIX,
  focusNotes,
  normalizeFocus,
  parseReviewFocus,
  renderFocusSection,
  reviewFocusPromptLines,
  type FocusCheck,
} from "./task-review-focus.js";
import { neutraliseDecisionLine } from "./task-decisions.js";
import { followUpIssueLines } from "./task-prompt-follow-up.js";
import {
  effectiveSeverity,
  FINDING_KIND_FOLLOW_UP_LINES,
  FINDING_KIND_PROMPT_LINES,
  findingSection,
  normalizeFindingKind,
  severityPrefix,
  type FindingKind,
} from "./task-review-kind.js";

/**
 * Greedily wraps `text` to `width` columns, breaking on whitespace and
 * never splitting a word. Used for the CLI-specific delegation clause, which
 * is a single long sentence authored in the adapter and therefore has no
 * hand-placed line breaks — the rest of this module's preamble text is
 * hand-wrapped, and a single un-wrapped 400-character line would read very
 * differently from the rest of the block.
 *
 * Pure, and exported for direct unit testing of the wrap behaviour itself.
 */
export function wrapPromptText(text: string, width = 78): string[] {
  const words = text.split(/\s+/).filter((word) => word.length > 0);
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    if (current.length === 0) {
      current = word;
    } else if (current.length + 1 + word.length <= width) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current.length > 0) lines.push(current);
  return lines;
}

/** A single issue comment, as rendered in a worker's prompt — a local shape
 * rather than importing github.ts's own `GitHubIssueComment`, matching this
 * module's established "plain string builder, no dependency on what fetched
 * the data" convention (see `ReviewCiInfo`/`PrReviewCommentInfo` below for
 * the same pattern). */
export interface TaskPromptComment {
  author: string | null;
  body: string;
  createdAt: string;
}

/** A parent tracking issue's own spec+comments (#701's `parentIssueNumber`/
 * `parentIssueRepo` resolved to content by task-issue-context.ts) — `null`
 * distinct from `undefined`/absent the same way `TaskIssue.parent` already
 * is (github.ts): `undefined` means "not resolved for this spawn" (a local
 * task, or a failed lookup — see `taskSpec`'s own fail-open posture), `null`
 * means "resolved, and this task genuinely has no parent." */
export interface TaskPromptParent {
  number: number;
  repo: string;
  title: string;
  body: string | null;
  comments: TaskPromptComment[];
}

/** A sibling sub-issue under the same parent that Mullion already knows
 * about locally — zero GitHub calls (task-issue-context.ts reads this off
 * the `tasks` table directly), so it's cheap enough to always resolve
 * whenever a parent is known. */
export interface TaskPromptSibling {
  issueNumber: number;
  title: string;
  status: string;
}

/** The subset of a `tasks` row every prompt builder needs. Structural
 * rather than `typeof tasks.$inferSelect` so tests can pass a literal and
 * so it's obvious at a glance that nothing here touches runtime state.
 *
 * `comments`/`parent`/`siblings` (#939/#1016) are optional ADDITIONS to
 * what a worker sees beyond title+body — resolved once per spawn by
 * task-issue-context.ts and threaded straight through here, never fetched
 * by this module itself (see this file's own header doc comment on why:
 * "no Fastify/DB dependency… what makes the wording directly
 * unit-testable"). All three are absent (`undefined`) for a local
 * (non-GitHub) task, or when the resolution attempt itself failed —
 * task-issue-context.ts fails OPEN, never blocking a spawn on a GitHub
 * hiccup, the same "advisory, not a gate" posture #701's own display-only
 * hierarchy columns already established (unlike `dependencyCount`'s
 * fail-closed nullability). */
export interface TaskPromptTask {
  id: number;
  issueNumber: number | null;
  title: string;
  body: string | null;
  comments?: TaskPromptComment[];
  parent?: TaskPromptParent | null;
  siblings?: TaskPromptSibling[];
}

/** Separates the machinery from the issue text, so an agent can tell which
 * part is Mullion talking and which part is the human's spec. */
const SECTION_BREAK = "\n\n---\n\n";

function taskLabel(task: TaskPromptTask): string {
  return task.issueNumber === null
    ? `task ${task.id}`
    : `task ${task.id} (GitHub issue #${task.issueNumber})`;
}

// #939/#1016 — render caps, kept in this module (not task-issue-context.ts)
// so they're covered by this file's own pure-function unit tests. A comment
// count cap on top of task-issue-context.ts's own fetch-side cap (belt and
// suspenders: this module must render correctly regardless of how many
// comments a caller hands it) and a per-comment char cap — #939's own epic
// thread is long, and an agent's context is not infinite.
const MAX_RENDERED_COMMENTS = 10;
const COMMENT_BODY_MAX_CHARS = 800;

function truncateComment(body: string): string {
  const trimmed = body.trim();
  return trimmed.length <= COMMENT_BODY_MAX_CHARS
    ? trimmed
    : `${trimmed.slice(0, COMMENT_BODY_MAX_CHARS)}…`;
}

/** Renders up to `MAX_RENDERED_COMMENTS`, newest-last (matches the fetch
 * order task-issue-context.ts already returns), with an elided-count line
 * when there were more — so the agent knows something was dropped rather
 * than silently seeing a partial thread as if it were the whole one. */
function renderComments(comments: TaskPromptComment[] | undefined, heading: string): string {
  if (!comments || comments.length === 0) return "";
  const shown = comments.slice(-MAX_RENDERED_COMMENTS);
  const elided = comments.length - shown.length;
  const lines = [
    heading,
    ...(elided > 0
      ? [`(${elided} earlier comment${elided === 1 ? "" : "s"} omitted for length)`]
      : []),
    ...shown.map((c) => `- ${c.author ? `@${c.author}` : "someone"}: ${truncateComment(c.body)}`),
  ];
  return lines.join("\n");
}

/** The framing sentence is the whole point of injecting a parent at all —
 * without it, a worker handed an epic's full spec reads it as ITS task and
 * attempts every stream in it (#939 is a live example: six sibling streams
 * in one body). */
function renderParent(parent: TaskPromptParent | null | undefined): string {
  if (!parent) return "";
  const lines = [
    `## Parent tracking issue #${parent.number} (${parent.repo}) — context only, not your task`,
    "",
    "The section below is the parent epic's own spec and discussion. It is",
    "context only, not your task — your task is the issue above this break.",
    "Do not implement the epic's other streams; the sibling list (if any)",
    "below shows which ones are somebody else's.",
    "",
    parent.body ? `${parent.title}\n\n${parent.body}` : parent.title,
  ];
  const commentsBlock = renderComments(parent.comments, "\nParent issue comments:");
  if (commentsBlock) lines.push(commentsBlock);
  return lines.join("\n");
}

function renderSiblings(siblings: TaskPromptSibling[] | undefined): string {
  if (!siblings || siblings.length === 0) return "";
  return [
    "## Sibling sub-issues",
    "",
    "Other issues under the same parent that Mullion already knows about —",
    "somebody else's job, not yours:",
    "",
    ...siblings.map((s) => `- #${s.issueNumber} (${s.status}): ${s.title}`),
  ].join("\n");
}

/** The issue text as the agent should see it — title, then body when there
 * is one (matches the pre-existing `${title}\n\n${body}` shape exactly when
 * no extra context is present, so the spec half of the prompt is unchanged
 * for the common case), then any of comments/parent/siblings that were
 * resolved for this spawn, each its own `SECTION_BREAK`-separated block. */
function taskSpec(task: TaskPromptTask): string {
  const base = task.body ? `${task.title}\n\n${task.body}` : task.title;
  const extras = [
    renderComments(task.comments, "## Comments on this issue"),
    renderParent(task.parent),
    renderSiblings(task.siblings),
  ].filter((block) => block.length > 0);
  return extras.length === 0 ? base : [base, ...extras].join(SECTION_BREAK);
}

export interface WorkerPreambleOptions {
  task: TaskPromptTask;
  branchName: string;
  worktreePath: string;
  /** `settings.taskMaster.budgetMinutes`; `0` means unlimited, in which
   * case the budget line is omitted rather than promising "0 minutes". */
  budgetMinutes: number;
  /** #761 — set (via `taskCommitTitlePath`) only when the project has
   * `conventionalCommitTitles` on; omitted entirely otherwise, which is
   * what gates the title-file instruction below. Every caller of this
   * preamble passes the same resolved path, so a worker re-seeded mid-task
   * (retry, reject, a review-feedback or red-CI auto-return round) sees an
   * identical instruction each time — the title can legitimately change
   * between rounds (a fix-up round's type may differ from the initial
   * round's), so this is intentionally NOT claim-only. */
  commitTitlePath?: string;
  /**
   * The resolved agent command this worker will run under — the ONLY thing
   * the delegation clause below needs, and deliberately passed as an opaque
   * string rather than parsed here: this module never inspects
   * `sessions.command` itself (see AGENTS.md's "sessions.command is an
   * opaque blob" invariant), it only hands the string to the sanctioned
   * lookup in hook-adapters/index.ts.
   *
   * `undefined`/null ⇒ no delegation clause is emitted at all, which is
   * the right outcome for a plain shell command (there is no agent CLI to
   * delegate to) and for any agent with no subagent primitive.
   */
  agentCommand?: string | null;
  /**
   * The worker's model and the install's configured Delegate model for its
   * CLI (task-delegation.ts's resolveWorkerDelegation). With no delegate
   * model — or one that is not cheaper than the worker's own — no delegation
   * clause is emitted: telling a Sonnet worker to delegate to Sonnet only
   * adds a second context's cost. Claim, retry, and follow-up worker
   * rounds all pass it so fresh sessions receive the same guidance.
   */
  delegation?: DelegationContext | null;
  /** `app.config.MULLION_TASK_LABEL` — named in the follow-up-issue bullet
   * (`--label <issueLabel>`). Every caller passes it; absent ⇒ the bullet
   * names no label. */
  issueLabel?: string;
}

/**
 * The standing "how Task Master works" block prepended to every worker
 * spawn. Kept to the things an agent cannot discover from inside the
 * worktree — deliberately NOT a restatement of CLAUDE.md, which the agent
 * already reads (the worktree is a checkout of the same repo).
 *
 * The verification-gate and self-review bullets below don't break that rule
 * even though they overlap with what a target repo's own docs might already
 * ask for: both name no commands or tools, so they stay correct across the
 * arbitrary target repos and CLIs Task Master runs against (a Go repo's
 * gate looks nothing like this one's `make lint`; a CLI without a
 * `/code-review` slash command still has "look at your own diff again").
 * Each establishes an obligation a target repo's own docs can't:
 * verification, because Mullion opens the pull request only AFTER the
 * worker's turn ends, so nothing already in a target repo's docs tells the
 * agent it will never see CI's result; self-review, because the worker
 * cannot see from inside the worktree that its diff goes to a separately
 * spawned reviewer that cannot edit files and draws on a small, never-reset
 * round budget shared with CI and PR-comment auto-returns (see
 * `buildReviewPrompt` and `docs/tasks-internals.md`'s "The round budget") — so a
 * defect the worker catches itself is free, and the same defect caught
 * downstream is not.
 *
 * The "nobody may be watching" bullet below used to be conditional on an
 * `auto` flag, on the theory that a human who clicked Claim is sitting
 * right there to answer a question. It isn't anymore: `checkReviewingGate`
 * (task-reconciler.ts) fails a task with "agent ended its turn with no
 * commits" with no reference to how the task was claimed, so a
 * manually-claimed worker that stops to ask dies exactly the same death as
 * an auto-claimed one. Worse, every RE-SEED spawn (retry, reject, red CI,
 * review feedback, rebase) hands a fresh session to nobody, regardless of
 * who originated the original claim — `buildRejectPrompt`'s old `auto:
 * false` was flatly wrong on this point. The bullet is unconditional now.
 */
export function buildTaskMasterPreamble(opts: WorkerPreambleOptions): string {
  const {
    task,
    branchName,
    worktreePath,
    budgetMinutes,
    commitTitlePath,
    agentCommand,
    delegation,
    issueLabel,
  } = opts;

  const lines = [
    `You are working ${taskLabel(task)} as a Mullion Task Master worker.`,
    "",
    `Your working directory is a git worktree at ${worktreePath}, already checked out`,
    `on branch ${branchName}. Do all your work there. Do not switch, rebase onto, or`,
    `create another branch — Mullion pushes ${branchName} by name, so work anywhere`,
    "else is invisible to it.",
  ];

  // The delegation clause — advisory, CLI-specific, and now model-aware: it
  // appears only when the install configured a Delegate model for this CLI
  // (Settings → Models) AND that model is cheaper than the one this worker
  // runs (hook-adapters/delegation.ts — an `opusplan` worker is effectively
  // Sonnet, so it is not told to delegate to Sonnet). Each adapter's own
  // `delegationHint` names that CLI's delegation primitive AND that CLI's own
  // way of choosing the child's model (Claude Code's Task tool takes a
  // `subagent_type` and an optional per-call `model` that overrides the
  // subagent definition's own `model:` frontmatter; Codex's `spawn_agent`
  // takes a per-child model and reasoning effort where the install exposes
  // them; opencode's subagent tool takes an `agent` (the subagent type) and,
  // on 2.x, an optional per-call `model` ("providerID/modelID" or
  // "providerID/modelID#variant"); agy's `invoke_subagent` takes a spec
  // with a model and a modelTier). One generic sentence would be wrong for
  // three of the four.
  //
  // Emitted only when the worker's command resolves to an agent that has one:
  // a plain shell gets nothing, because there is no subagent to delegate to.
  //
  // It deliberately sits BEFORE the "When you are done:" checklist — it is
  // advice about how to approach the work, not a completion obligation, and
  // the checklist below is a list of individually checkable things.
  //
  // The clause's closing requirement — the delegated work has to LAND on
  // this branch, and the worker stays responsible for the final commit — is
  // load-bearing, not boilerplate: a child can work in its own workspace or
  // fork, and edits made there never reach this branch unless the worker
  // lands them. Without that, a delegated implementation could satisfy
  // Task Master's "no commits ahead of base" gate while the work itself
  // silently disappeared, and the reviewer would judge an empty diff.
  const delegationHint =
    agentCommand && delegation ? getAdapterDelegationHint(agentCommand, delegation) : null;
  if (delegationHint) {
    lines.push("", ...wrapPromptText(delegationHint));
  }

  lines.push(
    "",
    "When you are done:",
    "",
    "- Run the repo's own verification gate before you commit — the commands its",
    "  CLAUDE.md / AGENTS.md / README document (lint, typecheck, tests, formatting),",
    "  not just the test suite. Mullion opens the pull request AFTER your turn ends,",
    "  so you never see CI's result: do not claim CI is green. Report only what you",
    "  actually ran, and say so plainly if you skipped something. A fresh worktree",
    "  has no installed dependencies: if the checks need them, install them with the",
    "  repo's own package manager and lockfile (for example `npm ci`), never with",
    "  sudo or the system package manager. A syntax-only check, or a check command",
    "  that failed to start, does not count as a check. If a check truly cannot run",
    "  here, record it on a `Not run locally:` line instead of reporting the work",
    "  as verified.",
    "- Do only what the issue's Scope (and, in a follow-up round, the instructions",
    "  given for that round) asks for. Do not add features, files, docs or refactors",
    "  it does not mention; whatever the repo's own rules and gate require for this",
    "  change (tests, a generated migration, a docs update) is part of the change.",
    "  If you think an extra would help, record it on a `Decision:` line (or file a",
    "  follow-up issue) instead of doing it.",
    "- Look over your own diff with fresh eyes before committing. A separate",
    "  reviewer sees this diff afterwards but cannot edit anything in it — so a",
    "  defect you catch now is free, and the same defect caught downstream costs",
    "  this task an automatic fix-up round and a fresh review.",
    `- Commit your work on ${branchName}. Uncommitted changes never reach the pull`,
    '  request, and the review summary reports them as "nothing changed".',
    "- Leave the worktree clean. Untracked files count as dirty and block approval",
    "  just as hard as uncommitted edits — delete scratch files or gitignore them.",
    "- End your turn and stay running. Ending your turn is what signals completion",
    "  and moves this task to review; there is nothing to call and no file to write.",
    "  Do NOT run `exit` or `/quit` — if the session dies before the task reaches",
    "  review, the task is marked failed no matter how good the work was.",
    "- Finish or cancel any background job before you end your turn. An outstanding",
    "  one suppresses the completion signal, and the task will sit until its budget",
    "  runs out.",
    "- Nobody may be watching this session. Never block on a question or a",
    "  permission prompt — a question you ask instead of answering yourself ends",
    "  your turn with no commits, which fails the task outright. Decide, and record",
    "  the decision and why in your commit message.",
    "- Ending your turn is final, so do not end it while work you were asked for is",
    "  still owed: no summary that announces the next",
    "  step instead of taking it, no offer to continue, no list of open decisions",
    "  when none of them blocks the rest of the work, and no stopping because a",
    "  milestone feels like a good place to report. If you notice yourself inviting",
    "  the user to redirect you or offering to wait, take the next step instead.",
    "  Ordinary obstacles — an error, a timeout, an empty result, a failing tool —",
    "  are yours to diagnose and work through (retry, fix the request, use another",
    "  route). Stop only when nothing can move without a human, or when what blocks",
    "  you was deliberately put there (a protected file, access that was withheld):",
    "  leave it alone and finish what you can. Record the blocker on a `Decision:`",
    "  line, or in your final message if you have nothing to commit.",
    "- Record each departure from the issue, each item you skipped and each check",
    "  you could not run as its own line in a commit body, starting `Decision:`,",
    "  `Skipped:`, `Deferred:` or `Not run locally:`. Mullion shows those lines to",
    "  the reviewer and in the pull request description, so say what and why in one",
    "  line each.",
    "- You cannot edit the pull request's description or its draft state (Mullion",
    "  owns both). When the issue or the repo asks for something in the PR",
    "  description, put it on a `Decision:` line instead of retrying the edit.",
    ...followUpIssueLines({ parent: task.parent, issueLabel }),
  );

  if (commitTitlePath) {
    lines.push(
      `- Write a Conventional Commits title for this pull request to ${commitTitlePath} —`,
      "  a single line, no trailing newline, shaped like",
      '  "type(scope)?: description" (types: feat, fix, chore, docs, refactor, perf,',
      '  test, build, ci, style, revert; scope is optional; add "!" before the colon',
      "  for a breaking change). This path is outside the worktree, so writing it does",
      "  not block approval. It reflects what you actually did — pick fix: over feat:",
      "  for a bug fix even if the underlying task description says otherwise. If you",
      "  are re-seeded for another round, rewrite this file only if the type should",
      "  change; otherwise leave the existing one in place.",
    );
  }

  lines.push(
    "",
    "Mullion does the rest: it pushes the branch, opens the pull request, and",
    "comments on and closes the issue once a human approves. Do not push, open a",
    "pull request, request a review, or comment on the issue yourself — Mullion",
    "runs this task's review.",
    "",
    "If, after a previous turn, the board still shows no pull request AND a",
    "GitHub sync error, that push or PR-open failed on Mullion's side — not",
    "something committing again will fix. Say so plainly in your final message",
    "instead of repeating the same turn.",
  );

  if (budgetMinutes > 0) {
    lines.push(
      "",
      `Budget: ${budgetMinutes} minutes from when this task was claimed, after which`,
      "the session is killed without warning.",
    );
  }

  return lines.join("\n");
}

export interface WorkerPromptOptions extends WorkerPreambleOptions {
  /** `"retry"` adds one line telling the agent the branch already carries
   * earlier work — otherwise a retry looks like a fresh start on a
   * mysteriously non-empty tree. */
  mode: "claim" | "retry";
  /** Retry only: the worktree was a failed attempt's leftover, adopted as it
   * stood, so it may hold uncommitted changes the branch's commits lack. */
  reusedWorktree?: boolean;
}

/** The full initial prompt for a claim or retry spawn: preamble, break,
 * then the issue text. */
export function buildWorkerPrompt(opts: WorkerPromptOptions): string {
  const preamble = buildTaskMasterPreamble(opts);
  const retryNote =
    opts.mode === "retry"
      ? `\n\nThis is a retry — ${opts.branchName} already carries the earlier attempt's` +
        " commits. Continue from them rather than starting over. If the most recent" +
        ' commit\'s message starts with "wip:", it is a machine-made salvage commit' +
        " Mullion made when the previous turn ended with uncommitted changes, not real" +
        " progress — fold it into a proper commit (amend it, or `git reset --soft" +
        " HEAD~1` and recommit) before you finish." +
        (opts.reusedWorktree
          ? " This worktree is the earlier attempt's own checkout and may hold uncommitted" +
            " changes — check `git status` and `git diff`, and build on any you find."
          : "")
      : "";
  return `${preamble}${retryNote}${SECTION_BREAK}${taskSpec(opts.task)}`;
}

/**
 * Absolute path a review agent should write its findings to —
 * round-suffixed and deliberately OUTSIDE the worktree (see
 * `buildReviewPrompt`'s own doc comment on why writing inside it is
 * forbidden). Shared between `buildReviewPrompt` (which tells the agent
 * where to write) and `task-reconciler.ts` (which reads the file back) so
 * the two can never compute different paths for the same round.
 *
 * Round-suffixed, not a fixed per-task path: a task enters "reviewing"
 * twice when its first round auto-returns to the worker (see
 * task-reconciler.ts's review-feedback loop). The reviewer is now told to
 * ALWAYS write this file (see `buildReviewPrompt` — a missing file is
 * "inconclusive", not "clean"), but round-suffixing still matters:
 * `unlinkFindingsFileIfPresent` (task-reconciler.ts) deletes each round's
 * file once its content is durably ingested, so round 2's reconcile pass
 * only ever sees round 1's file if that deletion itself failed — a fixed
 * path would instead make that the COMMON case (round 2 silently
 * re-ingesting round 1's leftover content as if it were fresh).
 */
export function taskReviewFindingsPath(sessionsDir: string, taskId: number, round: number): string {
  return path.join(sessionsDir, `task-${taskId}.review.${round}.md`);
}

/**
 * Where a worker of a SUGGESTIONS round says "this grew past a small
 * suggestion, review it" — a `sessionsDir`-relative path for the same reason
 * `taskReviewFindingsPath` and `taskCommitTitlePath` are (a file inside the
 * worktree would dirty it). The file's existence, with any content, is the
 * request; its content is the worker's reason.
 *
 * Keyed by `key` (the ingested verdict's timestamp in epoch seconds) rather
 * than round-suffixed or deleted after reading: each suggestions round gets
 * its own path, so an old request can never be mistaken for a new one, and
 * there is no DELETE counterpart to carry across hosts. The reconciler and
 * `buildSuggestionsPrompt` both derive the path from the same key.
 */
export function taskRereviewRequestPath(sessionsDir: string, taskId: number, key: number): string {
  return path.join(sessionsDir, `task-${taskId}.rereview.${key}`);
}

/**
 * Where a worker returned for a red CI check writes "this cannot be fixed from
 * this PR" — a `sessionsDir`-relative path outside the worktree, the same
 * convention `taskRereviewRequestPath` documents. The file's existence is the
 * declaration; its content is the worker's reason (the check, and why).
 *
 * Keyed by the head the worker was returned for (`ciReturnHeadSha`, which is
 * also `ci.headSha` in `buildCiFailurePrompt`): a declaration about one head
 * can never be mistaken for one about the next push, and there is no delete to
 * carry across hosts. `headSha` must be a full lowercase hex SHA — the
 * reconciler passes the PR's own head and the internal route re-validates it,
 * so a caller can never smuggle a path segment in.
 */
export function taskCiUnfixablePath(sessionsDir: string, taskId: number, headSha: string): string {
  return path.join(sessionsDir, `task-${taskId}.ci-unfixable.${headSha}`);
}

/**
 * Where a worker should write its Conventional Commits PR title (`#761`) —
 * a `sessionsDir`-relative path, same convention `taskReviewFindingsPath`
 * documents: a file written INSIDE the worktree dirties the tree and trips
 * `promoteTaskToPR`'s `dirty-tree` refusal, and if the agent committed it
 * instead it would pollute the PR diff. Shared between `buildTaskMasterPreamble`
 * (which tells the worker where to write) and `task-reconciler.ts` (which
 * reads it back at the "-> reviewing" transition) so the two can never
 * compute different paths.
 *
 * Deliberately NOT round-suffixed, unlike `taskReviewFindingsPath`: this is
 * read synchronously, once, in the same reconcile tick as the transition
 * that observes the worker's turn as finished — there is no separate
 * polling loop with a grace window that could re-ingest a stale file the
 * way the review-findings loop's own round-suffixing guards against. A
 * worker that finishes a later round without rewriting this file simply
 * leaves the previous round's title in place, which is the right fallback
 * (the title rarely changes between an initial round and a review-feedback
 * fix-up) rather than a bug to guard against.
 */
export function taskCommitTitlePath(sessionsDir: string, taskId: number): string {
  return path.join(sessionsDir, `task-${taskId}.title`);
}

// #761 — Conventional Commits' own spec: type(scope)!: description. `!`
// marks a breaking change; `(scope)` is optional. Intentionally permissive
// on `description` (`.+`) — this validates the STRUCTURE Mullion needs to
// trust the title enough to use it verbatim, not the prose an agent chose.
export const CONVENTIONAL_COMMIT_TITLE_PATTERN =
  /^(feat|fix|chore|docs|refactor|perf|test|build|ci|style|revert)(\([^)]+\))?!?: .+/;
// GitHub itself allows PR titles far longer than this; bounded here to keep
// a malformed/runaway agent write from becoming a wall of text in the PR
// list and the squash-merge commit log, same spirit as a conventional git
// subject line (traditionally ~50-72 chars) without being that strict.
const MAX_COMMIT_TITLE_LENGTH = 100;

/**
 * Validates and trims a worker-supplied PR title read from
 * `taskCommitTitlePath`. Returns `null` for anything that doesn't parse as
 * a Conventional Commits title or exceeds the length bound — the caller
 * (`task-reconciler.ts`) falls back to the raw task title on `null`, one
 * `app.log.warn`, never blocking promotion (see that column's own doc
 * comment, `schema.ts`).
 */
export function parseCommitTitle(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_COMMIT_TITLE_LENGTH) return null;
  // Reject embedded newlines even though the regex's `.` would already stop
  // at the first one — an explicit check reads clearer than relying on that
  // as the reason a multi-line write gets rejected.
  if (trimmed.includes("\n")) return null;
  return CONVENTIONAL_COMMIT_TITLE_PATTERN.test(trimmed) ? trimmed : null;
}

/**
 * The PR title `task-promote.ts` should actually use — an issue title that
 * ALREADY parses as Conventional Commits wins over the worker-supplied
 * `prTitle`, which only kicks in when the issue title itself doesn't parse.
 *
 * This exists because the release-please auto-enable sweep
 * (project-release-please.ts) turns `conventionalCommitTitles` on for a
 * project even when it was previously an explicit `0` — safe only because
 * of this precedence: a repo whose issue titles were already conventional
 * (this repo's own `fix:`/`chore:`/`fix(tasks):` titles, for instance) keeps
 * using them verbatim, and a worker's own guess never has a chance to
 * downgrade a human-written `feat:` to a worker-guessed `chore:`. Without
 * this, auto-enabling for a repo that didn't need it would be a behavior
 * change, not a no-op.
 *
 * Every one of `task.prTitle`'s four read sites in task-promote.ts
 * (createOrRecoverPR's create, its own 422-adopt re-sync, openDraftPRForTask's
 * re-sync, promoteTaskToPR's approve-time re-sync) must route through this,
 * not read `task.prTitle` directly — otherwise a `#782` re-sync round would
 * overwrite a correctly-kept conventional issue title with `task.prTitle` on
 * the very next round.
 */
export function resolvePrTitle(task: { title: string; prTitle: string | null }): string {
  if (parseCommitTitle(task.title) !== null) return task.title;
  return task.prTitle ?? task.title;
}

/** A single anchored review comment — GitHub's own review-comment shape
 * (`path`/`line`/`side`), so `task-github-sync.ts` can pass these straight
 * through to `createPullRequestReview` with no reshaping.
 *
 * `severity` is the one thing that decides the verdict (`deriveVerdict`):
 * `critical`/`warning` block, `suggestion` is applied once with no re-review.
 * `null` (the reviewer gave none, or an unknown word) is treated as a
 * `warning` — it fails safe toward a human-visible `changes-requested`. */
export interface ReviewFinding {
  path: string;
  line: number;
  side: "LEFT" | "RIGHT";
  severity: "critical" | "warning" | "suggestion" | null;
  /** Absent or `null` when the reviewer gave none. A `suggestion` tagged
   * `defect` counts as a `warning` (`effectiveSeverity`). */
  kind?: FindingKind | null;
  body: string;
}

/** The verdict a parsed review carries. `approved-with-suggestions` is an
 * approval whose only findings are suggestions: the worker applies them once
 * and the task does NOT get another review. "inconclusive" (an
 * inconclusive/missing review) is deliberately NOT a member: it's a
 * `task-reconciler.ts`-level fact about the absence of a parseable file,
 * never something `parseReviewFindings` itself returns, so a caller can't
 * accidentally treat "I couldn't tell" as a verdict the agent reached. */
export type ReviewVerdict = "approved" | "approved-with-suggestions" | "changes-requested";

/** `true` for both approving verdicts. Also accepts the legacy `"clean"`
 * (rows written before the rename, in-flight files from an old prompt) so
 * no caller has to remember the alias. One helper, so the auto-approve gate,
 * the merge sweep, the own-thread resolver and the GitHub mapping can never
 * disagree about what counts as an approval. */
export function isApprovingVerdict(v: string | null | undefined): boolean {
  return v === "approved" || v === "approved-with-suggestions" || v === "clean";
}

/** How the reviewer judged an earlier round's finding on this round (a
 * delta review: Hermes's ADDRESSED / STILL OPEN / RE-BROKEN table). */
export interface ReviewDisposition {
  ref: string;
  status: "addressed" | "still-open" | "re-broken";
  evidence: string;
}

/** How one Scope checkbox of the issue fared in the reviewer's check. */
export interface ScopeCheck {
  item: string;
  status: "met" | "partial" | "missing" | "deviated";
  evidence: string;
}

export interface ParsedReviewFindings {
  verdict: ReviewVerdict;
  summary: string;
  findings: ReviewFinding[];
  /** What the reviewer says it actually ran/checked (commands, files read) —
   * rendered as its own "Verified" section. Empty when the reviewer omitted
   * it or (see `structured` below) never wrote JSON at all. */
  verified: string[];
  /** Cross-cutting observations that don't anchor to one file:line — kept
   * distinct from `findings` so they never get force-fit into a fake
   * path/line pair just to have somewhere to go. */
  notes: string[];
  /** What's solid about the change — Hermes-parity "Looks Good" content. */
  looksGood: string[];
  /** The reviewer's disposition for each earlier round's blocking finding.
   * Empty on a first round. A `still-open`/`re-broken` entry forces
   * `changes-requested` whatever `findings` says (`deriveVerdict`). */
  previous: ReviewDisposition[];
  /** The reviewer's verdict on each Scope checkbox of the issue. Empty when it
   * reported none. A `missing`/`partial` entry forces `changes-requested`
   * (`deriveVerdict`); a `deviated` one that cites no declared decision has
   * already been turned into `missing` here. */
  scope: ScopeCheck[];
  /** The reviewer's report on each item of the issue's `## Review focus`
   * section (#2600). Empty when it reported none. A `not-checked` entry also
   * lands in `notes`; no entry changes the verdict by itself. */
  focus: FocusCheck[];
  /** `true` only when `raw` parsed as the JSON contract `buildReviewPrompt`
   * asks for; `false` on the freeform-fallback branch, where `summary` holds
   * the ENTIRE raw file content rather than one verdict sentence.
   * `renderReviewFindingsMarkdown` uses this to decide whether `summary` is
   * safe to wrap in a "**Verdict:**" line and section headings, or must be
   * returned verbatim — see that function's own doc comment. */
  structured: boolean;
}

/**
 * Normalizes one raw findings-array entry, or returns `null` to drop it —
 * Hermes review, PR #733: an LLM routinely emits `"line": "42"` (a numeric
 * string) rather than a bare number, so `line` is coerced through `Number`
 * before validation rather than type-checked as `"number"` outright. Also
 * range-checks to a positive integer: a `0`, negative, or fractional line
 * would later fail as a GitHub inline-comment anchor (`createPullRequestReview`,
 * task-github-sync.ts) — better to drop it here (falling back to the
 * `changes-requested` verdict already keeping a human in the loop) than
 * surface a 422 downstream.
 */
function normalizeReviewFinding(f: unknown): ReviewFinding | null {
  if (f === null || typeof f !== "object") return null;
  const rec = f as Record<string, unknown>;
  if (typeof rec.path !== "string" || rec.path.length === 0) return null;
  if (typeof rec.body !== "string" || rec.body.length === 0) return null;
  const line = typeof rec.line === "string" ? Number(rec.line) : rec.line;
  if (typeof line !== "number" || !Number.isInteger(line) || line <= 0) return null;
  return {
    path: rec.path,
    line,
    side: rec.side === "LEFT" ? "LEFT" : "RIGHT",
    severity: normalizeSeverity(rec.severity),
    kind: normalizeFindingKind(rec.kind),
    body: rec.body,
  };
}

/** Maps a reviewer's severity word onto `critical | warning | suggestion`.
 * The old vocabulary (`blocker`/`major`/`minor`/`nit`) is accepted as an alias
 * so a reviewer still following an older prompt keeps its meaning; anything
 * else is `null`, which `deriveVerdict` treats as a blocking `warning`. */
function normalizeSeverity(raw: unknown): ReviewFinding["severity"] {
  switch (raw) {
    case "critical":
    case "blocker":
    case "major":
      return "critical";
    case "warning":
    case "minor":
      return "warning";
    case "suggestion":
    case "nit":
      return "suggestion";
    default:
      return null;
  }
}

function normalizeDispositions(raw: unknown): ReviewDisposition[] {
  if (!Array.isArray(raw)) return [];
  const out: ReviewDisposition[] = [];
  for (const d of raw) {
    if (d === null || typeof d !== "object") continue;
    const rec = d as Record<string, unknown>;
    if (typeof rec.ref !== "string" || rec.ref.length === 0) continue;
    const status =
      rec.status === "addressed" || rec.status === "still-open" || rec.status === "re-broken"
        ? rec.status
        : null;
    if (status === null) continue;
    out.push({
      ref: rec.ref,
      status,
      evidence: typeof rec.evidence === "string" ? rec.evidence : "",
    });
  }
  return out;
}

/** The line starts a declared decision can be quoted with (the worker prompt's
 * `Decision:` / `Skipped:` / `Deferred:` / `Not run locally:` commit lines). */
const DECLARED_DECISION_RE = /(?:^|[\s"'`(])(?:decision|skipped|deferred|not run locally):/i;

const DECLARATION_MARK_RE = /(?:^|[\s"'`(])(decision|skipped|deferred|not run locally):/gi;
const ISSUE_REF_RE = /#\d+/;

/** A `Skipped:`/`Deferred:` line only counts as a deferral when it names the
 * follow-up issue that tracks the work (`#<number>`): without one the item was
 * dropped, not deferred. Each declaration is judged on its own text, up to the
 * next declaration, so a tracked skip cannot carry an untracked one, and a
 * `Decision:` or `Not run locally:` line (a choice or an unrun check, which need
 * no issue) covers only itself. The parser cannot tell WHICH issue a number
 * names; the reviewer judges that. */
function declaresUntrackedSkip(evidence: string): boolean {
  const marks = [...evidence.matchAll(DECLARATION_MARK_RE)];
  return marks.some((mark, i) => {
    const kind = mark[1]!.toLowerCase();
    if (kind !== "skipped" && kind !== "deferred") return false;
    const from = mark.index! + mark[0].length;
    const to = marks[i + 1]?.index ?? evidence.length;
    return !ISSUE_REF_RE.test(evidence.slice(from, to));
  });
}

function normalizeScope(raw: unknown): ScopeCheck[] {
  if (!Array.isArray(raw)) return [];
  const out: ScopeCheck[] = [];
  for (const c of raw) {
    if (c === null || typeof c !== "object") continue;
    const rec = c as Record<string, unknown>;
    if (typeof rec.item !== "string" || rec.item.length === 0) continue;
    const status =
      rec.status === "met" ||
      rec.status === "partial" ||
      rec.status === "missing" ||
      rec.status === "deviated"
        ? rec.status
        : null;
    if (status === null) continue;
    const evidence = typeof rec.evidence === "string" ? rec.evidence : "";
    // A departure is only a stated decision if the worker declared it: one
    // that cites none is a requirement left undone.
    if (status === "deviated" && !DECLARED_DECISION_RE.test(evidence)) {
      out.push({
        item: rec.item,
        status: "missing",
        evidence: `Reported as deviated without citing a declared decision.${evidence ? ` ${evidence}` : ""}`,
      });
      continue;
    }
    if (status === "deviated" && declaresUntrackedSkip(evidence)) {
      out.push({
        item: rec.item,
        status: "partial",
        evidence: `Skipped or deferred without a follow-up issue (a deferral names it as #<number>). ${evidence}`,
      });
      continue;
    }
    out.push({ item: rec.item, status, evidence });
  }
  return out;
}

/**
 * The verdict, derived from what the reviewer actually found rather than
 * from a field it could write inconsistently with its own findings:
 *
 * 1. an earlier blocker still `still-open`/`re-broken` → `changes-requested`
 *    (an unfixed blocker keeps blocking even if this round forgot to list it);
 * 1b. a Scope item that is `missing`/`partial` → `changes-requested` too, and
 *    so is a `deviated` one whose `evidence` cites no declared decision (it
 *    counts as `missing`), and so is one that only cites a `Skipped:`/`Deferred:`
 *    line naming no follow-up issue (it counts as `partial`). A cited
 *    `deviated` item is a stated decision and does not block by itself;
 * 2. otherwise the highest finding severity decides — any `critical`/`warning`
 *    (or severity-less) finding → `changes-requested`, only `suggestion`s →
 *    `approved-with-suggestions`, no findings → `approved`. A `suggestion`
 *    tagged `defect` counts as a `warning` here (`effectiveSeverity`).
 *
 * `notes`/`looksGood` never count. One exception, fail-safe: a reviewer that
 * wrote `changes-requested` with NO findings gave us nothing to derive from,
 * so its own word stands rather than silently becoming an approval. The
 * exception is deliberately that narrow and asymmetric: when there ARE
 * findings the reviewer's severities are the evidence, so `changes-requested`
 * over only-suggestions findings becomes `approved-with-suggestions` (the
 * reviewer called nothing blocking), while `approved` over a critical finding
 * still blocks. Either disagreement is recorded in `notes`.
 */
export function deriveVerdict(parts: {
  findings: ReviewFinding[];
  previous: ReviewDisposition[];
  scope?: ScopeCheck[];
  claimed: string;
}): ReviewVerdict {
  if (parts.previous.some((d) => d.status !== "addressed")) return "changes-requested";
  if (
    (parts.scope ?? []).some(
      (c) =>
        c.status === "missing" ||
        c.status === "partial" ||
        (c.status === "deviated" &&
          (!DECLARED_DECISION_RE.test(c.evidence) || declaresUntrackedSkip(c.evidence))),
    )
  ) {
    return "changes-requested";
  }
  if (parts.findings.length === 0) {
    return parts.claimed === "changes-requested" ? "changes-requested" : "approved";
  }
  return parts.findings.some((f) => effectiveSeverity(f) !== "suggestion")
    ? "changes-requested"
    : "approved-with-suggestions";
}

/** Normalizes an optional raw string-array field (`verified`/`notes`/
 * `looksGood`) the same tolerant way `findings` is: not an array → `[]`;
 * non-string or empty-string entries dropped rather than rejecting the
 * whole file over one bad entry. */
function normalizeStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((s): s is string => typeof s === "string" && s.length > 0);
}

/**
 * Parses a review agent's findings-file content into a verdict — the
 * load-bearing half of the review contract (`task-reconciler.ts`'s
 * `isUsableSignal`/`shouldAutoReturn` key off the returned `verdict`, not
 * off whether findings are non-empty; see that file's own doc comment on
 * why file-existence was never a safe signal).
 *
 * Tolerant by construction: `raw` comes from an LLM that may ignore the
 * JSON contract `buildReviewPrompt` asks for. Anything that isn't valid
 * JSON matching the expected shape is treated as legacy/freeform findings
 * text — `verdict: "changes-requested"`, the whole string as `summary`,
 * no anchored findings. An agent that ignores the format must never
 * silently read as a clean review: a parse failure defaults to the verdict
 * that keeps a human in the loop, not the one that lets the task glide
 * through.
 */
export function parseReviewFindings(
  raw: string,
  opts: { ignorePrevious?: boolean } = {},
): ParsedReviewFindings {
  const trimmed = raw.trim();
  try {
    const obj: unknown = JSON.parse(trimmed);
    if (
      obj !== null &&
      typeof obj === "object" &&
      CLAIMED_VERDICTS.has((obj as Record<string, unknown>).verdict as string) &&
      typeof (obj as Record<string, unknown>).summary === "string"
    ) {
      const rec = obj as Record<string, unknown>;
      const rawFindings = rec.findings;
      const findings: ReviewFinding[] = Array.isArray(rawFindings)
        ? rawFindings.map(normalizeReviewFinding).filter((f): f is ReviewFinding => f !== null)
        : [];
      // After an APPROVING prior round everything it listed was an optional
      // suggestion, which never blocks — so the parser drops any disposition
      // the reviewer lists anyway, rather than trusting the prompt to have
      // stopped it from forcing `changes-requested` over a skipped nit.
      const previous = opts.ignorePrevious ? [] : normalizeDispositions(rec.previous);
      const claimed = rec.verdict === "clean" ? "approved" : (rec.verdict as string);
      const scope = normalizeScope(rec.scope);
      const verdict = deriveVerdict({ findings, previous, scope, claimed });
      const focus = normalizeFocus(rec.focus);
      const notes = [...focusNotes(focus, findings.length), ...normalizeStringArray(rec.notes)];
      if (verdict !== claimed) {
        // The findings, not the field, decide — but say so, so a human reading
        // the review can see the reviewer's own word disagreed.
        notes.push(`Reviewer wrote "${claimed}"; its findings make this "${verdict}".`);
      }
      return {
        verdict,
        summary: rec.summary as string,
        findings,
        verified: normalizeStringArray(rec.verified),
        notes,
        looksGood: normalizeStringArray(rec.looksGood),
        previous,
        scope,
        focus,
        structured: true,
      };
    }
  } catch {
    // Falls through to the freeform-text branch below — malformed JSON is
    // just another shape of "the agent didn't follow the contract".
  }
  return {
    verdict: "changes-requested",
    summary: trimmed,
    findings: [],
    verified: [],
    notes: [],
    looksGood: [],
    previous: [],
    scope: [],
    focus: [],
    structured: false,
  };
}

/** What a reviewer may write in `verdict`. `clean` is the pre-rename word. */
const CLAIMED_VERDICTS = new Set([
  "clean",
  "approved",
  "approved-with-suggestions",
  "changes-requested",
]);

/** `mode` controls how findings render within a section:
 * - `"bullets"` — today's `- [sev] **path:line** — body` form.
 * - `"count"` — a single `- N finding(s) anchored inline below` line, for
 *   the PR review body where the findings themselves are posted as
 *   GitHub's own anchored inline comments (`task-github-sync.ts`) and must
 *   not ALSO appear as prose in the summary — `autonomous-pr-review` §5. */
function renderFindingsSection(
  heading: string,
  items: ReviewFinding[],
  mode: "bullets" | "count",
): string[] {
  if (items.length === 0) return [`### ${heading}`, "- None", ""];
  const lines =
    mode === "count"
      ? [`- ${items.length} finding(s) anchored inline below`]
      : items.map((f) => `- ${severityPrefix(f)}**${f.path}:${f.line}** — ${f.body}`);
  return [`### ${heading}`, ...lines, ""];
}

/** The "Scope check" section: one line per Scope item with its status. Omitted
 * when the reviewer reported none. */
function renderScopeSection(scope: ScopeCheck[]): string[] {
  if (scope.length === 0) return [];
  return [
    "### Scope check",
    ...scope.map(
      (c) =>
        `- **${c.status}** — ${neutraliseDecisionLine(c.item)}${c.evidence ? `: ${neutraliseDecisionLine(c.evidence)}` : ""}`,
    ),
    "",
  ];
}

function renderTextSection(heading: string, items: string[], omitIfEmpty: boolean): string[] {
  if (items.length === 0) return omitIfEmpty ? [] : [`### ${heading}`, "- None", ""];
  return [`### ${heading}`, ...items.map((s) => `- ${s}`), ""];
}

/** Every real one-sentence `summary` in this file's own test fixtures is
 * under 100 characters; this leaves generous headroom above that before
 * treating a `summary` as the old contract's whole-paragraph shape instead
 * — see `renderReviewFindingsMarkdown`'s own doc comment (Hermes review,
 * PR #992). */
const MAX_STRUCTURED_SUMMARY_LENGTH = 300;

/**
 * Renders a parsed verdict into the markdown body its four consumers post
 * or feed a worker: the PR-review body/comment body (`task-reconciler.ts`),
 * the 422/issue-comment fallback (`task-github-sync.ts`), the persisted
 * `tasks.reviewFindings` column, and the review-feedback re-seed prompt
 * (`buildReviewFeedbackPrompt`). One renderer, three `mode`s, so the four
 * call sites can never drift into different section styling for the same
 * fields (the same reasoning `severityPrefix`'s own doc comment gives for
 * why THAT one piece of styling is centralized).
 *
 * `mode`:
 * - `"comment"` (default) — issue comment, no-anchor PR body, the 422
 *   fallback, and `tasks.reviewFindings`. Findings render as bullets.
 * - `"review-body"` — the PR review body only. Each section with findings
 *   gets its own "N finding(s) anchored inline below" line instead of
 *   `path:line` bullets, since `task-github-sync.ts` posts the findings
 *   themselves as GitHub's own anchored inline comments alongside this body.
 * - `"worker-prompt"` — the review-feedback auto-return re-seed. Only
 *   findings + notes render — no "Looks Good", no "Verified", no `- None`
 *   filler. That prompt's only job is telling the worker what to fix;
 *   praise and empty headings compete with the instruction, not support it.
 *
 * `parsed.structured === false` means the reviewer never wrote the JSON
 * contract `buildReviewPrompt` asks for, so `summary` holds the ENTIRE raw
 * file content, not one verdict sentence (see `parseReviewFindings`'s own
 * doc comment). Wrapping that in a "**Verdict:**" line and section headings
 * would render a multi-kilobyte bold line above four empty sections —
 * instead, return it verbatim in every mode, exactly as before this change.
 * The same escape hatch also fires for a STRUCTURED review whose `summary`
 * is suspiciously long (see `MAX_STRUCTURED_SUMMARY_LENGTH` below): valid
 * JSON in the old contract shape (the whole review dumped into `summary`)
 * still parses as `structured: true`, so length is the only signal left to
 * catch it — but only when `findings`, `verified`, `notes`, `looksGood` and
 * `previous` are all empty; a long `summary` beside any of those is just a
 * wordy verdict line, and the sections still render.
 */
export function renderReviewFindingsMarkdown(
  parsed: ParsedReviewFindings,
  mode: "comment" | "review-body" | "worker-prompt" = "comment",
): string {
  if (!parsed.structured) return parsed.summary;

  const critical = parsed.findings.filter((f) => findingSection(f) === "critical");
  const warnings = parsed.findings.filter((f) => findingSection(f) === "warnings");
  const suggestions = parsed.findings.filter((f) => findingSection(f) === "suggestions");

  if (mode === "worker-prompt") {
    const lines: string[] = [parsed.summary, ""];
    for (const f of parsed.findings) {
      lines.push(`- ${severityPrefix(f)}**${f.path}:${f.line}** — ${f.body}`);
    }
    for (const d of parsed.previous) {
      if (d.status !== "addressed") {
        lines.push(
          `- **${d.ref}** is still ${d.status === "re-broken" ? "broken" : "open"}${d.evidence ? `: ${d.evidence}` : ""}`,
        );
      }
    }
    for (const c of parsed.scope) {
      if (c.status === "missing" || c.status === "partial") {
        lines.push(
          `- Scope item ${c.status === "partial" ? "only partly done" : "not done"}: **${c.item}**${c.evidence ? ` — ${c.evidence}` : ""}`,
        );
      }
    }
    for (const n of parsed.notes) lines.push(`- ${n}`);
    return lines.join("\n").trimEnd();
  }

  // Hermes review, PR #992 — `structured` only means `raw` parsed as the
  // JSON shape; it says nothing about whether the reviewer actually kept
  // `summary` to the one-sentence verdict `buildReviewPrompt` now asks for
  // (the OLD contract asked for the whole review in this one field, and
  // that shape still parses cleanly). Past this length, `summary` no longer
  // looks like "one sentence" — render it verbatim rather than wrap a
  // paragraph in "**Verdict:**" above four empty "- None" sections. Only
  // when nothing else is populated, though: a reviewer that filled in
  // findings/verified/looksGood/etc. used the new contract and just wrote a
  // long sentence, and dropping those arrays would lose the review.
  const hasOtherStructure =
    parsed.findings.length > 0 ||
    parsed.verified.length > 0 ||
    parsed.notes.length > 0 ||
    parsed.looksGood.length > 0 ||
    parsed.scope.length > 0 ||
    parsed.focus.length > 0 ||
    parsed.previous.length > 0;
  if (parsed.summary.length > MAX_STRUCTURED_SUMMARY_LENGTH && !hasOtherStructure) {
    return parsed.summary;
  }

  const findingsMode = mode === "review-body" ? "count" : "bullets";
  const verdictLabel =
    parsed.verdict === "approved"
      ? "approved"
      : parsed.verdict === "approved-with-suggestions"
        ? "approved with suggestions"
        : "changes requested";
  // Hermes review, PR #992 — an empty `summary` (the reviewer left it
  // blank) must not leave a dangling " — " with nothing after it.
  const summarySuffix = parsed.summary ? ` — ${parsed.summary}` : "";

  const lines: string[] = [`**Verdict:** ${verdictLabel}${summarySuffix}`, ""];
  if (parsed.previous.length > 0) {
    lines.push(
      "### Earlier findings",
      ...parsed.previous.map(
        (d) => `- **${d.ref}** — ${d.status}${d.evidence ? `: ${d.evidence}` : ""}`,
      ),
      "",
    );
  }
  lines.push(...renderFindingsSection("Critical", critical, findingsMode));
  lines.push(...renderFindingsSection("Warnings", warnings, findingsMode));
  lines.push(...renderFindingsSection("Suggestions", suggestions, findingsMode));
  lines.push(...renderTextSection("Verified", parsed.verified, /* omitIfEmpty */ true));
  lines.push(
    ...renderTextSection(
      "Notes",
      parsed.notes.map((n) => (n.startsWith(FOCUS_NOTE_PREFIX) ? neutraliseDecisionLine(n) : n)),
      /* omitIfEmpty */ true,
    ),
  );
  lines.push(...renderScopeSection(parsed.scope));
  lines.push(...renderFocusSection(parsed.focus));
  lines.push(...renderTextSection("Looks Good", parsed.looksGood, /* omitIfEmpty */ false));
  return lines.join("\n").trimEnd();
}

/**
 * The reject re-seed's prompt (`routes/tasks.ts`).
 *
 * Used when the previous session is gone or had to be replaced (it was
 * busy/blocked, or took no prompt) — a COMPLETELY fresh agent with no memory
 * of the task, which is why the task spec is included here: the pre-existing
 * prompt sent only the feedback text, so a re-seeded agent was told "this was
 * rejected, here's why" about work it had never seen and a spec it had never
 * read. A still-live worker already has all of that and gets
 * `buildRejectFollowUpPrompt` instead.
 */
export function buildRejectPrompt(
  opts: WorkerPreambleOptions & { feedback: string | null },
): string {
  const preamble = buildTaskMasterPreamble(opts);
  const rejection = opts.feedback
    ? `A human reviewed this task and requested changes:\n\n${opts.feedback}`
    : "A human reviewed this task and asked for more work on it.";
  return `${preamble}${SECTION_BREAK}${rejection}${SECTION_BREAK}${taskSpec(opts.task)}`;
}

/**
 * The reject prompt for a worker that is still running (`routes/tasks.ts`):
 * it already has the spec, the preamble and its own context, so it gets only
 * the feedback and the two things a new round must not forget — the branch
 * the work lives on, and that ending the turn is what sends it back to review.
 */
export function buildRejectFollowUpPrompt(opts: {
  branchName: string;
  feedback: string | null;
  commitTitlePath?: string;
}): string {
  const rejection = opts.feedback
    ? `A human reviewed this task and requested changes:\n\n${opts.feedback}`
    : "A human reviewed this task and asked for more work on it.";
  const lines = [
    rejection,
    "",
    `Keep working on ${opts.branchName} in the same worktree: address the feedback, re-run the`,
    "repo's verification gate, and commit. Ending your turn sends the task back to review.",
  ];
  if (opts.commitTitlePath) {
    lines.push(
      `Rewrite the pull request title in ${opts.commitTitlePath} only if its type should change.`,
    );
  }
  return lines.join("\n");
}

/**
 * CI signal for the PR head commit the reviewer is about to look at —
 * `task-reconciler.ts`'s `processPendingReviewSpawns` resolves this (via
 * `github.ts`'s `fetchRunsForHead`/`computeCiStatus`) before spawning, so
 * the reviewer sees real pass/fail results instead of running before CI even
 * starts (the gap a live Task Master run against branchdam #213782 exposed:
 * the reviewer posted "no findings" 26s before a real golangci-lint failure
 * landed). `note` carries why a non-terminal signal was accepted anyway — a
 * wait-deadline timeout or a lookup failure — so the reviewer knows to trust
 * its own read of the diff over an absent or stale check.
 */
export interface ReviewCiInfo {
  headSha: string;
  /** The PR's base branch, for the head-divergence report. Not rendered. */
  baseRef?: string;
  status: "success" | "failure" | "in_progress" | null;
  runs: { name: string; conclusion: string | null; htmlUrl: string }[];
  note?: string;
}

/** Renders `ReviewCiInfo` into the paragraph `buildReviewPrompt` hands the
 * reviewer. Deliberately terse for `success`/`null` (nothing to act on);
 * `failure` gets an explicit instruction, since that's the one status this
 * whole mechanism exists to surface as a finding. */
export function renderCiSummary(ci: ReviewCiInfo): string {
  const shortSha = ci.headSha.slice(0, 7);
  const suffix = ci.note ? ` (${ci.note})` : "";

  if (ci.status === null) {
    return (
      `CI status on this PR's head commit ${shortSha} could not be determined${suffix || " (no runs, or the lookup failed)"} — ` +
      "review the diff without it."
    );
  }

  const lines = [`CI on this PR's head commit ${shortSha} is ${ci.status.toUpperCase()}${suffix}:`];
  for (const run of ci.runs) {
    lines.push(`  - ${run.name} — ${run.conclusion ?? "pending"} — ${run.htmlUrl}`);
  }
  if (ci.status === "failure") {
    lines.push(
      "",
      "A failing check is a finding. Read its log before concluding it is unrelated to",
      "this diff, and write it up with the file and line the failure names.",
    );
  }
  return lines.join("\n");
}

/**
 * The tool-turn limit of the external (Hermes) review bot. It must match
 * `hermes_review_bot_max_turns` in the ansible-playbooks repo, which Mullion
 * cannot read — change both together. A run that exhausts it ends `failed`.
 */
export const HERMES_REVIEW_TURN_BUDGET = 150;

/** The budget paragraph a `reply` review's prompt carries (see
 * `HERMES_REVIEW_TURN_BUDGET`). */
export function renderHermesTurnBudget(hasCi: boolean): string {
  return [
    `You have a limited budget of about ${HERMES_REVIEW_TURN_BUDGET} tool turns for this review.`,
    ...(hasCi ? ["Rely on the PR's CI result above instead of re-running full test suites."] : []),
    "Review the diff in priority order (correctness and invariants first, style last). Emit the",
    "findings JSON before the budget runs out, even if the review is incomplete, and mark",
    'any area you did not get to as "not-checked" rather than leaving it out.',
  ].join("\n");
}

/** Renders `buildReviewPrompt`'s `roundsRemaining` option into the paragraph
 * that follows the findings-shape instructions. Two deliberate wording
 * choices, both load-bearing:
 *
 * - Never calls this a "review budget" — `tasks.autoReturnRounds` is shared
 *   with the red-CI and PR-comment-review auto-return triggers
 *   (task-reconciler.ts), so it may already be partly spent for reasons
 *   this review had nothing to do with.
 * - The zero case is worded to guard against the obvious misreading ("no
 *   rounds left, so the verdict doesn't matter"). It's the opposite: at
 *   zero, a "changes-requested" verdict still posts as a gating
 *   REQUEST_CHANGES a human reads (docs/tasks-internals.md's Task -> PR
 *   promotion section), so under-reporting here has no automatic fix-up round to
 *   fall back on.
 */
function renderRoundsRemaining(roundsRemaining: number): string {
  if (roundsRemaining > 0) {
    return [
      `This task has ${roundsRemaining} automatic fix-up round(s) left — a backstop`,
      "shared with a red CI check or an unresolved PR review comment, not a budget",
      "to ration. Judge each finding by its severity alone: only a critical or",
      "warning finding sends the task back; suggestions are applied once without",
      "another review.",
    ].join("\n");
  }
  return [
    "This task has no automatic fix-up rounds left, so nothing you write goes",
    "back to the worker — a human reads it instead. That is a reason to report",
    "everything you found, not to soften the verdict.",
  ].join("\n");
}

/** The always-on review method (#2372). Lives in the prompt, not only in the
 * `task-reviewer` skill: the review step has one task, so the method must be
 * applied whether or not the agent opens the skill. Placed BEFORE the CI
 * summary so CI does not anchor the review on whatever CI already reports. */
const REVIEW_METHOD_LINES = [
  "How to review — apply this to every review:",
  "- Read each changed file in full, not only the diff hunk.",
  "- For each changed function or exported symbol, find its callers and the",
  "  invariants it relies on. AGENTS.md and any repo skill it points to (for this",
  "  repo, .claude/skills/mullion-review-invariants/SKILL.md) are the repo's own",
  "  checklist.",
  "- Judge the diff and the commits, not the pull request's own metadata. The",
  "  worker cannot edit the PR description or its draft state (Mullion owns both),",
  "  and CI that skips draft PRs has not run yet. A missing PR-description section",
  "  or an unrun draft-only check is at most a suggestion, even when the issue or",
  "  the repo's AGENTS.md asks for it; the worker's `Decision:` and `Not run",
  "  locally:` lines are its PR notes.",
  "- Review against correctness (edge cases, error paths, concurrency), security,",
  "  testing, performance and docs.",
  "- Verify before you flag: re-read the head-side code and grep for the claim",
  "  you are about to make.",
  "- Check the diff against the issue's Scope: for every Scope checkbox of the",
  "  task, find the code or test that satisfies it, and check that nothing listed",
  "  under Out of scope was done. Report each Scope item in `scope`.",
  "- For every new exported symbol, option, field or flag the diff adds, grep for",
  "  who sets it and who reads it. One with no producer or no consumer is defined",
  "  but not wired: report it as a suggestion anchored on its definition.",
  '- When the change is meant to apply to "every place that does X", grep for the',
  "  other places that do X: a match the diff left untouched is a suggestion.",
  "",
];

/**
 * The review agent's prompt (`task-reconciler.ts`).
 *
 * Keeps the original first sentence verbatim — the review agent is not
 * expected to make changes, and that framing is load-bearing (agy's own
 * global `agentMode: "plan"`, for instance, makes it incapable of changes
 * regardless). It is no longer purely advisory, though: a "changes-requested"
 * verdict can now drive one bounded `reviewing -> in_progress` round back to
 * the worker (see task-reconciler.ts's review-feedback loop) before a human
 * reviews again — see docs/tasks-internals.md's Task → PR promotion section. Keeps
 * the one hazard the original prompt already warned about: the reviewer
 * runs in the WORKER's own worktree, not a copy, so anything it writes
 * there (other than the findings file below, which lives outside it)
 * dirties the tree and blocks the human's approve via `task-promote.ts`'s
 * `dirty-tree` refusal.
 *
 * The reviewer is told to ALWAYS write the findings file, as JSON with an
 * explicit `verdict` — see `parseReviewFindings`'s own doc comment for why
 * "the agent wrote nothing" can no longer mean "clean": a missing file
 * (crash, killed session, an agent that ignored this instruction entirely)
 * used to ingest as a confident "no findings" with no way to tell it apart
 * from a genuine clean review. `task-reconciler.ts` now treats a missing
 * file as inconclusive instead, and this contract is what makes a real
 * "clean" verdict distinguishable from that.
 */
export function buildReviewPrompt(opts: {
  task: TaskPromptTask;
  /** Required for `workspace: "worktree"` (the default). */
  worktreePath?: string;
  /** Required for `output: "file"` (the default). */
  findingsPath?: string;
  /** Where the findings go: a file the reviewer writes (default), or the
   * reviewer's reply (an external reviewer, e.g. Hermes, that has no access
   * to Mullion's filesystem). */
  output?: "file" | "reply";
  /** Where the code is: the worker's own worktree (default), or a repository
   * the reviewer clones itself. `"clone"` requires `remote`. */
  workspace?: "worktree" | "clone";
  /** The pull request to review; required for `workspace: "clone"`. */
  remote?: { owner: string; repo: string; headSha: string; baseSha?: string; prNumber: number };
  /** Omitted for an issue-only task (no PR to check CI on) or when the
   * reconciler couldn't resolve one before its wait deadline — see
   * `ReviewCiInfo`'s own doc comment. */
  ci?: ReviewCiInfo;
  /** `resolveMaxAutoReturnRounds(project) - task.autoReturnRounds`, clamped
   * to a minimum of 0 — computed once by `spawnReviewAgentNow` at spawn
   * time, since that's where both operands already live. Optional so every
   * existing call site keeps compiling; omit only for a caller with no
   * access to the task/project rows (there are none today, but nothing
   * requires this to be threaded through everywhere at once). Deliberately
   * NOT called a "review budget" in the rendered text below —
   * `autoReturnRounds` is shared with the red-CI and PR-comment auto-return
   * triggers (task-reconciler.ts), so it may already be partly spent for
   * reasons this review had nothing to do with. */
  roundsRemaining?: number;
  /** Set from the second review on: the commit the previous review covered
   * and what it found, so this round is a DELTA review (new findings only
   * from `reviewedSha..HEAD`, plus a disposition for each earlier finding).
   * Omitted on a first review. */
  priorRound?: { reviewedSha: string | null; findings: string; approved?: boolean };
  /** The worker's `Decision:` / `Skipped:` / `Deferred:` / `Not run locally:`
   * commit-body lines (`task-decisions.ts`), already redacted and capped. */
  declaredDecisions?: string[];
}): string {
  const output = opts.output ?? "file";
  const workspace = opts.workspace ?? "worktree";
  const { remote } = opts;
  if (workspace === "clone" && !remote) {
    throw new Error('buildReviewPrompt: workspace "clone" requires `remote`');
  }
  if (workspace === "worktree" && !opts.worktreePath) {
    throw new Error('buildReviewPrompt: workspace "worktree" requires `worktreePath`');
  }
  if (output === "file" && !opts.findingsPath) {
    throw new Error('buildReviewPrompt: output "file" requires `findingsPath`');
  }
  const reply = output === "reply";
  // A clone has no HEAD worth naming: the reviewer checks out exactly this commit.
  // The round's delta base: a clone names the commit it was dispatched against.
  const deltaBase =
    (workspace === "clone" ? remote?.baseSha : undefined) ?? opts.priorRound?.reviewedSha ?? null;
  const headRef = workspace === "clone" && remote ? remote.headSha : "HEAD";
  const workspaceLines =
    workspace === "clone" && remote
      ? [
          `Clone ${remote.owner}/${remote.repo} and check out exactly ${remote.headSha}. This is`,
          "read-only: do not push, post or comment anywhere, and do not change any",
          "file outside your own scratch clone.",
          "",
        ]
      : [
          `You are running inside the worker's own git worktree at ${opts.worktreePath} —`,
          "not a copy. Do not create or modify any file here: an untracked or modified",
          "file blocks the human's approval of this task.",
          "",
        ];
  const outputLines = reply
    ? [
        "Reply with only the JSON object below as your final message — no prose and no",
        "code fences. Mullion reads your reply as the review. Shape:",
        "",
      ]
    : [
        `Always write your findings to ${opts.findingsPath} — that path is outside`,
        "the worktree, so writing it does not block approval. Write it ATOMICALLY:",
        `write the JSON to ${opts.findingsPath}.tmp first, then move/rename that to`,
        `${opts.findingsPath} as your LAST step — never write the final path`,
        "directly. Mullion may read this file mid-write otherwise, and a",
        "half-written JSON body is worse than a missing file: it can be misread",
        "as a real, if malformed, verdict. Shape:",
        "",
      ];
  const preamble = [
    "Review this task's diff. You are not expected to make changes.",
    "",
    ...workspaceLines,
    ...REVIEW_METHOD_LINES,
    ...(opts.ci
      ? [
          renderCiSummary(opts.ci),
          "That summary is authoritative for what CI covers. Do not re-run the full",
          "lint, typecheck or test suites; run only targeted checks CI does not run (a",
          "test the diff adds, a repro of a defect you suspect).",
          "",
        ]
      : []),
    ...(opts.declaredDecisions && opts.declaredDecisions.length > 0
      ? [
          "Declared by the worker (judge them, do not take them as given):",
          ...opts.declaredDecisions.map((d) => `- ${d}`),
          "",
        ]
      : []),
    ...reviewFocusPromptLines(parseReviewFocus(opts.task.body)),
    ...outputLines,
    "{",
    '  "verdict": "approved" | "approved-with-suggestions" | "changes-requested",',
    '  "summary": "one sentence: your overall verdict, nothing more",',
    '  "findings": [',
    '    { "path": "relative/file/path", "line": 42, "side": "RIGHT",',
    '      "severity": "critical" | "warning" | "suggestion",',
    '      "kind": "defect" | "test" | "docs" | "nit",',
    '      "body": "the defect and the concrete fix" }',
    "  ],",
    '  "previous": [',
    '    { "ref": "path:line of an earlier finding", "status": "addressed" | "still-open" | "re-broken",',
    '      "evidence": "the commit or the command you re-ran" }',
    "  ],",
    '  "scope": [',
    '    { "item": "a Scope checkbox of the issue",',
    '      "status": "met" | "partial" | "missing" | "deviated",',
    '      "evidence": "the code or test that satisfies it, or the declared decision" }',
    "  ],",
    '  "focus": [',
    '    { "item": "a Review focus bullet of the issue",',
    '      "status": "clear" | "finding" | "not-checked",',
    '      "evidence": "what you examined, or the finding it corresponds to" }',
    "  ],",
    '  "verified": ["what you actually ran/checked, e.g. the exact commands"],',
    '  "notes": ["cross-cutting observations that do not anchor to one line"],',
    '  "looksGood": ["what is solid about this change"]',
    "}",
    "",
    "`previous`/`scope`/`focus`/`verified`/`notes`/`looksGood` are all optional",
    "arrays — omit any that don't apply, but keep `summary` to one sentence: the",
    "detail belongs in `verified`, not folded into `summary`.",
    "",
    "`scope` has one entry per Scope checkbox. `missing` and `partial` send the task",
    "back. `deviated` means the diff departs from the item on purpose: its evidence",
    "must quote the worker's declared decision (a `Decision:`, `Skipped:`,",
    "`Deferred:` or `Not run locally:` line) — a `deviated` entry that cites none is",
    "treated as `missing`, and a declared decision you disagree with is a finding.",
    "A `Skipped:` or `Deferred:` line only counts when it names the follow-up issue",
    "that tracks the work (`#<number>`); one that names none is treated as `partial`.",
    "A `Decision:` line that says an issue could not be filed (issues disabled, no",
    "permission) is a claim to check, not a fact: if you can disprove it, that is a",
    "finding.",
    "",
    "Severity is what decides the outcome, so assign it honestly:",
    "- critical — security, data loss, a crash, or broken core behavior.",
    "- warning — a defect or missed case that must be fixed before this merges. A",
    "  defect you can state as a concrete failing scenario (the input or state, then",
    "  the wrong output or crash) is a warning even if you found it by reading and",
    "  did not reproduce it; say in the body how you established it.",
    "- suggestion — a preference, a refactor idea, a style point, or a genuinely",
    "  speculative concern you cannot turn into a failing scenario.",
    "Any critical or warning finding sends the task back to the worker and earns",
    "another review. If you only have suggestions the work is APPROVED: the worker",
    "applies them once and nobody reviews that again — so do not hold back a real",
    "defect as a suggestion, and do not inflate a preference into a warning. Mullion",
    "derives the final verdict from your findings, so keep `verdict` consistent",
    "with them.",
    "",
    ...FINDING_KIND_PROMPT_LINES,
    "",
    ...(reply
      ? [
          "An unparseable reply is treated as an inconclusive review, never as",
          '"approved" — a well-formed reply is what lets a genuinely clean review be',
          "told apart from one that crashed or was cut off before reporting anything.",
          "",
        ]
      : [
          "A missing or unparseable file is treated as an inconclusive review, never as",
          '"approved" — writing the file is what lets a genuinely clean review be told',
          "apart from one that crashed or was killed before reporting anything.",
          "",
        ]),
    'Every entry in "findings" must be a real file:line in this diff: a finding',
    'is an inline anchored comment, never prose citing "file:42" inside the',
    '"summary" or "notes" fields.',
    "",
    "Write findings as clear, actionable instructions, not just observations: they",
    "may be sent back to the worker automatically to act on.",
    "",
    ...(opts.priorRound
      ? [
          "This is a FOLLOW-UP review, not a fresh one. An earlier review found:",
          "",
          opts.priorRound.findings,
          "",
          ...(deltaBase
            ? [
                `Review \`git diff ${deltaBase}..${headRef}\` for NEW findings, and do`,
                `not re-file the earlier ones as new. Still check the final ${headRef} for`,
                "regressions — a fix can re-break something earlier in the PR.",
              ]
            : ["Do not re-file the earlier findings as new ones."]),
          ...(opts.priorRound.approved
            ? [
                "That review APPROVED the work: everything above was an optional suggestion,",
                "which the worker was free to skip. List NONE of it in `previous` — an",
                "unapplied suggestion never blocks. Review only what changed since.",
              ]
            : [
                "In `previous`, give every earlier critical or warning finding a status —",
                "addressed (with the evidence), still-open, or re-broken — re-running",
                "whatever showed the defect rather than re-reading the diff. One that is",
                "not fixed keeps its severity and keeps the verdict at changes-requested.",
                "Earlier suggestions are not tracked: leave them out of `previous`. One",
                "marked `suggestion → warning` is a warning here, not a suggestion: give",
                "it a status.",
              ]),
          "Re-check only the Scope items the earlier review reported as `missing` or",
          "`partial`, but still confirm the final state of the branch. Likewise re-check",
          "only the `focus` items the earlier review reported as `finding` or `not-checked`.",
          "A NEW problem in code this round did not change, which the earlier review",
          "could have raised, blocks only if it is critical; otherwise it is a",
          "suggestion. Likewise a problem that already exists on the base branch.",
          ...FINDING_KIND_FOLLOW_UP_LINES,
          "",
        ]
      : []),
    // Omitted for an unlimited project (Infinity): there is no backstop to
    // describe, and "Infinity rounds left" would only confuse the reviewer.
    ...(opts.roundsRemaining !== undefined && Number.isFinite(opts.roundsRemaining)
      ? [renderRoundsRemaining(opts.roundsRemaining), ""]
      : []),
    ...(reply ? [renderHermesTurnBudget(!!opts.ci), ""] : []),
    ...(reply
      ? []
      : [
          "Report your findings in this session too, in plain language — the JSON file",
          "is what Mullion reads; this is for a human reading your transcript.",
          "",
          "End your turn and stay running once you are done. Ending your turn is what",
          "signals your review is complete; do NOT run `exit` or `/quit` — a review",
          "session that exits on its own is treated the same as one that crashed.",
        ]),
  ].join("\n");
  return `${preamble}${SECTION_BREAK}Task: ${taskSpec(opts.task)}`;
}

/**
 * The red-CI auto-return prompt (`attemptReturnRedCiToWorker`, #755),
 * sent when a check or workflow fails on a task's PR after it reached
 * "reviewing". The worker gets the check details or failed workflow links
 * and can inspect the run in GitHub Actions. Like `buildRejectPrompt` and
 * `buildReviewFeedbackPrompt`, it carries the task spec. The return runs once
 * `reseedTaskIfSessionExited` decides the previous session is gone, so it
 * may be a completely fresh one with no memory of the task.
 */
export function buildCiFailurePrompt(
  opts: WorkerPreambleOptions & {
    ci: ReviewCiInfo;
    /** The red check runs on the head, required or not — Actions runs are in
     * `ci`, but a check from another app (codecov/patch) is only here. */
    failingChecks?: { name: string; detail?: string; url?: string }[];
    /** Failed Actions runs that triggered the return when no check run was red. */
    failingWorkflows?: ReviewCiInfo["runs"];
    /** Set when the task's approval is carried through this fix (no
     * re-review): where the worker writes a line to ask for one anyway. */
    rereviewRequestPath?: string;
    /** Where the worker declares that a red check cannot be fixed from this PR
     * (`taskCiUnfixablePath`, keyed by this head). */
    ciUnfixablePath?: string;
  },
): string {
  const preamble = buildTaskMasterPreamble(opts);
  const checks =
    opts.failingChecks && opts.failingChecks.length > 0
      ? `Failing checks:\n${opts.failingChecks
          .map((c) => `- ${c.name}${c.detail ? ` — ${c.detail}` : ""}${c.url ? ` — ${c.url}` : ""}`)
          .join(
            "\n",
          )}\n\nA check that is not required for merging still counts: Mullion holds the merge while it is red, so fix every one your diff can fix (for a coverage check, add tests for the uncovered lines).\n\n`
      : "";
  // When the Actions runs are all green the red check is not one of them (it
  // was reached through GitHub's `unstable` merge state): printing "CI ... is
  // SUCCESS" straight above the failing-check list told the worker the opposite
  // of why it was returned.
  // Likewise for `null` (Actions disabled, or its lookup failed): "could not be
  // determined ... review the diff without it" above a failing-check list
  // would tell the worker to ignore the one thing it was returned for.
  const hasFailingChecks = opts.failingChecks !== undefined && opts.failingChecks.length > 0;
  const failingWorkflows = opts.failingWorkflows ?? [];
  const workflowOnly = failingWorkflows.length > 0;
  const actionsSummary = workflowOnly
    ? `Failed workflow runs on this PR's head commit ${opts.ci.headSha.slice(0, 7)}:\n${failingWorkflows
        .map((run) => `- ${run.name} — ${run.conclusion} — ${run.htmlUrl}`)
        .join("\n")}`
    : hasFailingChecks && opts.ci.status === "success"
      ? `All GitHub Actions runs on this PR's head commit ${opts.ci.headSha.slice(0, 7)} are green; the failing check below is from another app.`
      : hasFailingChecks && opts.ci.status === null
        ? `GitHub Actions gave no signal for this PR's head commit ${opts.ci.headSha.slice(0, 7)}; the failing check below is the one to fix.`
        : renderCiSummary(opts.ci);
  const failureKind = workflowOnly ? "workflow" : "check";
  const failure =
    `A CI ${failureKind} failed on this task's PR after it reached review.\n\n${actionsSummary}\n\n${checks}` +
    (workflowOnly
      ? "Pull the latest changes and inspect the failed run in GitHub Actions for validation or startup errors. Fix the cause if this PR can address it, then commit and finish again. "
      : "Pull the latest changes, read the failing check's log, and fix it — then commit and finish again. ") +
    "Mullion pushes the branch itself when you do; do not `git push`." +
    (opts.ciUnfixablePath
      ? "\n\nSome failures cannot be fixed from this PR: an upstream advisory with no patched " +
        "release, an outside service that is down, a check that is red on the base branch too. " +
        "For those, do not push a workaround and do not disable, skip or loosen the check. " +
        `Write one short paragraph naming the ${failureKind} and saying why to ${opts.ciUnfixablePath} ` +
        "(outside the worktree, so it does not dirty it), then finish your turn. Mullion will " +
        "stop re-running it and tell a human exactly what you wrote. Use this only when no " +
        "change to this PR could fix the check. A flaky run is not unfixable: when the failure " +
        "is in code your diff does not touch and looks like the runner, not the code (empty " +
        "output, a lost or cancelled runner, console or network errors from the machine), " +
        "finish without a change and without writing that file. " +
        "If the cause is outside this PR (on the base branch, or a defect in code you did not touch), " +
        'first search the open issues for it (`gh issue list --search "<the check or error>" --state open`). ' +
        "If one tracks it, cite it; otherwise file one with `gh issue create`, written the way the " +
        "`mullion-taskmaster-issues` skill describes (a `type(scope): summary` title with a scope from the repo's " +
        (opts.issueLabel
          ? `vocabulary, \`--label ${opts.issueLabel}\``
          : "vocabulary, the repo's Task Master label") +
        ", and do not attach it as a sub-issue of this task's issue). Then end the paragraph with `Tracked in #N`, " +
        "using that issue's number. Mullion parks the task on that issue and resumes it by itself once " +
        "the issue closes as completed, so it must be the cause, not a general topic. If you cannot " +
        "file one, say so in the paragraph and leave out `Tracked in`; the task is then parked for a human. " +
        (workflowOnly
          ? "Mullion parks the task for a human if the workflow still fails on this commit."
          : "Mullion re-runs the failed jobs itself and only then asks a human.")
      : "") +
    (opts.rereviewRequestPath
      ? "\n\nThis work was already reviewed and approved, and a fix for CI is not " +
        "reviewed again. If your fix grew past a small change and genuinely needs " +
        `a second pair of eyes, write a line saying why to ${opts.rereviewRequestPath} ` +
        "(outside the worktree, so it does not dirty it) and it will be reviewed."
      : "");
  return `${preamble}${SECTION_BREAK}${failure}${SECTION_BREAK}${taskSpec(opts.task)}`;
}

/**
 * The review-feedback auto-return's prompt (`task-reconciler.ts`) — the
 * review agent's own findings, delivered the same way a human's reject
 * feedback is (`buildRejectPrompt`), since the worker doesn't need to know
 * WHO sent it back, only what to fix. Always carries the task spec, same
 * reasoning as `buildRejectPrompt`: this only actually reaches an agent
 * once `reseedTaskIfSessionExited` (`task-reseed.ts`) decides the previous
 * session is gone, so it may be a completely fresh one with no memory of
 * the task.
 */
export function buildReviewFeedbackPrompt(
  opts: WorkerPreambleOptions & { findings: string },
): string {
  const preamble = buildTaskMasterPreamble(opts);
  const feedback = `An automated review of your work found the following:\n\n${opts.findings}`;
  return `${preamble}${SECTION_BREAK}${feedback}${SECTION_BREAK}${taskSpec(opts.task)}`;
}

/**
 * The suggestions round's prompt (`task-reconciler.ts`) — sent when the
 * review APPROVED the work and left only suggestions. Unlike
 * `buildReviewFeedbackPrompt`, nothing here is a defect: the worker applies
 * what it agrees with and skips (and says why) what it doesn't, and is told
 * up front that no one reviews the result, which is what keeps this from
 * becoming another round of nits.
 */
export function buildSuggestionsPrompt(
  opts: WorkerPreambleOptions & { suggestions: string; rereviewRequestPath: string },
): string {
  const preamble = buildTaskMasterPreamble(opts);
  const body = [
    "An automated review APPROVED your work and left only suggestions:",
    "",
    opts.suggestions,
    "",
    "Apply the ones you agree with. Skip any you judge wrong or out of scope, and",
    "say why in your final message. Keep each change small and do not widen the",
    "scope of this task. Run the repo's verification gate again before you commit.",
    "",
    "Nobody will review this round — it goes straight to CI and the approve gates —",
    "so make each change something you are confident in. If a change grew past a",
    "small suggestion and genuinely needs a second pair of eyes, write a line",
    `saying why to ${opts.rereviewRequestPath} (outside the worktree, so it does not`,
    "dirty it) and it will be reviewed. Do not do that for ordinary suggestions.",
  ].join("\n");
  return `${preamble}${SECTION_BREAK}${body}${SECTION_BREAK}${taskSpec(opts.task)}`;
}

/** The files a mechanical rebase stopped on, as the prompt reports them. */
export interface RebaseConflictInfo {
  paths: string[];
  /** The subset that is generated output (a head containing "Code generated"). */
  generated?: string[];
}

/**
 * The rebase hints both conflict prompts share: the conflicted paths when
 * known, the rule for a generated file, and the migration-number check. A
 * conflict is always resolved by rebasing, never by merging the base branch in.
 */
function rebaseConflictHints(baseRef: string, conflicts?: RebaseConflictInfo): string {
  const listed = conflicts?.paths ?? [];
  const generated = conflicts?.generated ?? [];
  const paths =
    listed.length > 0
      ? `The rebase stopped on: ${listed.map((p) => `\`${p}\``).join(", ")}.\n\n`
      : "";
  const generatedNote =
    generated.length > 0
      ? `These conflicted files are generated ("Code generated" in their header): ${generated
          .map((p) => `\`${p}\``)
          .join(", ")}. Do not hand-merge them: resolve the source they are generated from, ` +
        "then regenerate them with the repo's generator.\n\n"
      : "";
  return (
    paths +
    generatedNote +
    'Any file whose header says "Code generated" is generated output: resolve its source, ' +
    "regenerate it with the repo's generator, and do not hand-merge it.\n\n" +
    "After the rebase, check for duplicate numeric prefixes in migration directories: " +
    `\`git ls-tree --name-only origin/${baseRef} <migrations dir>/\` against the same on your branch ` +
    "(and `git ls-tree --name-only HEAD <migrations dir>/`). If your branch's migration number " +
    "is now taken on the base, renumber your migration(s) past the base's highest.\n\n" +
    "Never merge the base branch into this branch: always rebase, so history stays linear and " +
    "the diff holds only this task's own changes."
  );
}

/** A rebase started while signing was on keeps that choice in its own
 * `gpg_sign_opt` file, which `commit.gpgsign=false` does not override (#4378). */
const REBASE_SIGNING_HINT =
  "If signing fails on `git rebase --continue`, run `git rebase --abort` and start the rebase " +
  "again.";

/**
 * The auto-rebase worker's prompt (`task-reconciler.ts`'s `attemptAutoRebase`,
 * #758) — sent when a `done` task's PR has a real conflict with its base
 * branch. Unlike every other prompt this module builds, this one must
 * countermand THREE lines of `buildTaskMasterPreamble` explicitly rather
 * than just add to it:
 *
 * - "Do not switch, rebase onto, or create another branch" is about branch
 *   IDENTITY (so Mullion can find `branchName` to push it) — replaying
 *   `branchName`'s own commits onto a newer base via `git rebase` keeps the
 *   worker on the same branch the whole time, so it doesn't actually violate
 *   that rule, but it reads like it might, so this spells out why it doesn't.
 * - "Mullion pushes the branch... do not push it yourself" does NOT hold
 *   here: Mullion's only automatic push happens once, at the "-> reviewing"
 *   transition (`task-promote.ts`), and a `done` task never revisits that
 *   transition (`done` has no outgoing edges — see `task-state.ts`). The
 *   merge sweep only re-reads GitHub's own `mergeableState` on its next tick;
 *   a resolved conflict that stays unpushed is invisible to it forever. So
 *   the worker asks Mullion to push, in its own turn (`mullion task push`,
 *   #2102): the push goes through the workflow-change approval gate with the
 *   bot's identity, and a failure comes back to the agent that can fix it. It
 *   is never a plain `git push` with the operator's credentials.
 * - "Ending your turn... moves this task to review" is simply false here —
 *   this task already left "reviewing" once, back when it was first
 *   approved. Ending the turn only signals THIS rebase attempt is over, not
 *   a lifecycle transition.
 */
export function buildRebasePrompt(
  opts: WorkerPreambleOptions & { baseRef: string; conflicts?: RebaseConflictInfo },
): string {
  const preamble = buildTaskMasterPreamble(opts);
  const instructions =
    `Your pull request for ${opts.branchName} has a merge conflict with ${opts.baseRef} that is ` +
    "blocking it from being merged.\n\n" +
    `Run \`git fetch origin\` first. If \`origin/${opts.branchName}\` has commits you lack, rebase ` +
    `onto that first so the push does not drop them, then rebase onto the latest ` +
    `\`origin/${opts.baseRef}\` and resolve every conflict. ${REBASE_SIGNING_HINT}\n\n` +
    "Generated files are not merged by hand. If a conflicted file is generated (a lockfile, a " +
    "secrets or import-boundary baseline, a snapshot, a timing table such as a shard-durations " +
    `file), take ${opts.baseRef}'s copy (during a rebase, \`git checkout --ours <file>\` is the ` +
    "base branch's side) and then regenerate it with the command the repo's AGENTS.md, " +
    "CONTRIBUTING.md or the file's own header names, instead of editing conflict markers by " +
    "hand. If no regeneration command is documented, say so in your final message and end your " +
    "turn without hand-merging the generated output. Before finishing, confirm no conflict markers remain: " +
    "`git grep -nE '^(<<<<<<<|>>>>>>>)'`.\n\n" +
    `${rebaseConflictHints(opts.baseRef, opts.conflicts)}\n\n` +
    "Then, after any regeneration, re-run the repo's own " +
    "verification gate (the same one the instructions above point at) — a conflict resolution " +
    "that isn't re-verified can silently break something the original change got right.\n\n" +
    `You are staying ON ${opts.branchName} the whole time — a rebase replays this branch's own ` +
    "commits onto a newer base, it does not switch to or create another branch, so this does not " +
    'conflict with the "do not switch, rebase onto, or create another branch" rule above (that ' +
    "rule is about branch identity, not this operation).\n\n" +
    'This turn is the one exception to "do not push it yourself" — but not with `git push`: ' +
    "once the rebase is clean, the gate passes and everything is committed, run `mullion task " +
    "push` (or the `push_task_branch` tool). Mullion pushes the rebased branch with its own " +
    "identity, as a force-with-lease because the branch already has commits on the remote, and " +
    "tells you the outcome. If it reports that the remote moved (a stale lease), fetch, rebase " +
    "again, re-run the gate and call it again. If it reports that the branch changes " +
    ".github/workflows/ and needs the operator's approval, or that its credentials were " +
    "refused, only the operator can resolve that: end your turn and say so, do not try another " +
    "way to push. A plain `git push` from this session is refused. Do not open or comment on " +
    "any pull request yourself.\n\n" +
    "One more correction to the instructions above: ending your turn here does NOT move this " +
    "task to review — that already happened earlier in its lifecycle. It only signals that this " +
    "rebase attempt is finished; Mullion notices the pushed result (or the lack of one) on its own.";
  return `${preamble}${SECTION_BREAK}${instructions}${SECTION_BREAK}${taskSpec(opts.task)}`;
}

/** The subset of `PrReviewThreadComment` (github-write.ts) this prompt
 * needs to render — a local shape rather than importing that module's own
 * type, matching this module's own "plain string builder, no dependency on
 * what fetched the data" convention (see `ReviewCiInfo` above for the same
 * pattern). */
export interface PrReviewCommentInfo {
  author: string | null;
  path: string | null;
  line: number | null;
  body: string;
}

function renderPrReviewComments(comments: PrReviewCommentInfo[]): string {
  return comments
    .map((c) => {
      const location = c.path
        ? `${c.path}${c.line !== null ? `:${c.line}` : ""}`
        : "general comment";
      const who = c.author ? `@${c.author}` : "someone";
      return `- **${location}** (${who}): ${c.body}`;
    })
    .join("\n");
}

/**
 * The PR-review-comment auto-return's prompt (`task-reconciler.ts`, #757) —
 * new GitHub review comments on unresolved threads, delivered the same way
 * a human's reject feedback or Mullion's own review-agent findings are
 * (`buildRejectPrompt`/`buildReviewFeedbackPrompt`). Unlike `buildRebasePrompt`,
 * this needs no countermand of the standard preamble: this trigger goes
 * through the exact same "reviewing -> in_progress" lifecycle as every other
 * auto-return (`autoReturnTask`), so Mullion still does the push once the
 * worker ends its turn — the worker just needs to know what to fix.
 */
export function buildPrReviewCommentsPrompt(
  opts: WorkerPreambleOptions & {
    comments: PrReviewCommentInfo[];
    /** A listed comment's thread also holds comments that were left out. */
    withheld?: boolean;
  },
): string {
  const preamble = buildTaskMasterPreamble(opts);
  const feedback =
    "New review comments came in on this task's pull request, on threads GitHub still shows as " +
    `unresolved:\n\n${renderPrReviewComments(opts.comments)}\n\n` +
    (opts.withheld
      ? "Some of these threads also hold comments from unverified authors, which are withheld. " +
        "Do not fetch or act on those. If a comment above only makes sense with them, say so in " +
        "your final message instead of guessing.\n\n"
      : "") +
    "Address each one, then finish your turn as usual. You don't need to reply on GitHub or " +
    "resolve the thread yourself — Mullion picks up your commits and re-checks automatically.";
  return `${preamble}${SECTION_BREAK}${feedback}${SECTION_BREAK}${taskSpec(opts.task)}`;
}

/**
 * The merge-conflict auto-return's prompt (`returnConflictingPrToWorker`,
 * task-reconciler.ts) — the PR conflicts with its base and auto-rebase could
 * not (or may not) resolve it, so the worker does it, as a human did by hand
 * for #3277. It asks for a REBASE onto the base, never a merge: a merge commit
 * pulls the base's own changes (workflow files included) into the PR's diff.
 * The push at the end of the turn is a force-with-lease of the rebased branch.
 */
export function buildMergeConflictPrompt(
  opts: WorkerPreambleOptions & {
    baseRef: string;
    reason: string;
    conflicts?: RebaseConflictInfo;
  },
): string {
  const preamble = buildTaskMasterPreamble(opts);
  const instructions =
    `Your pull request for ${opts.branchName} conflicts with ${opts.baseRef}, so GitHub cannot ` +
    `merge it and runs no checks on it. ${opts.reason}\n\n` +
    `Run \`git fetch origin\`, then rebase ${opts.branchName} onto \`origin/${opts.baseRef}\` ` +
    "(`git rebase`, never `git merge`; if `origin/" +
    opts.branchName +
    "` has commits you " +
    `lack, rebase onto that first) and resolve every conflict. ${REBASE_SIGNING_HINT}\n\n` +
    `${rebaseConflictHints(opts.baseRef, opts.conflicts)}\n\n` +
    "Confirm no conflict markers remain " +
    "(`git grep -nE '^(<<<<<<<|>>>>>>>)'`), re-run the repo's own verification gate, and commit " +
    "everything. Then finish your turn as usual: Mullion pushes your commits and the review runs " +
    "on the result. Do not switch to or create another branch: a rebase replays this branch's own " +
    'commits, so it does not conflict with the "do not switch, rebase onto, or create another ' +
    'branch" rule above (that rule is about branch identity, not this operation).';
  return `${preamble}${SECTION_BREAK}${instructions}${SECTION_BREAK}${taskSpec(opts.task)}`;
}
