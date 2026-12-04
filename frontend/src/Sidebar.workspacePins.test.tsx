// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Sidebar } from "./Sidebar.js";
import type * as ApiModule from "./api/index.js";
import { makeProject } from "./test/fixtures.js";
import { NOOP_PROPS, renderSidebar, installSidebarStore } from "./test/sidebarHarness.js";
import { store, setWorkspacePinnedProjects, reportError } from "./test/sidebarStoreMock.js";

// #3537 — projects pinned to a workspace, in the sidebar tree and its project
// menu. Split from Sidebar.test.tsx (its size ceiling). The store mock,
// render helpers and per-test hooks are shared with the other Sidebar suites:
// test/sidebarStoreMock.ts and test/sidebarHarness.tsx (#3799).
vi.mock("./store/index.js", async () =>
  (await import("./test/sidebarStoreMock.js")).dashboardStoreModule(),
);

// SourceControlSection has its own store surface (activePanelId,
// fetchProjectGit, a module-level setState call) unrelated to anything this
// file tests — stubbed away rather than grown into the shared store mock, same
// "stub the unrelated child" pattern Dock.test.tsx uses for TerminalPane and
// UnifiedBoard.test.tsx uses for TaskDetail.
vi.mock("./SourceControlSection.js", () => ({
  SourceControlSection: () => <div data-testid="source-control" />,
}));

vi.mock("./api/index.js", async (importOriginal) =>
  (await import("./test/sidebarStoreMock.js")).sidebarApiModule(
    await importOriginal<typeof ApiModule>(),
  ),
);

installSidebarStore();

describe("workspace pins (#3537)", () => {
  const scopedNames = () =>
    [...document.querySelectorAll(".project-row-name")]
      .filter((el) => !el.closest(".sidebar-other-projects"))
      .map((el) => el.textContent);
  const rerenderWith = (view: ReturnType<typeof renderSidebar>, ids: number[] | null) =>
    view.rerender(
      <div className="sidebar-wrapper">
        <Sidebar {...NOOP_PROPS} workspaceProjectIds={ids} />
      </div>,
    );
  beforeEach(() => {
    store.projects = [
      makeProject({ id: 1, name: "alpha" }),
      makeProject({ id: 2, name: "beta" }),
      makeProject({ id: 3, name: "gamma" }),
    ];
  });

  it("lists a pinned project with nothing tiled, after the tiled ones, with a pin marker", () => {
    store.workspaces = [{ id: store.activeWorkspaceId!, pinnedProjectIds: [3] }];
    renderSidebar({ workspaceProjectIds: [1] });

    expect(scopedNames()).toEqual(["alpha", "gamma"]);
    const gammaRow = screen.getByText("gamma").closest(".project-row") as HTMLElement;
    expect(within(gammaRow).getByLabelText("Pinned to this workspace")).toBeInTheDocument();
    const alphaRow = screen.getByText("alpha").closest(".project-row") as HTMLElement;
    expect(within(alphaRow).queryByLabelText("Pinned to this workspace")).toBeNull();
  });

  it("shows the pinned projects instead of an empty tree when nothing is tiled", () => {
    store.workspaces = [{ id: store.activeWorkspaceId!, pinnedProjectIds: [2] }];
    renderSidebar({ workspaceProjectIds: [] });

    expect(scopedNames()).toEqual(["beta"]);
    // Not an empty workspace any more, so the section keeps its default.
    expect(screen.getByRole("button", { name: /Other projects/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("does not list the pin in another workspace", () => {
    const pinnedIn = store.activeWorkspaceId!;
    store.workspaces = [
      { id: pinnedIn, pinnedProjectIds: [2] },
      { id: pinnedIn + 1000, pinnedProjectIds: [] },
    ];
    const view = renderSidebar({ workspaceProjectIds: [1] });
    expect(scopedNames()).toEqual(["alpha", "beta"]);

    store.activeWorkspaceId = pinnedIn + 1000;
    rerenderWith(view, [1]);
    expect(scopedNames()).toEqual(["alpha"]);
  });

  it("pins and unpins from the project menu", async () => {
    store.workspaces = [{ id: store.activeWorkspaceId!, pinnedProjectIds: [] }];
    const user = userEvent.setup();
    renderSidebar({ workspaceProjectIds: [1] });

    const alphaRow = screen.getByText("alpha").closest(".project-row") as HTMLElement;
    await user.click(within(alphaRow).getByTitle("More…"));
    await user.click(await screen.findByText("Pin to this workspace"));
    expect(setWorkspacePinnedProjects).toHaveBeenLastCalledWith(store.activeWorkspaceId, [1]);
    expect(await within(alphaRow).findByLabelText("Pinned to this workspace")).toBeInTheDocument();

    await user.click(within(alphaRow).getByTitle("More…"));
    await user.click(await screen.findByText("Unpin from this workspace"));
    expect(setWorkspacePinnedProjects).toHaveBeenLastCalledWith(store.activeWorkspaceId, []);
  });

  it("pins a project from the Other projects section", async () => {
    store.workspaces = [{ id: store.activeWorkspaceId!, pinnedProjectIds: [] }];
    const user = userEvent.setup();
    renderSidebar({ workspaceProjectIds: [1] });
    await user.click(screen.getByRole("button", { name: /Other projects/ }));

    const betaRow = screen.getByText("beta").closest(".project-row") as HTMLElement;
    await user.click(within(betaRow).getByTitle("More…"));
    await user.click(await screen.findByText("Pin to this workspace"));
    expect(setWorkspacePinnedProjects).toHaveBeenLastCalledWith(store.activeWorkspaceId, [2]);
    expect(scopedNames()).toEqual(["alpha", "beta"]);
  });

  it("reports a failed pin from Other projects, whose row moves away", async () => {
    store.workspaces = [{ id: store.activeWorkspaceId!, pinnedProjectIds: [] }];
    setWorkspacePinnedProjects.mockImplementationOnce(async (id: number, ids: number[]) => {
      // Optimistic move into the tree, then the server refuses.
      store.workspaces = store.workspaces.map((w) =>
        w.id === id ? { ...w, pinnedProjectIds: ids } : w,
      );
      throw new Error("Workspace is gone");
    });
    const user = userEvent.setup();
    renderSidebar({ workspaceProjectIds: [1] });
    await user.click(screen.getByRole("button", { name: /Other projects/ }));

    const betaRow = screen.getByText("beta").closest(".project-row") as HTMLElement;
    await user.click(within(betaRow).getByTitle("More…"));
    await user.click(await screen.findByText("Pin to this workspace"));
    await waitFor(() =>
      expect(reportError).toHaveBeenCalledWith(
        "Could not update the workspace pin",
        "Workspace is gone",
      ),
    );
  });

  it("offers no pin when the tree is not workspace-scoped (phone)", async () => {
    store.workspaces = [{ id: store.activeWorkspaceId!, pinnedProjectIds: [1] }];
    const user = userEvent.setup();
    store.projects = [makeProject({ id: 1, name: "alpha" })];
    renderSidebar({ workspaceProjectIds: null });

    expect(screen.queryByLabelText("Pinned to this workspace")).toBeNull();
    await user.click(screen.getByTitle("More…"));
    await screen.findByText("Edit");
    expect(screen.queryByText(/to this workspace|from this workspace/)).toBeNull();
  });
});
