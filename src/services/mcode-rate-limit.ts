// Detect an mcode (MiniMax Code) turn that failed on a provider quota or rate
// limit, and report it the way the other CLIs already report theirs.
//
// THE PROBLEM
//
// Task Master's rate-limit grace keys off one exact string:
// `recordRateLimitEvent` (task-rate-limit-grace.ts) fires only when
// `info.errorDetail === "rate_limit"`, which a `stop_failure` hook message
// with `errorType: "rate_limit"` sets. Claude Code, agy and opencode send one;
// Codex gets one synthesized from its rollout (codex-rate-limit.ts, #1734).
// mcode sent nothing, so a worker whose Token Plan was exhausted sat at
// "generating" until the reconciler gave up on it and relaunched it into the
// same wall, every 30 minutes (branchDAM task 1678788: sessions 4517, 4546,
// 4547 and 4549 each failed within seconds of launch).
//
// WHY NOT A HOOK
//
// Read out of mcode 0.7.6's own bundle and confirmed against the live
// session's hook record:
//
// 1. mcode's plugin hook surface is SessionStart, SessionEnd,
//    UserPromptSubmit, PreToolUse, PermissionRequest, PostToolUse,
//    SubagentStart, SubagentStop, Stop, PreCompact and PostCompact. There is
//    no StopFailure; a plugin that declares one gets HOOK_EVENT_UNSUPPORTED.
// 2. `Stop` does not fire for a failed turn. Session 4549's only hook-driven
//    event was the UserPromptSubmit `generating`; the turn then failed
//    (mcode's own ledger: turn status `failed`, error code 42212, "Token Plan
//    usage limit reached ... (2056)") and no Stop arrived.
// 3. Its Stop payload would not have helped anyway: it carries only
//    `stop_hook_active` and `last_assistant_message`.
//
// WHERE THE SIGNAL IS
//
// The terminal. mcode writes its session state into the window title as
// `<status> | <session name> | MCode`, and a settled failed turn's status is
// `Failed` (mcode's title map: `fail: "Failed"`; `error: "Error"` is a
// different, session-level state). The failed turn's error is then painted
// on screen through mcode's error formatter, whose quota branches print a
// FIXED sentence, independent of the provider's own wording:
//
//   "Usage limit reached."                          (402, usage-limit /
//                                                    credits-exhausted codes,
//                                                    or "usage limit" text)
//   "The model provider is rate limiting requests." (429 / rate-limited codes)
//
// Both are matched only while the title says `Failed`, and only from output
// painted since the session last left that state, so a quota line from an
// earlier turn cannot classify a later, unrelated failure.
//
// mcode's private files (its runtime-state SQLite also records the error) are
// deliberately not read: that is the live runtime's own lease-guarded state.
//
// HOW IT IS REPORTED
//
// As the SAME `stop_failure` hook message the other adapters send, with
// `errorType: "rate_limit"`. Its handler (hook-handlers.ts) sets
// `errorState`/`errorDetail`, which is all the grace window and the
// reconciler need. A non-quota failure is left alone: it is not reported at
// all, exactly as before.
import { stripVTControlCharacters } from "node:util";
import { commandIsMcode } from "./hook-adapters/index.js";
import type { StopFailureHookMessage } from "./hook-protocol.js";

/** The label task-rate-limit-grace.ts keys off. Must match exactly. */
export const MCODE_RATE_LIMIT_ERROR_TYPE = "rate_limit";

/** mcode joins its title segments with ` | `. Its default order is
 * `status | session-name | app-name`, but the order is user-configurable
 * (`terminalTitle`), so the status is looked for as any whole segment. */
const TITLE_SEPARATOR = " | ";

/** Every status word in mcode's title map (0.7.6). */
export const TITLE_STATUSES: ReadonlySet<string> = new Set([
  "Ready",
  "Working",
  "Needs approval",
  "Needs input",
  "Needs login",
  "Done",
  "Failed",
  "Stopped",
  "Error",
]);

/** The title's status: its one segment that is a status word. The session
 * name is free text (a session title or a workspace basename) and can itself
 * be a status word, so a title with more than one is ambiguous and yields null:
 * detection fails closed rather than misreading a `Done` turn as `Failed`. */
function mcodeTitleStatus(title: string | null): string | null {
  if (title === null) return null;
  const statuses = title.split(TITLE_SEPARATOR).filter((segment) => TITLE_STATUSES.has(segment));
  return statuses.length === 1 ? statuses[0] : null;
}

/** The fixed sentences mcode's error formatter prints for a quota or rate
 * limit (see the module header). Words may be split by a wrap or by a cursor
 * move that stripping removes, hence `\s*` between them. */
const QUOTA_SENTENCES = ["Usage limit reached.", "The model provider is rate limiting requests."];
const QUOTA_SCREEN_RE = new RegExp(
  QUOTA_SENTENCES.map(
    (sentence) => `(${sentence.replace(".", "\\.").split(" ").join("\\s*")})`,
  ).join("|"),
);

/** mcode prints the error code on its own line right after the sentence. */
const CODE_RE = /Code: (\d+)/;

/** How much stripped output is kept. A failed-turn notice is a few lines; this
 * is enough to hold it across a repaint without growing per session. */
const TAIL_LIMIT = 4096;

/** mcode's title for a settled failed turn (its title map: `fail: "Failed"`). */
export function mcodeTitleIsFailed(title: string | null): boolean {
  return mcodeTitleStatus(title) === "Failed";
}

/** A window-title OSC (`ESC ] 0;` or `ESC ] 2;`) up to its terminator (BEL
 * or `ESC \\`). Node's stripVTControlCharacters does not remove these
 * whole (it leaves `;<title>` behind), so they are skipped here. */
// eslint-disable-next-line no-control-regex -- matching the raw OSC bytes is the point
const TITLE_OSC_RE = /\x1b\][02];[^\x07\x1b]*(?:\x07|\x1b\\)?/g;

/** Whether a read paints visible text under the title it ends with: only what
 * follows its last title OSC counts, since a read that retitles can still
 * carry the tail of the previous screen before it. Escape sequences alone
 * (a sync-output end, a cursor move) and bare control bytes paint nothing. */
function paintsText(chunk: string): boolean {
  let start = 0;
  for (const match of chunk.matchAll(TITLE_OSC_RE)) start = match.index + match[0].length;
  // stripVTControlCharacters leaves bare control bytes (a BEL, NUL padding).
  // eslint-disable-next-line no-control-regex -- control bytes paint nothing
  return /[^\s\x00-\x1f\x7f]/.test(stripVTControlCharacters(chunk.slice(start)));
}

/** mcode's title while a turn runs (its title map: `run: "Working"`). */
function mcodeTitleIsWorking(title: string | null): boolean {
  return mcodeTitleStatus(title) === "Working";
}

/**
 * Per-session detector, fed every PTY chunk together with the session's
 * current title. Returns the error text to report the first time a failed
 * turn is seen to be a quota or rate limit, and null otherwise. Reports once
 * per failed episode.
 *
 * Old output is forgotten on a title CHANGE, never per chunk: when the title
 * leaves `Failed` (that episode is over) and when it enters `Working` (a new
 * turn starts; mcode's only running status). Output painted while the title
 * still reads `Working` is kept, because mcode can paint the error a moment
 * before it retitles the window.
 *
 * Leaving `Failed` for `Working` is the exception: it forgets nothing until
 * text is painted under `Working`. Right after painting a failed turn's
 * notice, mcode 0.7.6 retitles `Failed` -> `Working` -> `Failed` back to
 * back, with nothing painted in between, then repaints the notice with its
 * `Code:` line (captured live on 2026-12-02, #3267). Read as a new turn, that
 * blip re-reported the same failure half a second later (session 4800: two
 * `stop_failure`s per quota hit). A real new turn paints its prompt echo and
 * spinner under `Working`, so it still resets, however the PTY reads split.
 * Going from that `Working` to any status but `Failed` resets too.
 *
 * A failure already showing in the first title this detector sees is not
 * reported: that is a turn that failed before this Session existed, repainted
 * when a restarted server reattaches, and its rate limit was already reported.
 */
export class McodeRateLimitDetector {
  private tail = "";
  private reported = false;
  private title: string | null = null;
  private seenTitle = false;
  /** The title went Failed -> Working and nothing has been painted under
   * Working yet (see the class comment on the blip). */
  private workingAfterFailure = false;

  observe(chunk: string, title: string | null): string | null {
    if (!this.seenTitle && title !== null) {
      this.seenTitle = true;
      if (mcodeTitleIsFailed(title)) this.reported = true;
    }
    const isWorking = mcodeTitleIsWorking(title);
    const isFailed = mcodeTitleIsFailed(title);
    if (title !== this.title) {
      const wasFailed = mcodeTitleIsFailed(this.title);
      const wasWorking = mcodeTitleIsWorking(this.title);
      if (wasFailed && isWorking) {
        // A new turn or the blip: a new turn paints under Working, the blip
        // paints nothing before it retitles Failed again.
        this.workingAfterFailure = true;
      } else if (this.workingAfterFailure && isFailed) {
        // The blip: still the same failed turn.
        this.workingAfterFailure = false;
      } else if (
        (this.workingAfterFailure && !isWorking) ||
        (wasFailed && !isFailed) ||
        (isWorking && !wasWorking)
      ) {
        this.forgetEpisode();
      }
      this.title = title;
    }
    if (this.workingAfterFailure && isWorking && paintsText(chunk)) this.forgetEpisode();
    this.append(chunk);
    if (!mcodeTitleIsFailed(title) || this.reported) return null;
    const match = QUOTA_SCREEN_RE.exec(this.tail);
    if (!match) return null;
    this.reported = true;
    const sentence = match[1] !== undefined ? QUOTA_SENTENCES[0] : QUOTA_SENTENCES[1];
    const code = CODE_RE.exec(this.tail.slice(match.index));
    return code ? `${sentence} (mcode error code ${code[1]})` : sentence;
  }

  /** `observe`, as the `stop_failure` hook message the session should get.
   * Not a delivered hook: emit it with `provesHookPipeline: false`, the same
   * opt-out the codex sweep uses. */
  report(chunk: string, title: string | null): StopFailureHookMessage | null {
    const error = this.observe(chunk, title);
    return error === null
      ? null
      : { kind: "stop_failure", error, errorType: MCODE_RATE_LIMIT_ERROR_TYPE };
  }

  private forgetEpisode(): void {
    this.tail = "";
    this.reported = false;
    this.workingAfterFailure = false;
  }

  private append(chunk: string): void {
    if (chunk === "") return;
    this.tail = (this.tail + stripVTControlCharacters(chunk)).slice(-TAIL_LIMIT);
  }
}

/** A detector for an mcode session, null for any other command (via the
 * sanctioned `commandIsMcode` lookup; the command itself is never parsed). */
export function mcodeRateLimitDetectorFor(command: string): McodeRateLimitDetector | null {
  return commandIsMcode(command) ? new McodeRateLimitDetector() : null;
}
