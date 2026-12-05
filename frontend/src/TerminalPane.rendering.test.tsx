// @vitest-environment jsdom
// The pane's rendering and activation: the repaint registry and the WebGL
// addon (the shared glyph atlas, the context-loss fallback, the
// coarse-pointer skip), the settings-driven atlas wipe and padding inset,
// and pane-activation focus.
//
// Split out of the former frontend/src/TerminalPane.test.tsx, which had grown
// past the file-size ceiling (scripts/max-file-lines.baseline.json), then
// re-merged from its webgl/focus/settings parts (#3734) so they share one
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

import { waitFor } from "@testing-library/react";
import { act } from "react";
import { WebglAddon } from "@xterm/addon-webgl";
import { useDashboardStore } from "./store/index.js";
import { TerminalPane } from "./TerminalPane.js";
import {
  registerTerminalRepaint,
  unregisterTerminalRepaint,
  repaintAllTerminals,
} from "./terminalRepaintRegistry.js";
import {
  renderPane,
  stubFakeWebSocket,
  fakeSocket,
  getLatestTermInstance,
  getLatestFitAddonInstance,
  getLatestWebglAddonInstance,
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

// Stubs `matchMedia` so only `(pointer: coarse)` matches (coarse) or nothing does (fine).
function stubPointer(coarse: boolean) {
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: coarse && query === "(pointer: coarse)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
}

describe("TerminalPane repaint registry (issue #107)", () => {
  it("registers this session's repaint on mount and unregisters it on unmount", () => {
    stubFakeWebSocket(true);
    const { unmount } = renderPane();

    expect(registerTerminalRepaint).toHaveBeenCalledTimes(1);
    const [sessionId, repaint] = vi.mocked(registerTerminalRepaint).mock.calls[0]!;
    expect(sessionId).toBe(1);
    expect(repaint).toBeInstanceOf(Function);
    expect(unregisterTerminalRepaint).not.toHaveBeenCalled();

    unmount();

    expect(unregisterTerminalRepaint).toHaveBeenCalledExactlyOnceWith(1);
  });
});

describe("TerminalPane WebGL context-loss fallback (issue #107)", () => {
  // These tests prove the handler is wired and the disposed addon's ref is
  // released — they can't prove a *real* lost GPU context actually recovers
  // (jsdom has no WebGL), which is why the plan for this change calls for a
  // live DevTools verification (WEBGL_lose_context) on top of these.
  it("disposes the WebGL addon and repaints via the DOM renderer on context loss", () => {
    stubFakeWebSocket(true);
    renderPane();

    const webglAddon = getLatestWebglAddonInstance();
    const term = getLatestTermInstance() as unknown as { refresh: ReturnType<typeof vi.fn> };
    term.refresh.mockClear();

    webglAddon.__fireContextLoss();

    expect(webglAddon.dispose).toHaveBeenCalledTimes(1);
    expect(term.refresh).toHaveBeenCalledTimes(1);
  });

  it("stops touching the disposed addon afterwards — repaint() falls through to term.refresh alone", () => {
    stubFakeWebSocket(true);
    renderPane();

    const webglAddon = getLatestWebglAddonInstance();
    webglAddon.__fireContextLoss();
    webglAddon.clearTextureAtlas.mockClear();

    const [, repaint] = vi.mocked(registerTerminalRepaint).mock.calls[0]!;
    const term = getLatestTermInstance() as unknown as { refresh: ReturnType<typeof vi.fn> };
    term.refresh.mockClear();

    repaint();

    expect(webglAddon.clearTextureAtlas).not.toHaveBeenCalled();
    expect(term.refresh).toHaveBeenCalledTimes(1);
  });

  it("ignores a second context-loss firing after the addon is already disposed", () => {
    stubFakeWebSocket(true);
    renderPane();

    const webglAddon = getLatestWebglAddonInstance();
    const term = getLatestTermInstance() as unknown as { refresh: ReturnType<typeof vi.fn> };
    webglAddon.__fireContextLoss();
    webglAddon.dispose.mockClear();
    term.refresh.mockClear();

    webglAddon.__fireContextLoss();

    expect(webglAddon.dispose).not.toHaveBeenCalled();
    expect(term.refresh).not.toHaveBeenCalled();
  });
});

describe("TerminalPane WebGL skipped on coarse pointer (PR 6)", () => {
  // @xterm/addon-webgl v0.19.0's own glyph canvas is sized wrong from its
  // very first construction on a coarse-pointer/high-dpr display (see
  // `isCoarsePointer`'s own comment at the top of TerminalPane.tsx for the
  // measured evidence) — same fallback the context-loss handler above
  // already exercises, just skipped preemptively instead of reactively.
  it("never constructs the WebGL addon under a coarse pointer", () => {
    stubPointer(true);
    stubFakeWebSocket(true);
    vi.mocked(WebglAddon).mockClear();

    renderPane();

    expect(WebglAddon).not.toHaveBeenCalled();
  });

  it("still constructs the WebGL addon on a fine (mouse-driven) pointer", () => {
    stubPointer(false);
    stubFakeWebSocket(true);
    vi.mocked(WebglAddon).mockClear();

    renderPane();

    expect(WebglAddon).toHaveBeenCalledTimes(1);
  });
});

// U7 — clicking a pane tab (or activating it via keyboard pane-switching, a
// deep link, a push-notification open, or auto-focus-on-attention) changes
// dockview's active panel, but TerminalPane itself never called .focus() in
// reaction to that — only a direct click inside xterm's own DOM landed
// focus in its hidden textarea. TerminalPanelWrapper (App.tsx) now threads
// the dockview panel's own api.onDidActiveChange signal down as a plain
// `active` boolean (mirroring PaneTab.tsx's identical subscription); these
// tests exercise that boolean directly, the same way the existing
// captureCtrlC tests above exercise a prop via `rerender` rather than
// mounting the whole dockview panel machinery.
describe("TerminalPane pane-activation focus (U7)", () => {
  it("focuses the terminal when `active` transitions from unset to true", () => {
    stubFakeWebSocket(true);
    const { rerender } = renderPane();
    const term = getLatestTermInstance();
    expect(term.focus).not.toHaveBeenCalled();

    rerender(<TerminalPane params={{ sessionId: 1 }} active={true} />);

    expect(term.focus).toHaveBeenCalledTimes(1);
  });

  it("does not call focus again on an unrelated re-render while already active", () => {
    stubFakeWebSocket(true);
    const { rerender } = renderPane();
    const term = getLatestTermInstance();

    rerender(<TerminalPane params={{ sessionId: 1 }} active={true} />);
    expect(term.focus).toHaveBeenCalledTimes(1);

    // Same `active` value, different otherwise-irrelevant prop identity —
    // must not retrigger the activation-focus effect (it's keyed on
    // `[props.active]` alone).
    rerender(<TerminalPane params={{ sessionId: 1 }} active={true} captureCtrlC={false} />);

    expect(term.focus).toHaveBeenCalledTimes(1);
  });

  it("does not call focus when `active` becomes false", () => {
    stubFakeWebSocket(true);
    const { rerender } = renderPane();
    const term = getLatestTermInstance();

    rerender(<TerminalPane params={{ sessionId: 1 }} active={true} />);
    expect(term.focus).toHaveBeenCalledTimes(1);

    rerender(<TerminalPane params={{ sessionId: 1 }} active={false} />);

    // Still just the one call from the true transition above — going
    // inactive is intentionally a no-op, not a second call.
    expect(term.focus).toHaveBeenCalledTimes(1);
  });

  it("mounting already-active (e.g. the default tab on first load) focuses immediately", () => {
    stubFakeWebSocket(true);
    renderPane({ active: true });

    expect(getLatestTermInstance().focus).toHaveBeenCalledTimes(1);
  });

  it("does not focus the terminal on active transition under a coarse pointer (mobile/tablet)", () => {
    stubPointer(true);
    stubFakeWebSocket(true);
    const { rerender } = renderPane();
    const term = getLatestTermInstance();
    expect(term.focus).not.toHaveBeenCalled();

    rerender(<TerminalPane params={{ sessionId: 1 }} active={true} />);

    expect(term.focus).not.toHaveBeenCalled();
  });

  it("does not focus when mounting already-active under a coarse pointer", () => {
    stubPointer(true);
    stubFakeWebSocket(true);
    renderPane({ active: true });

    expect(getLatestTermInstance().focus).not.toHaveBeenCalled();
  });
});

describe("TerminalPane WebGL shared-atlas repaint (dock terminal corruption fix)", () => {
  // The WebGL glyph texture atlas is module-global (shared across every
  // terminal with a matching font/theme config, see @xterm/addon-webgl's
  // acquireTextureAtlas) — so wiping it from one terminal corrupts every
  // other live terminal's already-rasterized glyphs unless every wipe is
  // paired with a repaint of every registered terminal, not just this one.

  it("schedules a sibling repaint (excluding itself) one animation frame after mount", async () => {
    stubFakeWebSocket(true);
    renderPane();

    expect(repaintAllTerminals).not.toHaveBeenCalled();

    await act(async () => {
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });

    expect(repaintAllTerminals).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("cancels the pending sibling-repaint animation frame on unmount", async () => {
    stubFakeWebSocket(true);
    const { unmount } = renderPane();
    unmount();

    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    });

    expect(repaintAllTerminals).not.toHaveBeenCalled();
  });

  it("does not touch the shared atlas on a fresh mount — nothing has changed yet to invalidate", () => {
    stubFakeWebSocket(true);
    renderPane();

    const webglAddon = getLatestWebglAddonInstance();

    expect(webglAddon.clearTextureAtlas).not.toHaveBeenCalled();
  });

  it("wipes the atlas and repaints every terminal (not just itself) when the font actually changes", async () => {
    stubFakeWebSocket(true);
    renderPane();

    const webglAddon = getLatestWebglAddonInstance();
    webglAddon.clearTextureAtlas.mockClear();
    vi.mocked(repaintAllTerminals).mockClear();

    act(() => {
      useDashboardStore.setState((s) => ({
        settings: { ...s.settings, terminal: { ...s.settings.terminal, fontSize: 18 } },
      }));
    });

    expect(webglAddon.clearTextureAtlas).toHaveBeenCalledTimes(1);
    // No exceptSessionId — a genuine font/theme change invalidates the
    // shared atlas for every terminal, including this one, unlike the
    // mount-time sibling repaint above which excludes the mounting pane.
    expect(repaintAllTerminals).toHaveBeenCalledExactlyOnceWith();
    // Regression coverage for PR #724's narrow-pane font auto-fit: a pane
    // that was never floored (this one — no geometry echo has ever arrived)
    // must land on exactly the newly-configured size, not some auto-fit
    // shrink of it.
    expect(getLatestTermInstance().options.fontSize).toBe(18);
  });

  it("wipes the atlas and repaints on a color scheme change too", async () => {
    stubFakeWebSocket(true);
    renderPane();

    const webglAddon = getLatestWebglAddonInstance();
    webglAddon.clearTextureAtlas.mockClear();
    vi.mocked(repaintAllTerminals).mockClear();

    act(() => {
      useDashboardStore.setState((s) => ({
        settings: { ...s.settings, terminal: { ...s.settings.terminal, colorScheme: "solarized" } },
      }));
    });

    expect(webglAddon.clearTextureAtlas).toHaveBeenCalledTimes(1);
    expect(repaintAllTerminals).toHaveBeenCalledExactlyOnceWith();
  });

  it("does not wipe the atlas or repaint on an unrelated pref change (cursor blink)", async () => {
    stubFakeWebSocket(true);
    renderPane();

    const webglAddon = getLatestWebglAddonInstance();
    webglAddon.clearTextureAtlas.mockClear();
    vi.mocked(repaintAllTerminals).mockClear();

    act(() => {
      useDashboardStore.setState((s) => ({
        settings: { ...s.settings, terminal: { ...s.settings.terminal, cursorBlink: false } },
      }));
    });

    expect(webglAddon.clearTextureAtlas).not.toHaveBeenCalled();
    expect(repaintAllTerminals).not.toHaveBeenCalled();
  });
});

describe("TerminalPane pane padding (issue #91)", () => {
  it("insets the terminal container by the configured padding instead of CSS padding", () => {
    stubFakeWebSocket(true);
    const { container } = renderPane();

    // The containerRef div is the one xterm opens into — distinguish it
    // from the outer position:relative wrapper by its inline inset, which
    // only this div ever sets. No CSS padding: FitAddon measures this
    // element's own box, so padding here would overflow the last row.
    const containerDiv = container.querySelector("div[style*='inset']") as HTMLDivElement;
    expect(containerDiv).toBeTruthy();
    expect(containerDiv.style.inset).toBe("4px");
    expect(containerDiv.style.position).toBe("absolute");
    expect(containerDiv.style.padding).toBe("");
  });

  it("re-fits the terminal when the padding setting changes", async () => {
    stubFakeWebSocket(true);
    renderPane();
    await waitFor(() => expect(fakeSocket.readyState).toBe(1));

    const fitAddon = getLatestFitAddonInstance();
    fitAddon.fit.mockClear();

    act(() => {
      useDashboardStore.setState((s) => ({
        settings: { ...s.settings, terminal: { ...s.settings.terminal, padding: 10 } },
      }));
    });

    await waitFor(() => expect(fitAddon.fit).toHaveBeenCalled());
  });

  it("reflects a padding change in the rendered container's inline style", () => {
    stubFakeWebSocket(true);
    const { container } = renderPane();

    act(() => {
      useDashboardStore.setState((s) => ({
        settings: { ...s.settings, terminal: { ...s.settings.terminal, padding: 0 } },
      }));
    });

    const containerDiv = container.querySelector("div[style*='inset']") as HTMLDivElement;
    expect(containerDiv.style.inset).toBe("0px");
  });
});
