// @vitest-environment jsdom
// Killing a session from the touch sheet's "Open existing" tab.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SessionLauncherHost } from "./SessionLauncher.js";
import { DEFAULT_SETTINGS } from "../api/index.js";
import type { Session } from "../api/index.js";
import { makeProject, makeSession } from "../test/fixtures.js";
import { resetStore } from "../test/resetStore.js";
import { stubKillBackend } from "../test/sessionKillBackend.js";
import { useDashboardStore } from "../store/index.js";

const PROJECT = makeProject({ id: 5, name: "mullion" });
const named = (id: number, name: string, extra: Partial<Session> = {}) =>
  makeSession({ id, projectId: 5, name, nameLocked: true, ...extra });

const onSessionEnded = vi.fn();
const onOpenSession = vi.fn();

async function openExisting(sessions: Session[], options: { fail?: boolean } = {}) {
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
  useDashboardStore.setState({ sessions });
  render(
    <SessionLauncherHost
      panels={[]}
      phone={false}
      onLaunched={vi.fn()}
      onOpenSession={onOpenSession}
      projectActions={{ onSessionEnded, onOpenSettingsProjects: vi.fn() }}
    />,
  );
  act(() => useDashboardStore.getState().openLauncher());
  const user = userEvent.setup();
  await user.click(await screen.findByRole("tab", { name: "Open existing" }));
  return { user, backend };
}

const menuButton = (name: string) => screen.getByRole("button", { name: `Actions for ${name}` });

beforeEach(() => {
  resetStore({
    projects: [PROJECT],
    sessions: [],
    settings: DEFAULT_SETTINGS,
    viewMode: "list",
  });
  onSessionEnded.mockClear();
  onOpenSession.mockClear();
});

afterEach(() => vi.unstubAllGlobals());

describe("Open existing: kill", () => {
  it("kills on the second tap only, stays open, and moves focus down the list", async () => {
    const { user, backend } = await openExisting([named(1, "one"), named(2, "two")]);
    await user.click(menuButton("one"));
    await user.click(screen.getByRole("menuitem", { name: "Kill session" }));
    expect(backend.deletes()).toEqual([]);
    await user.click(screen.getByRole("menuitem", { name: /Click again to kill/ }));
    expect(backend.deletes()).toEqual(["/api/sessions/1"]);
    await waitFor(() => expect(menuButton("two")).toHaveFocus());
    expect(onSessionEnded).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }));
    expect(screen.queryByRole("button", { name: "Actions for one" })).toBeNull();
    expect(screen.getByRole("tab", { name: "Open existing" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    // Emptying the list sends focus to the tab.
    await user.click(menuButton("two"));
    await user.click(screen.getByRole("menuitem", { name: "Kill session" }));
    await user.click(screen.getByRole("menuitem", { name: /Click again to kill/ }));
    await waitFor(() => expect(screen.getByRole("tab", { name: "Open existing" })).toHaveFocus());
    expect(screen.getByRole("dialog", { name: "New session" })).toBeInTheDocument();
  });

  it("sends the cascade for Kill with N children, and keeps the row and pane on failure", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { user, backend } = await openExisting(
      [named(1, "parent"), named(2, "kid", { parentSessionId: 1 })],
      { fail: true },
    );
    await user.click(menuButton("parent"));
    await user.click(screen.getByRole("menuitem", { name: "Kill with 1 child" }));
    expect(backend.deletes()).toEqual([]);
    await user.click(screen.getByRole("menuitem", { name: /Click again to kill all/ }));
    expect(backend.deletes()).toEqual(["/api/sessions/1?cascade=kill"]);
    expect(onSessionEnded).not.toHaveBeenCalled();
    expect(menuButton("parent")).toBeInTheDocument();
  });

  it("closes the menu without closing the launcher, and still opens a row", async () => {
    const { user, backend } = await openExisting([named(1, "one")]);
    await user.click(menuButton("one"));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(screen.getByRole("dialog", { name: "New session" })).toBeInTheDocument();
    await user.click(menuButton("one"));
    await user.click(screen.getByRole("button", { name: "Close session actions" }));
    expect(useDashboardStore.getState().launcherRequest).not.toBeNull();
    expect(backend.deletes()).toEqual([]);

    const row = screen.getByRole("button", { name: /^one.*, working$/i });
    expect(row.querySelector<HTMLElement>(".mobile-session-dot")!.style.background).toBe(
      "var(--g)",
    );
    await user.click(row);
    expect(onOpenSession).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }), null);
  });
});
