// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockviewApi, IDockviewPanel } from "dockview";
import { PaneActionsMenu } from "./PaneActionsMenu.js";
import { showPaneOnItsHalf } from "./hooks/useFoldHalves.js";
import {
  COARSE_POINTER_QUERY,
  RAILS_HALVES_BAND_QUERY,
  TABLET_BREAKPOINT_QUERY,
} from "./lib/layoutTier.js";
import { setHalvesRouter } from "./panelUtils.js";
import { useDashboardStore } from "./store/index.js";
import { __resetRefreshSessionsInFlightForTests } from "./store/slices/sessions.js";
import { stubPxWidth } from "./test/appHarness.js";
import { makeProject, makeSession } from "./test/fixtures.js";

const source = makeSession({ id: 21, projectId: 1, command: "/usr/bin/claude --model opus" });
const created = makeSession({ id: 22, projectId: 1 });
const project = makeProject({ id: 1 });
const addPanel = vi.fn();
const close = vi.fn();
const maximizeGroup = vi.fn();
const fetchMock = vi.fn<typeof fetch>();
const sourcePanel = {
  id: "session-21",
  api: { id: "session-21", title: "Source", location: { type: "grid" }, close },
  group: { id: "source-group" },
} as unknown as IDockviewPanel;
async function openMenu(panels = [sourcePanel]) {
  const containerApi = {
    panels,
    getPanel: (id: string) => panels.find((panel) => panel.id === id),
    addPanel,
    maximizeGroup,
  } as unknown as DockviewApi;
  const user = userEvent.setup();
  render(
    <PaneActionsMenu
      api={sourcePanel.api}
      params={{ sessionId: source.id }}
      containerApi={containerApi}
      onRename={vi.fn()}
      triggerClassName="pane-tab-btn"
    />,
  );
  await user.click(screen.getByRole("button", { name: "More actions" }));
  return user;
}

describe("session handoff from the pane menu", () => {
  beforeEach(() => {
    __resetRefreshSessionsInFlightForTests();
    useDashboardStore.setState({
      sessions: [source],
      projects: [project],
      // The dialog refreshes hosts on open; tests seed the list they need.
      refreshHosts: vi.fn().mockResolvedValue(undefined),
      settings: { ...useDashboardStore.getInitialState().settings, layoutMode: "desktop" },
    });
    addPanel.mockReset();
    close.mockClear();
    maximizeGroup.mockClear();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    setHalvesRouter(null);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useDashboardStore.setState(useDashboardStore.getInitialState());
    window.localStorage.removeItem("crs.foldHalves");
  });

  it.each(["bash", "opencode", "my-codex"])("hides both actions for %s", async (command) => {
    useDashboardStore.setState({ sessions: [{ ...source, command }] });
    await openMenu();
    expect(screen.queryByRole("menuitem", { name: "Ask in side session…" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Continue in…" })).toBeNull();
  });

  it("starts a side session in the same CLI and tiles it next to the source", async () => {
    fetchMock.mockResolvedValueOnce(Response.json(created, { status: 201 }));
    // A GET whose snapshot predates the POST must preserve the new session.
    fetchMock.mockResolvedValueOnce(Response.json([source]));
    const user = await openMenu();
    await user.click(screen.getByRole("menuitem", { name: "Ask in side session…" }));
    const dialog = within(screen.getByRole("dialog", { name: "Ask in side session" }));
    await user.type(dialog.getByRole("textbox", { name: "Note (optional)" }), " Summarize risks. ");
    await user.click(dialog.getByRole("button", { name: "Start side session" }));
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      "/api/sessions/21/handoff",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ command: "claude", mode: "side", note: "Summarize risks." }),
      }),
    );
    expect(addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "session-22",
        position: { referencePanel: sourcePanel, direction: "right" },
      }),
    );
    expect(useDashboardStore.getState().sessions.map((session) => session.id)).toEqual([21, 22]);
    expect(close).not.toHaveBeenCalled();
  });

  it("tabs the side session into a tiled group at the 750px tablet column limit", async () => {
    stubPxWidth(750);
    const { settings } = useDashboardStore.getState();
    useDashboardStore.setState({ settings: { ...settings, layoutMode: "auto" } });
    const otherPanel = {
      id: "session-23",
      api: { id: "session-23", location: { type: "grid" } },
      group: { id: "other-group" },
    } as unknown as IDockviewPanel;
    fetchMock
      .mockResolvedValueOnce(Response.json(created, { status: 201 }))
      .mockResolvedValueOnce(Response.json([source, created]));

    const user = await openMenu([sourcePanel, otherPanel]);
    await user.click(screen.getByRole("menuitem", { name: "Ask in side session…" }));
    await user.click(screen.getByRole("button", { name: "Start side session" }));

    expect(addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "session-22",
        position: { referencePanel: sourcePanel, direction: "within" },
      }),
    );
  });

  it("continues from Codex in a selected installed CLI with an empty note", async () => {
    useDashboardStore.setState({ sessions: [{ ...source, command: "codex --model example" }] });
    fetchMock
      .mockResolvedValueOnce(
        Response.json([
          { title: "claude", command: "claude", kind: "agent", available: true },
          { title: "codex", command: "codex", kind: "agent", available: true },
          { title: "opencode", command: "opencode", kind: "agent", available: false },
          { title: "bash", command: "bash", kind: "shell", available: true },
        ]),
      )
      .mockResolvedValueOnce(Response.json(created, { status: 201 }))
      .mockResolvedValueOnce(Response.json([source, created]));
    const user = await openMenu();
    await user.click(screen.getByRole("menuitem", { name: "Continue in…" }));
    const dialog = within(screen.getByRole("dialog", { name: "Continue in…" }));
    expect(dialog.getByRole("button", { name: "Continue" })).toBeDisabled();
    await user.click(await dialog.findByRole("combobox", { name: "Agent CLI" }));
    expect(screen.queryByRole("option", { name: "opencode" })).toBeNull();
    expect(screen.queryByRole("option", { name: "bash" })).toBeNull();
    await user.click(screen.getByRole("option", { name: "Claude Code" }));
    await user.click(dialog.getByRole("button", { name: "Continue" }));
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "/api/sessions/21/handoff",
      expect.objectContaining({ body: JSON.stringify({ command: "claude", mode: "continue" }) }),
    );
    expect(addPanel).toHaveBeenCalledWith(expect.objectContaining({ id: "session-22" }));
    expect(close).not.toHaveBeenCalled();
  });

  it.each(["phone", "fold"])(
    "opens the side session through the touch menu on %s",
    async (view) => {
      const fold = view === "fold";
      const queries = new Set([COARSE_POINTER_QUERY]);
      if (fold) {
        queries.add(TABLET_BREAKPOINT_QUERY);
        queries.add(RAILS_HALVES_BAND_QUERY);
        setHalvesRouter(showPaneOnItsHalf);
      }
      const matchMedia = window.matchMedia;
      vi.spyOn(window, "matchMedia").mockImplementation((query) => ({
        ...matchMedia(query),
        matches: queries.has(query),
      }));
      useDashboardStore.setState({
        activeWorkspaceId: 7,
        settings: {
          ...useDashboardStore.getInitialState().settings,
          layoutMode: fold ? "auto" : "phone",
        },
      });
      const newPanel = { ...sourcePanel, id: "session-22" };
      addPanel.mockReturnValue(newPanel);
      fetchMock
        .mockResolvedValueOnce(Response.json(created, { status: 201 }))
        .mockResolvedValueOnce(Response.json([source, created]));
      const user = await openMenu();
      expect(screen.getByRole("dialog", { name: "Source actions" })).toBeInTheDocument();
      await user.click(screen.getByRole("menuitem", { name: "Ask in side session…" }));
      await user.click(screen.getByRole("button", { name: "Start side session" }));
      expect(addPanel).toHaveBeenCalledWith(expect.objectContaining({ id: "session-22" }));
      expect(addPanel.mock.calls[0]?.[0]).not.toHaveProperty("position");
      if (fold) {
        expect(useDashboardStore.getState().foldHalves[7]?.shownRight).toBe("session-22");
        expect(maximizeGroup).not.toHaveBeenCalled();
      } else {
        expect(maximizeGroup).toHaveBeenCalledWith(newPanel);
      }
    },
  );

  it("uses the source host's installed CLIs for a remote session", async () => {
    useDashboardStore.setState({ sessions: [{ ...source, resolvedHostId: "remote" }] });
    fetchMock.mockResolvedValueOnce(
      Response.json([
        { id: "local", agents: ["opencode"] },
        { id: "remote", agents: ["codex"] },
      ]),
    );
    const user = await openMenu();
    await user.click(screen.getByRole("menuitem", { name: "Continue in…" }));
    await user.click(await screen.findByRole("combobox", { name: "Agent CLI" }));
    expect(screen.getByRole("option", { name: "Codex" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "opencode" })).toBeNull();
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/hosts", expect.anything());
  });

  it("uses the latest layout mode if it changes during a handoff", async () => {
    let respond!: (response: Response) => void;
    fetchMock
      .mockReturnValueOnce(new Promise((resolve) => (respond = resolve)))
      .mockResolvedValueOnce(Response.json([source, created]));
    const newPanel = { ...sourcePanel, id: "session-22" };
    addPanel.mockReturnValue(newPanel);
    const user = await openMenu();
    await user.click(screen.getByRole("menuitem", { name: "Ask in side session…" }));
    await user.click(screen.getByRole("button", { name: "Start side session" }));
    await act(async () => {
      const { settings } = useDashboardStore.getState();
      useDashboardStore.setState({ settings: { ...settings, layoutMode: "phone" } });
      respond(Response.json(created, { status: 201 }));
    });
    expect(addPanel.mock.calls[0]?.[0]).not.toHaveProperty("position");
    expect(maximizeGroup).toHaveBeenCalledWith(newPanel);
  });

  it("shows a CLI lookup error inside the dialog", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ message: "Probe failed" }, { status: 500 }));
    const user = await openMenu();
    await user.click(screen.getByRole("menuitem", { name: "Continue in…" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Probe failed");
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });

  it("preserves the note and shows the transcript error after a single submit", async () => {
    let respond!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise((resolve) => (respond = resolve)));
    const user = await openMenu();
    await user.click(screen.getByRole("menuitem", { name: "Ask in side session…" }));
    const dialog = within(screen.getByRole("dialog", { name: "Ask in side session" }));
    const note = dialog.getByRole("textbox", { name: "Note (optional)" });
    await user.type(note, "Check the docs");
    await user.click(dialog.getByRole("button", { name: "Start side session" }));
    await user.click(dialog.getByRole("button", { name: "Starting…" }));
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    await user.keyboard("{Escape}");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await act(async () => {
      respond(Response.json({ error: "No readable transcript" }, { status: 501 }));
    });
    expect(dialog.getByRole("alert")).toHaveTextContent("No readable transcript");
    expect(note).toHaveValue("Check the docs");
    expect(addPanel).not.toHaveBeenCalled();
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: "More actions" })).toHaveFocus();
  });
});
