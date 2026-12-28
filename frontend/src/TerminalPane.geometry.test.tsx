// @vitest-environment jsdom
// Geometry sync: the server's applied echo, the narrow-pane font
// auto-fit, and the grid-size ceiling that stops a dock monitor's runaway
// resize.
//
// Split out of the former frontend/src/TerminalPane.test.tsx, which had grown
// past the file-size ceiling (scripts/max-file-lines.baseline.json). The mock
// preamble and the shared helpers now live in ./test/terminal-pane-mocks.ts
// and ./test/terminal-pane-harness.tsx.

import { describe, it, expect, vi } from "vitest";

// IMPORT ORDER MATTERS: the mocks module is imported BEFORE the harness.
// Vitest evaluates a test file's imports in order, and the harness pulls in
// the mocked modules (TerminalPane -> @xterm/xterm), whose vi.mock factories
// call back into the mocks module — so the mocks module has to be evaluated
// (and its exports initialized) first. See
// frontend/src/test/terminal-pane-mocks.ts's own header comment.
import {
  mockInitialTermSize,
  fitCallbackQueue,
  mockApiFactory,
  mockRepaintRegistryFactory,
  mockInputRegistryFactory,
  mockXtermFactory,
  mockFitAddonFactory,
  mockWebglAddonFactory,
  mockUnicode11AddonFactory,
  mockSearchAddonFactory,
} from "./test/terminal-pane-mocks.js";

import { screen } from "@testing-library/react";
import { act } from "react";
import { useDashboardStore } from "./store/index.js";
import { MAX_TERMINAL_COLS, MAX_TERMINAL_ROWS } from "./lib/terminalGridSize.js";
import {
  renderPane,
  stubFakeWebSocket,
  fakeSocket,
  fakeWsSend,
  getLatestTermInstance,
  getLatestFitAddonInstance,
  stubManualResizeObserver,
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

// Issue: small panes/floating windows ignoring input — pty-manager.ts floors
// a too-small resize (MIN_TERMINAL_COLS/ROWS) and TerminalPane.tsx never knew
// about the clamp, so xterm's own grid silently drifted from what the pty was
// actually drawing to (a 300x300 dockview default floating group, or a
// heavily-split pane, both land under the floor at the terminal's default
// font size). The fix is the server echoing its applied geometry back over
// the same WS as a GeometryMessage (see that type's own doc comment in
// ws-protocol.ts) — these tests cover TerminalPane's handler for it.
describe("TerminalPane geometry sync (issue: small panes/floating windows ignoring input)", () => {
  // Regression test for PR #724 — the narrow-pane font auto-fit used to
  // target `geo.cols`/`geo.rows` (this session's CURRENT applied geometry,
  // which the client's own resizes keep changing) instead of the server's
  // CONSTANT MIN_TERMINAL_COLS/ROWS floor. On attach, the FIRST geometry
  // echo can reflect a size from before this client's own resize was
  // processed (a stale `session.size`, e.g. left over from a previous,
  // differently-sized attach) — that stale echo used to arm a shrink
  // against itself, on an ordinary, comfortably-wide docked pane that was
  // never anywhere near the real 40x4 floor. Reproduces the real attach
  // frame order (routes/terminal.ts's attachSocketToSession): a stale
  // geometry echo sent before this client's own resize is processed, then a
  // second echo confirming what the client actually asked for.
  it("does not shrink the font for a normal pane, even when the first geometry echo is stale and larger than the pane", () => {
    stubFakeWebSocket(true);
    renderPane();
    // This pane's real, font-independent natural fit — flat/font-oblivious
    // on purpose (unlike the font-aware mock further down in this describe
    // block) so this test isolates the arming bug from the shrink-ratio
    // math computeFitFontSize.test.ts already covers on its own.
    getLatestFitAddonInstance().proposeDimensions.mockReturnValue({ cols: 90, rows: 30 });

    // Stale echo: larger than this pane's own 90x30 fit — e.g. a previous,
    // wider attach's applied size, arriving before the server has processed
    // this client's own resize.
    act(() => {
      for (const handler of fakeSocket._messageHandlers) {
        handler({
          data: JSON.stringify({ type: "geometry", cols: 126, rows: 42, minCols: 40, minRows: 4 }),
        });
      }
    });
    // On origin/main (pre-fix) this is ~10 — computeFitFontSize's ratio math
    // shrinking against the stale 126x42 "target." Asserted here (not just
    // at the end) because the bug is a transient-but-real mis-shrink, not
    // merely a final divergent value — see this test's own header comment.
    expect(getLatestTermInstance().options.fontSize).toBe(14);

    // Second echo: the server confirming the resize this client actually
    // sent for its own 90x30 fit.
    act(() => {
      for (const handler of fakeSocket._messageHandlers) {
        handler({
          data: JSON.stringify({ type: "geometry", cols: 90, rows: 30, minCols: 40, minRows: 4 }),
        });
      }
    });
    expect(getLatestTermInstance().options.fontSize).toBe(14);
  });

  it("resizes xterm to the server's applied geometry and flags the pane as too small when it exceeds what fits", () => {
    stubFakeWebSocket(true);
    // A heavily split pane can fit a grid below the server's 40x4 floor.
    mockInitialTermSize.cols = 20;
    mockInitialTermSize.rows = 3;
    renderPane();

    act(() => {
      for (const handler of fakeSocket._messageHandlers) {
        handler({
          data: JSON.stringify({ type: "geometry", cols: 40, rows: 4, minCols: 40, minRows: 4 }),
        });
      }
    });

    const term = getLatestTermInstance();
    expect(term.resize).toHaveBeenCalledWith(40, 4);
    expect(screen.getByText("Pane too small")).toBeInTheDocument();
  });

  it("is a no-op when the server echoes a fitted five-row grid", () => {
    stubFakeWebSocket(true);
    mockInitialTermSize.cols = 40;
    mockInitialTermSize.rows = 5;
    renderPane();

    act(() => {
      for (const handler of fakeSocket._messageHandlers) {
        handler({
          data: JSON.stringify({ type: "geometry", cols: 40, rows: 5, minCols: 40, minRows: 4 }),
        });
      }
    });

    const term = getLatestTermInstance();
    expect(term.resize).not.toHaveBeenCalled();
    expect(screen.queryByText("Pane too small")).not.toBeInTheDocument();
  });

  // Hermes review, PR #708 — proposeDimensions() returns undefined when the
  // container can't fit even one character cell (a near-collapsed pane, or
  // the brief zero-height layout state mid-drag). The naive `proposed !==
  // undefined && (...)` check treats that as "not too small," hiding the
  // hint exactly when the pane is least usable — undefined must count as
  // too small.
  it('shows "Pane too small" when the container is too small to propose any dimensions at all', () => {
    stubFakeWebSocket(true);
    renderPane();
    getLatestFitAddonInstance().proposeDimensions.mockReturnValue(undefined);

    act(() => {
      for (const handler of fakeSocket._messageHandlers) {
        handler({
          data: JSON.stringify({ type: "geometry", cols: 40, rows: 4, minCols: 40, minRows: 4 }),
        });
      }
    });

    expect(screen.getByText("Pane too small")).toBeInTheDocument();
  });

  // mullion-reviewer, PR "target the PTY floor" — the floor is now known
  // from every pane's very first geometry echo (it's just the constant
  // floor), so the font fit runs on every settings/theme change for every
  // pane, INCLUDING a `display:none` one dockview keeps mounted (a restored
  // workspace's inactive tabs — see the settings-sync effect's own comment
  // on that). FitAddon.proposeDimensions() reads `getComputedStyle(...)
  // .width/height` via parseInt, which resolves to NaN (not undefined) for
  // such a container — a case the `!proposed` check alone doesn't catch.
  // Without the Number.isFinite guards (both here and inside
  // computeFitFontSize), NaN would flow through the ratio math and back out
  // as the font size, which `fontSize === term.options.fontSize` can never
  // match (NaN !== NaN) — reapplying on every subsequent settings/theme
  // change forever, on a pane that was never actually narrow.
  it("does not corrupt the font when a hidden pane's container reports NaN dimensions on a settings change", () => {
    stubFakeWebSocket(true);
    renderPane();

    // Establishes the floor (any valid echo does, post-fix) without
    // implying the pane is actually too small.
    act(() => {
      for (const handler of fakeSocket._messageHandlers) {
        handler({
          data: JSON.stringify({ type: "geometry", cols: 80, rows: 24, minCols: 40, minRows: 4 }),
        });
      }
    });

    // Simulates FitAddon.proposeDimensions() on a `display:none` container.
    getLatestFitAddonInstance().proposeDimensions.mockReturnValue({ cols: NaN, rows: NaN });

    act(() => {
      useDashboardStore.setState((s) => ({
        settings: { ...s.settings, terminal: { ...s.settings.terminal, fontSize: 18 } },
      }));
    });

    expect(getLatestTermInstance().options.fontSize).toBe(18);
  });

  // Independent code review, PR #708 — unlike the backend's own
  // isResizeMessage guard for the opposite direction of this socket, the
  // geometry handler used to trust `parsed.cols`/`parsed.rows` unconditionally
  // once `parsed.type === "geometry"` matched, with no check that they're
  // actually numbers. For a remote-hosted session this frame crosses an
  // agent-to-primary proxy that forwards it as an opaque, unvalidated
  // pass-through (proxyToRemoteAttach, routes/terminal.ts).
  it("ignores a malformed geometry frame (non-numeric cols/rows) instead of resizing on bad data", () => {
    stubFakeWebSocket(true);
    renderPane();

    act(() => {
      for (const handler of fakeSocket._messageHandlers) {
        handler({ data: JSON.stringify({ type: "geometry", cols: "40", rows: 10 }) });
      }
    });

    const term = getLatestTermInstance();
    expect(term.resize).not.toHaveBeenCalled();
    expect(screen.queryByText("Pane too small")).not.toBeInTheDocument();
  });

  it("suppresses the next refit's resize frame once the server's applied geometry lands", () => {
    stubFakeWebSocket(true);
    const resizeObserver = stubManualResizeObserver();
    mockInitialTermSize.cols = 20;
    mockInitialTermSize.rows = 3;

    renderPane();
    act(() => {
      resizeObserver.fire(); // deferred initial connect (issue #676)
    });

    act(() => {
      for (const handler of fakeSocket._messageHandlers) {
        handler({
          data: JSON.stringify({ type: "geometry", cols: 40, rows: 4, minCols: 40, minRows: 4 }),
        });
      }
    });

    const term = getLatestTermInstance();
    expect(term.resize).toHaveBeenCalledWith(40, 4);
    // Simulate the resize having actually taken effect, the same way the
    // deferred-connect tests above simulate fitCallbackQueue's re-measure —
    // the mocked term.resize (unlike the real xterm.js one) doesn't mutate
    // cols/rows itself.
    term.cols = 40;
    term.rows = 4;

    const sendsAfterGeometry = fakeWsSend.mock.calls.length;
    act(() => {
      resizeObserver.fire(); // e.g. the container's own layout settling further
    });

    // Without the geometry handler updating lastCols/lastRows, this refit()
    // would see term.cols/rows (40/10) differ from the STALE lastCols/
    // lastRows captured at mount (20/8) and re-send an already-redundant
    // {cols:40,rows:10} frame right back to the server it just came from.
    expect(fakeWsSend.mock.calls.length).toBe(sendsAfterGeometry);
  });

  it("fits a 45x5 mobile pane at the configured font after a stale attach echo", () => {
    stubFakeWebSocket(true);
    const resizeObserver = stubManualResizeObserver();
    mockInitialTermSize.cols = 45;
    mockInitialTermSize.rows = 5;

    renderPane();
    act(() => {
      resizeObserver.fire();
    });

    const term = getLatestTermInstance();
    fitCallbackQueue.push(() => {
      term.cols = 45;
      term.rows = 5;
    });

    // Backend echoes initial 80x24 session geometry with 40x4 floor
    const sendsBeforeEcho = fakeWsSend.mock.calls.length;
    act(() => {
      for (const handler of fakeSocket._messageHandlers) {
        handler({
          data: JSON.stringify({ type: "geometry", cols: 80, rows: 24, minCols: 40, minRows: 4 }),
        });
      }
    });

    expect(screen.queryByText("Pane too small")).not.toBeInTheDocument();

    expect([term.cols, term.rows, term.options.fontSize]).toEqual([45, 5, 14]);
    const resizeMessages = fakeWsSend.mock.calls
      .slice(sendsBeforeEcho)
      .map(([data]) => JSON.parse(data as string));
    expect(resizeMessages).toContainEqual({ type: "resize", cols: 45, rows: 5 });
  });
});

// Dock monitor resize-runaway — the dock's CSS lets a terminal's own
// rendered content inflate the size of the container this pane measures
// itself against next (see lib/terminalGridSize.ts's own doc comment for the
// full mechanism, and empty-states.css's `.dock-monitor-body` for the CSS
// half of the fix), which without a ceiling closed into an unbounded resize
// loop that locked up the tab. applyClampedFit() is the single choke point
// shared by the mount-time fit, connectOnce()'s re-fit, and refit() — these
// tests cover all three, since a runaway proposal reaching any one of them
// unclamped would still let the loop compound.
describe("TerminalPane grid-size ceiling (dock monitor resize-runaway)", () => {
  it("clamps the initial mount fit and connectOnce's re-fit when the container is already inflated", () => {
    stubFakeWebSocket(true);
    // mockInitialTermSize feeds BOTH the Terminal mock's own initial
    // cols/rows AND FitAddon.proposeDimensions()'s default return (see its
    // own doc comment) — setting it huge simulates exactly the scenario
    // this bug reproduced live: a pane mounting inside a shared dock
    // container a SIBLING monitor's own prior runaway has already inflated,
    // so even this pane's very FIRST measurement (at mount, before any
    // resize of its own) reports an oversized grid.
    mockInitialTermSize.cols = 35_140;
    mockInitialTermSize.rows = 9_000;

    // renderPane()'s default ResizeObserver stub (unlike
    // stubManualResizeObserver() used elsewhere in this file) fires
    // synchronously on observe() — so mounting exercises BOTH the raw
    // term.open()/applyClampedFit() call and connectOnce()'s own
    // applyClampedFit() re-fit in one render, matching how they actually
    // run back-to-back in the real mount effect.
    renderPane();

    const term = getLatestTermInstance();
    // toHaveBeenLastCalledWith, not toHaveBeenCalledWith — this mock's own
    // resize() never applies a size itself (see its own doc comment above),
    // so a plain "was called with the ceiling at some point" would pass
    // whether or not an earlier, unclamped call also went through; asserting
    // the LAST call is the discriminating check.
    expect(term.resize).toHaveBeenLastCalledWith(MAX_TERMINAL_COLS, MAX_TERMINAL_ROWS);
  });

  it("clamps a later refit() when the container grows past the ceiling", () => {
    stubFakeWebSocket(true);
    const resizeObserver = stubManualResizeObserver();
    mockInitialTermSize.cols = 80;
    mockInitialTermSize.rows = 24;

    renderPane();
    act(() => {
      resizeObserver.fire(); // deferred initial connect (issue #676)
    });

    const term = getLatestTermInstance();
    const resizeCallsBeforeRunaway = term.resize.mock.calls.length;

    // The shared dock container has since been inflated by a sibling
    // monitor's own runaway growth (or, in principle, any other cause) —
    // this pane's own next layout event proposes a grid to match.
    mockInitialTermSize.cols = 35_140;
    mockInitialTermSize.rows = 9_000;

    act(() => {
      resizeObserver.fire();
    });

    expect(term.resize.mock.calls.length).toBeGreaterThan(resizeCallsBeforeRunaway);
    expect(term.resize).toHaveBeenLastCalledWith(MAX_TERMINAL_COLS, MAX_TERMINAL_ROWS);
  });

  // Hermes review — the geometry-echo handler trusts geo.cols/rows as
  // already within bounds because the SAME-version backend's own
  // clampTerminalSize() bounds session.size before ever echoing it; this
  // simulates the one case that isn't true — a differently-versioned (e.g.
  // remote-hosted, this file's own comment on that frame) host echoing a
  // size from before that ceiling existed.
  it("clamps an oversized geometry echo (e.g. a pre-ceiling remote host)", () => {
    stubFakeWebSocket(true);
    renderPane();

    act(() => {
      for (const handler of fakeSocket._messageHandlers) {
        handler({
          data: JSON.stringify({
            type: "geometry",
            cols: 35_140,
            rows: 9_000,
            minCols: 40,
            minRows: 4,
          }),
        });
      }
    });

    const term = getLatestTermInstance();
    expect(term.resize).toHaveBeenLastCalledWith(MAX_TERMINAL_COLS, MAX_TERMINAL_ROWS);
  });
});
