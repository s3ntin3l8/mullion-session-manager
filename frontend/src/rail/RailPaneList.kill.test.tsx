// @vitest-environment jsdom
// The kill items of a rail entry's long-press menu, wired as App wires them
// (useHalfActions).
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import type { DockviewApi } from "dockview-react";
import { RailPanes } from "./RailPaneList.js";
import { useHalfActions } from "../fold/useHalfActions.js";
import { DEFAULT_SETTINGS } from "../api/index.js";
import type { Session } from "../api/index.js";
import { makeSession } from "../test/fixtures.js";
import { resetStore } from "../test/resetStore.js";
import { stubKillBackend } from "../test/sessionKillBackend.js";

function setup(sessions: Session[], options: { fail?: boolean } = {}) {
  const backend = stubKillBackend(sessions, options);
  resetStore({ sessions, settings: DEFAULT_SETTINGS });
  const close = vi.fn();
  const panel = (id: string, sessionId?: number) => ({
    id,
    params: { sessionId },
    api: { close, location: { type: "grid" } },
  });
  const panels = [panel("session-1", 1), panel("browserPane-1", 1)];
  const api = { panels, getPanel: (id: string) => panels.find((p) => p.id === id) };
  const { result } = renderHook(() => useHalfActions(api as unknown as DockviewApi, "tablet", 2));
  const onFocus = vi.fn();
  render(
    <RailPanes
      panes={[
        { id: "session-1", title: "one", sessionId: 1 },
        { id: "browserPane-1", title: "browser", sessionId: 1 },
      ]}
      activePanelId={null}
      onFocus={onFocus}
      onAdd={vi.fn()}
      menuItems={result.current.halfMenuItems("right")}
    />,
  );
  const [entry, browser] = screen.getAllByRole("button", { name: /./ });
  return { backend, close, entry: entry!, browser: browser!, onFocus };
}

const SESSION = makeSession({ id: 1 });
const child = makeSession({ id: 2, parentSessionId: 1 });

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("rail menu: kill", () => {
  it("stays open while armed, and a long press alone kills nothing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { backend, close, entry, onFocus } = setup([SESSION]);
    fireEvent.pointerDown(entry);
    act(() => void vi.advanceTimersByTime(520));
    fireEvent.pointerUp(entry);
    fireEvent.click(entry);
    expect(onFocus).not.toHaveBeenCalled();
    expect(screen.getAllByRole("menuitem").map((i) => i.textContent)).toEqual([
      "Move to the left half",
      "Close pane",
      "Kill session",
    ]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Kill session" }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(backend.deletes()).toEqual([]);
    fireEvent.click(screen.getByRole("menuitem", { name: /Click again to kill/ }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(backend.deletes()).toEqual(["/api/sessions/1"]);
    await waitFor(() => expect(close).toHaveBeenCalled());
  });

  it("sends the cascade for Kill with N children, and keeps the pane on failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { backend, close, entry } = setup([SESSION, child], { fail: true });
    fireEvent.contextMenu(entry);
    fireEvent.click(screen.getByRole("menuitem", { name: "Kill with 1 child" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Click again to kill all/ }));
    await waitFor(() => expect(backend.deletes()).toEqual(["/api/sessions/1?cascade=kill"]));
    expect(close).not.toHaveBeenCalled();
  });

  it("offers no kill item on a pane that is not the session itself", () => {
    const { browser } = setup([SESSION]);
    fireEvent.contextMenu(browser);
    expect(screen.queryByRole("menuitem", { name: /Kill/ })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Close pane" })).toBeInTheDocument();
  });
});
