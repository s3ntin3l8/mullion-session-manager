// @vitest-environment jsdom
// #4226 — saved views on the board: save, apply, the changed marker, update,
// reset, rename, move, delete, something that is gone, and the palette's request.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { MockInstance } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { UnifiedBoard } from "../UnifiedBoard.js";
import { api, DEFAULT_SETTINGS } from "../api/index.js";
import type { AppSettings, SettingsPatch } from "../api/index.js";
import { useDashboardStore } from "../store/index.js";
import type { SavedTaskView } from "../../../src/shared/saved-task-views.js";
import { makeProject, makeTask } from "../test/fixtures.js";
import { readViewFilters, viewMatches } from "./savedViews.js";
import { NO_FILTERS } from "./taskFilters.js";
import { QUEUE_ORDER } from "../tasksBoard.js";

const view = (over: Partial<SavedTaskView> = {}): SavedTaskView => ({
  id: "v1",
  name: "Docs",
  filters: { types: ["docs"] },
  groupBy: "none",
  hideDone: false,
  ...over,
});

let server: AppSettings;
let patch: MockInstance<typeof api.patchSettings>;

const serverViews = () => server.taskBoard.savedViews;
const setViews = (savedViews: SavedTaskView[]) => {
  server = { ...server, taskBoard: { savedViews } };
  useDashboardStore.setState({ settings: server });
};

beforeEach(() => {
  localStorage.clear();
  server = structuredClone(DEFAULT_SETTINGS);
  vi.spyOn(api, "getSettings").mockImplementation(async () => structuredClone(server));
  patch = vi.spyOn(api, "patchSettings").mockImplementation(async (body: SettingsPatch) => {
    server = { ...server, taskBoard: body.taskBoard as AppSettings["taskBoard"] };
    return structuredClone(server);
  });
  useDashboardStore.setState({
    settings: server,
    settingsLoaded: true,
    projects: [makeProject({ id: 1 })],
    projectsLoaded: true,
    hosts: [],
    hostsLoaded: true,
    tasks: [
      makeTask({ id: 1, title: "feat: one", status: "ready" }),
      makeTask({ id: 2, title: "docs: two", status: "ready" }),
    ],
    tasksLoaded: true,
    taskViewRequest: null,
    refreshTasks: vi.fn(async () => {}),
  });
});
afterEach(() => vi.restoreAllMocks());

const board = (phone = false) =>
  render(<UnifiedBoard onOpenSession={vi.fn()} onSessionEnded={vi.fn()} phone={phone} />);
const titles = () =>
  [...document.querySelectorAll(".task-card-title")].map((el) => el.textContent).sort();
const menuButton = () => screen.getByRole("button", { name: /^Views/ });

async function openMenu(user: ReturnType<typeof userEvent.setup>) {
  if (menuButton().getAttribute("aria-expanded") !== "true") await user.click(menuButton());
  return screen.getByRole("group", { name: "Views" });
}

async function choose(user: ReturnType<typeof userEvent.setup>, name: string) {
  const menu = await openMenu(user);
  await user.click(within(menu).getByRole("button", { name }));
}

describe("reading a view's filters", () => {
  it("defaults what is missing and ignores what is unknown", () => {
    expect(readViewFilters({ text: "x", later: true, view: "gone", types: "docs" })).toEqual({
      ...NO_FILTERS,
      text: "x",
    });
    expect(readViewFilters(null)).toEqual(NO_FILTERS);
  });

  it("matches whatever order a selection is in", () => {
    const saved = view({ filters: { types: ["a", "b"] } });
    const state = { groupBy: "none" as const, hideDone: false, sort: QUEUE_ORDER };
    expect(viewMatches(saved, { ...state, filters: { ...NO_FILTERS, types: ["b", "a"] } })).toBe(
      true,
    );
    expect(viewMatches(saved, { ...state, filters: NO_FILTERS })).toBe(false);
  });
});

describe("saved views on the board", () => {
  it("saves the current state under a name and shows it on the button", async () => {
    const user = userEvent.setup();
    board();
    await user.type(screen.getByRole("searchbox", { name: "Search tasks" }), "docs");
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Save current view" }));
    await user.type(within(menu).getByRole("textbox", { name: "View name" }), " Mine {Enter}");

    await waitFor(() => expect(menuButton()).toHaveTextContent("Mine"));
    expect(serverViews()).toEqual([
      {
        id: expect.any(String),
        name: "Mine",
        filters: { ...NO_FILTERS, text: "docs" },
        groupBy: "none",
        hideDone: false,
        sortBy: "queue",
        sortDir: "newest",
      },
    ]);
  });

  it("saves a non-default sort and direction with the view", async () => {
    const user = userEvent.setup();
    board();
    await user.click(screen.getByRole("button", { name: "Display" }));
    await user.click(screen.getByRole("radio", { name: "Issue number" }));
    await user.click(screen.getByRole("radio", { name: "Oldest first" }));
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Save current view" }));
    await user.type(within(menu).getByRole("textbox", { name: "View name" }), "Sorted{Enter}");

    await waitFor(() => expect(menuButton()).toHaveAccessibleName("Views: Sorted"));
    expect(serverViews()[0]).toMatchObject({ sortBy: "issue", sortDir: "oldest" });
  });

  it("stores the sort, applies it, marks a change to it, and resets an old view to queue order", async () => {
    setViews([
      view({ filters: {}, sortBy: "issue", sortDir: "oldest" }),
      view({ id: "v2", name: "Old", filters: {} }),
    ]);
    const user = userEvent.setup();
    board();
    await choose(user, "Docs");
    expect(screen.getByText("Sorted: issue number, oldest first")).toBeInTheDocument();
    expect(menuButton()).toHaveAccessibleName("Views: Docs");

    await user.click(screen.getByRole("button", { name: "Remove sort" }));
    expect(menuButton()).toHaveAccessibleName("Views: Docs (changed)");
    let menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Update view" }));
    await waitFor(() => expect(menuButton()).toHaveAccessibleName("Views: Docs"));
    expect(serverViews()[0]).toMatchObject({ sortBy: "queue" });

    await user.click(screen.getByRole("button", { name: "Display" }));
    await user.click(screen.getByRole("radio", { name: "Time in status" }));
    expect(menuButton()).toHaveAccessibleName("Views: Docs (changed)");
    menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Old" }));
    expect(screen.queryByText(/^Sorted:/)).not.toBeInTheDocument();
    expect(menuButton()).toHaveAccessibleName("Views: Old");
  });

  it("applies a view, marks a change, resets and updates", async () => {
    setViews([view({ groupBy: "project", hideDone: true })]);
    const user = userEvent.setup();
    board();
    await user.type(screen.getByRole("searchbox", { name: "Search tasks" }), "zzz");
    await choose(user, "Docs");

    expect(titles()).toEqual(["docs: two"]);
    expect(screen.getByRole("searchbox", { name: "Search tasks" })).toHaveValue("");
    expect(menuButton()).toHaveAccessibleName("Views: Docs");
    expect(localStorage.getItem("crs.taskGroupBy")).toContain("project");
    expect(localStorage.getItem("crs.taskHideDone")).toBe("1");

    await user.click(screen.getByRole("button", { name: "Remove type filter docs" }));
    expect(menuButton()).toHaveAccessibleName("Views: Docs (changed)");
    expect(patch).not.toHaveBeenCalled();
    let menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Reset to view" }));
    expect(menuButton()).toHaveAccessibleName("Views: Docs");
    expect(titles()).toEqual(["docs: two"]);

    await user.click(screen.getByRole("button", { name: "Remove type filter docs" }));
    menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Update view" }));
    await waitFor(() => expect(menuButton()).toHaveAccessibleName("Views: Docs"));
    expect(serverViews()[0].filters).toMatchObject({ types: [] });
  });

  it("remembers the chosen view and its search text across a reload", async () => {
    setViews([view({ filters: { text: "docs" } })]);
    const user = userEvent.setup();
    const first = board();
    await choose(user, "Docs");
    first.unmount();
    board();
    expect(screen.getByRole("searchbox", { name: "Search tasks" })).toHaveValue("docs");
    expect(menuButton()).toHaveAccessibleName("Views: Docs");
  });

  it("renames, reorders and deletes with a confirmation, keeping the filters", async () => {
    setViews([view(), view({ id: "v2", name: "All", filters: {} })]);
    const user = userEvent.setup();
    board();
    await choose(user, "Docs");
    let menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Move Docs down" }));
    await waitFor(() => expect(serverViews().map((v) => v.id)).toEqual(["v2", "v1"]));

    await user.click(within(menu).getByRole("button", { name: "Rename Docs" }));
    const input = within(menu).getByRole("textbox", { name: "New name for Docs" });
    await user.clear(input);
    await user.type(input, "Writing{Enter}");
    await waitFor(() => expect(menuButton()).toHaveAccessibleName("Views: Writing"));

    menu = await openMenu(user);
    const remove = within(menu).getByRole("button", { name: "Delete Writing" });
    await user.click(remove);
    expect(serverViews()).toHaveLength(2);
    await user.click(remove);
    await waitFor(() => expect(serverViews().map((v) => v.id)).toEqual(["v2"]));
    expect(menuButton()).toHaveAccessibleName("Views");
    expect(titles()).toEqual(["docs: two"]);
  });

  it("drops the name of a view deleted on another device", async () => {
    setViews([view()]);
    const user = userEvent.setup();
    board();
    await choose(user, "Docs");
    server = { ...server, taskBoard: { savedViews: [] } };
    await openMenu(user);
    await waitFor(() => expect(menuButton()).toHaveAccessibleName("Views"));
    expect(titles()).toEqual(["docs: two"]);
  });

  // Holds the next PATCH back until the returned function is called.
  const deferPatch = () => {
    const respond = patch.getMockImplementation()!;
    let release = () => {};
    patch.mockImplementationOnce(async (body) => {
      await new Promise<void>((resolve) => (release = resolve));
      return respond(body);
    });
    return () => act(async () => release());
  };

  it("holds picking and resetting while a view is being updated", async () => {
    setViews([view(), view({ id: "v2", name: "Other", filters: {} })]);
    const user = userEvent.setup();
    board();
    await choose(user, "Docs");
    await user.click(screen.getByRole("button", { name: "Remove type filter docs" }));
    const menu = await openMenu(user);
    const release = deferPatch();
    await user.click(within(menu).getByRole("button", { name: "Update view" }));
    expect(within(menu).getByRole("button", { name: "Other" })).toBeDisabled();
    expect(within(menu).getByRole("button", { name: "Reset to view" })).toBeDisabled();
    await release();
    await waitFor(() => expect(menuButton()).toHaveAccessibleName("Views: Docs"));
    expect(within(menu).getByRole("button", { name: "Other" })).toBeEnabled();
  });

  it("keeps a view picked while an update was still being written", async () => {
    setViews([view(), view({ id: "v2", name: "Other", filters: { text: "docs" } })]);
    const user = userEvent.setup();
    board();
    await choose(user, "Docs");
    await user.click(screen.getByRole("button", { name: "Remove type filter docs" }));
    const menu = await openMenu(user);
    const release = deferPatch();
    await user.click(within(menu).getByRole("button", { name: "Update view" }));
    // A reopened menu knows nothing of the write, so its buttons work.
    await user.click(menuButton());
    await choose(user, "Other");
    await release();
    await waitFor(() => expect(serverViews()[0].filters).toMatchObject({ types: [] }));
    expect(menuButton()).toHaveAccessibleName("Views: Other");
  });

  it("says so when the view to update was deleted on another device", async () => {
    setViews([view()]);
    const user = userEvent.setup();
    board();
    await choose(user, "Docs");
    await user.click(screen.getByRole("button", { name: "Remove type filter docs" }));
    const menu = await openMenu(user);
    server = { ...server, taskBoard: { savedViews: [] } };
    await user.click(within(menu).getByRole("button", { name: "Update view" }));
    expect(await within(menu).findByRole("alert")).toHaveTextContent("no longer exists");
    expect(patch).not.toHaveBeenCalled();
  });

  it("does not call a host deleted before the host list has loaded", async () => {
    useDashboardStore.setState({ hosts: [], hostsLoaded: false });
    setViews([view({ filters: { hosts: ["h1"] } })]);
    const user = userEvent.setup();
    board();
    await choose(user, "Docs");
    expect(screen.getByRole("group", { name: "Active filters" })).not.toHaveTextContent(
      "no longer exists",
    );
    act(() => useDashboardStore.setState({ hostsLoaded: true }));
    expect(screen.getByRole("group", { name: "Active filters" })).toHaveTextContent(
      "Host no longer exists",
    );
  });

  it("shows a failed save and keeps the filters", async () => {
    patch.mockRejectedValue(new Error("offline"));
    const user = userEvent.setup();
    board();
    await user.type(screen.getByRole("searchbox", { name: "Search tasks" }), "docs");
    const menu = await openMenu(user);
    await user.click(within(menu).getByRole("button", { name: "Save current view" }));
    await user.type(within(menu).getByRole("textbox", { name: "View name" }), "Mine{Enter}");

    expect(await within(menu).findByRole("alert")).toHaveTextContent("offline");
    expect(titles()).toEqual(["docs: two"]);
    expect(menuButton()).toHaveAccessibleName("Views");
  });

  it("keeps a missing project, epic and host in the filter as removable tokens", async () => {
    setViews([view({ filters: { projectIds: [99], epicKeys: ["a/b#1"], hosts: ["gone"] } })]);
    const user = userEvent.setup();
    board();
    await choose(user, "Docs");

    // Not widened: nothing matches.
    expect(titles()).toEqual([]);
    expect(menuButton()).toHaveAccessibleName("Views: Docs");
    const tokens = screen.getByRole("group", { name: "Active filters" });
    expect(tokens).toHaveTextContent("Project no longer exists");
    expect(tokens).toHaveTextContent("Epic no longer exists");
    expect(tokens).toHaveTextContent("Host no longer exists");

    // The Filter menu's Epic section names it too, not its raw key.
    const filter = screen.getByRole("button", { name: /^Filter \d/ });
    await user.click(filter);
    expect(screen.getByRole("button", { name: /^Epic/ })).toHaveTextContent(
      "Epic no longer exists",
    );
    await user.click(filter);

    await user.click(screen.getByRole("button", { name: "Remove missing project filter" }));
    await user.click(
      screen.getByRole("button", { name: "Remove epic filter Epic no longer exists" }),
    );
    await user.click(screen.getByRole("button", { name: /^Remove host filter/ }));
    expect(titles()).toEqual(["docs: two", "feat: one"]);
    expect(menuButton()).toHaveAccessibleName("Views: Docs (changed)");
  });

  it("applies the view the command palette asked for", async () => {
    setViews([view()]);
    board();
    act(() => useDashboardStore.getState().requestTaskView("v1"));
    await waitFor(() => expect(menuButton()).toHaveAccessibleName("Views: Docs"));
    expect(titles()).toEqual(["docs: two"]);
    expect(useDashboardStore.getState().taskViewRequest).toBeNull();
  });

  it("re-reads the views each time the phone's filter sheet opens", async () => {
    setViews([view()]);
    const user = userEvent.setup();
    board(true);
    await user.click(screen.getByRole("button", { name: "Filter" }));
    const sheet = screen.getByRole("dialog", { name: "Task filters" });
    await user.click(within(sheet).getByRole("button", { name: "Docs" }));
    await user.click(within(sheet).getByRole("button", { name: "Close filters" }));
    server = { ...server, taskBoard: { savedViews: [] } };

    await user.click(screen.getByRole("button", { name: /^Filter/ }));
    const reopened = screen.getByRole("dialog", { name: "Task filters" });
    await waitFor(() => expect(reopened).toHaveTextContent("No saved views yet."));
    expect(reopened).not.toHaveTextContent("Showing Docs");
  });

  it("offers the views at the top of the phone's filter sheet, with missing values", async () => {
    setViews([view({ filters: { projectIds: [99] } })]);
    const user = userEvent.setup();
    board(true);
    await user.click(screen.getByRole("button", { name: "Filter" }));
    const sheet = screen.getByRole("dialog", { name: "Task filters" });
    await user.click(within(sheet).getByRole("button", { name: "Docs" }));
    expect(sheet).toHaveTextContent("Showing Docs");
    expect(sheet).toHaveTextContent("Project no longer exists");
  });
});
