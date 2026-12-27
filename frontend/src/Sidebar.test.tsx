import { PULL_LINES_LINGER_MS, resetProjectPulls } from "./git/useProjectPull.js";
// @vitest-environment jsdom
import { api } from "./api/index.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, act, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Virtualizer } from "@tanstack/react-virtual";
import { Sidebar } from "./Sidebar.js";
import type * as ApiModule from "./api/index.js";
import type { GitStatus, Project } from "./api/index.js";
import { makeSession, makeProject, makeHost, makeTask } from "./test/fixtures.js";
import {
  PROJECT,
  NOOP_PROPS,
  renderSidebar,
  stubVirtualizerLayout,
  installSidebarStore,
} from "./test/sidebarHarness.js";
import {
  store,
  refreshGitStatuses,
  refreshGitRefs,
  pullProjectGit,
  bumpGitRefreshTrigger,
  deleteProject,
  deleteSession,
  renameSession,
  reportError,
} from "./test/sidebarStoreMock.js";
import { useDashboardStore } from "./store/index.js";

// U3 (audit finding — "nothing degrades gracefully past ~20 sessions") —
// covers the sidebar's new search/chip filter, persisted project collapse
// state, and the above-threshold virtualized rendering path
// (VirtualizedProjectTree in Sidebar.tsx). The project-list suites (workspace
// scope, load state, discovery, scaffold offers) are in
// Sidebar.projects.test.tsx (#3699). The store mock, render helpers and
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

// jsdom doesn't implement DataTransfer/DragEvent — same minimal stub
// SessionRow.test.tsx already uses for its own drag-start assertion.
function createDataTransfer(): DataTransfer {
  const map = new Map<string, string>();
  return {
    setData(type, val) {
      map.set(type, val);
    },
    getData(type) {
      return map.get(type) ?? "";
    },
    get types() {
      return Array.from(map.keys());
    },
    effectAllowed: "none" as DataTransfer["effectAllowed"],
    dropEffect: "none" as DataTransfer["dropEffect"],
    clearData(format) {
      if (format) map.delete(format);
      else map.clear();
    },
    setDragImage() {},
    items: {} as DataTransfer["items"],
    files: {} as FileList,
  } as DataTransfer;
}

// Independent-review round, PR #583 — guards the exact `getTotalSize()`
// behavior VirtualizedProjectTree's container-height calculation
// (Sidebar.tsx) depends on, against the real library rather than a claim
// about it. A prior review round asserted `getTotalSize()` INCLUDES
// `scrollMargin` and "fixed" a supposed double-count by subtracting it a
// second time from the container height; a later, independent review round
// found that undersized the container by exactly `scrollMargin` instead —
// `getTotalSize()` already nets the margin back out internally. Constructs
// the real, headless `@tanstack/virtual-core` `Virtualizer` directly (no
// DOM/React needed — `getTotalSize()`/`getMeasurements()` only read options
// and computed measurements, never `this.scrollElement`) against a known
// count/estimateSize/scrollMargin and asserts the hand-calculated
// expectation, so this fails immediately (not via a jsdom smoke-render
// that can't see real layout) if either the library's behavior or this
// file's assumption about it ever drifts.
describe("VirtualizedProjectTree size math (independent review, PR #583)", () => {
  function makeHeadlessVirtualizer(count: number, itemSize: number, scrollMargin: number) {
    return new Virtualizer({
      count,
      getScrollElement: () => null,
      estimateSize: () => itemSize,
      scrollMargin,
      observeElementRect: () => () => {},
      observeElementOffset: () => () => {},
      scrollToFn: () => {},
    });
  }

  it("getTotalSize() excludes scrollMargin — it is only the sum of item sizes", () => {
    const virtualizer = makeHeadlessVirtualizer(5, 10, 100);
    // Hand-calculated: 5 items * 10px each = 50. NOT 150 (which a
    // scrollMargin-inclusive getTotalSize() would return).
    expect(virtualizer.getTotalSize()).toBe(50);
  });

  it("getTotalSize() stays scrollMargin-independent when scrollMargin is 0", () => {
    const withMargin = makeHeadlessVirtualizer(5, 10, 100);
    const withoutMargin = makeHeadlessVirtualizer(5, 10, 0);
    expect(withMargin.getTotalSize()).toBe(withoutMargin.getTotalSize());
  });

  it("scrollMargin DOES offset each item's own raw start/end position", () => {
    // The margin isn't ignored — it shifts where items START (which is
    // exactly what VirtualizedProjectTree's `translateY(virtualRow.start -
    // scrollMargin)` compensates for), it just doesn't inflate the total.
    // `measurementsCache` (public) rather than the private `getMeasurements()`
    // method — `getTotalSize()` populates it as a side effect.
    const virtualizer = makeHeadlessVirtualizer(3, 10, 100);
    virtualizer.getTotalSize();
    expect(virtualizer.measurementsCache[0]).toMatchObject({ start: 100, end: 110 });
    expect(virtualizer.measurementsCache[2]).toMatchObject({ start: 120, end: 130 });
  });
});

// #3072 — Tasks is a mode on the left rail's mode switch (LeftRail.tsx), so
// the sidebar no longer carries its own "Tasks" row, in either view mode.
describe("Sidebar has no Tasks entry", () => {
  it.each(["list", "kanban"] as const)("renders no Tasks button in %s view", (mode) => {
    store.viewMode = mode;
    renderSidebar();
    expect(screen.queryByRole("button", { name: /^Tasks/ })).toBeNull();
    // Scoped to the sidebar's top level, where the row sat: the class itself
    // lives on as SidebarDevices' device-row class.
    expect(document.querySelector(".sidebar > .sidebar-tasks-entry")).toBeNull();
  });
});

// Issue #2437 — blocked tasks are sequenced on purpose and live on the board;
// the sidebar no longer lists them.
describe("blocked tasks in the sidebar (issue #2437)", () => {
  it("does not list a blocked task", () => {
    store.tasks = [makeTask({ id: 1, title: "Wait on the API", blockedState: "blocked" })];
    renderSidebar();
    expect(screen.queryByRole("region", { name: "Blocked tasks" })).toBeNull();
    expect(screen.queryByText("Wait on the API")).toBeNull();
  });
});

// #3214 — hierarchical is the only grouping: no store flag, no toggle.
describe("Sidebar session grouping (#3214)", () => {
  it("nests a child under its parent without any store flag", () => {
    store.sessions = [
      makeSession({ id: 2, command: "child task", parentSessionId: 1 }),
      makeSession({ id: 3, command: "unrelated" }),
      makeSession({ id: 1, command: "parent agent" }),
    ];
    renderSidebar();
    const parent = screen.getByText("parent agent").closest(".session-item") as HTMLElement;
    const child = screen.getByText("child task").closest(".session-item") as HTMLElement;
    // The child follows its parent directly, one level in.
    const rows = Array.from(document.querySelectorAll(".session-item"));
    expect(rows.indexOf(child)).toBe(rows.indexOf(parent) + 1);
    expect(child.style.getPropertyValue("--session-depth")).toBe("1");
    expect(parent.style.getPropertyValue("--session-depth")).toBe("");
  });

  it("renders no Session grouping control", () => {
    renderSidebar();
    expect(screen.queryByRole("group", { name: "Session grouping" })).toBeNull();
    expect(screen.queryByTitle("Flat view")).toBeNull();
    expect(screen.queryByTitle("Hierarchical view")).toBeNull();
  });
});

describe("Sidebar search filter (U3)", () => {
  it("shows everything when the filter is empty", () => {
    store.sessions = [
      makeSession({ id: 1, command: "claude code" }),
      makeSession({ id: 2, command: "npm run build" }),
    ];
    renderSidebar();
    expect(screen.getByText("claude code")).toBeTruthy();
    expect(screen.getByText("npm run build")).toBeTruthy();
  });

  it("narrows the visible session list by text", async () => {
    store.sessions = [
      makeSession({ id: 1, command: "claude code" }),
      makeSession({ id: 2, command: "npm run build" }),
    ];
    const user = userEvent.setup();
    renderSidebar();

    await user.type(screen.getByLabelText("Filter sessions"), "npm");

    expect(screen.queryByText("claude code")).toBeNull();
    expect(screen.getByText("npm run build")).toBeTruthy();
  });

  it("matches on project name too, keeping every one of that project's sessions visible", async () => {
    store.sessions = [
      makeSession({ id: 1, command: "claude code" }),
      makeSession({ id: 2, command: "npm run build" }),
    ];
    const user = userEvent.setup();
    renderSidebar();

    await user.type(screen.getByLabelText("Filter sessions"), "demo");

    expect(screen.getByText("claude code")).toBeTruthy();
    expect(screen.getByText("npm run build")).toBeTruthy();
  });

  it("hides a project entirely once none of its sessions match", async () => {
    store.sessions = [makeSession({ id: 1, command: "claude code" })];
    const user = userEvent.setup();
    const { container } = renderSidebar();

    await user.type(screen.getByLabelText("Filter sessions"), "nothing-matches-this");

    expect(container.querySelector(".project-row-header")).toBeNull();
    expect(screen.getByText("No sessions match")).toBeTruthy();
  });
});

describe("Sidebar status filter chips (U3)", () => {
  it("filters to only Attention-column sessions when the Attention chip is active", async () => {
    store.sessions = [
      makeSession({
        id: 1,
        command: "working session",
        sessionStatus: "working",
        sessionStatusSeverity: "busy",
      }),
      makeSession({
        id: 2,
        command: "blocked session",
        sessionStatus: "awaiting_permission",
        sessionStatusSeverity: "blocked",
      }),
    ];
    const user = userEvent.setup();
    renderSidebar();

    await user.click(screen.getByRole("button", { name: "Attention" }));

    expect(screen.queryByText("working session")).toBeNull();
    expect(screen.getByText("blocked session")).toBeTruthy();
  });

  it("clearing the chip restores every session", async () => {
    store.sessions = [
      makeSession({
        id: 1,
        command: "working session",
        sessionStatus: "working",
        sessionStatusSeverity: "busy",
      }),
      makeSession({
        id: 2,
        command: "blocked session",
        sessionStatus: "awaiting_permission",
        sessionStatusSeverity: "blocked",
      }),
    ];
    const user = userEvent.setup();
    renderSidebar();

    const chip = screen.getByRole("button", { name: "Attention" });
    await user.click(chip);
    await user.click(chip);

    expect(screen.getByText("working session")).toBeTruthy();
    expect(screen.getByText("blocked session")).toBeTruthy();
  });

  it("composes the Exited chip with hideEndedSessions rather than conflicting with it", async () => {
    // hideEndedSessions=on would normally strip this session out of the
    // base list before the chip filter ever runs — the explicit Exited
    // chip click must bypass that for its own selection (see
    // baseSessionsByProject's own comment in Sidebar.tsx), not report zero
    // results, which is the "conflict" this PR's own constraint rules out.
    store.hideEndedSessions = true;
    store.sessions = [
      makeSession({
        id: 1,
        command: "exited session",
        status: "exited",
        sessionStatus: "exited",
        sessionStatusSeverity: "gone",
      }),
    ];
    const user = userEvent.setup();
    renderSidebar();

    // Confirms the premise: with the chip OFF, hideEndedSessions alone hides it.
    expect(screen.queryByText("exited session")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Exited" }));

    expect(screen.getByText("exited session")).toBeTruthy();
  });
});

describe("Sidebar task session visibility (#9)", () => {
  it("hides a currently task-linked session when showTaskSessions is off", () => {
    store.sessions = [makeSession({ id: 1, command: "task worker session" })];
    store.tasks = [makeTask({ id: 7, sessionId: 1 })];
    store.showTaskSessions = false;
    renderSidebar();

    expect(screen.queryByText("task worker session")).toBeNull();
  });

  it("shows a currently task-linked session when showTaskSessions is on", () => {
    store.sessions = [makeSession({ id: 1, command: "task worker session" })];
    store.tasks = [makeTask({ id: 7, sessionId: 1, title: "Fix the login form" })];
    store.showTaskSessions = true;
    renderSidebar();

    // A Task Master worker's row is titled by its task (#3285).
    expect(screen.getByText("Fix the login form")).toBeTruthy();
  });

  it("a session not linked to any task is unaffected by the toggle either way", () => {
    store.sessions = [makeSession({ id: 1, command: "ordinary session" })];
    store.tasks = [makeTask({ id: 7, sessionId: 2 })];
    store.showTaskSessions = false;
    renderSidebar();

    expect(screen.getByText("ordinary session")).toBeTruthy();
  });

  it("keeps a killed task-linked session hidden regardless of the toggle — the pre-existing status filter runs first", () => {
    store.sessions = [makeSession({ id: 1, command: "killed task session", status: "killed" })];
    store.tasks = [makeTask({ id: 7, sessionId: 1 })];
    store.showTaskSessions = true;
    renderSidebar();

    expect(screen.queryByText("killed task session")).toBeNull();
  });

  it("a task's reviewSessionId is linked too, not just sessionId", () => {
    store.sessions = [makeSession({ id: 2, command: "task review session" })];
    store.tasks = [makeTask({ id: 7, reviewSessionId: 2 })];
    store.showTaskSessions = false;
    renderSidebar();

    expect(screen.queryByText("task review session")).toBeNull();
  });
});

describe("Sidebar replaced task sessions (#4402)", () => {
  const replaced = () => [
    makeSession({ id: 1, command: "replaced worker", status: "exited", taskId: 7 }),
    makeSession({ id: 3, command: "started by hand", status: "exited" }),
  ];

  it.each([false, true])("with showTaskSessions %s", (show) => {
    store.sessions = replaced();
    store.tasks = [makeTask({ id: 7, sessionId: 2 })];
    store.showTaskSessions = show;
    store.hideEndedSessions = false;
    renderSidebar();

    expect(screen.queryByText("replaced worker") !== null).toBe(show);
    expect(screen.getByText("started by hand")).toBeTruthy();
  });
});

describe("Sidebar project collapse persistence (U3)", () => {
  it("persists collapse state across a remount, and writes it to localStorage", async () => {
    // A project id unique to this test — projectCollapsedState is a
    // module-level object hydrated once at import time (mirrors
    // expandedSessionRows's own module-scope precedent), so it isn't reset
    // between tests; a fresh id per test sidesteps cross-test collisions the
    // same way SessionRow.test.tsx's makeRow3Session does for session ids.
    const project: Project = { ...PROJECT, id: 77_001, name: "collapse-test" };
    store.projects = [project];
    store.sessions = [makeSession({ id: 77_002, projectId: project.id, command: "claude code" })];
    const user = userEvent.setup();
    const first = renderSidebar();

    expect(first.queryByText("claude code")).toBeTruthy();
    await user.click(screen.getByText("collapse-test"));
    expect(first.queryByText("claude code")).toBeNull();

    // Assert the write actually happened (not just that the in-memory
    // module object was mutated, which would make this test pass even if
    // the localStorage.setItem call were broken).
    const raw = localStorage.getItem("crs.projectCollapsed");
    expect(raw).not.toBeNull();
    expect(JSON.parse(raw!)).toMatchObject({ [project.id]: true });

    first.unmount();
    const second = renderSidebar();
    expect(second.queryByText("claude code")).toBeNull();
  });

  // Hermes review, PR #583 — an earlier version cached collapse state in a
  // Sidebar-owned Map snapshotted once at mount, which a below-threshold
  // `ProjectSection` toggle never wrote to; crossing VIRTUALIZE_SESSION_
  // THRESHOLD then silently re-expanded the project. This exercises the
  // exact repro: collapse while below threshold (the plain ProjectSection
  // path), grow the session count past the threshold via a rerender (the
  // same live `sessions` update a real poll tick would cause), and confirm
  // the collapsed project's sessions stay hidden once VirtualizedProjectTree
  // takes over — i.e. both rendering paths agree on the SAME live
  // (persisted) collapse state rather than each holding its own snapshot.
  it("keeps a project collapsed across the render path switching from ProjectSection to VirtualizedProjectTree", async () => {
    stubVirtualizerLayout();
    const collapseTarget: Project = { ...PROJECT, id: 77_201, name: "collapse-across-threshold" };
    const filler: Project = { ...PROJECT, id: 77_202, name: "filler-project" };
    store.projects = [collapseTarget, filler];
    store.sessions = [
      makeSession({ id: 77_211, projectId: collapseTarget.id, command: "a0" }),
      makeSession({ id: 77_212, projectId: collapseTarget.id, command: "a1" }),
      makeSession({ id: 77_213, projectId: collapseTarget.id, command: "a2" }),
    ];
    const user = userEvent.setup();
    const { rerender, queryByText } = renderSidebar();

    // Still below VIRTUALIZE_SESSION_THRESHOLD (3 sessions total) — this is
    // the plain ProjectSection path.
    expect(queryByText("a0")).toBeTruthy();
    await user.click(screen.getByText("collapse-across-threshold"));
    expect(queryByText("a0")).toBeNull();

    // Grow an UNRELATED project's session count past the threshold — same
    // "sessions changed under the same Sidebar instance" shape a live 4s
    // poll tick produces, not a fresh mount.
    store.sessions = [
      ...store.sessions,
      ...Array.from({ length: 25 }, (_, i) =>
        makeSession({ id: 77_300 + i, projectId: filler.id, command: `b${i}` }),
      ),
    ];
    rerender(
      <div className="sidebar-wrapper">
        <Sidebar {...NOOP_PROPS} />
      </div>,
    );

    // Now above the threshold — VirtualizedProjectTree is the active path.
    // The filler project's sessions (never manually touched, non-empty)
    // render normally, proving the virtualized list is genuinely active...
    expect(queryByText("b0")).toBeTruthy();
    // ...while the explicitly-collapsed project's sessions stay hidden,
    // proving the collapse survived the path switch rather than reverting.
    expect(queryByText("a0")).toBeNull();
    expect(queryByText("a1")).toBeNull();
    expect(queryByText("a2")).toBeNull();
  });
});

describe("Sidebar virtualization (U3, above VIRTUALIZE_SESSION_THRESHOLD)", () => {
  beforeEach(() => {
    stubVirtualizerLayout();
  });

  it("renders at least one row through the virtualizer, and preserves click/drag on it", async () => {
    store.sessions = Array.from({ length: 25 }, (_, i) =>
      makeSession({ id: 1000 + i, command: `session-${i}` }),
    );
    const onOpenSession = vi.fn();
    const user = userEvent.setup();
    const { container } = renderSidebar({ onOpenSession });

    // Sanity-check the stub itself (NotificationBell.test.tsx's own
    // precedent) — if this ever renders zero session rows, the assertions
    // below would pass for the wrong reason.
    const rows = container.querySelectorAll(".session-item");
    expect(rows.length).toBeGreaterThan(0);

    const firstRow = screen.getByText("session-0").closest(".session-item")!;
    await user.click(firstRow);
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession.mock.calls[0][0].id).toBe(1000);

    const dataTransfer = createDataTransfer();
    const dragStart = new Event("dragstart", { bubbles: true, cancelable: true });
    Object.defineProperty(dragStart, "dataTransfer", { value: dataTransfer });
    firstRow.dispatchEvent(dragStart);
    expect(dataTransfer.getData("application/x-mullion-session")).toBe("1000");
  });

  it("puts the Other projects header and rows in the virtualized row model", async () => {
    store.projects = [
      makeProject({ id: 901, name: "alpha" }),
      makeProject({ id: 902, name: "beta" }),
    ];
    store.sessions = Array.from({ length: 25 }, (_, i) =>
      makeSession({ id: 1000 + i, projectId: 901, command: `session-${i}` }),
    );
    const onOpenProjectLauncher = vi.fn();
    const user = userEvent.setup();
    renderSidebar({ workspaceProjectIds: [901], onOpenProjectLauncher });

    // Collapse alpha (own ids: the collapse state is module-level) so the section header falls inside the stubbed viewport.
    await user.click(screen.getByText("alpha"));
    const toggle = screen.getByRole("button", { name: /Other projects/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    await user.click(toggle);
    const betaRow = screen.getByText("beta").closest(".project-row") as HTMLElement;
    await user.click(within(betaRow).getByTitle("New session in project"));
    expect(onOpenProjectLauncher).toHaveBeenCalledWith(902);
  });

  it("still threads the remote-host badge through the virtualized project header", () => {
    const remoteProject: Project = { ...PROJECT, hostId: "remote-1" };
    store.projects = [remoteProject];
    store.hosts = [
      makeHost({
        id: "remote-1",
        name: "build-box",
        isLocal: false,
        health: "online",
      }),
    ];
    store.sessions = Array.from({ length: 25 }, (_, i) =>
      makeSession({ id: 2000 + i, projectId: remoteProject.id, command: `session-${i}` }),
    );
    const { container } = renderSidebar();

    expect(container.querySelector(".project-host-badge")?.textContent).toBe("build-box");
  });

  describe("project host status (issue #1892)", () => {
    it("says the heartbeat's words next to the host name", () => {
      store.projects = [makeProject({ id: PROJECT.id, name: "remote", hostId: "box" })];
      store.hosts = [makeHost({ id: "box", name: "build-box", health: "degraded" })];
      renderSidebar();
      expect(screen.getByText("build-box")).toBeInTheDocument();
      expect(screen.getByText("missed a ping")).toBeInTheDocument();
      expect(screen.queryByText("unreachable")).toBeNull();
    });

    it("says parked as well as unreachable — they are not the same state", () => {
      store.projects = [makeProject({ id: PROJECT.id, name: "remote", hostId: "box" })];
      store.hosts = [makeHost({ id: "box", name: "build-box", health: "offline", drained: true })];
      renderSidebar();
      expect(screen.getByText("unreachable")).toBeInTheDocument();
      expect(screen.getByText("parked")).toBeInTheDocument();
    });

    it("follows a later heartbeat — the header is subscribed to that host", () => {
      store.projects = [makeProject({ id: PROJECT.id, name: "remote", hostId: "box" })];
      store.hosts = [makeHost({ id: "box", name: "build-box", health: "degraded" })];
      renderSidebar();
      expect(screen.getByText("missed a ping")).toBeInTheDocument();

      act(() => {
        useDashboardStore.setState({
          hosts: [makeHost({ id: "box", name: "build-box", health: "offline" })],
        });
      });

      expect(screen.getByText("unreachable")).toBeInTheDocument();
      expect(screen.queryByText("missed a ping")).toBeNull();
    });

    it("adds nothing for a local project, which does not name a host", () => {
      store.projects = [makeProject({ id: PROJECT.id, hostId: "local" })];
      store.hosts = [
        makeHost({ id: "local", name: "This machine", health: "offline", drained: true }),
      ];
      renderSidebar();
      expect(screen.queryByText("unreachable")).toBeNull();
      expect(screen.queryByText("parked")).toBeNull();
    });
  });

  // Sidebar declutter (issue #1465) — a project the user has manually
  // EXPANDED (independent of its session count; ProjectHeader's collapse
  // toggle has no session-count gate) and which currently has zero sessions
  // used to permanently show a "No sessions yet" note here — exactly the
  // stuck-empty-but-expanded state the linked issue's screenshot showed.
  // That note (and the "empty" flat-row type carrying it) is now gone: an
  // explicitly-expanded, zero-session project renders an empty body instead.
  it("renders an empty body, with no placeholder text, for a zero-session project that's explicitly expanded", async () => {
    stubVirtualizerLayout();
    const emptyProject: Project = { ...PROJECT, id: 77_401, name: "empty-but-expanded" };
    const filler: Project = { ...PROJECT, id: 77_402, name: "filler" };
    store.projects = [emptyProject, filler];
    // filler alone pushes the total past VIRTUALIZE_SESSION_THRESHOLD so
    // this exercises VirtualizedProjectTree, not ProjectSection.
    store.sessions = Array.from({ length: 25 }, (_, i) =>
      makeSession({ id: 77_500 + i, projectId: filler.id, command: `f${i}` }),
    );
    const user = userEvent.setup();
    renderSidebar();

    // emptyProject has 0 sessions -> auto-collapsed by default; its header
    // still renders (a project is only ever hidden entirely by an active
    // filter, not by being empty).
    await user.click(screen.getByText("empty-but-expanded"));

    expect(screen.queryByText("No sessions yet")).toBeNull();
    expect(document.querySelector(".project-empty-note")).toBeNull();
  });
});

// P9 — Sidebar.tsx's "Delete project" (ProjectHeader) and "End this
// session" (SessionRow) handlers used to be `void deleteX(...).then(...)`
// with no `.catch` at all: a failure left the row sitting there with no
// explanation, indistinguishable from the click never registering, plus an
// unhandled rejection in the console. `deleteProject`/`deleteSession` are
// the module-level stable mocks this whole file's `storeState()` serves
// (defaulted to `mockResolvedValue(undefined)` at the top) —
// `mockRejectedValueOnce` here only affects this one call, so it doesn't
// leak into any other test's default resolved behavior.
describe("Sidebar P9 — inline error on a failed delete", () => {
  it("a failed 'Delete project' surfaces an inline error instead of doing nothing", async () => {
    deleteProject.mockRejectedValueOnce(new Error("Host is unreachable"));
    const user = userEvent.setup();
    renderSidebar();

    await user.click(screen.getByTitle("More…"));
    await user.click(await screen.findByText("Delete project"));
    // KebabMenu's own arm-then-confirm: first click arms (swaps the label
    // to armLabel), second click actually fires item.onClick().
    await user.click(await screen.findByText("Click again to delete"));

    expect(await screen.findByText(/unreachable/i)).toBeInTheDocument();
  });

  it("a failed 'End this session' surfaces an inline error instead of doing nothing", async () => {
    store.sessions = [makeSession({ id: 501, projectId: PROJECT.id, name: "doomed" })];
    deleteSession.mockRejectedValueOnce(new Error("Host is unreachable"));
    const user = userEvent.setup();
    renderSidebar();

    // confirmBeforeKill is false in this file's storeState() (see the top
    // of the file), so ConfirmButton fires onConfirm on the first click.
    await user.click(screen.getByTitle("End this session (the program will be terminated)"));

    expect(await screen.findByText(/unreachable/i)).toBeInTheDocument();
  });
});

// Issue #431-adjacent — sidebar shortcut for `git pull` from the project's
// kebab menu. Disabled-gating mirrors SourceControlSection's Pull button
// (only enabled when behind > 0), and a refused pull surfaces an inline
// error rather than failing silently — same P9 posture deleteProject uses.
describe("Sidebar git pull kebab entry", () => {
  afterEach(resetProjectPulls);

  const checkouts = () => {
    store.projects = [makeProject({ id: PROJECT.id, hostCwds: { box: "/checkout", mac: "/mac" } })];
    store.hosts = [
      makeHost({ id: "box", name: "Build box", health: "online" }),
      makeHost({ id: "mac", name: "macbook", health: "offline" }),
    ];
    store.gitStatuses = { [PROJECT.id]: null };
  };
  const clickPull = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(screen.getByTitle("More…"));
    await user.click(await screen.findByRole("menuitem", { name: "Git pull" }));
  };
  const lines = () =>
    [...document.querySelectorAll(".project-pull-text")].map((el) => el.textContent);

  it("pulls every reachable checkout with one entry and shows a line per host", async () => {
    checkouts();
    pullProjectGit.mockResolvedValueOnce({ pulled: true, branch: "main" }).mockResolvedValueOnce({
      pulled: false,
      reason: "dirty-tree",
      branch: "feat/x",
      detail: "Uncommitted changes: a.ts, b.ts and 4 more",
    });
    renderSidebar();
    const user = userEvent.setup();
    await user.click(screen.getByTitle("More…"));
    expect(screen.queryByText(/Git pull on/)).toBeNull();
    await user.click(await screen.findByRole("menuitem", { name: "Git pull" }));

    expect(pullProjectGit.mock.calls).toEqual([
      [PROJECT.id, undefined, undefined, true],
      [PROJECT.id, undefined, "box", true],
    ]);
    await waitFor(() =>
      expect(lines()).toEqual([
        "This machine: Pulled successfully.",
        "Build box (feat/x): Uncommitted changes: a.ts, b.ts and 4 more",
        "macbook: Host is offline",
      ]),
    );
    expect(refreshGitStatuses).toHaveBeenCalledTimes(1);
    expect(refreshGitRefs).toHaveBeenCalledTimes(1);
    expect(bumpGitRefreshTrigger).toHaveBeenCalledTimes(1);
  });

  it("shows other hosts' results while one never answers, and pulls no host twice", async () => {
    checkouts();
    pullProjectGit.mockImplementation((_id: number, _s?: number, hostId?: string) =>
      hostId ? new Promise(() => {}) : Promise.reject(new Error("Host is unreachable")),
    );
    renderSidebar();
    const user = userEvent.setup();
    await clickPull(user);

    await waitFor(() => expect(lines()[0]).toMatch(/unreachable/));
    expect(lines()[1]).toBe("Build box: Pulling…");
    await user.click(screen.getByTitle("More…"));
    const item = await screen.findByRole("menuitem", { name: "Pulling…" });
    expect(item).toHaveAttribute("aria-disabled", "true");
    await user.click(item);
    expect(pullProjectGit).toHaveBeenCalledTimes(2);
  });

  it("retries only the host of its line, and dismisses a line", async () => {
    checkouts();
    pullProjectGit
      .mockResolvedValueOnce({ pulled: true, reason: "already-up-to-date" })
      .mockResolvedValueOnce({ pulled: false, reason: "dirty-tree" });
    renderSidebar();
    const user = userEvent.setup();
    await clickPull(user);
    await user.click(await screen.findByRole("button", { name: "Retry pull on Build box" }));

    expect(pullProjectGit).toHaveBeenCalledTimes(3);
    expect(pullProjectGit).toHaveBeenLastCalledWith(PROJECT.id, undefined, "box", true);
    await waitFor(() => expect(lines()[1]).toBe("Build box: Pulled successfully."));
    expect(lines()[0]).toBe("This machine: Already up to date.");

    await user.click(screen.getByRole("button", { name: "Retry pull on macbook" }));
    expect(pullProjectGit).toHaveBeenCalledTimes(3);
    await user.click(screen.getByRole("button", { name: "Dismiss macbook" }));
    expect(lines()).toHaveLength(2);
  });

  it("offers Finish pull for a cut-off pull, on a single checkout and on a host's line", async () => {
    store.gitStatuses = { [PROJECT.id]: makeGitStatus({ behind: 1 }) };
    const finish = vi
      .spyOn(api, "postProjectGitPull")
      .mockResolvedValue({ pulled: false, reason: "busy" });
    pullProjectGit.mockResolvedValueOnce({ pulled: false, reason: "interrupted" });
    const single = renderSidebar();
    const user = userEvent.setup();
    await clickPull(user);
    await user.click(await screen.findByRole("button", { name: "Finish pull" }));
    expect(await screen.findByText(/already running/)).toBeInTheDocument();
    expect(screen.queryByText(/uncommitted changes/i)).toBeNull();
    expect(finish).toHaveBeenCalledWith(PROJECT.id, undefined, { confirm: undefined });
    single.unmount();

    resetProjectPulls();
    checkouts();
    pullProjectGit
      .mockResolvedValueOnce({ pulled: true })
      .mockResolvedValueOnce({ pulled: false, reason: "interrupted" });
    renderSidebar();
    await clickPull(user);
    await user.click(await screen.findByRole("button", { name: "Finish pull on Build box" }));
    await waitFor(() => expect(lines()[1]).toMatch(/already running/));
    expect(finish).toHaveBeenLastCalledWith(PROJECT.id, { hostId: "box" }, { confirm: undefined });
    finish.mockRestore();
  });

  it("removes the lines by themselves once every host succeeded", async () => {
    store.projects = [makeProject({ id: PROJECT.id, hostCwds: { box: "/checkout" } })];
    store.hosts = [makeHost({ id: "box", name: "Build box", health: "online" })];
    store.gitStatuses = { [PROJECT.id]: null };
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderSidebar();
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      await clickPull(user);
      await waitFor(() => expect(lines()).toHaveLength(2));
      await act(() => vi.advanceTimersByTimeAsync(PULL_LINES_LINGER_MS));
      expect(lines()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is disabled with the reasons when no checkout can be reached", async () => {
    store.projects = [
      makeProject({ id: PROJECT.id, hostId: "gone", hostCwds: { box: "/checkout" } }),
    ];
    store.hosts = [makeHost({ id: "box", name: "Build box", health: "online", drained: true })];
    renderSidebar();
    const user = userEvent.setup();
    await user.click(screen.getByTitle("More…"));
    const item = await screen.findByRole("menuitem", { name: "Git pull" });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveAttribute(
      "title",
      "gone: Host information unavailable, Build box: Host is drained",
    );
    await user.click(item);
    expect(pullProjectGit).not.toHaveBeenCalled();
  });

  function makeGitStatus(overrides: Partial<GitStatus> = {}): GitStatus {
    return {
      branch: "main",
      hash: "abc1234",
      ahead: 0,
      behind: 0,
      files: [],
      isClean: true,
      hasConflicts: false,
      ...overrides,
    };
  }

  it("renders the Git pull item in the project kebab menu", async () => {
    renderSidebar();
    const user = userEvent.setup();
    await user.click(screen.getByTitle("More…"));

    expect(await screen.findByText("Git pull")).toBeInTheDocument();
  });

  it("disables Git pull when the project has no git status (not a repo / not yet polled)", async () => {
    store.gitStatuses = { [PROJECT.id]: null };
    renderSidebar();
    const user = userEvent.setup();
    await user.click(screen.getByTitle("More…"));

    const item = await screen.findByText("Git pull");
    expect(item.closest("button")).toHaveAttribute("aria-disabled", "true");
    // ProjectHeader's PROJECT fixture has hostId: "local" (default), so
    // `host === null` here — the honest read is "not a git repository".
    // The remote-project case is tested separately below.
    expect(item.closest("button")).toHaveAttribute("title", "Not a git repository");

    // Clicking an inert item must NOT fire pullProjectGit — KebabMenu's
    // handleItemClick guards on `item.disabled` (see ui/KebabMenu.tsx),
    // and this consumer-level assertion keeps that contract pinned.
    await user.click(item);
    expect(pullProjectGit).not.toHaveBeenCalled();
  });

  it("disables Git pull on a remote-hosted project with no git status, hedging between not-a-repo and host-unreachable", async () => {
    // gitStatuses[id] === null collapses three distinct states for a
    // remote-hosted project (SourceControlSection.tsx:188-194): durably
    // not a repo, never fetched yet, and the agent host being unreachable.
    // Hermes review, PR #1366 — the kebab item's title must NOT assert
    // "Not a git repository" alone there; match SourceControlSection's own
    // ambiguous copy. Branches on `project.hostId !== LOCAL_HOST_ID`
    // (direct property check), NOT on the `host` variable (which is
    // `hosts.find(...)` and is `undefined` when the hosts list hasn't
    // loaded yet — the original implementation's bug). No need to seed
    // `hosts` here: the production condition reads `project.hostId` directly.
    store.projects = [makeProject({ id: PROJECT.id, hostId: "remote-host-id" })];
    store.gitStatuses = { [PROJECT.id]: null };
    renderSidebar();
    const user = userEvent.setup();
    await user.click(screen.getByTitle("More…"));

    const item = await screen.findByText("Git pull");
    expect(item.closest("button")).toHaveAttribute("aria-disabled", "true");
    expect(item.closest("button")).toHaveAttribute(
      "title",
      "Not a git repository, or the host is unreachable.",
    );
  });

  it("disables Git pull when the project is already up to date with origin", async () => {
    store.gitStatuses = { [PROJECT.id]: makeGitStatus({ behind: 0, ahead: 0 }) };
    renderSidebar();
    const user = userEvent.setup();
    await user.click(screen.getByTitle("More…"));

    const item = await screen.findByText("Git pull");
    expect(item.closest("button")).toHaveAttribute("aria-disabled", "true");
    expect(item.closest("button")).toHaveAttribute(
      "title",
      "Already up to date with tracking branch",
    );

    await user.click(item);
    expect(pullProjectGit).not.toHaveBeenCalled();
  });

  it("enables Git pull when the project is behind origin, with a count in the title", async () => {
    store.gitStatuses = { [PROJECT.id]: makeGitStatus({ behind: 3 }) };
    renderSidebar();
    const user = userEvent.setup();
    await user.click(screen.getByTitle("More…"));

    const item = await screen.findByText("Git pull");
    expect(item.closest("button")).not.toHaveAttribute("aria-disabled");
    expect(item.closest("button")).toHaveAttribute("title", "Pull 3 commits from tracking branch");
  });

  it("calls pullProjectGit, refreshGitStatuses, and refreshGitRefs when clicked", async () => {
    store.gitStatuses = { [PROJECT.id]: makeGitStatus({ behind: 1 }) };
    renderSidebar();
    const user = userEvent.setup();
    await user.click(screen.getByTitle("More…"));
    await user.click(await screen.findByText("Git pull"));

    await waitFor(() => {
      expect(pullProjectGit).toHaveBeenCalledWith(PROJECT.id);
    });
    // Hermes review, PR #1366 — other pull surfaces invalidate refs too
    // (SourceControlSection.tsx:254, the Source Control view), so without this
    // call branch labels and diff stats stay stale until their own poll.
    expect(refreshGitStatuses).toHaveBeenCalled();
    expect(refreshGitRefs).toHaveBeenCalledWith([PROJECT.id]);
  });

  it("surfaces a refused pull as an inline error (dirty tree / not-fast-forward / etc.)", async () => {
    store.gitStatuses = { [PROJECT.id]: makeGitStatus({ behind: 5 }) };
    pullProjectGit.mockResolvedValueOnce({
      pulled: false,
      reason: "dirty-tree",
    });
    renderSidebar();
    const user = userEvent.setup();
    await user.click(screen.getByTitle("More…"));
    await user.click(await screen.findByText("Git pull"));

    expect(await screen.findByText(/Working tree has uncommitted changes/i)).toBeInTheDocument();
  });

  it("surfaces a thrown pull as an inline error", async () => {
    store.gitStatuses = { [PROJECT.id]: makeGitStatus({ behind: 1 }) };
    pullProjectGit.mockRejectedValueOnce(new Error("connection refused"));
    renderSidebar();
    const user = userEvent.setup();
    await user.click(screen.getByTitle("More…"));
    await user.click(await screen.findByText("Git pull"));

    expect(await screen.findByText(/connection refused/i)).toBeInTheDocument();
  });

  // Critical-fix coverage — Sidebar.tsx dropped the `&& result.reason` guard
  // so `{pulled: false}` without a reason still produces a default-branch
  // message rather than falling through silently. This test pins that
  // contract: the backend's `pull-failed` reason with detail also routes
  // through the helper's `pull-failed` branch, which is what the no-reason
  // path defaults to.
  it("surfaces an empty `{pulled: false}` (no reason) via the helper's default branch", async () => {
    store.gitStatuses = { [PROJECT.id]: makeGitStatus({ behind: 1 }) };
    pullProjectGit.mockResolvedValueOnce({ pulled: false });
    renderSidebar();
    const user = userEvent.setup();
    await user.click(screen.getByTitle("More…"));
    await user.click(await screen.findByText("Git pull"));

    expect(await screen.findByText(/Pull failed/i)).toBeInTheDocument();
  });
});

describe("Sidebar declutter — project header trim", () => {
  it("hides the session-count badge for a project with no sessions", () => {
    store.projects = [PROJECT];
    store.sessions = [];
    renderSidebar();

    expect(document.querySelector(".project-row-header .project-session-count")).toBeNull();
  });

  it("shows the session-count badge once the project has at least one session", () => {
    store.projects = [PROJECT];
    store.sessions = [makeSession({ projectId: PROJECT.id })];
    renderSidebar();

    expect(document.querySelector(".project-row-header .project-session-count")?.textContent).toBe(
      "1",
    );
  });

  it("carries agent-rules info in the project name's own tooltip, not a separate icon", () => {
    store.projects = [makeProject({ id: PROJECT.id, ruleFiles: ["AGENTS.md", "CLAUDE.md"] })];
    renderSidebar();

    expect(document.querySelector(".project-rules-indicator")).toBeNull();
    const name = screen.getByText(PROJECT.name);
    expect(name.getAttribute("title")).toBe(`${PROJECT.cwd}\nAgent rules: AGENTS.md, CLAUDE.md`);
  });

  it("falls back to just the cwd in the tooltip when the project has no rule files", () => {
    store.projects = [makeProject({ id: PROJECT.id, ruleFiles: [] })];
    renderSidebar();

    const name = screen.getByText(PROJECT.name);
    expect(name.getAttribute("title")).toBe(PROJECT.cwd);
  });
});

describe("Sidebar section header count (issue #1889)", () => {
  // The Projects header's caption used to be the bare word "sessions" — a
  // label with no number. It is the count now, with its unit.
  it("states the session count, with its unit", () => {
    store.projects = [PROJECT];
    store.sessions = [makeSession({ id: 1 }), makeSession({ id: 2 })];
    renderSidebar();

    expect(document.querySelector(".sidebar-section-count")?.textContent).toBe("2 sessions");
  });

  it("shows no caption at all when the section holds no sessions", () => {
    // The same declutter rule the per-project badge follows: a zero does not
    // earn its place in a header.
    store.projects = [PROJECT];
    store.sessions = [];
    renderSidebar();

    expect(document.querySelector(".sidebar-section-count")).toBeNull();
    // And the stray word goes with it — no bare "sessions" label is left in
    // the header.
    expect(document.querySelector(".sidebar-section-header")?.textContent).not.toContain(
      "sessions",
    );
  });

  it("is the sum of the per-project numbers beneath it", () => {
    store.projects = [PROJECT, makeProject({ id: 2, name: "other", cwd: "/home/x/other" })];
    store.sessions = [
      makeSession({ id: 1, projectId: 1 }),
      makeSession({ id: 2, projectId: 1 }),
      makeSession({ id: 3, projectId: 2 }),
    ];
    renderSidebar();

    const perProject = Array.from(
      document.querySelectorAll(".project-row-header .project-session-count"),
    ).map((el) => el.textContent);
    expect(perProject).toEqual(["2", "1"]);
    expect(document.querySelector(".sidebar-section-count")?.textContent).toBe("3 sessions");
  });

  it("counts the projects the section is actually listing", async () => {
    // With a filter active, a project the filter matched nothing in is not
    // listed at all — so its sessions are not counted either, and the header
    // still equals the sum of the per-project numbers on screen.
    store.projects = [PROJECT, makeProject({ id: 2, name: "other", cwd: "/home/x/other" })];
    store.sessions = [
      makeSession({ id: 1, projectId: 1, command: "npm run build" }),
      makeSession({ id: 2, projectId: 1, command: "npm run test" }),
      makeSession({ id: 3, projectId: 2, command: "claude code" }),
    ];
    const user = userEvent.setup();
    const { container } = renderSidebar();

    await user.type(screen.getByLabelText("Filter sessions"), "npm");

    expect(container.querySelectorAll(".project-row-header")).toHaveLength(1);
    expect(document.querySelector(".sidebar-section-count")?.textContent).toBe("2 sessions");
  });

  it("counts a partly-matched project's WHOLE count, not just its matches", async () => {
    // The deliberate choice, pinned: the per-project number is the project's
    // own session count — its "base" list, ignoring the search box — so the
    // header does too. A project of three sessions, one of which matches,
    // contributes three to the caption while one row shows.
    //
    // (The alternative — counting only the rows on screen — would make the
    // caption a different quantity from the numbers beneath it, and would
    // change every time the search box changed.)
    store.projects = [PROJECT];
    store.sessions = [
      makeSession({ id: 1, command: "npm run build" }),
      makeSession({ id: 2, command: "npm run test" }),
      makeSession({ id: 3, command: "claude code" }),
    ];
    const user = userEvent.setup();
    const { container } = renderSidebar();

    await user.type(screen.getByLabelText("Filter sessions"), "npm");

    expect(container.querySelectorAll(".session-item")).toHaveLength(2);
    expect(document.querySelector(".sidebar-section-count")?.textContent).toBe("3 sessions");
  });

  it("counts a single session in the singular", () => {
    store.projects = [PROJECT];
    store.sessions = [makeSession({ id: 1 })];
    renderSidebar();

    expect(document.querySelector(".sidebar-section-count")?.textContent).toBe("1 session");
  });
});

describe("project-row New-session button (issue #730 — no launch from Task view)", () => {
  it("is enabled in the workspace view and opens the project launcher", async () => {
    store.viewMode = "list";
    const onOpenProjectLauncher = vi.fn();
    const user = userEvent.setup();
    renderSidebar({ onOpenProjectLauncher });

    const btn = screen.getByTitle("New session in project");
    expect(btn).not.toBeDisabled();
    await user.click(btn);
    expect(onOpenProjectLauncher).toHaveBeenCalledWith(PROJECT.id);
  });

  it("is disabled in the Task (Kanban) view and opens nothing", async () => {
    store.viewMode = "kanban";
    const onOpenProjectLauncher = vi.fn();
    const user = userEvent.setup();
    renderSidebar({ onOpenProjectLauncher });

    const btn = screen.getByTitle("New session (unavailable in Task view)");
    expect(btn).toBeDisabled();
    await user.click(btn);
    expect(onOpenProjectLauncher).not.toHaveBeenCalled();
  });
});

describe("Sidebar sections", () => {
  const renderSection = () => {
    // SidebarDevices renders nothing without at least one device.
    store.devices = [
      {
        id: 1,
        hostId: "local",
        projectId: null,
        name: "My Pixel",
        kind: "emulator",
        avdName: "pixel_7",
        serial: null,
        status: "active",
        createdAt: "2026-01-01T00:00:00Z",
        live: null,
      },
    ] as unknown as typeof store.devices;
    return render(
      <div className="sidebar-wrapper">
        <Sidebar {...NOOP_PROPS} />
      </div>,
    );
  };

  it("renders Source Control only when showSourceControl is set (phone has no right sidebar)", () => {
    const { unmount } = render(
      <div className="sidebar-wrapper">
        <Sidebar {...NOOP_PROPS} showSourceControl={false} />
      </div>,
    );
    expect(screen.queryByTestId("source-control")).toBeNull();
    unmount();

    render(
      <div className="sidebar-wrapper">
        <Sidebar {...NOOP_PROPS} showSourceControl />
      </div>,
    );
    expect(screen.getByTestId("source-control")).toBeInTheDocument();
  });

  it("renders the project tree, with no Tasks entry and no Devices section", () => {
    renderSection();
    expect(screen.queryByRole("button", { name: /^Tasks/ })).toBeNull();
    expect(screen.getByText("Projects")).toBeInTheDocument();
    // Devices moved to the right sidebar (#3012): its one home.
    expect(document.querySelector(".sidebar-devices")).toBeNull();
    expect(screen.queryByTestId("device-row-1")).toBeNull();
  });

  // Issue #1877 — the phone tier has no workspaces. App passes null for the
  // scope props there; the tree must stay the full project list, not the
  // desktop's "only what's tiled" filter.
  it("keeps every project when no workspace scope is passed (phone)", () => {
    store.projects = [makeProject({ id: 1, name: "alpha" }), makeProject({ id: 2, name: "beta" })];
    render(
      <div className="sidebar-wrapper">
        <Sidebar {...NOOP_PROPS} />
      </div>,
    );
    expect(screen.getByText("alpha")).toBeInTheDocument();
    expect(screen.getByText("beta")).toBeInTheDocument();
    expect(screen.queryByText("Nothing tiled in this workspace")).toBeNull();
    expect(screen.queryByRole("button", { name: /Other projects/ })).toBeNull();
  });
});

// Audit finding 9 — the rename was optimistic with no rollback, and this
// call site dropped the rejection, so a failed rename left the row
// showing a name the server never accepted and told the user nothing.
describe("failed rename (audit finding 9)", () => {
  async function renameTo(newName: string) {
    const user = userEvent.setup();
    const { container } = renderSidebar();
    const nameEl = container.querySelector(".session-name") as HTMLElement;
    await user.dblClick(nameEl);
    const input = container.querySelector(".session-rename-input") as HTMLInputElement;
    await user.clear(input);
    await user.type(input, newName);
    await user.keyboard("{Enter}");
  }

  it("reports the failure to the user", async () => {
    store.sessions = [makeSession({ id: 1, command: "claude code" })];
    renameSession.mockRejectedValueOnce(new Error("the server said no"));
    await renameTo("renamed");

    await waitFor(() => {
      expect(reportError).toHaveBeenCalledWith(
        "Could not rename the session.",
        expect.stringContaining("the server said no"),
      );
    });
  });

  it("reports nothing when the rename succeeds", async () => {
    store.sessions = [makeSession({ id: 1, command: "claude code" })];
    renameSession.mockResolvedValueOnce(undefined);
    await renameTo("renamed");

    await waitFor(() => {
      expect(renameSession).toHaveBeenCalledWith(1, "renamed");
    });
    expect(reportError).not.toHaveBeenCalled();
  });
});
