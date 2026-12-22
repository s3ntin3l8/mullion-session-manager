import type { FastifyInstance } from "fastify";
import { getAdapterPromptFraming } from "./hook-adapters/index.js";
import { answerStartOffsetAfter } from "./answer-start-offsets.js";
import { humanTypedRecently } from "./human-typing.js";
import type { OutputWaitResult } from "./output-wait.js";

// Types the text of a prompt into a running agent's PTY and submits it — the
// "lead agent drives a worker" primitive behind `sessions.prompt` (issue
// #1951 moved it out of plugins/control-socket.ts so the SAME delivery runs on
// whichever host owns the PTY: the control socket calls it for a local child,
// and the agent's `/internal/sessions/:id/prompt` route calls it for a remote
// one).
//
// The input goes through Session.writeAgentInput, NOT write(): a parent's
// prompt must not read as the human acknowledging the child's pending
// attention. It still starts a new turn (Session.beginAgentTurn) so a
// following wait can't match the previous turn's `finished`.

/** The longest a single remote output-wait request holds an agent's PTY
 * subscription open (see SessionBackend.waitOutput). */
export const REMOTE_WAIT_CHUNK_MS = 60_000;

/** Appended to a refusal that lands AFTER the text was typed but BEFORE Enter: the text
 * may still sit in the target's input box, so retrying would type it twice. */
export const TYPED_NOT_SUBMITTED_NOTE =
  " — the text was typed but NOT submitted and may still be in its input box";

/** Error prefix of that refusal when an agent host reports it over `/internal/.../prompt`.
 * Deliberately NOT `agent_blocked`/`agent_busy`: a primary on a release that predates this
 * prefix classifies `^agent_(busy|blocked)` as a retryable wait, which would requeue the
 * message and type it a second time over the first copy. An unknown prefix is final there. */
export const TYPED_NOT_SUBMITTED_PREFIX = "agent_typed_not_submitted:";

/** A refusal, in the status-code vocabulary `sessions.prompt` replies with. */
export interface PromptRefusal {
  status: number;
  error: string;
}

export type PromptDelivery =
  | {
      ok: true;
      /** The PTY's byte counter BEFORE the prompt was typed — the cursor a
       * following wait_for_output hands back as `afterOffset`. */
      outputOffset: number;
      /** The session's event head right after the turn began; arms
       * `sessions.wait`'s "a new turn started" guard. */
      afterSeq: number;
    }
  | ({ ok: false } & PromptRefusal);

/** What `SessionBackend.prompt` reports. `afterSeq` is the HOST's event head
 * right after the turn began (issue #1962): a remote host hands it to the
 * primary so `sessions.prompt` + `wait` can arm the "a new turn started"
 * guard against the counter that actually moves. Absent from an agent build
 * that predates it — the wait then runs without the guard. */
export type PromptOutcome =
  { ok: true; outputOffset: number; afterSeq?: number } | ({ ok: false } & PromptRefusal);

export interface PromptInput {
  text: string;
  submit: boolean;
  /** Queued human prompts wait for the terminal's typing quiet period. */
  holdForHumanTyping?: boolean;
}

/** One output wait, as the control socket asks a host to run it. */
export interface WaitOutputRequest {
  match: string;
  regex: boolean;
  timeoutMs: number;
  /** A previous reply's `outputOffset`: output printed since then still counts. */
  afterOffset?: number;
  /** A previous `prompt_session` reply's `afterSeq` (#3159): the window starts
   * where the child's first turn_start/progress hook after it fired. */
  afterSeq?: number;
  signal: AbortSignal;
  /** False once the CALLER is gone (a session-scoped waiter must stay active). */
  alive: () => boolean;
}

/** How an output wait ended. `notRunning` / `failed` are the two ways it
 * never got to wait: no live PTY for the id on that host, or the host could
 * not be asked. */
export type WaitOutputOutcome =
  | (Exclude<OutputWaitResult, { aborted: true }> & { outputOffset: number })
  | { aborted: true }
  | { notRunning: true }
  | ({ failed: true } & PromptRefusal);

/** Which of the two moments a caller-supplied check is being asked at. */
export type PromptCheckStage = "before" | "before-submit";

/**
 * Where an output wait's match window starts, on the host that owns the
 * session (#3159). `afterOffset` is the caller's post-submit cursor; with an
 * `afterSeq` and a turn_start/progress hook already seen after it, the window
 * starts there instead (the prompt's redrawn echo is behind it), never earlier
 * than `afterOffset`. No hook yet, or a CLI without hooks: `afterOffset`
 * unchanged. undefined = "only output from now on".
 */
export function resolveWaitStartOffset(
  session: object,
  afterOffset: number | undefined,
  afterSeq: number | undefined,
): number | undefined {
  if (afterSeq === undefined) return afterOffset;
  const answerStart = answerStartOffsetAfter(session, afterSeq);
  if (answerStart === undefined) return afterOffset;
  return afterOffset === undefined ? answerStart : Math.max(afterOffset, answerStart);
}

const promptLocks = new WeakMap<object, Promise<void>>();

/** Serializes `fn` per key (a Session): FIFO, and a throwing `fn` still releases. */
export async function withPromptLock<T>(key: object, fn: () => Promise<T>): Promise<T> {
  const previous = promptLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => (release = resolve));
  promptLocks.set(
    key,
    previous.then(() => mine),
  );
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

/**
 * Delivers one prompt to session `id` on THIS process's PtyManager.
 *
 * `check` is the caller's own gate on whether typing is wise right now, asked
 * twice: before anything is typed, and again after the body is typed but
 * before Enter (a dialog can appear in the gap, and Enter would then ANSWER
 * it). The control socket checks derived status (blocked / gone / busy).
 * The agent route re-checks for blocking dialogs on the host.
 *
 * `notRunning` is the 409 text for "no live PTY for this id here" — what a
 * dead session looks like locally, and what a session on ANOTHER host looks
 * like to the control socket.
 */
export async function deliverPrompt(
  app: FastifyInstance,
  id: string,
  opts: PromptInput & {
    notRunning: string;
    check?: (stage: PromptCheckStage) => Promise<PromptRefusal | null>;
  },
): Promise<PromptDelivery> {
  const refuse = (r: PromptRefusal): PromptDelivery => ({ ok: false, ...r });
  const initial = app.pty.get(id);
  if (!initial || !initial.isAlive) return refuse({ status: 409, error: opts.notRunning });

  // One prompt at a time per session: two concurrent prompts would
  // interleave (body A, body B, Enter A, Enter B) into one merged prompt
  // and a stray empty submit.
  return withPromptLock(initial, async (): Promise<PromptDelivery> => {
    const session = app.pty.get(id);
    if (session !== initial || !session.isAlive) {
      return refuse({ status: 409, error: opts.notRunning });
    }
    const refusal = await opts.check?.("before");
    if (refusal) return refuse(refusal);
    // Read the owning host's input stamp under the prompt lock, after the async status check.
    if (opts.holdForHumanTyping && humanTypedRecently(app, id)) {
      return refuse({ status: 409, error: "agent_busy: the human is typing in this terminal" });
    }
    const framing = getAdapterPromptFraming(session.command, opts.text, {
      bracketedPaste: session.bracketedPaste,
    });
    if (framing === null) {
      return refuse({
        status: 501,
        error: "prompt delivery is not supported for this session's agent",
      });
    }
    // Where a following wait_for_output starts counting. A TUI echoes the typed
    // text back, so an offset taken before the write puts the prompt's own
    // words inside the wait window and a marker the prompt contains matches at
    // once (issue #2112). When the prompt is submitted this is re-taken after
    // the submit write (below). When it is only typed (`submit: false`),
    // nothing is "provoked" yet and the pre-write offset stays — so on that
    // path the typed echo IS inside a following wait window.
    let outputOffset = session.outputOffset;
    if (!session.writeAgentInput(framing.body)) {
      return refuse({
        status: 503,
        error: "the prompt was not delivered (write backpressure or no live process)",
      });
    }
    if (opts.submit) {
      await new Promise((resolve) => setTimeout(resolve, framing.submitDelayMs));
      if (app.pty.get(id) !== session || !session.isAlive) {
        return refuse({
          status: 409,
          error: "the session exited before the prompt could be submitted",
        });
      }
      // A dialog can appear during the gap; Enter would then ANSWER it.
      // The text is already typed and cannot be taken back, so say so.
      const lateRefusal = await opts.check?.("before-submit");
      if (lateRefusal) return refuse(lateRefusal);
      if (!session.writeAgentInput(framing.submit)) {
        return refuse({
          status: 503,
          error:
            "the prompt was typed but could not be submitted (it may still be in the input box)",
        });
      }
      session.beginAgentTurn();
      // After the typed body and the Enter, so their echo is not part of
      // what the child "printed in response". The TUI may still redraw the
      // submitted prompt into its transcript after this point, so a marker
      // should not be phrased so that the prompt itself contains it.
      outputOffset = session.outputOffset;
    }
    // Armed AFTER beginAgentTurn(): its own agent_prompt event must not
    // count as "the child started a turn" — only a later, real event
    // (the agent's turn_start / progress hook) may satisfy the guard.
    return { ok: true, outputOffset, afterSeq: session.eventSeqHead };
  });
}
