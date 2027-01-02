// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import type { DockviewApi } from "dockview-react";
import { makeSession } from "../test/fixtures.js";
import { useDashboardStore } from "../store/index.js";
import { useCloseKilledSessionPanels } from "./useCloseKilledSessionPanels.js";

function panel(id: string, params?: { sessionId?: number; projectId?: number }) {
  const close = vi.fn();
  return { id, params, close, api: { close } };
}

function makeApi(panels: ReturnType<typeof panel>[]) {
  return {
    panels,
    getPanel: (id: string) => panels.find((item) => item.id === id),
  } as unknown as DockviewApi & { panels: ReturnType<typeof panel>[] };
}

describe("useCloseKilledSessionPanels", () => {
  it("does nothing without a dockview api", () => {
    expect(() =>
      renderHook(() =>
        useCloseKilledSessionPanels({
          sessions: [makeSession({ id: 1, status: "killed" })],
          dockviewApi: null,
        }),
      ),
    ).not.toThrow();
  });

  it("gives a restored session's replacement the pane the old one had", () => {
    useDashboardStore.setState({ restoredAs: { 1: 5 } });
    const old = Object.assign(panel("session-1"), { title: "fix login" });
    const addPanel = vi.fn();
    const api = Object.assign(makeApi([old]), { addPanel });
    renderHook(() =>
      useCloseKilledSessionPanels({
        sessions: [makeSession({ id: 1, status: "killed" }), makeSession({ id: 5 })],
        dockviewApi: api,
      }),
    );
    expect(addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "session-5",
        title: "fix login",
        position: { referencePanel: old, direction: "within" },
      }),
    );
    expect(old.close).toHaveBeenCalledTimes(1);
    useDashboardStore.setState({ restoredAs: {} });
  });

  it("closes killed session terminals and stale timeline or browser panes", () => {
    const killedTerminal = panel("session-1");
    const liveTerminal = panel("session-2");
    const missingTimeline = panel("timeline-3", { sessionId: 3 });
    const killedTimeline = panel("timeline-1", { sessionId: 1 });
    const exitedBrowser = panel("browserPane-4");
    const liveTimeline = panel("timeline-2", { sessionId: 2 });
    const undecodable = panel("timeline-nope");
    const activeParsed = panel("browserPane-2");
    // #3371 — a Browser pane whose session is gone closes only when it has no
    // project to preview; with one, the pane switches itself to Preview.
    const missingBrowser = panel("browserPane-9");
    const missingBrowserWithProject = panel("browserPane-10", { projectId: 1 });
    const api = makeApi([
      missingBrowser,
      missingBrowserWithProject,
      killedTerminal,
      liveTerminal,
      missingTimeline,
      killedTimeline,
      exitedBrowser,
      liveTimeline,
      undecodable,
      activeParsed,
    ]);

    renderHook(() =>
      useCloseKilledSessionPanels({
        sessions: [
          makeSession({ id: 1, status: "killed" }),
          makeSession({ id: 2, status: "active" }),
          makeSession({ id: 4, status: "exited" }),
          makeSession({ id: 8, status: "killed" }),
        ],
        dockviewApi: api,
      }),
    );

    expect(killedTerminal.close).toHaveBeenCalledTimes(1);
    expect(liveTerminal.close).not.toHaveBeenCalled();
    expect(missingTimeline.close).toHaveBeenCalledTimes(1);
    expect(killedTimeline.close).toHaveBeenCalledTimes(1);
    expect(exitedBrowser.close).not.toHaveBeenCalled();
    expect(missingBrowser.close).toHaveBeenCalledTimes(1);
    expect(missingBrowserWithProject.close).not.toHaveBeenCalled();
    expect(liveTimeline.close).not.toHaveBeenCalled();
    expect(undecodable.close).not.toHaveBeenCalled();
    // browserPane-2 has no params, so the id is parsed; session 2 is active.
    expect(activeParsed.close).not.toHaveBeenCalled();
  });

  it("prefers params.sessionId over the id when both are present", () => {
    // Id says session 4 (exited) but params point at the live session.
    const browser = panel("browserPane-4", { sessionId: 2 });
    const api = makeApi([browser]);
    renderHook(() =>
      useCloseKilledSessionPanels({
        sessions: [
          makeSession({ id: 2, status: "active" }),
          makeSession({ id: 4, status: "exited" }),
        ],
        dockviewApi: api,
      }),
    );
    expect(browser.close).not.toHaveBeenCalled();
  });
});
