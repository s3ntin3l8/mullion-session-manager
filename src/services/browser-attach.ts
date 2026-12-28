import type { ExitedMessage } from "../shared/ws-protocol.js";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "@fastify/websocket";
import type { Page, Frame } from "playwright";
import { createHash } from "node:crypto";
import type { BrowserTarget } from "./browser-manager.js";
import { beginBrowserAttach, recordBindingOrRelease } from "./session-browsers.js";
import { resolveBrowserFramerate } from "./runtime-config.js";
import { getStoredSettings } from "./settings.js";
import { isSafeNavigationUrl } from "./url-guard.js";

export const BACKPRESSURE_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

// Mirrors routes/device.ts's own CLIPBOARD_MAX_BYTES (scrcpy server's
// CONTROL_MSG_CLIPBOARD_TEXT_MAX_LENGTH) — that constant isn't exported (and
// importing it here would pull @yume-chan/scrcpy into this module for no
// reason), so this is a separate constant with the same value: a paste into
// a page has no analogous wire-protocol limit of its own, but reusing the
// device feature's already-chosen sanity cap is more defensible than
// inventing a new magic number. Keep the two in sync if either changes.
const BROWSER_CLIPBOARD_MAX_BYTES = (1 << 18) - 14;

interface MouseInputMessage {
  type: "mouse";
  action: "move" | "down" | "up" | "click" | "wheel";
  // Only meaningful for move/down/click (validated below) — up/wheel don't
  // use a position, so requiring them there would mislead callers into
  // sending values that are silently ignored.
  x?: number;
  y?: number;
  button?: "left" | "right" | "middle";
  deltaX?: number;
  deltaY?: number;
}

interface KeyInputMessage {
  type: "key";
  action: "down" | "up" | "press";
  key: string;
}

interface NavigateInputMessage {
  type: "navigate";
  url: string;
}

interface HistoryInputMessage {
  type: "back" | "forward" | "reload";
}

// Paste: host -> page. Sent by BrowserPane.tsx's own `paste` DOM listener,
// fired only on an explicit host paste gesture (never a page-initiated
// clipboard read) — see this module's own copy/cut comment below for the
// matching page -> host direction and the security posture both share.
interface ClipboardInputMessage {
  type: "clipboard";
  text: string;
}

// Copy/cut: page -> host, but only ever in response to one of these, which
// BrowserPane.tsx sends solely from its own keydown handler on an explicit
// Ctrl/Cmd+C or +X gesture inside the pane — never from a page-initiated
// clipboard write (issue #1478, an explicit descope, not an oversight: the
// pane can browse untrusted content, so auto-syncing whatever a page's own
// script writes to its in-page clipboard would let any page silently plant
// data on the real host clipboard).
interface CopyInputMessage {
  type: "copy";
}
interface CutInputMessage {
  type: "cut";
}

type BrowserInputMessage =
  | MouseInputMessage
  | KeyInputMessage
  | NavigateInputMessage
  | HistoryInputMessage
  | ClipboardInputMessage
  | CopyInputMessage
  | CutInputMessage;

const MOUSE_ACTIONS_REQUIRING_POSITION = new Set(["move", "down", "click"]);

function isMouseMessage(value: unknown): value is MouseInputMessage {
  const v = value as Partial<MouseInputMessage> | null;
  if (
    typeof v !== "object" ||
    v === null ||
    v.type !== "mouse" ||
    typeof v.action !== "string" ||
    !["move", "down", "up", "click", "wheel"].includes(v.action)
  ) {
    return false;
  }
  if (MOUSE_ACTIONS_REQUIRING_POSITION.has(v.action)) {
    return typeof v.x === "number" && typeof v.y === "number";
  }
  return true;
}

function isKeyMessage(value: unknown): value is KeyInputMessage {
  const v = value as Partial<KeyInputMessage> | null;
  return (
    typeof v === "object" &&
    v !== null &&
    v.type === "key" &&
    typeof v.action === "string" &&
    ["down", "up", "press"].includes(v.action) &&
    typeof v.key === "string"
  );
}

function isNavigateMessage(value: unknown): value is NavigateInputMessage {
  const v = value as Partial<NavigateInputMessage> | null;
  return typeof v === "object" && v !== null && v.type === "navigate" && typeof v.url === "string";
}

function isHistoryMessage(value: unknown): value is HistoryInputMessage {
  const v = value as Partial<HistoryInputMessage> | null;
  return (
    typeof v === "object" &&
    v !== null &&
    (v.type === "back" || v.type === "forward" || v.type === "reload")
  );
}

// Same byte cap enforced at parse time as routes/device.ts's own clipboard
// message (see BROWSER_CLIPBOARD_MAX_BYTES above) — an oversize message is
// silently dropped (parseInputMessage returns null), same as any other
// malformed/unrecognized control message this route already ignores.
function isClipboardMessage(value: unknown): value is ClipboardInputMessage {
  const v = value as Partial<ClipboardInputMessage> | null;
  return (
    typeof v === "object" &&
    v !== null &&
    v.type === "clipboard" &&
    typeof v.text === "string" &&
    Buffer.byteLength(v.text, "utf8") <= BROWSER_CLIPBOARD_MAX_BYTES
  );
}

function isCopyOrCutMessage(value: unknown): value is CopyInputMessage | CutInputMessage {
  const v = value as Partial<CopyInputMessage | CutInputMessage> | null;
  return typeof v === "object" && v !== null && (v.type === "copy" || v.type === "cut");
}

function parseInputMessage(value: unknown): BrowserInputMessage | null {
  if (isMouseMessage(value)) return value;
  if (isKeyMessage(value)) return value;
  if (isNavigateMessage(value)) return value;
  if (isHistoryMessage(value)) return value;
  if (isClipboardMessage(value)) return value;
  if (isCopyOrCutMessage(value)) return value;
  return null;
}

// Runs inside the page to read the current selection ahead of a copy/cut —
// see dispatchInput's "copy"/"cut" case for why this must happen BEFORE any
// key is pressed (a cut destroys the selection). Written as a plain string
// wrapped in a self-invoking IIFE, not a typed TS function, same reasoning
// as browser-automation.ts's own TAG_INTERACTIVE_ELEMENTS_SCRIPT: this
// project's tsconfig has no "dom" lib (it's a Node backend), so
// document/window/HTMLInputElement aren't typecheckable here anyway, and a
// bare (non-self-invoking) function string passed to Playwright's evaluate
// evaluates to the function value itself rather than being called.
//
// Evaluated in the frame that holds the focus (findFocusedFrame below): in any
// other frame a focused iframe shows up only as an `IFRAME` activeElement.
//
// `typeof el.value === "string"` is checked before touching
// selectionStart/selectionEnd — some elements that pass the
// `"selectionStart" in el` probe don't carry a usable string `.value`, and
// this must never throw and skip the `.slice()` below. Any rejection this
// script itself can't anticipate (including a mid-copy navigation destroying
// the execution context, or a frame that never answers) is handled by
// dispatchInput's own try/catch and time limit around the call
// site below, not here — that's the layer that must guarantee the
// subsequent `page.keyboard.press(...)` still runs.
const READ_SELECTION_SCRIPT = `
(() => {
  const el = document.activeElement;
  if (
    el &&
    "selectionStart" in el &&
    typeof el.value === "string" &&
    typeof el.selectionStart === "number" &&
    typeof el.selectionEnd === "number"
  ) {
    return el.value.slice(el.selectionStart, el.selectionEnd);
  }
  return window.getSelection()?.toString() ?? "";
})()
`;

// An iframe that never answers must not hold back the copy/cut key press.
const FOCUS_PROBE_TIMEOUT_MS = 500;
const SELECTION_READ_TIMEOUT_MS = 1000;

function settleWithin<T>(work: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer within ${ms}ms`)), ms);
    void work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

// Descends from the main frame for as long as a child frame has the focus.
// Siblings are probed in parallel, each with its own limit, and the first "yes"
// wins, so a stuck iframe (an ad, say) costs nothing beside the focused one.
async function findFocusedFrame(page: Page): Promise<Frame> {
  let frame = page.mainFrame();
  for (;;) {
    const children = frame.childFrames();
    const next = await Promise.any(
      children.map(async (child) => {
        const probe = child.evaluate("document.hasFocus()");
        if ((await settleWithin(probe, FOCUS_PROBE_TIMEOUT_MS)) === true) return child;
        throw new Error("not focused");
      }),
    ).catch(() => undefined); // none has it, or none answered
    if (!next) return frame;
    frame = next;
  }
}

// Which modifier keys the client has forwarded as held, per Page (not per
// socket: BrowserManager pools one page per project, so several sockets can
// drive the same Playwright keyboard). Playwright keeps its own modifier
// state, and a synthetic `keyboard.press("Control+c")` ends by releasing
// Control in it — even while the user is still physically holding Ctrl.
// This mirrors what the forwarded key down/up stream says is held so
// copy/cut can avoid clobbering it (#1491). Updated synchronously right
// before each keyboard call, so a read in the same tick is never stale.
const TRACKED_MODIFIERS = new Set(["Control", "Meta", "Alt", "Shift"]);
const heldModifiers = new WeakMap<Page, Set<string>>();

function heldFor(page: Page): Set<string> {
  let held = heldModifiers.get(page);
  if (!held) {
    held = new Set();
    heldModifiers.set(page, held);
  }
  return held;
}

// A `press` of "Control+a" (or a bare "Control") is a down+up pair in
// Playwright, so every modifier it names ends up released.
function releaseChordModifiers(page: Page, chord: string): void {
  const held = heldModifiers.get(page);
  if (!held) return;
  for (const part of chord.split("+")) held.delete(part);
}

async function dispatchInput(
  app: FastifyInstance,
  socket: WebSocket,
  page: Page,
  message: BrowserInputMessage,
): Promise<void> {
  switch (message.type) {
    case "mouse":
      switch (message.action) {
        // x/y are guaranteed present by isMouseMessage's action-specific
        // check for these three actions — the ?? 0 fallback is defensive
        // typing only, it's never actually reached.
        case "move":
          await page.mouse.move(message.x ?? 0, message.y ?? 0);
          break;
        case "down":
          await page.mouse.move(message.x ?? 0, message.y ?? 0);
          await page.mouse.down({ button: message.button ?? "left" });
          break;
        case "up":
          await page.mouse.up({ button: message.button ?? "left" });
          break;
        case "click":
          await page.mouse.click(message.x ?? 0, message.y ?? 0, {
            button: message.button ?? "left",
          });
          break;
        case "wheel":
          await page.mouse.wheel(message.deltaX ?? 0, message.deltaY ?? 0);
          break;
      }
      break;
    case "key":
      switch (message.action) {
        case "down":
          if (TRACKED_MODIFIERS.has(message.key)) heldFor(page).add(message.key);
          await page.keyboard.down(message.key);
          break;
        case "up":
          heldModifiers.get(page)?.delete(message.key);
          await page.keyboard.up(message.key);
          break;
        case "press":
          // Playwright releases every modifier a chord press names, so the
          // tracked state has to follow even though no `up` was forwarded.
          releaseChordModifiers(page, message.key);
          await page.keyboard.press(message.key);
          break;
      }
      break;
    case "navigate":
      if (!isSafeNavigationUrl(message.url)) {
        app.log.warn({ url: message.url }, "rejected unsafe browser navigate target");
        // Tell the client, not just the server log — a caller with no
        // other feedback channel (e.g. the BrowserPane's own URL bar)
        // otherwise sees a silently-ignored navigate.
        if (socket.readyState === socket.OPEN) {
          socket.send(
            JSON.stringify({
              type: "error",
              message: `Refusing to navigate to non-http(s) URL: ${message.url}`,
            }),
          );
        }
        return;
      }
      await page.goto(message.url);
      break;
    case "back":
      await page.goBack();
      break;
    case "forward":
      await page.goForward();
      break;
    case "reload":
      await page.reload();
      break;
    case "clipboard":
      // Host -> page paste. Byte cap already enforced at parse time
      // (isClipboardMessage). insertText (not a `type`/keypress simulation)
      // handles Unicode/emoji in one shot and doesn't depend on the page's
      // own keydown handlers to build up the string character by character.
      await page.keyboard.insertText(message.text);
      break;
    case "copy":
    case "cut": {
      // Read BEFORE pressing the key: a cut's Ctrl+X both copies and
      // deletes the selection, so reading after the press would see an
      // already-empty selection. The reply is sent before the key press too
      // (order matters here, not just for the read) so the client's host
      // clipboard write and the page's own copy/cut handlers don't race in
      // a surprising order from the caller's perspective.
      //
      // The read itself can reject or time out independently of anything
      // READ_SELECTION_SCRIPT guards against — e.g. "Execution context was
      // destroyed" if a navigation lands mid-copy. That must never skip the
      // key press below: BrowserPane forwards the Ctrl modifier keydown
      // itself (a macOS client's Cmd never reaches here as Meta — see
      // frontend/src/browserKeyMap.ts, #1503) but swallows the C/X keydown (it only sends this copy/cut
      // request instead), so the page still expects the chord to complete
      // here. Losing the clipboard reply on a failed read is an acceptable
      // degradation; losing the key press entirely is not.
      let text = "";
      try {
        const read = findFocusedFrame(page).then((f) => f.evaluate(READ_SELECTION_SCRIPT));
        text = (await settleWithin(read, SELECTION_READ_TIMEOUT_MS)) as string;
      } catch (err) {
        app.log.warn({ err }, "failed to read browser page selection for copy/cut");
      }
      if (text && socket.readyState === socket.OPEN) {
        socket.send(JSON.stringify({ type: "clipboard", text }));
      }
      const key = message.type === "copy" ? "c" : "x";
      const held = heldFor(page);
      // Read the held state only now, after the awaited evaluate(): a
      // modifier keyup that landed meanwhile is already reflected, and
      // nothing below awaits before the press, so it can't go stale.
      if (held.has("Control")) {
        // The client's own Control keydown is still live in Playwright. A
        // `Control+c` chord press would release it on completion, so a
        // follow-up chord (Ctrl+A) would type a literal. The bare key rides
        // on the Control already held, and leaves it held.
        await page.keyboard.press(key);
      } else if (held.has("Meta")) {
        // Meta+Control+C isn't the native copy/cut binding, so cut would
        // never delete. Lift Meta around the synthetic chord, then restore
        // it so Playwright still matches the user's physical key.
        await page.keyboard.up("Meta");
        try {
          await page.keyboard.press(`Control+${key}`);
        } finally {
          // Only if the user is still holding it: a Meta keyup that landed
          // during the press already cleared the tracked state, and
          // re-pressing it now would leave Meta stuck down in Playwright.
          if (held.has("Meta")) await page.keyboard.down("Meta");
        }
      } else {
        await page.keyboard.press(`Control+${key}`);
      }
      break;
    }
  }
}

export interface AttachBrowserParams {
  sessionId: number;
  /** The execution target the panel is bound to when it opens; it stays on it
   * for the life of the socket, whatever the session focus does afterwards. */
  target: BrowserTarget;
}

/** Attaches a browser WS socket to the target's browser: launches (or reuses)
 * the pooled Chromium instance, streams diffed JPEG frames at
 * BROWSER_FRAMERATE, and proxies input/navigation. Exported for tests. */
export async function attachSocketToBrowser(
  app: FastifyInstance,
  socket: WebSocket,
  { sessionId, target }: AttachBrowserParams,
): Promise<void> {
  const { projectId } = target;
  // Until the binding below is recorded this target looks unused, so a session
  // ending now must not close it under the viewer that is attaching.
  const attachDone = beginBrowserAttach(target);
  let managed;
  try {
    managed = await app.browser.getOrLaunch(target);
  } catch (err) {
    attachDone();
    app.log.error({ err, sessionId, target }, "failed to launch target browser");
    if (socket.readyState === socket.OPEN) {
      const { message } = err as Error;
      socket.send(JSON.stringify({ type: "error", code: "attach_refused", message }));
      socket.close();
    }
    return;
  }

  // The socket may already be gone by the time the (possibly slow, first-
  // launch) getOrLaunch() above resolves.
  if (socket.readyState !== socket.OPEN) {
    attachDone();
    return;
  }

  // #182 — "when a session spawns a browser pane, record the binding." An
  // agent host has no DB; the primary records the binding for its sessions.
  // A binding that cannot be recorded (the session row was deleted while the
  // browser launched) releases the target instead of wedging it: the attach
  // window is always ended and the context closed if nothing else uses it.
  if (app.hasDecorator("db")) {
    if (!recordBindingOrRelease(app, sessionId, target, attachDone)) {
      if (socket.readyState === socket.OPEN) {
        const message = "Could not bind this session to its browser";
        socket.send(JSON.stringify({ type: "error", code: "attach_refused", message }));
        socket.close();
      }
      return;
    }
  } else {
    attachDone();
  }

  const { page, browser } = managed;
  let closed = false;
  let lastFrameHash: string | null = null;
  let capturing = false;

  socket.send(JSON.stringify({ type: "url", url: page.url() }));

  async function captureAndSend() {
    // Playwright queues one page's screenshots, so a capture slower than the
    // timer must make later ticks skip, not pile up behind it.
    if (closed || capturing || socket.readyState !== socket.OPEN) return;
    // Same backpressure posture as terminal.ts: drop this tick for a slow
    // client rather than queuing frames and growing memory unbounded.
    if (socket.bufferedAmount > BACKPRESSURE_MAX_BUFFERED_BYTES) return;

    let frame: Buffer;
    capturing = true;
    try {
      frame = await page.screenshot({ type: "jpeg", quality: 80 });
    } catch {
      // Page mid-navigation, or the browser/page just closed underneath
      // us — skip this tick, the 'disconnected' listener below handles a
      // real teardown.
      return;
    } finally {
      capturing = false;
    }
    if (closed) return;

    // Frame diffing (#180): skip sending a byte-identical frame.
    const hash = createHash("sha1").update(frame).digest("hex");
    if (hash === lastFrameHash) return;
    lastFrameHash = hash;

    if (socket.readyState === socket.OPEN) socket.send(frame);
  }

  // Agent hosts have no settings DB (see app.ts's agent branch) and stream
  // at their own env default.
  const framerate = app.hasDecorator("db")
    ? resolveBrowserFramerate(getStoredSettings(app.db), app)
    : Math.max(1, app.config.BROWSER_FRAMERATE);
  const frameTimer = setInterval(
    () => {
      captureAndSend().catch((err) => {
        app.log.warn({ err, sessionId, projectId }, "browser frame capture failed");
      });
    },
    Math.round(1000 / framerate),
  );

  const onNavigated = (frame: Frame) => {
    if (frame !== page.mainFrame() || socket.readyState !== socket.OPEN) return;
    socket.send(JSON.stringify({ type: "url", url: page.url() }));
    page
      .title()
      .then((title) => {
        if (socket.readyState === socket.OPEN)
          socket.send(JSON.stringify({ type: "title", title }));
      })
      .catch((err) => {
        app.log.warn({ err, sessionId, projectId }, "failed to read page title after navigation");
      });
  };
  page.on("framenavigated", onNavigated);

  // The target's context went away: the shared Chromium crashed, or the
  // target was closed (its last session ended, the project was deleted).
  // Either way no frame will come, so say so instead of leaving the panel
  // waiting on a stream that has stopped.
  let announcedExit = false;
  const onDisconnected = () => {
    if (announcedExit) return;
    announcedExit = true;
    if (socket.readyState === socket.OPEN)
      socket.send(JSON.stringify({ type: "exited" } satisfies ExitedMessage));
  };
  browser.once("disconnected", onDisconnected);
  const offClosed = managed.onClosed(onDisconnected);

  socket.on("message", (data, isBinary) => {
    // Unlike terminal.ts's dual raw-bytes/JSON channel, browser input is
    // JSON-only — there's no raw-byte fast path analogous to PTY stdin.
    if (isBinary) return;

    let parsed: unknown;
    try {
      parsed = JSON.parse(data.toString("utf8"));
    } catch {
      app.log.warn({ sessionId, projectId }, "dropped malformed browser control message");
      return;
    }

    const message = parseInputMessage(parsed);
    if (!message) return;
    dispatchInput(app, socket, page, message).catch((err) => {
      app.log.warn({ err, sessionId, projectId }, "browser input dispatch failed");
    });
  });

  socket.on("close", () => {
    closed = true;
    clearInterval(frameTimer);
    page.off("framenavigated", onNavigated);
    browser.off("disconnected", onDisconnected);
    offClosed();
  });
}
