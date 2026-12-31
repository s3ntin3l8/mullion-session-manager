import path from "node:path";

// Pure, testable mapping functions for the shared hook forwarder (issue
// #174). Deliberately plain JavaScript, not TypeScript — see forwarder.mjs's
// header comment for why the whole forwarder is .mjs. Split out from
// forwarder.mjs itself (the thin stdin/socket/stdout shim) so vitest can
// exercise every agent dialect's mapping logic directly, in-process, without
// spawning a real subprocess or socket — see the plan's "Testability of the
// forwarder" note (CI's coverage-fail-under: 80 gate would otherwise be hard
// to satisfy for a file that's only ever invoked as a subprocess).
//
// Each `map<Agent><Kind>` function takes that hook's raw stdin payload
// (already JSON-parsed) and returns a hook-protocol message object, an
// ARRAY of them (a single hook invocation that touches several files — see
// mapCodexPostToolUse below), or `null`/`[]` if this particular event
// doesn't map to anything worth sending (e.g. a PostToolUse call for a tool
// that isn't a file edit). See src/services/hook-protocol.ts for the wire
// shape each message must match.

// Tools whose PostToolUse payload maps to a `file_change` message — kept in
// sync with claude-code.ts's PostToolUse hook `matcher`, which already
// restricts Claude Code to invoking this forwarder only for these tools;
// checked again here defensively in case a hand-edited settings file (or a
// future Claude Code version) ever calls through without that matcher.
const CLAUDE_CODE_FILE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

// Issue: worktree/branch detection — a single Bash tool call is very often
// several shell commands chained together (`git fetch ... && git worktree
// add ...`, `mkdir -p .worktrees && git worktree add ...`), and
// `parseWorktreeAddCommand`/`parseGitCheckoutCommand` below only ever looked
// at token[0] of the WHOLE string, so a leading unrelated command silently
// hid the git invocation that mattered. Splits on the shell's SEQUENTIAL
// command separators — `&&`, `||`, `;`, and newlines — so each segment can
// be tried on its own. This is still a string-level heuristic, not a real
// shell parse (a separator inside a quoted string would be split
// incorrectly too), same "best-effort, never throw" posture as the parsers
// that consume its output.
//
// Deliberately does NOT split on a bare `|` (pipe): unlike `&&`/`;`, a pipe
// doesn't separate independent top-level commands — it's extremely common
// INSIDE a command substitution (`git checkout $(git branch --show-current
// | grep foo)`), which naive top-level splitting can't tell apart from a
// real pipe between two Bash tool-call-level commands, and mis-splitting
// there risks garbling both halves' tokens in ways this string-level parser
// can't recover from (flagged in review — see PR #335).
function splitShellSegments(command) {
  return command
    .split(/&&|\|\||;|\n/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

// Issue: worktree/branch detection — `git -C <path> worktree add ...` / `git
// -C <path> checkout ...` run against a different directory than the
// command's own cwd, but still change something worth reporting; `git -c
// <key>=<value> checkout ...` (a per-invocation config override, common in
// CI/agent scripts — e.g. `-c core.hooksPath=/dev/null`) doesn't change the
// directory at all but is just as valid a prefix before the subcommand.
// Both are git GLOBAL options, valid in any order and repeated any number
// of times (`git -c a=b -C /repo -c c=d checkout foo` is legal git), so
// this strips every leading `-C <path>`/`-c <key>=<value>` pair — not just
// one of each — before the two parsers below see the tokens, exactly as if
// none of them had been there. Stops at the first token that isn't one of
// these two flags (including a malformed trailing `-C`/`-c` with no value,
// left alone rather than guessed at) — that's the subcommand position the
// callers below expect at a fixed index. Case-sensitive: `-c` and `-C` are
// different git flags, and neither parser here recognizes any of git's
// other global flags (`--git-dir`, `-c` is deliberately the exception since
// it's the one observed to actually show up in real agent-issued commands).
function stripLeadingGitGlobalFlags(tokens) {
  const kept = [tokens[0]];
  let i = 1;
  while ((tokens[i] === "-C" || tokens[i] === "-c") && i + 1 < tokens.length) {
    i += 2;
  }
  kept.push(...tokens.slice(i));
  return kept;
}

/** Extracts the last `-C <path>` argument from a git command segment (before
 * stripLeadingGitGlobalFlags strips it), or null when absent. Only the LAST
 * `-C` matters — git itself uses the last one when multiple are given. */
function extractGitChdirTarget(segment) {
  const parts = segment.trim().split(/\s+/);
  let i = 1;
  let lastChdir = null;
  while ((parts[i] === "-C" || parts[i] === "-c") && i + 1 < parts.length) {
    if (parts[i] === "-C") lastChdir = parts[i + 1];
    i += 2;
  }
  return lastChdir;
}

// Issue: worktree/branch detection — a leading `cd <dir>` segment invalidates
// `resolveCwd` (the command's STARTING cwd) as a base for resolving a later
// segment's relative path, since the shell has since moved elsewhere. Shared
// matcher for the `seenCd` tracking in `detectWorktreeAdd`/`mapAgyPreToolUse`.
function isCdSegment(segment) {
  return /^cd\s/i.test(segment.trim());
}

/** Resolves a `parseWorktreeAddCommand` result's (possibly relative)
 * `worktree` path to absolute, given the segment it came from and the
 * command's starting cwd — shared by `detectWorktreeAdd` and
 * `mapAgyPreToolUse`. Prefers the segment's own `git -C <dir>` target (if
 * any) over `baseCwd`; falls back to the raw relative path, unresolved, when
 * neither is available or a prior segment `cd`'d elsewhere (`seenCd`) — see
 * `detectWorktreeAdd`'s own doc comment for why that's the safe fallback. */
function resolveWorktreePath(segment, worktree, baseCwd, seenCd) {
  const chdirTarget = extractGitChdirTarget(segment);
  const base =
    chdirTarget || (typeof baseCwd === "string" && baseCwd.length > 0 && !seenCd ? baseCwd : null);
  return base ? path.resolve(base, worktree) : worktree;
}

// Notifications that report something already settled: nobody has to act on them.
const INFORMATIONAL_NOTIFICATIONS = new Set([
  "auth_success",
  "elicitation_complete",
  "elicitation_response",
  "quota_auto_resume_fired",
]);

export function mapClaudeCodeNotification(payload, title = "Claude Code") {
  if (INFORMATIONAL_NOTIFICATIONS.has(payload?.notification_type)) return null;
  if (payload?.notification_type === "idle_prompt") {
    // `source` marks this as the idle fallback, not a real Stop: after a
    // StopFailure it must not end the turn a second time (hook-handlers.ts).
    return { kind: "progress", phase: "done", source: "idle_prompt" };
  }
  const body = typeof payload?.message === "string" ? payload.message : "";
  return { kind: "notification", title, body };
}

export function mapClaudeCodeStop(payload) {
  const result = { kind: "progress", phase: "done" };
  if (payload && typeof payload.last_assistant_message === "string") {
    result.lastAssistantMessage = payload.last_assistant_message;
  }
  if (payload && Array.isArray(payload.background_tasks)) {
    result.backgroundTasks = payload.background_tasks;
  }
  // Issue #1735 — `session_crons` is Claude Code's own list of the
  // scheduled wakeups that will wake this session later (CronCreate,
  // ScheduleWakeup, /loop), and it is empty when none are scheduled.
  //
  // This is the half of the turn-source signal that says whether the
  // session is ABOUT TO BE WOKEN AGAIN — the part a turn's `source` alone
  // cannot tell you. A `/loop` arms one more wakeup every iteration but
  // the last, so a mid-loop turn ends with a non-empty list and the
  // FINAL one ends with an empty list. That difference is exactly what
  // separates "the worker is done" from "the worker is about to keep
  // working", and it is what stops the reconciler from advancing the task
  // to `reviewing` mid-loop.
  //
  // Carried only when the array is actually present: an absent field must
  // not be read as "there is a wakeup coming".
  if (payload && Array.isArray(payload.session_crons)) {
    result.wakeupsPending = payload.session_crons.length > 0;
  }
  return result;
}

export function mapClaudeCodePostToolUse(payload) {
  const toolName = payload?.tool_name;
  if (typeof toolName !== "string") return null;

  // Fix: status-clearing-semantics — every completed tool call is now also
  // forward-progress evidence a pending permission/plan for THAT tool has
  // resolved (see ToolDoneHookMessage's doc comment in hook-protocol.ts).
  // Always appended alongside whatever this function would otherwise have
  // returned (previously: null for anything but a file edit/worktree/
  // checkout) — mapClaudeCodeEvent's own array-spreading wrapper handles a
  // [detected, toolDone] pair the same way it already handles a bare single
  // message.
  const toolDone = { kind: "tool_done", tool: toolName };

  // Issue #903 — TodoWrite carries the model's current task list, the best
  // signal available for "what is this session actually doing" (consumed by
  // the notification panel's context line — frontend/src/
  // eventDescriptions.ts's sessionContextMap). One `todo` message per
  // TodoWrite call, not one per todo item: the panel only ever needs the
  // CURRENT task, so N messages per call would just multiply forwarder
  // spawns for information nothing downstream reads. TodoWrite was
  // previously excluded from this matcher entirely — see hook-adapters/
  // claude-code.ts's PostToolUse registration comment ("none of them can
  // prompt, so there's nothing to release and no reason to pay a forwarder
  // spawn on every one of them"). That's still true — TodoWrite can never
  // itself be gated by a permission/plan dialog — but the spawn cost is now
  // worth paying for the context this buys.
  if (toolName === "TodoWrite") {
    const todos = Array.isArray(payload?.tool_input?.todos) ? payload.tool_input.todos : [];
    const current =
      todos.find((t) => t && t.status === "in_progress") ??
      todos.find((t) => t && t.status === "pending") ??
      // Hermes review (issue #903) — every remaining todo is already
      // terminal (completed/cancelled) once this fires. Without this
      // fallback the whole call was silently dropped to a bare toolDone,
      // and the frontend's sessionContextMap had no way to learn the
      // in-progress task it was still showing had actually finished — it
      // just kept displaying the last real update forever (until some
      // unrelated file_change/session_diff/title_change happened to
      // override it). Falling back to the LAST entry (not the first) still
      // produces a real `todo` message, just with a non-active status —
      // sessionContextMap reads that as a completion signal that clears
      // the stale context, not as a new task to display.
      todos[todos.length - 1] ??
      null;
    const content = typeof current?.content === "string" ? current.content : null;
    const status = typeof current?.status === "string" ? current.status : null;
    // Still forward-progress evidence (toolDone) even when the todo list
    // itself doesn't parse — same "always append toolDone" posture as the
    // no-file-path fallback below.
    if (content && status) return [{ kind: "todo", content, status }, toolDone];
    return toolDone;
  }

  // Check for git worktree add before checking the file-tools set — a Bash
  // command that creates a worktree is interesting even though Bash is not
  // a file-editing tool.
  const worktreeAddResult = detectWorktreeAdd(payload, payload?.cwd);
  if (worktreeAddResult) return [worktreeAddResult, toolDone];

  // A plain `git checkout`/`git switch` also changes this session's
  // effective branch, even in a shared (non-worktree) checkout.
  const checkoutResult = detectGitCheckout(payload);
  if (checkoutResult) return [checkoutResult, toolDone];

  if (!CLAUDE_CODE_FILE_TOOLS.has(toolName)) {
    return toolDone;
  }
  const input = payload?.tool_input;
  const filePath =
    typeof input?.file_path === "string"
      ? input.file_path
      : typeof input?.notebook_path === "string"
        ? input.notebook_path
        : null;
  if (filePath === null || filePath.length === 0) {
    return toolDone;
  }
  return [{ kind: "file_change", path: filePath, action: "modify" }, toolDone];
}

const GATE_PROMPT_MAX_CHARS = 200;

function summarizeToolCall(payload) {
  const toolName = typeof payload?.tool_name === "string" ? payload.tool_name : "a tool";
  const input = payload?.tool_input;
  const detail =
    typeof input?.command === "string"
      ? input.command
      : typeof input?.file_path === "string"
        ? input.file_path
        : null;
  if (detail === null || detail.length === 0) return toolName;
  const truncated =
    detail.length > GATE_PROMPT_MAX_CHARS ? `${detail.slice(0, GATE_PROMPT_MAX_CHARS)}…` : detail;
  return `${toolName}: ${truncated}`;
}

export function mapClaudeCodeExitPlanMode(payload) {
  const input = payload?.tool_input;
  const plan = typeof input?.plan === "string" ? input.plan : "";
  const result = { kind: "plan_ready", plan };
  if (typeof input?.plan_file_path === "string") {
    result.filePath = input.plan_file_path;
  }
  return result;
}

export function mapClaudeCodeSessionStart(payload) {
  const result = { kind: "session_start" };
  if (payload && typeof payload.source === "string") {
    result.source = payload.source;
  }
  return result;
}

/** Issue: sidebar worktree detection — maps Claude Code's CwdChanged event
 * to a `cwd_changed` hook message so Mullion can track where Claude is
 * actually working. */
export function mapClaudeCodeCwdChanged(payload) {
  const newCwd = typeof payload?.new_cwd === "string" ? payload.new_cwd : null;
  if (newCwd === null || newCwd.length === 0) return null;
  return { kind: "cwd_changed", cwd: newCwd };
}

/** Issue: sidebar worktree detection — parses a `git worktree add` command
 * string and returns `{ branch, worktree }` when matched, or `null` for a
 * command that isn't a worktree creation. Handles short flags (`-b`, `-f`),
 * long flags (`--force`, `--guess-remote`), value-taking flags (`-b`, `-B`,
 * `--reason`), and a trailing `<commit-ish>` positional argument (the branch
 * checked out in the new worktree when no `-b`/`-B` flag is given) — in ANY
 * relative order to the worktree path itself (`git worktree add <path> -b
 * <branch> <commit-ish>` is just as valid to git, and just as real-world, as
 * `-b <branch> <path> <commit-ish>` — observed both ways in actual session
 * transcripts). Collects every non-flag token as a positional and only
 * decides which is the worktree path vs. the trailing commit-ish once the
 * whole command has been scanned, rather than assuming the FIRST positional
 * seen is the worktree path and immediately treating whatever follows it as
 * the commit-ish. Strips surrounding quotes from each token to tolerate
 * shell-quoted arguments. Extracted as a shared helper so both
 * `detectWorktreeAdd` and `mapAgyPreToolUse` use the same parsing logic. */
function parseWorktreeAddCommand(command) {
  const tokens = stripLeadingGitGlobalFlags(command.trim().split(/\s+/));
  if (tokens.length < 4 || tokens[0] !== "git" || tokens[1] !== "worktree" || tokens[2] !== "add") {
    return null;
  }

  let branch = null;
  let sawBranchFlag = false;
  const positionals = [];

  for (let i = 3; i < tokens.length; i++) {
    const tok = tokens[i].replace(/^["']|["']$/g, "");
    if (tok === "-b" || tok === "-B") {
      sawBranchFlag = true;
      branch = tokens[i + 1]?.replace(/^["']|["']$/g, "") ?? null;
      i++;
      continue;
    }
    if (tok === "--reason") {
      i++;
      continue;
    }
    if (tok.startsWith("-")) continue;
    positionals.push(tok);
  }

  const worktree = positionals[0] ?? null;
  if (!worktree) return null;
  // A trailing commit-ish only counts as the branch when `-b`/`-B` wasn't
  // given — if it was, the second positional is just the ref the worktree
  // is checked out FROM, not a branch name.
  if (!sawBranchFlag && positionals.length > 1) {
    branch = positionals[1];
  }
  const resolvedBranch = branch ?? path.basename(worktree);
  // Independent review, PR #466 — a bare `/` (path.basename strips trailing
  // separators first, so "/workspace/foo/" still yields "foo" — only an
  // all-slash path collapses to "") makes `path.basename` return an empty
  // string, which used to silently become a `git_branch` message with
  // `branch: ""`. That fails
  // hook-protocol.ts's validateGitBranch (requires a non-empty string), and
  // once #462's fix started sending siblings ahead of a blocking message,
  // this became a REAL gate-hijack: hooks.ts's {error} reply to the
  // malformed line arrives as runGate's first data event and gets misread
  // as the actual decision, auto-denying a gate no human ever saw. Treat an
  // empty resolved branch as "no branch detected" instead, same as the
  // other guards in this file.
  if (resolvedBranch.length === 0) return null;
  return { branch: resolvedBranch, worktree };
}

// The shell tool of Claude Code/Codex/mcode, of agy and of grok.
const SHELL_TOOLS = new Set(["Bash", "run_command", "run_terminal_command"]);

/** Issue: sidebar worktree detection — parses a PostToolUse payload for a
 * Bash tool call and detects `git worktree add` commands, including ones
 * chained with other shell commands (`mkdir -p .worktrees && git worktree
 * add ...`) via splitShellSegments. Returns a `git_branch` hook message when
 * a worktree creation was detected, or `null` otherwise. When more than one
 * segment matches, the LAST one wins — that's the worktree the command
 * actually ended on. Shared by Claude Code and Codex.
 *
 * `resolveCwd` — when provided, the absolute working directory the command
 * ran in, used to resolve a relative worktree path to an absolute one so
 * PtyManager's `_liveCwd` passes the `isGitRepo` absolute-path check in
 * `resolveSessionCwdTargets` (issue: sidebar worktree detection — the
 * worktree path from the git command itself is typically relative, e.g.
 * `.worktrees/feat/x`, and is silently rejected by the absolute-path guard).
 *
 * NOTE: `resolveCwd` is only the STARTING working directory — if a prior
 * segment in a chained command changes directory (`cd /other/dir && git
 * worktree add ...`), resolveCwd is no longer correct for the resolution.
 * This function detects that case and falls back to the raw relative path
 * (which downstream rejects, same as the pre-resolveCwd behavior). */
export function detectWorktreeAdd(payload, resolveCwd) {
  const toolName = payload?.tool_name;
  const command = payload?.tool_input?.command;
  if (typeof command !== "string" || command.length === 0) return null;

  if (!SHELL_TOOLS.has(toolName)) return null;

  let seenCd = false;
  let result = null;
  for (const segment of splitShellSegments(command)) {
    if (isCdSegment(segment)) {
      seenCd = true;
      continue;
    }
    const parsed = parseWorktreeAddCommand(segment);
    if (parsed) {
      const worktree = resolveWorktreePath(segment, parsed.worktree, resolveCwd, seenCd);
      result = { kind: "git_branch", branch: parsed.branch, worktree };
    }
  }
  return result;
}

// Issue #1979 — the agents whose PostToolUse hook reads a
// `hookSpecificOutput.additionalContext` reply back into the model's context:
// Claude Code, and Codex (its embedded `post-tool-use.command.output` schema
// carries the same field, checked against codex-cli 0.164.0), and mcode, whose
// CLAUDE-format result parser reads it too (see formatSessionStartOutput's
// mcode case). agy's PostToolUse has no result message at all, and opencode
// is a plugin that never runs this forwarder.
// Grok reads the same field (its hooks guide, "PostToolUse Output").
const WORKTREE_NUDGE_AGENTS = new Set(["claude-code", "codex", "mcode", "grok"]);

/** Whether a worktree path sits somewhere under a `.wt/` directory: a path
 * segment named `.wt` with something after it. Relative paths count too, so a
 * path left unresolved after a `cd` (see detectWorktreeAdd) is still judged. */
export function isUnderDotWt(worktreePath) {
  return worktreePath
    .split(/[\\/]+/)
    .slice(0, -1)
    .includes(".wt");
}

/** Issue #1979 — the PostToolUse nudge for a `git worktree add` that put the
 * worktree outside `.wt/` in a session whose conventions say `.wt/<branch>`
 * (`worktreesInDotWt`, from the `MULLION_WORKTREES_IN_DOT_WT` env var
 * launch-plan.ts sets). Returns the text to hand back as additionalContext, or
 * null. It never blocks: the worktree already exists by the time PostToolUse
 * fires, and a PreToolUse gate on Bash was removed in #178 for firing on every
 * call. */
export function worktreeNudge(agent, kind, payload, worktreesInDotWt) {
  if (!worktreesInDotWt || kind !== "PostToolUse" || !WORKTREE_NUDGE_AGENTS.has(agent)) {
    return null;
  }
  const detected = detectWorktreeAdd(payload, payload?.cwd);
  if (!detected || isUnderDotWt(detected.worktree)) return null;
  return (
    `Mullion: this project keeps worktrees under \`.wt/<name>\` in the repository root, ` +
    `but \`git worktree add\` just created \`${detected.worktree}\`. That was not blocked. ` +
    `For new worktrees, run \`git worktree add .wt/<name> -b <branch> origin/<default>\` ` +
    `from the repository root. (The \`promote_to_worktree\` tool is the other option, ` +
    `but it makes a Mullion-managed worktree under \`.mullion-worktrees/\`, not \`.wt/\`.)`
  );
}

/** The PostToolUse stdout reply carrying `additionalContext`, or null for an
 * agent that has no such reply (main() then prints its usual `{}`). */
export function formatPostToolUseOutput(agent, additionalContext) {
  if (!WORKTREE_NUDGE_AGENTS.has(agent)) return null;
  return { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext } };
}

/** Issue: sidebar worktree detection — parses a `git checkout`/`git switch`
 * command string and returns `{ branch }` when it unambiguously switches the
 * checked-out branch, or `null` otherwise (this repo's own working tree is
 * shared across sessions, so a plain checkout — not just `git worktree add`
 * — is what most sessions actually use to change branch).
 *
 * Recognizes `git switch <name>` (with or without `-c`/`-C`) and
 * `git checkout -b|-B <name>`/`git checkout <name>` — but deliberately backs
 * off (`null`) for anything that could be a file restore rather than a
 * branch switch: a `--` pathspec separator, or more than one positional
 * argument after `checkout` (e.g. `git checkout <ref> <path>` or
 * `git checkout -- <file>`). This is a string-level heuristic, not a real
 * git invocation — a bare `git checkout <ref>` that happens to be a
 * detached commit-ish rather than a branch name is reported as if it were
 * one; that's the same "best-effort, never throw" posture as
 * `parseWorktreeAddCommand`. */
function parseGitCheckoutCommand(command) {
  const tokens = stripLeadingGitGlobalFlags(command.trim().split(/\s+/));
  if (tokens.length < 3 || tokens[0] !== "git") return null;
  const sub = tokens[1];
  if (sub !== "checkout" && sub !== "switch") return null;

  const rest = tokens.slice(2);
  if (rest.includes("--")) return null;

  let branch = null;
  let sawBranchFlag = false;
  const positionals = [];
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i].replace(/^["']|["']$/g, "");
    if (
      (sub === "checkout" && (tok === "-b" || tok === "-B")) ||
      (sub === "switch" && (tok === "-c" || tok === "-C"))
    ) {
      sawBranchFlag = true;
      branch = rest[i + 1]?.replace(/^["']|["']$/g, "") ?? null;
      i++;
      continue;
    }
    // A bare `-` is git's own shorthand for "the previously checked-out
    // branch" (`git checkout -`/`git switch -`) — a real positional
    // argument, not a flag, even though it starts with `-`. Everything
    // else starting with `-` is an actual flag to skip.
    if (tok === "-") {
      positionals.push(tok);
      continue;
    }
    if (tok.startsWith("-")) continue;
    positionals.push(tok);
  }

  if (sawBranchFlag) {
    return branch && branch.length > 0 ? { branch } : null;
  }
  // No -b/-B/-c/-C: ambiguous unless there's exactly one positional (a bare
  // ref/branch name) — more than one usually means a file-restore form
  // (`checkout <ref> <path>`), and zero means nothing to report. `git
  // switch` never takes a file argument, so a single positional there is
  // always a branch.
  if (positionals.length !== 1) return null;
  const candidate = positionals[0];
  // Independent review, PR #466 — same empty-branch hazard as
  // parseWorktreeAddCommand above: an explicitly-quoted empty argument
  // (`git checkout ""`) survives the quote-stripping above as an empty
  // string, which would otherwise become an unvalidatable `git_branch`
  // message. The sawBranchFlag branch above already guards this
  // (`branch && branch.length > 0`); this is the same guard for the bare-
  // positional form.
  if (candidate.length === 0) return null;
  if (sub === "switch") return { branch: candidate };
  // Bare `git checkout <arg>` is git's own famously overloaded form — the
  // same syntax restores a file from the index/a ref instead of switching
  // branches (`git checkout .`, `git checkout package.json`). Without
  // running git ourselves there's no way to know which one `<arg>` is, so
  // reject the shapes that are almost certainly a file/pathspec rather than
  // a branch name: current/parent dir, glob pathspecs, and extension-bearing
  // filenames. A bare extensionless filename (e.g. `git checkout Makefile`)
  // still slips through unrecognized — a known limit of this string-level
  // heuristic, same "best-effort, never throw" posture as
  // `parseWorktreeAddCommand`.
  if (candidate === "." || candidate === "..") return null;
  if (/[*?[\]]/.test(candidate)) return null;
  if (/\.\w+$/.test(candidate)) return null;
  return { branch: candidate };
}

/** Issue: sidebar worktree detection — parses a PostToolUse payload for a
 * Bash tool call and detects `git checkout`/`git switch` branch changes.
 * Returns a `git_branch` hook message (no `worktree`, since this is a
 * same-directory branch switch) or `null`. Shared by Claude Code and Codex. */
export function detectGitCheckout(payload) {
  const toolName = payload?.tool_name;
  const command = payload?.tool_input?.command;
  if (typeof command !== "string" || command.length === 0) return null;

  if (!SHELL_TOOLS.has(toolName)) return null;

  // Chained (`cd X && git checkout Y`) or sequential (`git checkout Y; npm
  // test`) commands are tried segment by segment — see splitShellSegments.
  // The LAST matching segment wins, since that's the branch the whole
  // command ended on.
  let result = null;
  for (const segment of splitShellSegments(command)) {
    const parsed = parseGitCheckoutCommand(segment);
    if (parsed) result = { kind: "git_branch", branch: parsed.branch };
  }
  return result;
}

// Fix: sticky needs_input / mislabelled dialogs — Claude Code's
// PermissionRequest hook fires unconditionally, including for two tools
// that already have (or deserve) their own, more specific status:
//
//  - ExitPlanMode: the PreToolUse ExitPlanMode hook (see
//    hook-adapters/claude-code.ts) already produces `plan_ready` with the
//    actual plan text, moments before PermissionRequest fires for the same
//    dialog. A second, plan-less `permission_request` message for the same
//    dialog would otherwise outrank it in deriveSessionStatus's precedence
//    order ("Needs permission" instead of "Plan ready") and could steal the
//    attention machine's confirmedKind from the already-confirmed
//    `planReady` signal.
//
//    Hermes review, PR #675 — an earlier version of this fix suppressed
//    ExitPlanMode's PermissionRequest unconditionally (returning `null`,
//    the established "nothing to forward" contract this file uses
//    elsewhere — see mapClaudeCodeGitBranch above). That made `awaiting_plan`
//    fully dependent on the PreToolUse ExitPlanMode hook actually firing: if
//    it ever doesn't (a config gap, a stale pre-#675 hooks.json, a future
//    Claude Code change), the plan dialog becomes entirely invisible —
//    neither message reaches the backend at all. This mapper can't tell
//    which case it's in — it's a stateless, per-invocation subprocess with
//    no view of `ctx.planState` — so the dedup instead happens where that
//    state IS visible: the "permission_request"/"plan_ready" hook handlers
//    (hook-handlers.ts) now cross-check each other's latch before deciding
//    whether to act, giving PermissionRequest{ExitPlanMode} a real fallback
//    role instead of being unconditionally dropped here.
//  - AskUserQuestion: Claude Code has no dedicated hook for its
//    AskUserQuestion tool, so PermissionRequest is the only signal this
//    tool ever produces — reaching `awaiting_question` ("Needs answer")
//    would otherwise be impossible for this agent. Remapped to `question`
//    instead of `permission_request`.
const QUESTION_HEADER_MAX_CHARS = 30;

export function mapClaudeCodePermissionRequest(payload) {
  const toolName = payload?.tool_name;
  if (toolName === "AskUserQuestion") {
    const result = { kind: "question", state: "started" };
    // Unverified whether Claude Code's PermissionRequest payload actually
    // carries `tool_input.questions` for this tool — read defensively and
    // omit the field entirely if it's not a usable string, rather than
    // gating the message on it. `questionState: "pending"` alone already
    // yields "Needs answer"; a header is a nice-to-have, not a requirement.
    const rawHeader = payload?.tool_input?.questions?.[0]?.header ?? payload?.tool_input?.header;
    if (typeof rawHeader === "string" && rawHeader.length > 0) {
      result.header =
        rawHeader.length > QUESTION_HEADER_MAX_CHARS
          ? `${rawHeader.slice(0, QUESTION_HEADER_MAX_CHARS)}…`
          : rawHeader;
    }
    const summary = summarizeToolCall(payload);
    if (summary) result.summary = summary;
    return result;
  }
  // Independent review (self-review pass) — ExitPlanMode's PermissionRequest
  // must NOT become a review_gate. Claude Code's own PreToolUse/ExitPlanMode
  // hook already fires for the same dialog ~48ms earlier (see PR #675) and
  // maps to `plan_ready`; hook-handlers.ts's "permission_request" case has a
  // dedup specifically for this pair (`pr.tool === "ExitPlanMode" &&
  // ctx.planState === "pending"` → drop it as redundant, not a second
  // signal). That dedup only runs for `permission_request` — there is no
  // equivalent in the "review_gate" handler. Routing ExitPlanMode through
  // the new gate instead would silently turn every plan-mode approval into a
  // blocking gate nobody asked to answer (bounded by the fall-through below,
  // but still a real, unintended stall) while the sidebar keeps showing
  // "Plan ready" as if nothing were blocked. Plan approval already has its
  // own resolution path (the human working directly at the Claude Code
  // terminal); it was never meant to route through Mullion's remote-approval
  // gate at all, so this keeps ExitPlanMode on the old, unchanged
  // fire-and-forget shape rather than teaching the review_gate handler a
  // second, parallel dedup.
  if (toolName === "ExitPlanMode") {
    return {
      kind: "permission_request",
      tool: "ExitPlanMode",
      summary: summarizeToolCall(payload),
    };
  }
  // Issue #264 rescope — PermissionRequest fires deterministically, and only,
  // when Claude Code is about to show an actual permission dialog (confirmed
  // live against installed 2.1.220: skipped entirely for an allowlisted/
  // auto-approved tool call). That makes it the right trigger for remote
  // approval, unlike the old PreToolUse/Bash gate it replaces — a
  // `review_gate` here is answerable (Approve/Deny from the notification
  // bell), where the old `permission_request` this used to emit was
  // observational-only. Emitting both would double-count the attention
  // badge for the same event, so this replaces `permission_request` rather
  // than accompanying it — see formatClaudeCodeGateDecision for the reply
  // shape and its confirmed `{}` fall-through when nobody answers.
  return { kind: "review_gate", state: "waiting", prompt: summarizeToolCall(payload) };
}

const CLAUDE_STOP_FAILURE_ERRORS = new Set([
  "rate_limit",
  "overloaded",
  "server_error",
  "unknown",
  "authentication_failed",
  "oauth_org_not_allowed",
  "billing_error",
  "invalid_request",
  "model_not_found",
  "max_output_tokens",
]);

export function mapClaudeCodeStopFailure(payload) {
  const error = payload && typeof payload.error === "string" ? payload.error : "unknown";
  const result = { kind: "stop_failure", error };
  // Claude Code's own documented error_type enum (rate_limit, overloaded,
  // max_output_tokens, authentication_failed, ...) — the short, stable
  // label session-status.ts's deriveSessionStatus surfaces as `detail`.
  if (payload && typeof payload.error_type === "string") {
    result.errorType = payload.error_type;
  } else if (CLAUDE_STOP_FAILURE_ERRORS.has(error)) {
    // Claude Code puts its error type in `error` itself. Without it as the
    // label, a free-text `error_details` would hide what kind of failure it was.
    result.errorType = error;
  }
  if (payload && typeof payload.error_details === "string") {
    result.errorDetails = payload.error_details;
  } else if (
    result.errorType === "rate_limit" &&
    payload &&
    typeof payload.last_assistant_message === "string" &&
    payload.last_assistant_message.length > 0
  ) {
    // Claude Code 2.1.326 StopFailure sends `error: "rate_limit"` and puts the
    // human-readable message (e.g. "You've hit your 5-hour limit · resets
    // 6:30pm (Europe/Berlin)") in `last_assistant_message`, with neither
    // `error_details` nor `error_type` (issue #3265).
    result.errorDetails = payload.last_assistant_message;
  }
  return result;
}

export function mapClaudeCodePostToolUseFailure(payload) {
  const tool = typeof payload?.tool_name === "string" ? payload.tool_name : "a tool";
  const error = payload && typeof payload.error === "string" ? payload.error : "unknown";
  const summary = summarizeToolCall(payload);
  return { kind: "tool_failure", tool, error, summary };
}

export function mapClaudeCodeSessionEnd(payload) {
  const reason = payload && typeof payload.reason === "string" ? payload.reason : "other";
  const exitCode = typeof payload?.exit_code === "number" ? payload.exit_code : undefined;
  return exitCode === undefined
    ? { kind: "session_end", reason }
    : { kind: "session_end", reason, exitCode };
}

// Issue: extend surfaced session statuses — UserPromptSubmit is Claude
// Code's one deterministic "a new turn just started" signal (fires once per
// human prompt, before Claude processes it). No payload fields are needed:
// TurnStartHookMessage carries none — see its own doc comment in
// hook-protocol.ts for why this outranks waiting for `progress: generating`.
//
// Issue #1735 — one payload field IS read now: Claude Code's `source`,
// which says who authored the turn (`user`, `sdk`, `system`,
// `loop_wakeup`, `schedule_wakeup`, `poll_event`). Without it a
// machine-woken turn is byte-identical to a human's, and the reconciler's
// worker->review transition fires MID-LOOP — reviewing an incomplete diff
// while the worker is still writing it.
//
// The field is optional upstream ("Payloads may omit it while the field
// rolls out"), so it is carried ONLY when present: an absent source must
// stay absent, because the latch treats an unknown source as "latch", the
// same as today's behaviour.
export function mapClaudeCodeUserPromptSubmit(payload) {
  const source = payload && typeof payload.source === "string" ? payload.source : undefined;
  return source === undefined
    ? { kind: "turn_start" }
    : { kind: "turn_start", promptSource: source };
}

export function mapClaudeCodePreCompact(payload) {
  const trigger =
    payload?.trigger === "manual" || payload?.trigger === "auto" ? payload.trigger : undefined;
  return trigger
    ? { kind: "compact", state: "started", trigger }
    : { kind: "compact", state: "started" };
}

export function mapClaudeCodePostCompact() {
  return { kind: "compact", state: "finished" };
}

export function mapClaudeCodeSubagentStart(payload) {
  const agentType = typeof payload?.agent_type === "string" ? payload.agent_type : undefined;
  const result = { kind: "subagent", state: "started" };
  if (agentType) result.agentType = agentType;
  return withSubagentTranscriptPath(payload, result);
}

// Issue #3996 — Claude Code's SubagentStop input carries `agent_transcript_path`,
// the subagent's own JSONL file (distinct from the session's `transcript_path`).
// SubagentStart is not documented to carry it; read it there defensively too.
function withSubagentTranscriptPath(payload, message) {
  const file = payload?.agent_transcript_path;
  if (typeof file === "string" && file.length > 0) message.transcriptPath = file;
  return message;
}

// Phase 5 (Track A) — `summary` carries SubagentStop's own last_assistant_message
// (the subagent's final text), absent on the start message since it hasn't
// produced one yet. `agentId`/`agentType` are NOT read from `payload` here —
// they're stamped onto every attributable message uniformly by
// applyAgentEnvelope() in mapClaudeCodeEvent below, from the same
// agent_id/agent_type fields every hook fired inside a subagent carries
// (verified empirically against a live SubagentStart/SubagentStop-bracketed
// tool call, not just the docs).
//
// Issue #428 — `background_tasks` is forwarded here too, mirroring
// mapClaudeCodeStop above: Claude Code's `SubagentStopHookInput` carries the
// same field, and it's the ONLY drain signal for a background subagent's own
// outstanding work (the parent's turn has already ended by the time this
// fires, so no further Stop/progress message reports the list shrinking).
export function mapClaudeCodeSubagentStop(payload) {
  const result = { kind: "subagent", state: "finished" };
  if (typeof payload?.last_assistant_message === "string") {
    result.summary = payload.last_assistant_message;
  }
  if (payload && Array.isArray(payload.background_tasks)) {
    result.backgroundTasks = payload.background_tasks;
  }
  return withSubagentTranscriptPath(payload, result);
}

// PermissionDenied fires "when a tool call is denied by the auto mode
// classifier" — a possible EXTRA release path for a pending
// permission_request (see PermissionResolvedHookMessage's doc comment in
// hook-protocol.ts for why this is never asserted as the ONLY release path).
export function mapClaudeCodePermissionDenied() {
  return { kind: "permission_resolved" };
}

export function mapClaudeCodeElicitation(payload) {
  const server = typeof payload?.server === "string" ? payload.server : undefined;
  return server
    ? { kind: "elicitation", state: "started", server }
    : { kind: "elicitation", state: "started" };
}

export function mapClaudeCodeElicitationResult() {
  return { kind: "elicitation", state: "finished" };
}

function mapClaudeCodeEventCore(kind, payload) {
  switch (kind) {
    case "Notification":
      return mapClaudeCodeNotification(payload);
    case "Stop":
      return mapClaudeCodeStop(payload);
    case "PostToolUse":
      return mapClaudeCodePostToolUse(payload);
    case "PreToolUse":
      // ExitPlanMode only; Claude Code's observational tool-start matcher is
      // handled by mapClaudeCodeEvent (mapClaudeCodeToolStart), which mcode
      // does not share. The blocking Bash gate this case used to also handle
      // was replaced by the PermissionRequest-based approval below (issue #264 rescope: PreToolUse/Bash fired on EVERY
      // Bash call, including already-allowlisted ones, which is why it
      // defaulted off and was never usable as shipped).
      return payload?.tool_name === "ExitPlanMode" ? mapClaudeCodeExitPlanMode(payload) : null;
    case "SessionStart":
      return mapClaudeCodeSessionStart(payload);
    case "CwdChanged":
      return mapClaudeCodeCwdChanged(payload);
    case "PermissionRequest":
      return mapClaudeCodePermissionRequest(payload);
    case "StopFailure":
      return mapClaudeCodeStopFailure(payload);
    case "PostToolUseFailure":
      return mapClaudeCodePostToolUseFailure(payload);
    case "SessionEnd":
      return mapClaudeCodeSessionEnd(payload);
    case "UserPromptSubmit":
      return mapClaudeCodeUserPromptSubmit(payload);
    case "PreCompact":
      return mapClaudeCodePreCompact(payload);
    case "PostCompact":
      return mapClaudeCodePostCompact();
    case "SubagentStart":
      return mapClaudeCodeSubagentStart(payload);
    case "SubagentStop":
      return mapClaudeCodeSubagentStop(payload);
    case "PermissionDenied":
      return mapClaudeCodePermissionDenied();
    case "Elicitation":
      return mapClaudeCodeElicitation(payload);
    case "ElicitationResult":
      return mapClaudeCodeElicitationResult();
    default:
      return null;
  }
}

// mcode (MiniMax Code) — the `mcode` hook adapter
// (src/services/hook-adapters/mcode.ts).
//
// mcode RETIRED standalone user hooks: custom hooks must belong to a Plugin.
// A plugin is a directory under `<dataDir>/plugins/`, and mcode reads the
// CLAUDE CODE plugin format from it — `.claude-plugin/plugin.json` plus
// `hooks/hooks.json` declaring Claude Code's event names. mcode's hook
// payloads are Claude Code's too (hook_event_name, tool_name, tool_input,
// tool_response, cwd, session_id, transcript_path).
//
// So the event→message mapping is the Claude Code mapping, verbatim — this
// function exists as a separate entry point rather than a reuse of
// mapClaudeCodeEvent itself for one reason: the agent envelope. Claude
// Code's mappers stamp agentId/agentType from the payload
// (applyAgentEnvelope), and mcode's payloads carry the same fields, so the
// envelope is identical. The separate name exists so the forwarder's
// dispatch stays explicit per agent, and so a future mcode-specific
// divergence has an obvious home.
//
// The ONE mcode-specific difference is in the PERMISSION path, and it is
// not here: mcode's `PermissionRequest` hook accepts a plain
// `{"decision":"allow"}` result (mcode's own code: the
// `"PermissionRequest"?{decision:"allow"` branch and its `lA` helper), so
// Mullion's hook server can answer the permission prompt itself. That is how
// skip-permissions is implemented for mcode — per-session, without ever
// touching the user's global ~/.minimax/config.yaml (mcode's TUI has no
// --permission flag, and relocating the data dir per session breaks auth —
// see the mcode adapter's header for the full spike record).
export function mapMcodeEvent(kind, payload) {
  const mapped = applyAgentEnvelope(payload, mapClaudeCodeEventCore(kind, payload));
  // A subagent's payload carries its own session id, not the conversation's.
  const reportsId =
    (kind === "SessionStart" || kind === "UserPromptSubmit" || kind === "Stop") &&
    !payload?.agent_id &&
    !payload?.agent_type;
  return reportsId ? withAgentSession(payload?.session_id, mapped) : mapped;
}

/** `mapped` with the CLI's own conversation id in front, so the read a
 * turn-ending `progress` triggers already knows it. */
function withAgentSession(sessionId, mapped) {
  if (typeof sessionId !== "string" || sessionId.length === 0) return mapped;
  const rest = Array.isArray(mapped) ? mapped : mapped ? [mapped] : [];
  return [{ kind: "agent_session", sessionId }, ...rest];
}

// Grok Build sends Claude Code's payload shape with its own tool names.
const GROK_TOOL_NAMES = {
  run_terminal_command: "Bash",
  write: "Write",
  search_replace: "Edit",
  hashline_edit: "Edit",
  todo_write: "TodoWrite",
  ask_user_question: "AskUserQuestion",
  exit_plan_mode: "ExitPlanMode",
};
// A subagent fires these for its own child session, not for this one.
const GROK_SESSION_EVENTS = new Set([
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
  "StopFailure",
  "StopCancelled",
  "SessionEnd",
]);

function mapGrokEventCore(kind, payload) {
  switch (kind) {
    case "Stop":
      // Also fired while the session closes, with no turn ending.
      return payload.reason === "shutdown" || payload.reason === "channel_closed"
        ? null
        : mapClaudeCodeStop(payload);
    case "StopCancelled":
      // Fires instead of Stop when a turn is interrupted or declined.
      return mapClaudeCodeStop(payload);
    case "Notification":
      // The payload does not name the tool.
      if (payload.notification_type === "permission_prompt") {
        return { kind: "permission_request", tool: "a tool", summary: payload.message ?? "" };
      }
      // Stop already reported the end of the turn, and a subagent's is not ours.
      if (payload.notification_type === "task_complete" || payload.subagentType) return null;
      return mapClaudeCodeNotification(payload, "Grok");
    case "PreToolUse":
      return payload.tool_name === "AskUserQuestion"
        ? mapClaudeCodePermissionRequest(payload)
        : mapClaudeCodeEventCore(kind, payload);
    case "PostToolUse":
    case "PostToolUseFailure":
      // The permission prompt did not say which tool it was for, so the end of
      // any tool is what releases it.
      return [
        { kind: "permission_resolved" },
        ...[mapClaudeCodeEventCore(kind, payload) ?? []].flat(),
      ];
    default:
      return mapClaudeCodeEventCore(kind, payload);
  }
}

/** Grok Build's hook events (hook-adapters/grok.ts registers them). */
export function mapGrokEvent(kind, raw) {
  const inSubagent = isNonEmptyString(raw.subagentType);
  if (inSubagent && GROK_SESSION_EVENTS.has(kind)) return null;
  const payload = {
    ...raw,
    tool_name: GROK_TOOL_NAMES[raw.tool_name] ?? raw.tool_name,
    // The two fields read here that grok sends in camelCase only.
    background_tasks: raw.backgroundTasks,
    session_crons: raw.sessionCrons,
  };
  // A subagent's id is its child session's id; its tool calls carry only that.
  if (inSubagent) payload.agent_id ??= raw.session_id;
  const mapped = applyAgentEnvelope(payload, mapGrokEventCore(kind, payload));
  if (inSubagent || typeof raw.cwd !== "string" || raw.cwd.length === 0) return mapped;
  // As for Claude Code: the cwd and the conversation id `--resume` takes.
  const cwdMessage = { kind: "cwd_changed", cwd: raw.cwd };
  if (typeof raw.session_id === "string") cwdMessage.sessionId = raw.session_id;
  return [cwdMessage, ...[mapped ?? []].flat()];
}

// Phase 5 (Track A) — the wire kinds hook-protocol.ts declares an
// agentId/agentType envelope for (file_change, tool_failure, subagent).
// Stamped in ONE place (applyAgentEnvelope, called from mapClaudeCodeEvent
// below) rather than in every individual map* function above, since Claude
// Code's base hook-input schema carries agent_id/agent_type on any event
// fired inside a subagent (verified empirically, not just documented) —
// every mapper already receives that same `payload`.
const AGENT_ATTRIBUTABLE_KINDS = new Set(["file_change", "tool_failure", "subagent"]);

// Non-empty, not just typeof === "string" — an empty agent_id/agent_type is
// treated as absent rather than stamped verbatim. Otherwise a mapper's own
// deliberate drop of an empty value (e.g. mapClaudeCodeSubagentStart's
// truthy check on agentType) would be silently undone right back onto the
// message by this function running afterward (independent review finding
// on PR #414 — traced the exact round-trip). hook-protocol.ts's
// parseAgentEnvelope also drops an empty/oversized value defensively, so
// this isn't load-bearing for correctness anymore, but not sending garbage
// over the wire in the first place is the better fix at the source.
function isNonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function withAgentEnvelope(payload, message) {
  if (message === null || message === undefined || !AGENT_ATTRIBUTABLE_KINDS.has(message.kind)) {
    return message;
  }
  const agentId = isNonEmptyString(payload?.agent_id) ? payload.agent_id : undefined;
  const agentType = isNonEmptyString(payload?.agent_type) ? payload.agent_type : undefined;
  if (agentId === undefined && agentType === undefined) return message;
  return {
    ...message,
    // Never overwrites a value a specific mapper already set (e.g. a
    // future mapper reading its own agentId/agentType) — same source
    // field either way, but a mapper's own read stays authoritative.
    // No current mapper sets `agentId` itself (only
    // mapClaudeCodeSubagentStart's `agentType`), so this guard is
    // forward-compatible rather than load-bearing today.
    ...(agentId !== undefined && message.agentId === undefined ? { agentId } : {}),
    ...(agentType !== undefined && message.agentType === undefined ? { agentType } : {}),
  };
}

function applyAgentEnvelope(payload, mapped) {
  if (mapped === null || mapped === undefined) return mapped;
  return Array.isArray(mapped)
    ? mapped.map((m) => withAgentEnvelope(payload, m))
    : withAgentEnvelope(payload, mapped);
}

// Issue #4197 — the observational PreToolUse that marks a tool call as in
// flight. Claude Code only, so it sits here rather than in
// mapClaudeCodeEventCore, which mcode shares: mcode has no
// PostToolUseFailure, so a start from it could never be released. The tool
// list repeats the adapter's PreToolUse matcher for the same reason (a
// hand-widened matcher must not start something that never ends).
const TOOL_START_TOOLS_RE = /^(?:Bash|WebFetch|WebSearch|mcp__.*)$/;
const TOOL_SUMMARY_MAX_CHARS = 80;

export function mapClaudeCodeToolStart(payload) {
  const tool = payload?.tool_name;
  if (typeof tool !== "string" || !TOOL_START_TOOLS_RE.test(tool)) return null;
  const result = { kind: "tool_start", tool };
  const command = tool === "Bash" ? payload?.tool_input?.command : undefined;
  if (typeof command === "string") {
    const summary = command.replace(/\s+/g, " ").trim();
    if (summary.length > 0) {
      result.summary =
        summary.length > TOOL_SUMMARY_MAX_CHARS
          ? `${summary.slice(0, TOOL_SUMMARY_MAX_CHARS - 1)}…`
          : summary;
    }
  }
  return result;
}

// Issue: worktree/branch detection — Claude Code's base hook-input schema
// includes a `cwd` field on every event, not just CwdChanged's own
// old_cwd/new_cwd pair (confirmed against the CLI's own hookEventName-
// tagged payload schema). Relying on CwdChanged alone left `liveCwd`
// lagging badly: Claude Code only fires it from its own shell-set-cwd path,
// so a session could sit on a stale cwd through many later tool calls
// before CwdChanged happened to catch up (observed live — see this
// session's own plan doc). Piggybacking a `cwd_changed` onto every event
// converges `liveCwd` within a single hook call instead.
//
// Deliberately excludes the CwdChanged event itself: its own base `cwd` is
// the PRE-change directory (the authoritative new one is `new_cwd`, already
// handled by mapClaudeCodeCwdChanged above), so piggybacking it here would
// race a stale value ahead of the fresh one.
//
// Ordering: the piggybacked cwd_changed is always pushed FIRST, whatever
// the core mapper returned SECOND — same reasoning as
// mapCodexPostToolUse's matching comment: a git_branch message carrying
// `worktree` also sets `_liveCwd` itself, so pushing the stale payload.cwd
// after it would silently overwrite the correct worktree path this same
// event just reported.
export function mapClaudeCodeEvent(kind, payload) {
  const core = mapClaudeCodeEventCore(kind, payload);
  const mapped = applyAgentEnvelope(
    payload,
    kind === "PreToolUse" && core === null ? mapClaudeCodeToolStart(payload) : core,
  );
  if (kind === "CwdChanged") return mapped;

  const cwd = payload?.cwd;
  if (typeof cwd !== "string" || cwd.length === 0) return mapped;

  const cwdMessage = { kind: "cwd_changed", cwd };
  // Issue #2268 — every Claude hook payload carries `transcript_path`, the
  // JSONL file of this session's conversation. It rides on the cwd_changed
  // that is already sent with every event (see the comment above), so the
  // backend learns it on the first hook of the session and again after a
  // restart, with no extra message per event.
  if (typeof payload.transcript_path === "string" && payload.transcript_path.length > 0) {
    cwdMessage.transcriptPath = payload.transcript_path;
  }
  // Claude's own conversation id, riding the same message for the same reason:
  // it is what `claude --resume <id>` takes, so a session the host's reboot
  // killed can be picked up where it left off.
  if (typeof payload.session_id === "string" && payload.session_id.length > 0) {
    cwdMessage.sessionId = payload.session_id;
  }
  if (mapped === null || mapped === undefined) return [cwdMessage];
  return Array.isArray(mapped) ? [cwdMessage, ...mapped] : [cwdMessage, mapped];
}

// Issue #846 — live-verified against a real `apply_patch` PostToolUse firing
// (codex-cli 0.149.0, both a plain edit and a rename). Two things confirmed:
// `tool_input.command` IS a plain string (the argv-array shape a strings-dump
// of the binary's own model-facing tool instructions suggested was never
// what actually reaches this hook), and a rename emits `*** Update File:
// <old>` immediately followed by `*** Move to: <new>` — a second header line
// this regex used to silently ignore, reporting a rename as a `modify` on
// the OLD path with the new path never surfaced at all. The alternation's
// third branch captures that line; mapCodexPostToolUse below rewrites the
// most recently pushed entry's path when it's present, since Codex's own
// apply_patch grammar (`update_hunk: "*** Update File: " filename LF
// change_move? change?`) only ever emits "Move to" directly after the
// "Update File" header for that same file, never detached from it.
const APPLY_PATCH_HEADER_RE = /^\*\*\* (?:(Update|Add|Delete) File: (.+)|Move to: (.+))$/gm;
const APPLY_PATCH_ACTION_BY_VERB = { Update: "modify", Add: "create", Delete: "delete" };

// Issue #1230 — codex's own Stop hook carries `last_assistant_message` as a
// required (nullable) field, confirmed live against the installed codex-cli
// 0.154.0 (the same field name Claude Code's mapClaudeCodeStop reads), so
// this now forwards it the same way instead of discarding it.
export function mapCodexStop(payload) {
  const result = { kind: "progress", phase: "done" };
  if (payload && typeof payload.last_assistant_message === "string") {
    result.lastAssistantMessage = payload.last_assistant_message;
  }
  return result;
}

export function mapCodexSessionStart(payload) {
  const source = typeof payload?.source === "string" ? payload.source : undefined;
  // Issue #1734 — Codex's own `transcript_path`: the absolute path of the
  // session's rollout file. Codex's hook payloads carry no error, status or
  // usage field at all (their schemas are `additionalProperties: false`),
  // so a provider rate limit is invisible to every hook — and codex does not
  // even fire `Stop` for a turn that failed. The rollout file is where
  // codex records the failure as a machine-readable `codex_error_info`, so
  // the path is what lets the backend read it. See codex-rollout.mjs.
  const transcriptPath =
    typeof payload?.transcript_path === "string" ? payload.transcript_path : undefined;
  const result = { kind: "session_start" };
  if (source !== undefined) result.source = source;
  if (transcriptPath !== undefined) result.transcriptPath = transcriptPath;
  // The conversation id `codex resume <id>` takes, so a session the host's
  // reboot killed can be picked up where it left off. Fires again on `/clear`
  // and a new conversation, so the newest id wins.
  const sessionId = payload?.session_id;
  if (typeof sessionId !== "string" || sessionId.length === 0) return result;
  return [result, { kind: "agent_session", sessionId }];
}

export function mapCodexSessionEnd(payload) {
  const reason = typeof payload?.reason === "string" ? payload.reason : "other";
  return { kind: "session_end", reason };
}

// Issue #264 rescope — PermissionRequest is now the blocking
// permission-approval channel (see formatGateDecision's codex case, which
// reuses Claude Code's dialect verbatim — confirmed live against installed
// codex-cli 0.149.0 that the reply shape is byte-identical). Unlike Claude
// Code, Codex has no ExitPlanMode-equivalent tool to exempt, so every
// PermissionRequest becomes a review_gate — there's no observational
// permission_request fallback left for this agent at all.
//
// Reuses summarizeToolCall (concurrent-gates investigation) rather than
// building its own `${toolName}: ${detail}` shape: this previously neither
// prefixed the tool name nor truncated, unlike the Claude Code path above,
// so a long Codex command (e.g. a chained `git worktree add … && …`) landed
// unbounded in gatePrompt and was persisted verbatim into the session state
// file. summarizeToolCall already gives both for free and is exercised by
// the Claude Code tests above.
export function mapCodexPermissionRequest(payload) {
  return { kind: "review_gate", state: "waiting", prompt: summarizeToolCall(payload) };
}

// Issue: extend surfaced session statuses — was previously mapped to a
// generic `notification` message, which made every single prompt submission
// look like an attention-worthy event (a real, if minor, pre-existing bug:
// UserPromptSubmit fires on ordinary human input, not on anything the agent
// itself is signaling). `turn_start` is the correct, deterministic "a new
// turn began" signal instead — same remap Claude Code's own
// mapClaudeCodeUserPromptSubmit uses.
export function mapCodexUserPromptSubmit() {
  return { kind: "turn_start" };
}

export function mapCodexPostToolUse(payload) {
  // Issue: sidebar worktree detection — Bash tool calls may contain
  // `git worktree add` or a plain `git checkout`/`git switch`, either
  // mapped to `git_branch`. Also forward the common `cwd` field from the
  // hook inputs.
  if (payload?.tool_name === "Bash") {
    const branchMsg = detectWorktreeAdd(payload, payload?.cwd) ?? detectGitCheckout(payload);
    const result = [];
    // cwd_changed goes FIRST, branch SECOND: `payload.cwd` here is the
    // directory the command started in (before any worktree it just
    // created), while a `git_branch` message carrying `worktree` also sets
    // `_liveCwd` itself (see pty-manager.ts's "git_branch" case). Pushing
    // the stale cwd after the branch message would let it silently
    // overwrite the correct worktree path this same event just reported.
    if (typeof payload.cwd === "string" && payload.cwd.length > 0) {
      result.push({ kind: "cwd_changed", cwd: payload.cwd });
    }
    if (branchMsg) result.push(branchMsg);
    return result;
  }
  if (payload?.tool_name !== "apply_patch") {
    return [];
  }
  const command = payload?.tool_input?.command;
  if (typeof command !== "string" || command.length === 0) {
    return [];
  }
  const messages = [];
  let lastEntry = null;
  for (const match of command.matchAll(APPLY_PATCH_HEADER_RE)) {
    const [, verb, rawPath, moveTarget] = match;
    if (verb === undefined) {
      // A "*** Move to: <path>" line — rewrite the path this same hunk's
      // "Update File" header already pushed, rather than adding a second
      // entry. `lastEntry` guard is defense-in-depth (see this const's own
      // doc comment above for why Codex's grammar guarantees the ordering;
      // still don't crash if a future format ever violates it) — and is only
      // ever non-null here when the PRECEDING header was an Update (see
      // below), never an Add/Delete, so a "Move to" that shouldn't exist per
      // the grammar can't silently mis-rewrite an unrelated entry's path.
      if (lastEntry && typeof moveTarget === "string") {
        const path = moveTarget.trim();
        if (path.length > 0) lastEntry.path = path;
      }
      continue;
    }
    const path = rawPath.trim();
    if (path.length === 0) continue;
    const entry = { kind: "file_change", path, action: APPLY_PATCH_ACTION_BY_VERB[verb] };
    messages.push(entry);
    // Only an Update entry can legitimately be followed by "Move to" per
    // Codex's grammar — resetting to null for Add/Delete (rather than
    // leaving a stale reference to some EARLIER Update entry from a
    // different file in a multi-file patch) is what makes the guard above
    // a true no-op instead of a wrong-file rewrite (self-review, issue #846).
    lastEntry = verb === "Update" ? entry : null;
  }
  return messages;
}

// Issue: extend surfaced session statuses (Codex parity) — confirmed live
// against installed codex-cli 0.149.0's own embedded hook I/O schemas that
// both PreCompact and PostCompact carry a required `trigger` (manual|auto)
// field, unlike Claude Code's own PostCompact (which carries none, hence
// mapClaudeCodePostCompact takes no payload at all) — each per-agent mapper
// reflects what that agent's real payload contains, not a shared shape.
export function mapCodexPreCompact(payload) {
  const trigger =
    payload?.trigger === "manual" || payload?.trigger === "auto" ? payload.trigger : undefined;
  return trigger
    ? { kind: "compact", state: "started", trigger }
    : { kind: "compact", state: "started" };
}

export function mapCodexPostCompact(payload) {
  const trigger =
    payload?.trigger === "manual" || payload?.trigger === "auto" ? payload.trigger : undefined;
  return trigger
    ? { kind: "compact", state: "finished", trigger }
    : { kind: "compact", state: "finished" };
}

// Confirmed live (codex-cli 0.149.0's subagent-start.command.input schema):
// `agent_id`/`agent_type` are both REQUIRED on SubagentStart, unlike Claude
// Code's own optional pair — read defensively anyway (a schema is a contract
// with the CLI author, not a runtime guarantee the forwarder should trust
// blindly), same posture as every other mapper in this file.
export function mapCodexSubagentStart(payload) {
  const agentType = typeof payload?.agent_type === "string" ? payload.agent_type : undefined;
  return agentType
    ? { kind: "subagent", state: "started", agentType }
    : { kind: "subagent", state: "started" };
}

// Confirmed live (codex-cli 0.149.0's subagent-stop.command.input schema):
// `agent_id`/`agent_type`/`last_assistant_message` (nullable) are all
// present — no `background_tasks` field the way Claude Code's SubagentStop
// carries (issue #428), so that field is simply never populated for Codex.
export function mapCodexSubagentStop(payload) {
  const result = { kind: "subagent", state: "finished" };
  if (typeof payload?.last_assistant_message === "string") {
    result.summary = payload.last_assistant_message;
  }
  return result;
}

function mapCodexEventCore(kind, payload) {
  switch (kind) {
    case "Stop":
      return mapCodexStop(payload);
    case "SessionStart":
      return mapCodexSessionStart(payload);
    case "SessionEnd":
      return mapCodexSessionEnd(payload);
    case "PermissionRequest":
      return mapCodexPermissionRequest(payload);
    case "UserPromptSubmit":
      return mapCodexUserPromptSubmit();
    case "PostToolUse":
      return mapCodexPostToolUse(payload);
    case "PreCompact":
      return mapCodexPreCompact(payload);
    case "PostCompact":
      return mapCodexPostCompact(payload);
    case "SubagentStart":
      return mapCodexSubagentStart(payload);
    case "SubagentStop":
      return mapCodexSubagentStop(payload);
    default:
      return null;
  }
}

// Issue: extend surfaced session statuses (Codex parity) — Codex's own
// PostToolUse/SubagentStart/SubagentStop payloads carry `agent_id`/
// `agent_type` too (confirmed live against the installed CLI's embedded
// schemas — see mergeCodexHooks' own registration comment in codex.ts), so
// the same agent-attribution envelope Claude Code's mapper applies
// (applyAgentEnvelope, Phase 5 Track A) now applies here too.
export function mapCodexEvent(kind, payload) {
  return applyAgentEnvelope(payload, mapCodexEventCore(kind, payload));
}

export function mapAgyPreToolUse(payload) {
  const toolCall = payload?.toolCall;
  if (toolCall?.name !== "run_command") return null;
  const commandLine = toolCall?.args?.CommandLine;
  const cwd = toolCall?.args?.Cwd;

  const result = [];
  // cwd_changed goes FIRST, branch SECOND — same reasoning as
  // mapCodexPostToolUse above: `Cwd` here is the directory the command
  // started in, and a `git_branch` message carrying `worktree` also sets
  // `_liveCwd` itself, so pushing the stale pre-command cwd after it would
  // silently overwrite the correct worktree path.
  if (typeof cwd === "string" && cwd.length > 0) {
    result.push({ kind: "cwd_changed", cwd });
  }
  if (typeof commandLine === "string" && commandLine.length > 0) {
    // Chained commands (`git fetch ... && git worktree add ...`) are tried
    // segment by segment — see splitShellSegments — with the LAST matching
    // segment winning, same as detectWorktreeAdd/detectGitCheckout.
    let branchMsg = null;
    let seenCd = false;
    for (const segment of splitShellSegments(commandLine)) {
      if (isCdSegment(segment)) {
        seenCd = true;
        continue;
      }
      const worktreeParsed = parseWorktreeAddCommand(segment);
      if (worktreeParsed) {
        const worktree = resolveWorktreePath(segment, worktreeParsed.worktree, cwd, seenCd);
        branchMsg = {
          kind: "git_branch",
          branch: worktreeParsed.branch,
          worktree,
        };
        continue;
      }
      // Issue: sidebar worktree detection — same plain `git checkout`/
      // `git switch` detection Claude Code and Codex get, for agy's
      // run_command tool. Sessions sharing one working directory (no
      // worktree) only change branch this way.
      const checkoutParsed = parseGitCheckoutCommand(segment);
      if (checkoutParsed) {
        branchMsg = { kind: "git_branch", branch: checkoutParsed.branch };
      }
    }
    if (branchMsg) result.push(branchMsg);
  }
  return result.length > 0 ? result : null;
}

export function mapAgySessionStart(payload) {
  const source = typeof payload?.source === "string" ? payload.source : undefined;
  return source ? { kind: "session_start", source } : { kind: "session_start" };
}

// No mapAgySessionEnd (issue #461, removed) — a registered SessionEnd hook
// never actually fires, verified empirically (see docs/agent-hooks.md's agy
// section for the full narrative). See agy.ts's mergeAgyHooks for the
// corresponding registration removal.

export function mapAgyEvent(kind, payload) {
  const mapped = mapAgyEventCore(kind, payload);
  return kind === "SessionStart" || kind === "Stop"
    ? withAgentSession(payload?.conversationId, mapped)
    : mapped;
}

function mapAgyEventCore(kind, payload) {
  switch (kind) {
    case "Stop": {
      // `fullyIdle` (verified live against the installed agy binary, agy
      // 1.1.15 — a real Stop payload on this host carried
      // `"fullyIdle": true` with exactly this key/casing, matching agy's own
      // bundled docs/hooks.md: "true if all background tasks are done") is
      // agy's own signal that a Stop can genuinely be trusted as "my whole
      // turn — not just this one model step — is over." Without this, every
      // agy Stop reads as `progress phase:"done"` with no `backgroundTasks`
      // field at all, which latches `deriveSessionStatus`'s `finished`
      // status (a real hook-confirmed signal, outranking every guess) even
      // while agy is still waiting on its own background shell commands —
      // exactly what happened in Task Master trial 220921 / PR #743: a
      // review agent repeatedly ended its turn ("I will wait for the
      // verification tasks to complete") while npm test/lint were still
      // running, and Mullion's reconciler read the first such Stop as "the
      // review is done" 21 seconds before the review's own findings file
      // was actually written.
      //
      // Symmetric on purpose — the `fullyIdle === true` (or absent, for an
      // older agy build) branch below explicitly reports `backgroundTasks:
      // []`, never omits the field. hook-handlers.ts's `progress` handler
      // implements "absent ≠ cleared": a message with no `backgroundTasks`
      // field must not wipe a previously-latched outstanding set. Omitting
      // the field here on the "actually idle" Stop would mean a PRIOR
      // `fullyIdle: false` Stop's synthesized entry never clears — the
      // session would stick at the `background` status forever, and a
      // perfectly good review verdict would never be ingested at all. That
      // failure mode is silent (no comment, no latch, nothing visible on
      // the PR) — strictly worse than the "inconclusive" comment this PR is
      // part of fixing.
      const stillBusy = payload?.fullyIdle === false;
      const reason =
        typeof payload?.terminationReason === "string" ? payload.terminationReason : null;
      // agy reports the reason in upper case ("ERROR", captured live against
      // agy on 2026-11-17 with the quota exhausted), so compare
      // case-insensitively: an exact "error" match never fired and a
      // quota-exhausted turn looked like a clean finish (issue #3233).
      const isErrorStop = reason?.toLowerCase() === "error";
      const messages = [
        {
          kind: "progress",
          phase: "done",
          ...(isErrorStop ? { terminatedByError: true } : {}),
          backgroundTasks: stillBusy
            ? [
                {
                  id: "agy-background",
                  type: "background",
                  status: "running",
                  description: "agy reported outstanding background tasks",
                },
              ]
            : [],
        },
      ];
      if (isErrorStop) {
        const error = typeof payload?.error === "string" ? payload.error : "";
        const stopFailure = {
          kind: "stop_failure",
          error,
          terminationReason: reason,
          fullyIdle: payload?.fullyIdle === true,
        };
        // Issue #1356 — agy has no `error_type` enum of its own the way
        // Claude Code does (mapClaudeCodeStopFailure above reads
        // `payload.error_type` directly); this is agy's own `error` string
        // carrying GCP/Antigravity's literal quota-exhaustion wording,
        // confirmed verbatim from a real occurrence: "RESOURCE_EXHAUSTED
        // (code 429): Individual quota reached...". Setting `errorType`
        // here (not `errorDetail` — hook-protocol.ts's own
        // StopFailureHookMessage derives errorDetail FROM errorType, same
        // as Claude Code's path) lets isRateLimitGraceActive
        // (task-rate-limit-grace.ts) recognize this exactly the way it
        // already does for Claude Code's own rate_limit error_type.
        // Deliberately narrow — only the exact, confirmed gRPC status
        // token, not a looser "quota"/"limit" wording match: task-reconciler.ts
        // special-cases only the precise "rate_limit" label, "every other
        // value is treated as a normal failure," so a broader match here
        // would risk misclassifying an unrelated agy error (a disk/storage
        // quota, some other resource-exhaustion condition) as recoverable.
        // `RESOURCE_EXHAUSTED` is Google Cloud's own gRPC status code name
        // (grpc.StatusCode.RESOURCE_EXHAUSTED, code 429 in agy's own HTTP
        // mapping) — specific enough on its own without an additional
        // "quota reached" match that would just be unanchored English.
        //
        // See hook-handlers.ts's stop_failure handler for the companion fix
        // this needs to actually be reachable in practice: mapAgyEvent's
        // Stop case (below) also emits a `progress: done` message for the
        // SAME error-terminated turn, which — unlike Claude Code, where Stop
        // and StopFailure are separate hooks and this never happens
        // together — latches `lastTurnEndedAt` at the same moment as this
        // `stop_failure`, which task-reconciler.ts's own comments document
        // as an invariant this violates ("A `stop_failure` never sets
        // `lastTurnEndedAt`"). Without that companion fix, this
        // classification alone doesn't survive `staleErrorSeconds`'s TTL.
        if (error.includes("RESOURCE_EXHAUSTED")) {
          stopFailure.errorType = "rate_limit";
        }
        messages.push(stopFailure);
      }
      return messages;
    }
    // agy has no PermissionRequest-equivalent hook (checked against its own
    // bundled hooks.md and confirmed empirically — see docs/agent-hooks.md),
    // so unlike Claude Code/Codex it has no way to answer a permission
    // prompt remotely. Issue #264 rescope removed the review_gate this used
    // to emit (agy's PreToolUse/run_command served dual observational+gate
    // duty, blocking only when MULLION_REVIEW_GATE_ENABLED was true) — that
    // flag and mechanism are gone. mapAgyPreToolUse's git_branch/cwd_changed
    // worktree-detection output is unaffected; it never depended on gating.
    case "PreToolUse":
      return mapAgyPreToolUse(payload);
    case "PostToolUse": {
      const tc = payload?.toolCall;
      if (!tc || typeof tc.name !== "string") return null;
      if (
        tc.name !== "write_to_file" &&
        tc.name !== "replace_file_content" &&
        tc.name !== "multi_replace_file_content"
      )
        return null;
      const args = tc.args || {};
      const filePath =
        typeof args.TargetFile === "string"
          ? args.TargetFile
          : typeof args.FilePath === "string"
            ? args.FilePath
            : null;
      if (!filePath) return null;
      return { kind: "file_change", path: filePath, action: "modify" };
    }
    case "SessionStart":
      return mapAgySessionStart(payload);
    default:
      return null;
  }
}

// Agent-supplied text (a turn's final message, a plan, an error) has no size
// limit of its own, and a line over the hook socket's limit is never delivered.
// Limits are in bytes of the serialized string, since escaping and multi-byte
// characters make that larger than the character count.
const MAX_TEXT_BYTES = 128 * 1024;
// Smaller, because one message can carry many background tasks.
const MAX_TASK_TEXT_BYTES = 2 * 1024;
const SHORTENED_MARKER = "\n\n[… shortened by Mullion …]\n\n";

/** Keeps the start and the end of `text`: readers of a final message take its
 * head, and the rate-limit reset time is parsed from its tail. */
function shortenText(text, maxBytes) {
  let bytes = Buffer.byteLength(JSON.stringify(text));
  let result = text;
  let keep = text.length;
  while (bytes > maxBytes) {
    keep = Math.floor(keep * Math.min(0.95, maxBytes / bytes));
    const half = Math.floor(keep / 2);
    // Never leave half of a surrogate pair on either side of the cut.
    const head = text.slice(0, half).replace(/[\uD800-\uDBFF]$/, "");
    const tail = text.slice(text.length - half).replace(/^[\uDC00-\uDFFF]/, "");
    result = `${head}${SHORTENED_MARKER}${tail}`;
    bytes = Buffer.byteLength(JSON.stringify(result));
  }
  return result;
}

/** Applies the limit to every string in a hook message, so no mapper can forget
 * a field. */
export function boundMessage(value, maxBytes = MAX_TEXT_BYTES) {
  if (typeof value === "string") return shortenText(value, maxBytes);
  if (Array.isArray(value)) return value.map((item) => boundMessage(item, maxBytes));
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      boundMessage(item, key === "backgroundTasks" ? MAX_TASK_TEXT_BYTES : maxBytes),
    ]),
  );
}

export function buildForwarderMessage(agent, kind, payload) {
  return boundMessage(mapForAgent(agent, kind, payload));
}

function mapForAgent(agent, kind, payload) {
  switch (agent) {
    case "claude-code":
      return mapClaudeCodeEvent(kind, payload ?? {});
    case "codex":
      return mapCodexEvent(kind, payload ?? {});
    case "agy":
      return mapAgyEvent(kind, payload ?? {});
    case "mcode":
      return mapMcodeEvent(kind, payload ?? {});
    case "grok":
      return mapGrokEvent(kind, payload ?? {});
    default:
      return null;
  }
}

// Issue #264 rescope — `decision` is one of three values now, not two:
// "approved"/"denied" for a real human decision (from POST
// /api/sessions/:id/review-gate), and "no_response" when nobody ever
// answered (hooks.ts's GATE_TIMEOUT_MS expiring, or this forwarder's own
// runGate() timing out / hitting a socket error — see forwarder.mjs).
// "no_response" formats to a bare `{}` — confirmed live (installed Claude
// Code 2.1.220, a real interactive session) to fall through cleanly to
// Claude Code's OWN native permission dialog, which is the whole point:
// unlike the old PreToolUse/Bash gate (which failed closed — an unanswered
// gate denied the tool call outright), an unanswered PermissionRequest here
// degrades to exactly what would have happened with no Mullion involved at
// all, not a worse outcome than not having this feature.
export function formatClaudeCodeGateDecision(decision, reason) {
  if (decision === "no_response") return {};
  return {
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: {
        behavior: decision === "approved" ? "allow" : "deny",
        ...(decision === "denied" ? { message: reason ?? "Denied via Mullion" } : {}),
      },
    },
  };
}

export function formatGateDecision(agent, decision, reason) {
  switch (agent) {
    case "claude-code":
      return formatClaudeCodeGateDecision(decision, reason);
    case "codex":
      // Verified live (installed codex-cli 0.149.0, real interactive
      // session, --dangerously-bypass-hook-trust for verification only):
      // Codex's PermissionRequest decision shape
      // (`hookSpecificOutput.decision.{behavior,message}`) is byte-identical
      // to Claude Code's — see formatClaudeCodeGateDecision above. Never set
      // `interrupt`, `updatedInput`, or `updatedPermissions`: Codex's own
      // embedded schema documents all three as fail-closed if present.
      return formatClaudeCodeGateDecision(decision, reason);
    case "mcode":
      // mcode's plugin hooks use the CLAUDE CODE dialect (the plugin format
      // it reads IS Claude Code's — see mapMcodeEvent's header), so the
      // `hookSpecificOutput.decision.{behavior,message}` shape is the right
      // one to emit.
      //
      // This is ALSO the mechanism by which skip-permissions works for
      // mcode: with the bypass on, Mullion's hook server answers the
      // PermissionRequest with "allow" instead of raising a review gate.
      // mcode honours a PermissionRequest hook result of
      // `{"decision":"allow"}` (its own code has the
      // `"PermissionRequest"?{decision:"allow"` branch) and equally honours
      // the CLAUDE-format hookSpecificOutput form, so the Claude shape
      // below works unchanged.
      return formatClaudeCodeGateDecision(decision, reason);
    // agy has no gate dialect at all — it never registers a
    // PermissionRequest-equivalent hook (see mapAgyEvent's PreToolUse
    // comment above).
    default:
      console.error(
        `forwarder: no gate dialect registered for agent "${agent}" — this should be unreachable`,
      );
      return {};
  }
}

export function formatClaudeCodeSessionStartOutput(additionalContext) {
  return {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext,
    },
  };
}

export function formatAgySessionStartOutput(additionalContext) {
  // agy's hook I/O uses a protobuf-JSON schema, NOT Claude Code/Codex's
  // hookSpecificOutput shape — extracted from the descriptor embedded in
  // the installed `agy` binary (`third_party/jetski/hooks_pb/hooks.proto`,
  // package `exa.hooks_pb`, agy 1.1.8): `SessionStartHookResult` has a
  // single field, `inject_steps` (json name `injectSteps`), an array of
  // `HookInjectedStep` — a oneof including `ephemeralMessage` (a plain
  // string, documented elsewhere as "transient system message"). This
  // reuses that same shape `PreInvocationHookResult` uses (see the
  // PreInvocation fallback note below), since both fields are literally
  // the same `inject_steps` proto field.
  return { injectSteps: [{ ephemeralMessage: additionalContext }] };
}

// Issue #437 (split into 437a/437b/437c, one PR per agent) — this is the
// dialect-dispatch seam #264 (review-gate PreToolUse dialects) also extends;
// see formatGateDecision above for the sibling switch. Keep new agent cases
// here, not a parallel switch elsewhere.
export function formatSessionStartOutput(agent, additionalContext) {
  switch (agent) {
    case "claude-code":
      return formatClaudeCodeSessionStartOutput(additionalContext);
    case "codex":
      // Verified against the installed Codex CLI's own embedded hook I/O
      // schema (codex-cli 0.145.0): SessionStart's
      // "hookSpecificOutput.additionalContext" shape is byte-identical to
      // Claude Code's, and the schema enforces `additionalProperties: false`
      // at both levels — a schema drift on a future codex-cli upgrade would
      // make Codex reject this reply silently (no error surfaced back to
      // Mullion), so re-verify this shape against the embedded schema when
      // bumping the Codex CLI this host targets, same as the version facts
      // already tracked in hook-adapters/codex.ts. Delivery also depends on
      // the user's one-time interactive `/hooks` trust grant for this
      // Mullion-owned hook group (see hook-adapters/codex-trust.ts) —
      // untrusted, Codex silently skips the hook entirely, so this never
      // throws or blocks on that either.
      return formatClaudeCodeSessionStartOutput(additionalContext);
    case "mcode":
      // mcode reads the CLAUDE CODE plugin format (`.claude-plugin/plugin.json`),
      // so its hook-result dialect IS Claude Code's — including SessionStart's
      // `hookSpecificOutput.additionalContext`. Verified in mcode 0.6.12's own
      // code: the CLAUDE-format result parser reads the additional context out
      // of `hookSpecificOutput.additionalContext` (a string) and REQUIRES
      // `hookSpecificOutput.hookEventName` to equal the event name — which
      // formatClaudeCodeSessionStartOutput already emits.
      //
      // Without this case mcode's SessionStart reply would be a bare `{}` and
      // Mullion's project briefing would never reach an mcode session.
      return formatClaudeCodeSessionStartOutput(additionalContext);
    case "agy":
      // CONFIRMED against a live SessionStart firing (issue #715 — this was
      // previously UNVERIFIED, issue #437b, under the same "no CI or local
      // run here could safely trigger a real hook firing without a live,
      // paid model turn" constraint documented for Codex's apply_patch
      // extractor in docs/agent-hooks.md; #715 spent that live turn). Two
      // facts used to pull in opposite directions: agy's OWN bundled
      // hooks.md (`~/.gemini/antigravity-cli/builtin/skills/
      // agy-customizations/docs/hooks.md`, shipped with agy 1.1.8+ — its
      // "Supported Event Types" table) omits SessionStart entirely — the
      // string "SessionStart" does not appear anywhere in that file. But the
      // recognized hook-name set embedded in the installed `agy` binary
      // itself (alongside PreToolUse/PostToolUse/PreInvocation/
      // PostInvocation/Stop) includes it, hook-adapters/agy.ts already
      // registers it unconditionally, and the binary carries real call-site
      // symbols for it — `hookcaller.CallSessionStartHook` and
      // `prehooks.NewSessionStartProviderHook` — not just a recognized name
      // with no wiring behind it.
      //
      // The open question this comment used to raise — whether agy's OWN
      // decoder (`hookcaller.maybeParseProtoBytes`, proto-based, not a plain
      // JSON struct) accepts this exact shape — is resolved: it does. Probed
      // live with `agy --print "<question only injected context could
      // answer>"`, with GEMINI.md removed from the working tree first so
      // agy's own native project-file loading (#711) couldn't be the actual
      // source of the answer — agy still answered correctly and named
      // "Project Briefing (`AGENTS.md`) — Injected by Mullion" as where it
      // learned it. See docs/agent-guide.md's "Live end-to-end verification
      // (issue #715)" section for the full probe summary. The PreInvocation
      // fallback described in earlier revisions of this comment is no longer
      // needed.
      return formatAgySessionStartOutput(additionalContext);
    default:
      return {};
  }
}

export function parseHookStdin(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  return parsed;
}

// Issue #462 — a message array can carry a piggybacked sibling (most
// commonly cwd_changed — see mapClaudeCodeEvent above) alongside a blocking
// message (review_gate/session_start) that forwarder.mjs's forward() reads a
// reply for. A sibling sent ahead of the blocking message must never itself
// elicit a reply from hooks.ts, or that reply would be misread as the
// blocking message's own decision/additionalContext (both runGate/
// runSessionStart settle on the FIRST reply line and destroy the socket).
// These are every kind hooks.ts replies to immediately (review_gate/
// session_start/promote_request/browser_action) — necessary, but NOT
// sufficient on its own: a "safe" kind (cwd_changed/git_branch) that fails
// hook-protocol.ts's own validation also elicits an {error} reply from
// hooks.ts, which this Set can't catch by kind alone (independent review,
// PR #466 — see parseWorktreeAddCommand/parseGitCheckoutCommand above for
// the actual mapper-side fix: never construct a git_branch message with an
// empty branch in the first place, which is the concrete way this was
// reachable).
export const REPLY_ELICITING_KINDS = new Set([
  "review_gate",
  "session_start",
  "promote_request",
  "browser_action",
  "github_token",
]);

/** Splits `messages` into the siblings that should be sent ahead of
 * `blockingMessage`, filtering out `blockingMessage` itself and any
 * REPLY_ELICITING_KINDS message that shouldn't have been in the array
 * alongside a blocking one (see that Set's own comment for why this is a
 * defensive backstop, not the primary guarantee). Logs to stderr — never
 * stdout, which forwarder.mjs's main() reserves for this hook's own JSON
 * decision — when it actually drops something, so a future mapper
 * regression that produces one of these kinds as a sibling doesn't vanish
 * without a trace. Lives here (not forwarder.mjs) so its drop+log branch
 * can be unit-tested directly with a synthetic payload, since no real
 * mapper produces a reply-eliciting sibling today (Hermes review, PR #466). */
export function siblingsFor(messages, blockingMessage) {
  const dropped = [];
  const siblings = messages.filter((m) => {
    if (m === blockingMessage) return false;
    if (REPLY_ELICITING_KINDS.has(m.kind)) {
      dropped.push(m.kind);
      return false;
    }
    return true;
  });
  if (dropped.length > 0) {
    console.error(
      `forwarder: dropped ${dropped.length} reply-eliciting sibling message(s) (${dropped.join(", ")}) alongside a blocking ${blockingMessage.kind} message`,
    );
  }
  return siblings;
}
