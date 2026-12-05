// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type * as ApiModule from "./api/index.js";
import { makeSession, makeProject } from "./test/fixtures.js";
import {
  renderSidebar,
  stubVirtualizerLayout,
  installSidebarStore,
} from "./test/sidebarHarness.js";
import { store } from "./test/sidebarStoreMock.js";

// The sidebar's "spawned by" marker for a child session placed in another
// project than its coordinator's (#3456), split from Sidebar.test.tsx. The
// store mock, render helpers and
// per-test hooks are shared with the other Sidebar suites:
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

// #3456 — a child spawned into another project than its coordinator's stays
// in its own project's tree and carries a "spawned by" marker back to it.
// The coordinator's own row title, not the copy of it inside a child's marker.
const coordinatorTitle = () =>
  screen.queryAllByText("coordinator agent").find((el) => !el.closest(".session-spawned-by"));

describe.each([
  ["below the virtualization threshold", 0],
  ["above the virtualization threshold", 25],
])("Sidebar cross-project spawned-by marker (#3456), %s", (_label, fillerCount) => {
  beforeEach(() => {
    if (fillerCount > 0) stubVirtualizerLayout();
    // Own project ids per case: the collapse state is module-level.
    const base = fillerCount > 0 ? 830 : 810;
    store.projects = [
      makeProject({ id: base, name: "coord-proj" }),
      makeProject({ id: base + 1, name: "worker-proj" }),
      makeProject({ id: base + 2, name: "filler-proj" }),
    ];
    store.sessions = [
      makeSession({ id: base * 10, projectId: base, command: "coordinator agent" }),
      makeSession({
        id: base * 10 + 1,
        projectId: base + 1,
        command: "spawned worker",
        parentSessionId: base * 10,
      }),
      ...Array.from({ length: fillerCount }, (_, i) =>
        makeSession({ id: base * 10 + 100 + i, projectId: base + 2, command: `filler-${i}` }),
      ),
    ];
  });

  it("marks the child in its own project, at depth 0, and badges the coordinator", () => {
    renderSidebar();
    const child = screen.getByText("spawned worker").closest(".session-item") as HTMLElement;
    expect(child.style.getPropertyValue("--session-depth")).toBe("");
    expect(
      within(child).getByRole("button", { name: /spawned by coordinator agent · coord-proj/ }),
    ).toBeInTheDocument();
    const parent = coordinatorTitle()!.closest(".session-item") as HTMLElement;
    expect(within(parent).getByText("+1 in other projects")).toHaveAttribute(
      "title",
      "In worker-proj",
    );
    expect(within(parent).queryByRole("button", { name: /spawned by/ })).toBeNull();
  });

  it("opens the coordinator from the marker without opening the child, expanding a collapsed project", async () => {
    const onOpenSession = vi.fn();
    const user = userEvent.setup();
    renderSidebar({ onOpenSession });
    await user.click(screen.getByText("coord-proj"));
    expect(coordinatorTitle()).toBeUndefined();
    await user.click(screen.getByRole("button", { name: /spawned by coordinator agent/ }));
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession.mock.calls[0][0].command).toBe("coordinator agent");
    await waitFor(() => expect(coordinatorTitle()).toBeDefined());
  });

  it("shows plain text with no link once the coordinator is killed", () => {
    store.sessions = store.sessions.map((s) =>
      s.command === "coordinator agent" ? { ...s, status: "killed" } : s,
    );
    renderSidebar();
    expect(screen.getByText("spawned by a removed session").tagName).toBe("SPAN");
    expect(screen.queryByRole("button", { name: /spawned by/ })).toBeNull();
  });
});

// #3062 — with many projects the tree virtualizes on project count, and the
// coordinator's row can be far outside the mounted window: the marker asks
// the virtualizer to scroll there, so the row mounts instead of the scroll
// being skipped.
describe("Sidebar spawned-by marker, coordinator outside the virtualized window (#3062)", () => {
  let scrollTo: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    stubVirtualizerLayout();
    // jsdom does no scrolling: let the scroll container take the offset the
    // virtualizer asks for and announce it, as a browser would.
    scrollTo = vi.fn(function (this: HTMLElement, opts?: ScrollToOptions) {
      Object.defineProperty(this, "scrollTop", { configurable: true, value: opts?.top ?? 0 });
      this.dispatchEvent(new Event("scroll"));
    });
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      writable: true,
      value: scrollTo,
    });
    // The scrollable extent the virtualizer clamps its target to.
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get: () => 10_000,
    });
    const base = 870;
    store.projects = Array.from({ length: 60 }, (_, i) =>
      makeProject({ id: base * 100 + i, name: `p-${i}` }),
    );
    store.sessions = [
      makeSession({
        id: base * 1000,
        projectId: store.projects[59].id,
        command: "coordinator agent",
      }),
      makeSession({
        id: base * 1000 + 1,
        projectId: store.projects[0].id,
        command: "spawned worker",
        parentSessionId: base * 1000,
      }),
    ];
  });
  afterEach(() => {
    delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
    delete (HTMLElement.prototype as { scrollHeight?: unknown }).scrollHeight;
  });

  it("scrolls the virtualizer to the coordinator's row and mounts it", async () => {
    const onOpenSession = vi.fn();
    const user = userEvent.setup();
    const { container } = renderSidebar({ onOpenSession });
    expect(container.querySelector("[data-index]")).not.toBeNull();
    expect(coordinatorTitle()).toBeUndefined();
    await user.click(screen.getByRole("button", { name: /spawned by coordinator agent/ }));
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(coordinatorTitle()).toBeDefined());
    expect(scrollTo).toHaveBeenCalled();
  });

  it("asks for no scroll when the filter hides the coordinator's row", async () => {
    const onOpenSession = vi.fn();
    const user = userEvent.setup();
    renderSidebar({ onOpenSession });
    await user.type(screen.getByLabelText("Filter sessions"), "spawned");
    scrollTo.mockClear();
    await user.click(screen.getByRole("button", { name: /spawned by coordinator agent/ }));
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    // Nothing pending either: clearing the filter re-flattens without a scroll.
    await user.clear(screen.getByLabelText("Filter sessions"));
    await new Promise((r) => setTimeout(r, 50));
    expect(scrollTo).not.toHaveBeenCalled();
  });
});

// A coordinator open in this workspace keeps the project its live children
// run in, even with their panes closed and the project pinned nowhere: that
// project lists the children only, and drops back to "Other projects" once
// they end or the coordinator's pane closes.
describe.each([
  ["below the virtualization threshold", 0],
  ["above the virtualization threshold", 31],
])("Sidebar keeps a docked coordinator's cross-project children, %s", (_label, fillerCount) => {
  const base = fillerCount > 0 ? 870 : 850;
  const coordinatorId = base * 10;
  beforeEach(() => {
    if (fillerCount > 0) stubVirtualizerLayout();
    store.projects = [
      makeProject({ id: base, name: "coord-proj" }),
      makeProject({ id: base + 1, name: "worker-proj" }),
      // Empty projects outside the workspace: the tree virtualizes on project
      // count, and these stay in the collapsed "Other projects" section, so
      // the rows under test are inside the mounted window.
      ...Array.from({ length: fillerCount }, (_, i) =>
        makeProject({ id: base + 2 + i, name: `filler-proj-${i}` }),
      ),
    ];
    store.sessions = [
      makeSession({ id: coordinatorId, projectId: base, command: "coordinator agent" }),
      makeSession({
        id: coordinatorId + 1,
        projectId: base + 1,
        command: "spawned worker",
        parentSessionId: coordinatorId,
      }),
      makeSession({ id: coordinatorId + 2, projectId: base + 1, command: "unrelated worker" }),
    ];
  });

  it("lists the child's project with only the child while the coordinator is open", () => {
    renderSidebar({ workspaceProjectIds: [base], openSessionIds: [coordinatorId] });
    // "Other projects" lists header rows only, so a session row at all means
    // its project is in the tree.
    expect(screen.getByText("spawned worker")).toBeInTheDocument();
    expect(screen.queryByText("unrelated worker")).toBeNull();
  });

  it("drops the project once the coordinator's pane is closed", () => {
    renderSidebar({ workspaceProjectIds: [base], openSessionIds: [] });
    expect(screen.queryByText("spawned worker")).toBeNull();
    expect(screen.getByRole("button", { name: /Other projects/ })).toBeInTheDocument();
  });

  it("drops the project once the child has ended", () => {
    store.sessions = store.sessions.map((s) =>
      s.id === coordinatorId + 1 ? { ...s, status: "exited" } : s,
    );
    renderSidebar({ workspaceProjectIds: [base], openSessionIds: [coordinatorId] });
    expect(screen.queryByText("spawned worker")).toBeNull();
    expect(screen.getByRole("button", { name: /Other projects/ })).toBeInTheDocument();
  });
});
