// @vitest-environment jsdom
// Killing a session from the phone's session picker.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { DockviewApi, IDockviewPanel } from "dockview";
import { MobileSessionBar } from "./MobileSessionBar.js";
import { DEFAULT_SETTINGS } from "./api/index.js";
import type { Session } from "./api/index.js";
import { makeProject, makeSession } from "./test/fixtures.js";
import { resetStore } from "./test/resetStore.js";
import { stubKillBackend } from "./test/sessionKillBackend.js";

const named = (id: number, name: string, extra: Partial<Session> = {}) =>
  makeSession({ id, projectId: 5, name, nameLocked: true, ...extra });

const onOpenSession = vi.fn();

async function openPicker(sessions: Session[], options: { fail?: boolean } = {}) {
  const backend = stubKillBackend(sessions, options);
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: query === "(pointer: coarse)",
      media: query,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  );
  resetStore({
    projects: [makeProject({ id: 5, name: "mullion" })],
    sessions,
    settings: DEFAULT_SETTINGS,
  });
  // Sessions 1 (the active one) and 2 are open.
  const close = vi.fn();
  const panels = sessions.slice(0, 2).map(
    (s) =>
      ({
        id: `session-${s.id}`,
        title: s.name,
        params: { sessionId: s.id },
        api: { setActive: vi.fn(), close, location: { type: "grid" } },
      }) as unknown as IDockviewPanel,
  );
  const dockviewApi = {
    getPanel: (id: string) => panels.find((p) => p.id === id),
  } as unknown as DockviewApi;
  render(
    <MobileSessionBar
      panels={panels}
      activePanelId="session-1"
      dockviewApi={dockviewApi}
      onNewSession={vi.fn()}
      onOpenSession={onOpenSession}
    />,
  );
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /active/ }));
  return { user, backend, close };
}

const menuButton = (name: string) => screen.getByRole("button", { name: `Actions for ${name}` });
const picker = () => screen.getByRole("dialog", { name: "Sessions" });

beforeEach(() => onOpenSession.mockClear());
afterEach(() => vi.unstubAllGlobals());

describe("phone session picker: kill", () => {
  it("gives every row but the active one a menu, and kills on the second tap", async () => {
    const { user, backend, close } = await openPicker([
      named(1, "active"),
      named(2, "opened"),
      named(3, "other"),
    ]);
    expect(screen.queryByRole("button", { name: "Actions for active" })).toBeNull();
    await user.click(menuButton("opened"));
    await user.click(screen.getByRole("menuitem", { name: "Kill session" }));
    expect(backend.deletes()).toEqual([]);
    await user.click(screen.getByRole("menuitem", { name: /Click again to kill/ }));
    expect(backend.deletes()).toEqual(["/api/sessions/2"]);
    await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(picker()).toBeInTheDocument();
  });

  it("keeps focus in the picker when only the active row is left", async () => {
    const { user } = await openPicker([named(1, "active"), named(2, "other")]);
    await user.click(menuButton("other"));
    await user.click(screen.getByRole("menuitem", { name: "Kill session" }));
    await user.click(screen.getByRole("menuitem", { name: /Click again to kill/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: "New session" })).toHaveFocus());
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Sessions" })).toBeNull());
  });

  it("sends the cascade for Kill with N children, and keeps the pane on failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { user, backend, close } = await openPicker(
      [named(1, "active"), named(2, "parent"), named(3, "kid", { parentSessionId: 2 })],
      { fail: true },
    );
    await user.click(menuButton("parent"));
    await user.click(screen.getByRole("menuitem", { name: "Kill with 1 child" }));
    await user.click(screen.getByRole("menuitem", { name: /Click again to kill all/ }));
    expect(backend.deletes()).toEqual(["/api/sessions/2?cascade=kill"]);
    expect(close).not.toHaveBeenCalled();
    expect(menuButton("parent")).toBeInTheDocument();
  });

  it("returns to the list when the menu closes, and Open opens the session", async () => {
    const { user } = await openPicker([named(1, "active"), named(2, "b"), named(3, "other")]);
    await user.click(menuButton("other"));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(picker()).toBeInTheDocument();
    await user.click(menuButton("other"));
    await user.click(screen.getByRole("menuitem", { name: "Open" }));
    expect(onOpenSession).toHaveBeenCalledWith(expect.objectContaining({ id: 3 }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Sessions" })).toBeNull());
  });
});
