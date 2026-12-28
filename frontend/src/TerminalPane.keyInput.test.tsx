// @vitest-environment jsdom
// The mobile key bar's input handle: how TerminalPane wires it to the
// real term.input()/term.modes, how sendCtrlC replicates the
// attachCustomKeyEventHandler's own Ctrl+C decision, and the handle's arrow
// sequences, sticky Ctrl modifier, paste, and copy view.
//
// Split out of the former frontend/src/TerminalPane.test.tsx, which had grown
// past the file-size ceiling (scripts/max-file-lines.baseline.json), then
// re-merged from its inputRegistry/keyBar parts (#3734) so they share one
// mock preamble. The mock preamble and the shared helpers live in
// ./test/terminal-pane-mocks.ts and ./test/terminal-pane-harness.tsx.

import { describe, it, expect, vi } from "vitest";

// IMPORT ORDER MATTERS: the mocks module is imported BEFORE the harness.
// Vitest evaluates a test file's imports in order, and the harness pulls in
// the mocked modules (TerminalPane -> @xterm/xterm), whose vi.mock factories
// call back into the mocks module — so the mocks module has to be evaluated
// (and its exports initialized) first. See
// frontend/src/test/terminal-pane-mocks.ts's own header comment.
import {
  mockApiFactory,
  mockRepaintRegistryFactory,
  mockInputRegistryFactory,
  mockXtermFactory,
  mockFitAddonFactory,
  mockWebglAddonFactory,
  mockUnicode11AddonFactory,
  mockSearchAddonFactory,
} from "./test/terminal-pane-mocks.js";

import { screen, waitFor } from "@testing-library/react";
import { act } from "react";
import userEvent from "@testing-library/user-event";
import { useDashboardStore } from "./store/index.js";
import { TerminalPane } from "./TerminalPane.js";
import { registerTerminalInput, unregisterTerminalInput } from "./terminalInputRegistry.js";
import {
  renderPane,
  stubFakeWebSocket,
  fakeSocket,
  fakeWsSend,
  getLatestTermInstance,
  stubAlternateScreen,
  setupTerminalPaneTestLifecycle,
} from "./test/terminal-pane-harness.js";

vi.mock("./api/index.js", () => mockApiFactory());
vi.mock("./terminalRepaintRegistry.js", () => mockRepaintRegistryFactory());
vi.mock("./terminalInputRegistry.js", () => mockInputRegistryFactory());
vi.mock("@xterm/xterm", () => mockXtermFactory());
vi.mock("@xterm/addon-fit", () => mockFitAddonFactory());
vi.mock("@xterm/addon-webgl", () => mockWebglAddonFactory());
vi.mock("@xterm/addon-unicode11", () => mockUnicode11AddonFactory());
vi.mock("@xterm/addon-search", () => mockSearchAddonFactory());

setupTerminalPaneTestLifecycle();

// Mounts a pane on an already-open fake socket and waits for the open.
async function mountOpen(extra?: Parameters<typeof renderPane>[0]) {
  stubFakeWebSocket(true);
  const view = renderPane(extra);
  await waitFor(() => expect(fakeSocket.readyState).toBe(1));
  return { ...view, pane: view.container.firstElementChild as HTMLElement };
}

// Mobile UI/UX overhaul, item C.1 — MobileKeyBar.test.tsx covers the bar's
// own behavior against a fake TerminalInputHandle; these tests prove
// TerminalPane wires that handle to the *real* term.input()/term.modes
// correctly, which is the half MobileKeyBar's own tests can't reach.
describe("TerminalPane input registry (mobile key bar, issue: mobile UI/UX overhaul)", () => {
  it("registers this session's input handle on mount and unregisters it on unmount", () => {
    stubFakeWebSocket(true);
    const { unmount } = renderPane();

    expect(registerTerminalInput).toHaveBeenCalledTimes(1);
    const [sessionId, handle] = vi.mocked(registerTerminalInput).mock.calls[0]!;
    expect(sessionId).toBe(1);
    expect(handle.sendInput).toBeInstanceOf(Function);
    expect(handle.sendArrow).toBeInstanceOf(Function);
    expect(unregisterTerminalInput).not.toHaveBeenCalled();

    unmount();

    // Hermes review, PR #616 round 3 — unregister now takes the same handle
    // reference registerTerminalInput was called with (identity-guarded
    // removal, since the same sessionId can be registered twice at once —
    // Dock.tsx's own monitor mount), not just the sessionId.
    expect(unregisterTerminalInput).toHaveBeenCalledExactlyOnceWith(1, handle);
  });

  it("sendInput routes a fixed sequence straight to term.input()", () => {
    stubFakeWebSocket(true);
    renderPane();
    const term = getLatestTermInstance();

    const [, handle] = vi.mocked(registerTerminalInput).mock.calls[0]!;
    handle.sendInput("\x1b[Z");

    expect(term.input).toHaveBeenCalledExactlyOnceWith("\x1b[Z");
  });

  // Hermes review, PR #616 round 2 — MobileKeyBar's own pointerdown
  // preventDefault only ever *preserves* focus the terminal already had; if
  // the on-screen keyboard was already dismissed before the tap, a send
  // with no explicit focus() would be real but invisible to the user.
  // Covers all three handle methods, since each one independently needs
  // this (sendCtrlC's own dock/opt-in/raw branches all still focus first).
  it("focuses the terminal before every send, regardless of prior focus state", () => {
    stubFakeWebSocket(true);
    renderPane();
    const term = getLatestTermInstance();

    const [, handle] = vi.mocked(registerTerminalInput).mock.calls[0]!;
    handle.sendInput("\x1b");
    expect(term.focus).toHaveBeenCalledTimes(1);

    handle.sendArrow("up");
    expect(term.focus).toHaveBeenCalledTimes(2);

    handle.sendCtrlC();
    expect(term.focus).toHaveBeenCalledTimes(3);
  });

  it("sendArrow emits normal-mode CSI sequences when DECCKM (applicationCursorKeysMode) is off", () => {
    stubFakeWebSocket(true);
    renderPane();
    const term = getLatestTermInstance();
    term.modes.applicationCursorKeysMode = false;

    const [, handle] = vi.mocked(registerTerminalInput).mock.calls[0]!;
    handle.sendArrow("up");
    handle.sendArrow("down");

    expect(term.input).toHaveBeenNthCalledWith(1, "\x1b[A");
    expect(term.input).toHaveBeenNthCalledWith(2, "\x1b[B");
  });

  it("sendArrow emits application-mode SS3 sequences when DECCKM is on", () => {
    stubFakeWebSocket(true);
    renderPane();
    const term = getLatestTermInstance();
    term.modes.applicationCursorKeysMode = true;

    const [, handle] = vi.mocked(registerTerminalInput).mock.calls[0]!;
    handle.sendArrow("up");
    handle.sendArrow("down");

    expect(term.input).toHaveBeenNthCalledWith(1, "\x1bOA");
    expect(term.input).toHaveBeenNthCalledWith(2, "\x1bOB");
  });

  it("lets Ctrl/Cmd+K reach the window listener unless Ctrl+K is reserved for the terminal", async () => {
    await mountOpen();
    const term = getLatestTermInstance();
    const onWindowKey = vi.fn();
    // Stands in for xterm: a `true` from the custom handler means it takes
    // the Ctrl chord and stops the event; `false` leaves it to bubble.
    const target = document.body.appendChild(document.createElement("div"));
    target.addEventListener("keydown", (event) => {
      const handler = term.attachCustomKeyEventHandler.mock.lastCall![0];
      if (handler(event) && event.ctrlKey) event.stopPropagation();
    });
    window.addEventListener("keydown", onWindowKey);
    try {
      const press = (mod: "ctrlKey" | "metaKey") => {
        onWindowKey.mockClear();
        target.dispatchEvent(
          new KeyboardEvent("keydown", { key: "k", [mod]: true, bubbles: true }),
        );
        return onWindowKey.mock.calls.length;
      };
      const reserveCtrlK = (ctrlK: boolean) =>
        act(() => {
          useDashboardStore.setState((s) => ({
            settings: {
              ...s.settings,
              terminal: { ...s.settings.terminal, keyCapture: { ctrlR: true, ctrlL: true, ctrlK } },
            },
          }));
        });

      // Both toggles happen on the same open terminal.
      reserveCtrlK(false);
      expect(press("ctrlKey")).toBe(1);
      expect(press("metaKey")).toBe(1);
      reserveCtrlK(true);
      expect(press("ctrlKey")).toBe(0);
      expect(press("metaKey")).toBe(1);
      expect(term.input).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("keydown", onWindowKey);
      target.remove();
    }
  });

  // Independent code review, PR #616 — sendCtrlC has to replicate
  // attachCustomKeyEventHandler's own three-way Ctrl+C decision (below),
  // not just forward a raw byte through term.input() (which would bypass
  // that handler entirely — see terminalInputRegistry.ts's own comment).
  // Same stubClipboardWrite/useDashboardStore.setState pattern as the
  // "TerminalPane captureCtrlC for dock monitors" and opt-in clipboardKeys
  // describe blocks further down, which test the identical decision via a
  // real keydown chord instead of this registry handle.
  describe("sendCtrlC (independent code review, PR #616)", () => {
    function stubClipboardWrite() {
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText },
      });
      return writeText;
    }

    it("copies the selection instead of SIGINT for a captureCtrlC (dock monitor) session", async () => {
      const writeText = stubClipboardWrite();
      const { rerender } = await mountOpen();
      rerender(<TerminalPane params={{ sessionId: 1 }} captureCtrlC={true} />);

      const term = getLatestTermInstance();
      term.hasSelection.mockReturnValue(true);
      term.getSelection.mockReturnValue("dock output");

      const [, handle] = vi.mocked(registerTerminalInput).mock.calls[0]!;
      handle.sendCtrlC();

      await waitFor(() => expect(writeText).toHaveBeenCalledWith("dock output"));
      expect(term.input).not.toHaveBeenCalledWith("\x03");
    });

    it("copies the selection instead of SIGINT when the opt-in clipboardKeys.ctrlC setting is on", async () => {
      const writeText = stubClipboardWrite();
      await mountOpen();
      act(() => {
        useDashboardStore.setState((s) => ({
          settings: {
            ...s.settings,
            terminal: { ...s.settings.terminal, clipboardKeys: { ctrlV: false, ctrlC: true } },
          },
        }));
      });

      const term = getLatestTermInstance();
      term.hasSelection.mockReturnValue(true);
      term.getSelection.mockReturnValue("selected text");

      const [, handle] = vi.mocked(registerTerminalInput).mock.calls[0]!;
      handle.sendCtrlC();

      await waitFor(() => expect(term.clearSelection).toHaveBeenCalledTimes(1));
      expect(writeText).toHaveBeenCalledWith("selected text");
      expect(term.input).not.toHaveBeenCalledWith("\x03");
    });

    it("sends a raw SIGINT byte when neither captureCtrlC nor the opt-in setting apply", () => {
      stubFakeWebSocket(true);
      renderPane();
      const term = getLatestTermInstance();

      const [, handle] = vi.mocked(registerTerminalInput).mock.calls[0]!;
      handle.sendCtrlC();

      expect(term.input).toHaveBeenCalledWith("\x03");
    });

    it("sends a raw SIGINT byte when the opt-in setting is on but there is no selection", () => {
      stubFakeWebSocket(true);
      renderPane();
      act(() => {
        useDashboardStore.setState((s) => ({
          settings: {
            ...s.settings,
            terminal: { ...s.settings.terminal, clipboardKeys: { ctrlV: false, ctrlC: true } },
          },
        }));
      });
      const term = getLatestTermInstance();
      term.hasSelection.mockReturnValue(false);

      const [, handle] = vi.mocked(registerTerminalInput).mock.calls[0]!;
      handle.sendCtrlC();

      expect(term.input).toHaveBeenCalledWith("\x03");
    });
  });
});

describe("TerminalPane key-bar handle: arrows, sticky Ctrl, paste, copy view", () => {
  function handleAndTerm() {
    const [, handle] = vi.mocked(registerTerminalInput).mock.calls.at(-1)!;
    const term = getLatestTermInstance() as ReturnType<typeof getLatestTermInstance> & {
      onData: ReturnType<typeof vi.fn>;
    };
    const onData = term.onData.mock.calls[0]![0] as (data: string) => void;
    return { handle, term, onData };
  }

  function sentText(): string[] {
    return vi
      .mocked(fakeWsSend)
      .mock.calls.map((call) => call[0] as unknown)
      .filter((arg): arg is ArrayBufferView => ArrayBuffer.isView(arg))
      .map((bytes) => new TextDecoder().decode(bytes));
  }

  it("sendArrow emits left/right as CSI D/C", () => {
    stubFakeWebSocket(true);
    renderPane();
    const { handle, term } = handleAndTerm();
    term.modes.applicationCursorKeysMode = false;
    handle.sendArrow("left");
    handle.sendArrow("right");
    expect(term.input).toHaveBeenNthCalledWith(1, "\x1b[D");
    expect(term.input).toHaveBeenNthCalledWith(2, "\x1b[C");
  });

  it("a one-shot Ctrl turns the next typed character into its control code, then releases", async () => {
    await mountOpen();
    const { handle, term, onData } = handleAndTerm();
    const onConsumed = vi.fn();
    handle.setCtrlModifier("once", onConsumed);
    expect(term.focus).toHaveBeenCalled();

    onData("c");
    onData("c");
    expect(sentText().slice(-2)).toEqual(["\x03", "c"]);
    expect(onConsumed).toHaveBeenCalledTimes(1);
  });

  it("a locked Ctrl stays armed, and leaves keys without a control code alone", async () => {
    await mountOpen();
    const { handle, onData } = handleAndTerm();
    const onConsumed = vi.fn();
    handle.setCtrlModifier("locked", onConsumed);

    onData("a");
    onData("1");
    onData("d");
    handle.setCtrlModifier("off", () => {});
    onData("d");
    expect(sentText().slice(-4)).toEqual(["\x01", "1", "\x04", "d"]);
    expect(onConsumed).not.toHaveBeenCalled();
  });

  it("paste focuses the terminal and pastes the clipboard text", async () => {
    Object.defineProperty(navigator, "clipboard", {
      value: { readText: vi.fn(async () => "echo hi\n") },
      configurable: true,
    });
    stubFakeWebSocket(true);
    renderPane();
    const { handle, term } = handleAndTerm();
    handle.paste();
    expect(term.focus).toHaveBeenCalled();
    await waitFor(() => expect(term.paste).toHaveBeenCalledWith("echo hi"));
  });

  it("openCopyMode shows the copy view; closing it doesn't refocus (no keyboard pop-up)", async () => {
    stubFakeWebSocket(true);
    renderPane();
    const { handle, term } = handleAndTerm();
    act(() => handle.openCopyMode());
    expect(screen.getByRole("dialog", { name: "Copy terminal text" })).toBeInTheDocument();
    term.focus.mockClear();
    await userEvent.setup().click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("dialog", { name: "Copy terminal text" })).toBeNull();
    expect(term.focus).not.toHaveBeenCalled();
  });

  // #3019 — the copy sheet moves on BottomSheet's spring. jsdom has no
  // layout, so the sheet gets a 400px travel, and frames are held until
  // `flush()` runs them, so an exit can be caught mid-way.
  function holdFrames() {
    const held = new Map<number, FrameRequestCallback>();
    let next = 1;
    let now = 0;
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      held.set(next, cb);
      return next++;
    });
    vi.stubGlobal("cancelAnimationFrame", (id: number) => void held.delete(id));
    vi.spyOn(Element.prototype, "clientHeight", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(400);
    return {
      // Runs frames until the spring is at rest (the sheet has arrived).
      flush() {
        for (let i = 0; i < 1000 && held.size > 0; i++) {
          now += 16;
          const callbacks = [...held.values()];
          held.clear();
          act(() => {
            for (const cb of callbacks) cb(now);
          });
        }
      },
      restore() {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
      },
    };
  }

  // Closing clears `open` and keeps the snapshot, so the sheet stays mounted
  // (and keeps its text) while it leaves on the spring.
  it("closing the copy view flips it closed and lets it leave, instead of unmounting it", async () => {
    const frames = holdFrames();
    try {
      stubFakeWebSocket(true);
      renderPane();
      const { handle } = handleAndTerm();
      act(() => handle.openCopyMode());
      frames.flush();
      const text = (screen.getByRole("textbox", { name: "Terminal text" }) as HTMLTextAreaElement)
        .value;
      await userEvent.setup().click(screen.getByRole("button", { name: "Done" }));
      expect(screen.queryByRole("dialog", { name: "Copy terminal text" })).toBeNull();
      const leaving = document.querySelector(".copy-mode-sheet");
      expect(leaving).not.toBeNull();
      expect(leaving?.querySelector(".copy-mode-text")).toHaveValue(text);
    } finally {
      frames.restore();
    }
  });

  // A switch to another session drops the snapshot at once (no exit with the
  // old session's buffer in it): the sheet is gone from the DOM, not leaving.
  it("switching the pane to another session drops the copy view at once", () => {
    const frames = holdFrames();
    try {
      stubFakeWebSocket(true);
      const { rerender } = renderPane();
      const { handle } = handleAndTerm();
      act(() => handle.openCopyMode());
      frames.flush();
      expect(document.querySelector(".copy-mode-sheet")).not.toBeNull();
      rerender(<TerminalPane params={{ sessionId: 2 }} />);
      expect(document.querySelector(".copy-mode-sheet")).toBeNull();
    } finally {
      frames.restore();
    }
  });

  it("the copy view closes when the pane is unmounted/switched away", () => {
    stubFakeWebSocket(true);
    const { unmount } = renderPane();
    const { handle } = handleAndTerm();
    act(() => handle.openCopyMode());
    unmount();
    expect(screen.queryByRole("dialog", { name: "Copy terminal text" })).toBeNull();
  });

  // The mobile key-bar Copy button's entry: while a TUI owns the alternate
  // screen the sheet is titled "Scrollback" (telling the user they're
  // reading the history the program is parked on, not the live screen) and
  // the text comes from term.buffer.normal, not the dialog itself. Same
  // copySheetSnapshot the long-press and the find bar use — pinned here
  // because this is the branch the Copy button takes, and the title is the
  // only thing distinguishing the two intents the button covers.
  it("openCopyMode on the alt screen is titled 'Scrollback' and reads term.buffer.normal", () => {
    stubFakeWebSocket(true);
    renderPane();
    const { handle, term } = handleAndTerm();
    stubAlternateScreen(term, ["$ echo hi", "hi"]);
    act(() => handle.openCopyMode());
    expect(screen.getByText("Scrollback")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Terminal text" })).toHaveValue("$ echo hi\nhi");
  });

  it("an IME word-commit chunk gets Ctrl on its first letter and loses the committing space", async () => {
    await mountOpen();
    const { handle, onData } = handleAndTerm();
    const onConsumed = vi.fn();
    handle.setCtrlModifier("once", onConsumed);
    onData("c ");
    expect(sentText().at(-1)).toBe("\x03");
    expect(onConsumed).toHaveBeenCalledTimes(1);
  });

  it("key-bar keys and pastes bypass locked Ctrl and leave it armed", async () => {
    await mountOpen();
    const { handle, term, onData } = handleAndTerm();
    // Real xterm reports input()/paste() through onData synchronously.
    term.input.mockImplementation((d: string) => onData(d));
    term.paste.mockImplementation((d: string) => onData(d));
    const onConsumed = vi.fn();
    handle.setCtrlModifier("locked", onConsumed);

    handle.sendInput("a");
    Object.defineProperty(navigator, "clipboard", {
      value: { readText: vi.fn(async () => "b") },
      configurable: true,
    });
    handle.paste();
    await waitFor(() => expect(term.paste).toHaveBeenCalledWith("b"));
    expect(sentText().slice(-2)).toEqual(["a", "b"]);
    expect(onConsumed).not.toHaveBeenCalled();

    onData("c");
    expect(sentText().at(-1)).toBe("\x03");
  });
});
