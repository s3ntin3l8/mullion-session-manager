// @vitest-environment jsdom
// mountSizing.ts through the pane: the font fitted to a grid it does not
// choose, and which screen sets the size.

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
} from "../test/terminal-pane-mocks.js";

import { fireEvent, screen } from "@testing-library/react";
import { act } from "react";
import {
  renderPane,
  stubFakeWebSocket,
  fakeSocket,
  fakeWsSend,
  getLatestTermInstance,
  getLatestFitAddonInstance,
  stubManualResizeObserver,
  setupTerminalPaneTestLifecycle,
} from "../test/terminal-pane-harness.js";

vi.mock("../api/index.js", () => mockApiFactory());
vi.mock("../terminalRepaintRegistry.js", () => mockRepaintRegistryFactory());
vi.mock("../terminalInputRegistry.js", () => mockInputRegistryFactory());
vi.mock("@xterm/xterm", () => mockXtermFactory());
vi.mock("@xterm/addon-fit", () => mockFitAddonFactory());
vi.mock("@xterm/addon-webgl", () => mockWebglAddonFactory());
vi.mock("@xterm/addon-unicode11", () => mockUnicode11AddonFactory());
vi.mock("@xterm/addon-search", () => mockSearchAddonFactory());

setupTerminalPaneTestLifecycle();

describe("TerminalPane font fit", () => {
  // Narrow-pane font auto-fit — when the container is too small for the
  // server's floor at the configured font size but WOULD fit it at a
  // smaller one, TerminalPane should shrink the font (rather than leave the
  // grid clipped past the pane's own edge), and the "Pane too small" hint
  // should clear once that shrink actually resolves things. Unlike every
  // other test in this file — which treats proposeDimensions() as a flat
  // container-size knob (`mockInitialTermSize`) — this test makes it
  // font-size-aware, because that's the one dimension this feature actually
  // depends on: a smaller font must report more achievable columns for the
  // same physical container.
  it("shrinks the font instead of leaving the grid clipped, and clears the hint once it fits", () => {
    stubFakeWebSocket(true);
    renderPane();

    const baseCols = 25;
    const baseRows = 9;
    const proposedAt = (fontSize: number) => ({
      cols: Math.floor(baseCols * (14 / fontSize)),
      rows: Math.floor(baseRows * (14 / fontSize)),
    });
    getLatestFitAddonInstance().proposeDimensions.mockImplementation(() => {
      const fontSize = (getLatestTermInstance().options.fontSize as number | undefined) ?? 14;
      // Cell width scales ~linearly with font size — the same assumption
      // computeFitFontSize's own ratio math makes, mirrored here so this
      // stand-in behaves like a real container would.
      return proposedAt(fontSize);
    });
    // Stands in for the real FitAddon.fit(): applies whatever
    // proposeDimensions() would report at the font size current when it
    // fires — same "queue one callback to model the real resize side
    // effect" pattern every other geometry test in this file uses.
    fitCallbackQueue.push(() => {
      const term = getLatestTermInstance();
      const fontSize = (term.options.fontSize as number | undefined) ?? 14;
      const proposed = proposedAt(fontSize);
      term.cols = proposed.cols;
      term.rows = proposed.rows;
    });

    act(() => {
      for (const handler of fakeSocket._messageHandlers) {
        handler({
          data: JSON.stringify({ type: "geometry", cols: 40, rows: 9, minCols: 40, minRows: 4 }),
        });
      }
    });

    const term = getLatestTermInstance();
    // 25/40 = 0.625 cols ratio (the binding constraint over 9/4);
    // 14 * 0.625 = 8.75, floored to 8 — at MIN_RENDER_FONT_SIZE, not below
    // it, so still achievable.
    expect(term.options.fontSize).toBe(8);
    // At fontSize 8 the container now proposes floor(25 * 14/8) = 43 cols,
    // clearing the 40-col floor — refit()'s own pre-existing capped-branch
    // re-check (unmodified by this feature) is what clears the hint here.
    expect(screen.queryByText("Pane too small")).not.toBeInTheDocument();
  });

  // Independent code review — the shrink test above proves the font goes
  // DOWN; this proves it comes back UP once the pane is genuinely spacious
  // again, via a pure container resize with no settings/theme change
  // involved: refit() itself refits the font.
  it("restores the configured font once the container grows back past the floor", () => {
    stubFakeWebSocket(true);
    const resizeObserver = stubManualResizeObserver();
    renderPane();
    act(() => {
      resizeObserver.fire(); // deferred initial connect (issue #676)
    });

    let baseCols = 25;
    let baseRows = 9;
    const proposedAt = (fontSize: number) => ({
      cols: Math.floor(baseCols * (14 / fontSize)),
      rows: Math.floor(baseRows * (14 / fontSize)),
    });
    getLatestFitAddonInstance().proposeDimensions.mockImplementation(() => {
      const fontSize = (getLatestTermInstance().options.fontSize as number | undefined) ?? 14;
      return proposedAt(fontSize);
    });
    const settle = () => {
      const term = getLatestTermInstance();
      const fontSize = (term.options.fontSize as number | undefined) ?? 14;
      const proposed = proposedAt(fontSize);
      term.cols = proposed.cols;
      term.rows = proposed.rows;
    };
    fitCallbackQueue.push(settle);

    act(() => {
      for (const handler of fakeSocket._messageHandlers) {
        handler({
          data: JSON.stringify({ type: "geometry", cols: 40, rows: 9, minCols: 40, minRows: 4 }),
        });
      }
    });
    const term = getLatestTermInstance();
    expect(term.options.fontSize).toBe(8); // same shrink as the test above

    // The container genuinely widens — 50x20 comfortably fits the 40x4
    // floor even at the full configured 14px font, unlike the earlier
    // 25x9 (which only fit once shrunk). Several settle callbacks queued:
    // what is verified is the converged size, not a fixed call count.
    baseCols = 50;
    baseRows = 20;
    for (let i = 0; i < 5; i++) fitCallbackQueue.push(settle);

    act(() => {
      resizeObserver.fire();
    });

    expect(term.options.fontSize).toBe(14);
    expect(screen.queryByText("Pane too small")).not.toBeInTheDocument();
  });

  // Hermes review, PR #708 — the previous test above simulates the server's
  // resize "taking effect" by manually overwriting term.cols/rows, which is
  // accurate for the mock's own no-op fit() but hides a real interaction:
  // on a genuinely too-small CONTAINER, the real fitAddon.fit() re-measures
  // and shrinks xterm back down on every subsequent layout event, no matter
  // what term.resize() just set it to — so without the refit()-side guard,
  // every later ResizeObserver delivery (not just a real resize of this
  // pane) would re-trigger fit() -> shrink -> mismatch -> a fresh resize
  // send, forever bouncing between the container's real size and the
  // server's floor. This test's fitCallbackQueue entry stands in for that
  // real fit()-shrinks-back behavior; the guard's job is to never let it run
  // at all while capped below the floor and the container hasn't grown.
  it("does not re-fit (and re-shrink) a still-too-small container on a later layout event", () => {
    stubFakeWebSocket(true);
    const resizeObserver = stubManualResizeObserver();
    // The container can only ever fit 20x3 — unlike the previous test, this
    // stays true for the rest of the test (nothing widens the container),
    // so proposeDimensions() keeps reporting the same too-small size.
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
    term.cols = 40;
    term.rows = 4;

    const fitAddon = getLatestFitAddonInstance();
    const fitCallsAfterGeometry = fitAddon.fit.mock.calls.length;
    const sendsAfterGeometry = fakeWsSend.mock.calls.length;
    // Stands in for the real xterm.js FitAddon: if refit() ever calls
    // fit() again while still capped, this callback fires and shrinks the
    // terminal right back down to what the (unchanged) container reports.
    fitCallbackQueue.push(() => {
      term.cols = 20;
      term.rows = 3;
    });

    act(() => {
      resizeObserver.fire(); // e.g. an unrelated sibling pane's own resize
    });

    expect(fitAddon.fit.mock.calls.length).toBe(fitCallsAfterGeometry);
    expect(term.cols).toBe(40);
    expect(term.rows).toBe(4);
    expect(fakeWsSend.mock.calls.length).toBe(sendsAfterGeometry);
  });

  // The counterpart to the test above — once the container genuinely grows
  // past the floor, refit() must stop skipping and resume normal fit()/
  // resize-send behavior.
  it("resumes normal fit()/resize once the container grows past the floor", () => {
    stubFakeWebSocket(true);
    const resizeObserver = stubManualResizeObserver();
    mockInitialTermSize.cols = 20;
    mockInitialTermSize.rows = 3;

    renderPane();
    act(() => {
      resizeObserver.fire();
    });
    act(() => {
      for (const handler of fakeSocket._messageHandlers) {
        handler({
          data: JSON.stringify({ type: "geometry", cols: 40, rows: 4, minCols: 40, minRows: 4 }),
        });
      }
    });
    const term = getLatestTermInstance();
    term.cols = 40;
    term.rows = 4;

    // The container widens past the floor — proposeDimensions() (and the
    // real fit() it stands in for) now reports 80x24.
    mockInitialTermSize.cols = 80;
    mockInitialTermSize.rows = 24;
    fitCallbackQueue.push(() => {
      term.cols = 80;
      term.rows = 24;
    });
    const sendsBeforeGrow = fakeWsSend.mock.calls.length;

    act(() => {
      resizeObserver.fire();
    });

    expect(term.cols).toBe(80);
    expect(term.rows).toBe(24);
    const resizeMessages = fakeWsSend.mock.calls
      .slice(sendsBeforeGrow)
      .map(([data]) => JSON.parse(data as string) as { type?: string; cols?: number });
    expect(resizeMessages.some((m) => m.type === "resize" && m.cols === 80)).toBe(true);
  });

  // Independent code review, PR #708 — the growth test above lands strictly
  // ABOVE the floor, which sends a real resize and lets the geometry
  // handler clear the hint the ordinary way. This test grows the container
  // to land EXACTLY on the floor: refit()'s own `term.cols === lastCols &&
  // term.rows === lastRows` guard means no resize is ever sent for that
  // case (nothing about the applied size actually changed), so no fresh
  // geometry echo ever arrives either — without refit() re-evaluating
  // the floor itself, the hint would stay stuck up forever even
  // though the pane is no longer too small.
  it('clears "Pane too small" when the container grows to exactly the floor, with no resize round trip', () => {
    stubFakeWebSocket(true);
    const resizeObserver = stubManualResizeObserver();
    mockInitialTermSize.cols = 20;
    mockInitialTermSize.rows = 3;

    renderPane();
    act(() => {
      resizeObserver.fire();
    });
    act(() => {
      for (const handler of fakeSocket._messageHandlers) {
        handler({
          data: JSON.stringify({ type: "geometry", cols: 40, rows: 4, minCols: 40, minRows: 4 }),
        });
      }
    });
    const term = getLatestTermInstance();
    term.cols = 40;
    term.rows = 4;
    expect(screen.getByText("Pane too small")).toBeInTheDocument();

    // The container grows to EXACTLY the floor — fit() would compute the
    // same 40x4 the pty is already running at, a true no-op.
    mockInitialTermSize.cols = 40;
    mockInitialTermSize.rows = 4;
    const sendsBeforeGrow = fakeWsSend.mock.calls.length;

    act(() => {
      resizeObserver.fire();
    });

    expect(screen.queryByText("Pane too small")).not.toBeInTheDocument();
    expect(fakeWsSend.mock.calls.length).toBe(sendsBeforeGrow);
  });
});

// One session on two screens: the size follows the screen in use.
describe("TerminalPane shared size", () => {
  const geometry = (cols: number, rows: number, others?: boolean) =>
    act(() => {
      const data = JSON.stringify({
        type: "geometry",
        cols,
        rows,
        minCols: 40,
        minRows: 4,
        others,
      });
      for (const handler of fakeSocket._messageHandlers) handler({ data });
    });
  const sizesSent = () => fakeWsSend.mock.calls.map(([data]) => JSON.parse(data as string));

  // A pane that fits 80x24 at the configured 14px font, more when shrunk.
  const mount = () => {
    stubFakeWebSocket(true);
    const resizeObserver = stubManualResizeObserver();
    renderPane();
    act(() => resizeObserver.fire());
    const term = getLatestTermInstance();
    term.resize.mockImplementation((cols: number, rows: number) => {
      term.cols = cols;
      term.rows = rows;
    });
    const pane = { cols: 80, rows: 24 };
    const proposed = () => {
      const scale = 14 / ((term.options.fontSize as number | undefined) ?? 14);
      return { cols: Math.floor(pane.cols * scale), rows: Math.floor(pane.rows * scale) };
    };
    const fitAddon = getLatestFitAddonInstance();
    fitAddon.proposeDimensions.mockImplementation(proposed);
    fitAddon.fit.mockImplementation(() => Object.assign(term, proposed()));
    return { term, pane, resize: () => act(() => resizeObserver.fire()) };
  };

  it("sends its size on attaching only when it is alone", () => {
    mount();
    geometry(80, 24, false);
    expect(sizesSent()).toEqual([{ type: "resize", cols: 80, rows: 24 }]);
  });

  it("shows another screen's size with a smaller font until the user types", () => {
    const { term, pane, resize } = mount();
    geometry(100, 24, true);
    expect([term.cols, term.options.fontSize]).toEqual([100, 11]);
    pane.cols = 70;
    resize();
    expect(sizesSent()).toEqual([]);

    const container = term.open.mock.calls[0]![0] as HTMLElement;
    act(() => {
      fireEvent.keyDown(container, { key: "a" });
      fireEvent.keyDown(container, { key: "b" });
    });
    expect(sizesSent()).toEqual([{ type: "resize", cols: 70, rows: 24 }]);
    expect(term.options.fontSize).toBe(14);

    // Its own size now: a pane resize follows, until another screen takes over.
    geometry(70, 24);
    pane.cols = 60;
    resize();
    expect(sizesSent().at(-1)).toEqual({ type: "resize", cols: 60, rows: 24 });
    geometry(60, 24);
    geometry(120, 40);
    pane.cols = 90;
    resize();
    expect(sizesSent()).toHaveLength(2);
  });

  it("keeps the size after a tap at its own size, so the phone's keyboard resizes it", () => {
    const { term, pane, resize } = mount();
    geometry(80, 24, true);
    act(() => void fireEvent.click(term.open.mock.calls[0]![0] as HTMLElement));
    expect(sizesSent()).toEqual([]);
    pane.rows = 12;
    resize();
    expect(sizesSent()).toEqual([{ type: "resize", cols: 80, rows: 12 }]);
    expect(term.options.fontSize).toBe(14);
  });

  // A fresh page can open the terminal before the web font arrives: the fallback
  // font's cells give this phone 52x40, the configured font's 46x38.
  it.each([
    { cached: false, grid: [46, 38] },
    // A font that was there at open: nothing to measure again (#4909 review).
    { cached: true, grid: [52, 40] },
  ])("measures the cells again only for a late web font (cached: $cached)", async (row) => {
    let fontArrived = () => {};
    const load = () => new Promise<void>((resolve) => (fontArrived = resolve));
    const check = () => row.cached;
    Object.defineProperty(document, "fonts", { configurable: true, value: { load, check } });
    try {
      const { term, resize } = mount();
      let webFont = false;
      let cells = { cols: 52, rows: 40 };
      // As xterm does: it measures again only when the font option changes.
      let family = term.options.fontFamily;
      Object.defineProperty(term.options, "fontFamily", {
        get: () => family,
        set: (value) => {
          if (value === family) return;
          family = value;
          if (webFont) cells = { cols: 46, rows: 38 };
        },
      });
      const fitAddon = getLatestFitAddonInstance();
      fitAddon.proposeDimensions.mockImplementation(() => cells);
      fitAddon.fit.mockImplementation(() => Object.assign(term, cells));
      resize();
      geometry(52, 40, false);
      geometry(52, 40);

      webFont = true;
      await act(async () => fontArrived());

      const [cols, rows] = row.grid;
      expect(sizesSent().at(-1)).toEqual({ type: "resize", cols, rows });
      expect([term.cols, term.rows]).toEqual(row.grid);
      expect(family).toBe("'Geist Mono', 'Geist Mono', monospace");
    } finally {
      Reflect.deleteProperty(document, "fonts");
    }
  });

  // An older agent names no floor (here 40x4): it applies each size raised to it.
  it.each([
    { own: [20, 3], grid: [40, 4], font: 8 },
    { own: [100, 3], grid: [140, 4], font: 10 },
    { own: [30, 24], grid: [42, 33], font: 10 },
  ])("settles on an older agent's floor from $own", ({ own, grid, font }) => {
    const { term, pane, resize } = mount();
    [pane.cols, pane.rows] = own as [number, number];
    resize(); // the pane has fitted itself before the first frame arrives
    const answer = (size: { cols: number; rows: number }) =>
      act(() => {
        const cols = Math.max(size.cols, 40);
        const data = JSON.stringify({ type: "geometry", cols, rows: Math.max(size.rows, 4) });
        for (const handler of fakeSocket._messageHandlers) handler({ data });
      });
    answer({ cols: 80, rows: 24 }); // on attaching: the size the session has
    for (let i = 0; i < 20 && i < sizesSent().length; i++) answer(sizesSent()[i]);
    const sends = sizesSent().length;
    resize();
    expect(sends).toBeLessThan(5);
    expect(sizesSent()).toHaveLength(sends);
    expect([term.cols, term.rows]).toEqual(grid);
    expect(term.options.fontSize).toBe(font);
    expect(screen.queryByText("Pane too small") !== null).toBe(font === 8);
  });
});
