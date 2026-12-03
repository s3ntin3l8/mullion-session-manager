// @vitest-environment jsdom
import { useState } from "react";
import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RightSidebar } from "./RightSidebar.js";
import {
  COARSE_POINTER_QUERY,
  RAILS_HALVES_BAND_QUERY,
  RIGHT_SIDEBAR_FULL_WIDTH_QUERY,
  TABLET_BREAKPOINT_QUERY,
} from "../lib/layoutTier.js";
import { resetPhoneBackStackForTests } from "../hooks/usePhoneBackStack.js";
import { useDashboardStore } from "../store/index.js";
import type { LayoutTier } from "../lib/layoutTier.js";
import type { GitStatus, Project } from "../api/index.js";
import type { PrPhase } from "../api/types.js";
import { BottomSheet } from "../ui/BottomSheet.js";
import { makeTask, makePr } from "../test/fixtures.js";
import { EMPTY_FOLD_HALVES } from "../lib/foldHalves.js";
import type { FoldHalvesState } from "../lib/foldHalves.js";
import { pickDropdownOption } from "../test/dropdown.js";
import { FALLBACK_TASK_MASTER_ENV } from "../store/constants.js";

const PROJECT = { id: 1, name: "demo", cwd: "/x/demo", hostId: "local" } as Project;

function status(overrides: Partial<GitStatus> = {}): GitStatus {
  return {
    branch: "main",
    hash: "abc",
    ahead: 0,
    behind: 0,
    files: [],
    isClean: true,
    hasConflicts: false,
    ...overrides,
  };
}

const actions = {
  onOpenGit: vi.fn(),
  onOpenFileEditor: vi.fn(),
  onOpenFile: vi.fn(),
  onOpenAgentRules: vi.fn(),
  onOpenProjectBriefing: vi.fn(),
  onOpenProjectSetup: vi.fn(),
  onOpenDockConfig: vi.fn(),
  onOpenSkills: vi.fn(),
  onOpenTasks: vi.fn(),
  onOpenDevice: vi.fn(),
  onPopOutDevice: vi.fn(),
  onOpenRailBrowser: vi.fn(),
  onOpenSettings: vi.fn(),
};

function renderSidebar(tier: LayoutTier = "desktop") {
  return render(<RightSidebar tier={tier} actions={actions} />);
}

beforeEach(() => {
  localStorage.clear();
  useDashboardStore.setState({
    projects: [PROJECT],
    sessions: [],
    activePanelId: null,
    gitStatuses: { 1: status() },
    rightSidebarView: "git",
    // A request left by an earlier test would make a repeated nonce look already handled.
    rightSidebarProjectRequest: null,
    followedProjectId: null,
    rightSidebarOpen: false,
    rightSidebarWidth: 340,
    prsByProject: {},
    defaultBranchCiByProject: {},
  });
});

// Make exactly these media queries match. narrowWindow: a window too narrow
// to dock the panel.
function matchQueries(...queries: string[]) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: queries.includes(query),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}
const narrowWindow = () => matchQueries(RIGHT_SIDEBAR_FULL_WIDTH_QUERY);

afterEach(() => {
  vi.unstubAllGlobals();
  resetPhoneBackStackForTests();
  vi.clearAllMocks();
  useDashboardStore.setState({ projects: [], gitStatuses: {} });
});

describe("RightSidebar", () => {
  it("publishes the followed project for the Task Master board, and clears it on unmount (#2858)", () => {
    const view = renderSidebar();
    expect(useDashboardStore.getState().followedProjectId).toBe(1);
    view.unmount();
    expect(useDashboardStore.getState().followedProjectId).toBeNull();
  });

  it("publishes the focused panel's project on phone too, where the sidebar renders nothing, and clears it on unmount (#2864)", () => {
    // Two projects with the focus on the second, so the first-project fallback cannot pass.
    useDashboardStore.setState({
      projects: [PROJECT, { ...PROJECT, id: 2, name: "two" } as Project],
      activePanelId: "git-2",
    });
    const view = renderSidebar("phone");
    expect(view.container).toBeEmptyDOMElement();
    expect(useDashboardStore.getState().followedProjectId).toBe(2);
    view.unmount();
    expect(useDashboardStore.getState().followedProjectId).toBeNull();
  });

  it("publishes nothing on phone while no panel has focus, though a visible sidebar publishes its fallback project (#2864)", () => {
    const phone = renderSidebar("phone");
    expect(useDashboardStore.getState().followedProjectId).toBeNull();
    phone.unmount();
    renderSidebar("desktop");
    expect(useDashboardStore.getState().followedProjectId).toBe(1);
  });

  it("writes the store once per project switch, not null in between", () => {
    const writes: Array<number | null> = [];
    const unsub = useDashboardStore.subscribe((s, prev) => {
      if (s.followedProjectId !== prev.followedProjectId) writes.push(s.followedProjectId);
    });
    renderSidebar();
    useDashboardStore.setState({
      projects: [PROJECT, { ...PROJECT, id: 2, name: "two" } as Project],
    });
    act(() =>
      useDashboardStore.setState({ rightSidebarProjectRequest: { projectId: 2, nonce: 1 } }),
    );
    unsub();
    expect(writes).not.toContain(null);
  });

  it("renders nothing on phone while no view is open", () => {
    const { container } = renderSidebar("phone");
    expect(container.firstChild).toBeNull();
  });

  it("clears a selected task when the followed project changes while the drawer is collapsed", () => {
    const other = { id: 2, name: "other", cwd: "/x/other", hostId: "local" } as Project;
    useDashboardStore.setState({
      projects: [PROJECT, other],
      gitStatuses: { 1: status(), 2: status() },
    });
    renderSidebar();
    act(() => useDashboardStore.getState().selectTask(5));
    expect(useDashboardStore.getState().selectedTaskId).toBe(5);
    // Another project is requested (and so pinned) with the drawer still closed.
    act(() =>
      useDashboardStore.setState({ rightSidebarProjectRequest: { projectId: 2, nonce: 1 } }),
    );
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
    expect(useDashboardStore.getState().selectedTaskId).toBeNull();
  });

  it("shows only the rail while closed", () => {
    renderSidebar();
    expect(screen.getByRole("navigation", { name: "Right sidebar" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Git" })).toBeTruthy();
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("opens the view from the rail and closes it on a second click", async () => {
    const user = userEvent.setup();
    renderSidebar();

    await user.click(screen.getByRole("button", { name: "Git" }));
    expect(screen.getByRole("complementary", { name: "Git sidebar" })).toBeTruthy();
    expect(screen.getByText("Working tree clean")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Git" }));
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("puts the project picker in the single header row, with pin and close", async () => {
    const user = userEvent.setup();
    renderSidebar();
    await user.click(screen.getByRole("button", { name: "Git" }));

    const header = document.querySelector(".right-sidebar-header")!;
    expect(header.contains(screen.getByRole("combobox", { name: "Project" }))).toBe(true);
    expect(header.contains(screen.getByRole("button", { name: "Close sidebar" }))).toBe(true);
    expect(document.querySelector(".right-sidebar-subbar")).toBeNull();
    expect(header.contains(screen.getByRole("img", { name: "Following the active panel" }))).toBe(
      true,
    );
    // The view label is the panel's accessible name, not a rendered title.
    expect(screen.getByRole("complementary", { name: "Git sidebar" })).toBeTruthy();
    expect(screen.getByText("Source Control")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Fetch" })).toBeTruthy();
  });

  it("lists a project pinned to the active workspace in the picker with nothing tiled (#3537)", async () => {
    useDashboardStore.setState({
      projects: [PROJECT, { ...PROJECT, id: 2, name: "pinned-one" }],
      workspaces: [
        {
          id: 5,
          name: "w",
          layout: null,
          groupId: null,
          position: 0,
          createdAt: "",
          pinnedProjectIds: [2],
        },
      ],
      activeWorkspaceId: 5,
    });
    const user = userEvent.setup();
    render(<RightSidebar tier="desktop" actions={actions} workspaceProjectIds={[]} />);
    await user.click(screen.getByRole("button", { name: "Git" }));

    await user.click(screen.getByRole("combobox", { name: "Project" }));
    expect(await screen.findByRole("option", { name: "pinned-one" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: PROJECT.name })).toBeNull();
    useDashboardStore.setState({ workspaces: [], activeWorkspaceId: null });
  });

  it("shows a changed-file count badge on the rail", () => {
    useDashboardStore.setState({
      gitStatuses: {
        1: status({
          isClean: false,
          files: [
            { path: "a.ts", status: "M" },
            { path: "b.ts", status: "A" },
          ],
        }),
      },
    });
    renderSidebar();
    // The badge's count is part of the button's name (WCAG 2.5.3, #2886).
    expect(screen.getByRole("button", { name: "Git, 2" }).textContent).toContain("2");
  });

  it("shows an alert badge, not a count, on conflicts", () => {
    useDashboardStore.setState({
      gitStatuses: {
        1: status({ isClean: false, hasConflicts: true, files: [{ path: "a.ts", status: "U" }] }),
      },
    });
    renderSidebar();
    const btn = screen.getByRole("button", { name: "Git" });
    expect(btn.querySelector(".right-rail-badge.alert")).toBeTruthy();
    expect(btn.title).toContain("conflicts");
  });

  const prWith = (number: number, prPhase: PrPhase) =>
    makePr({
      number,
      title: `PR ${number}`,
      htmlUrl: "",
      author: "a",
      headSha: "s",
      headBranch: `b${number}`,
      baseBranch: "main",
      ciStatus: null,
      actionsRuns: [],
      prPhase,
    });
  const withPrs = (...phases: PrPhase[]) => ({
    prs: phases.map((p, i) => prWith(i + 1, p)),
    prSummary: { total: phases.length, pass: 0, fail: 0, pending: 0, unknown: 0 },
  });

  it("badges the GitHub rail icon only while a PR needs attention", () => {
    renderSidebar();
    const github = () => screen.getByRole("button", { name: "GitHub" });
    expect(github().querySelector(".right-rail-badge")).toBeNull();

    act(() =>
      useDashboardStore.setState({ prsByProject: { 1: withPrs("ci_failing", "ci_failing") } }),
    );
    expect(github().querySelector(".right-rail-badge.alert")).toBeTruthy();
    expect(github().title).toBe("GitHub — 2 PRs: ci failing");

    act(() =>
      useDashboardStore.setState({
        prsByProject: {
          1: withPrs("ci_failing", "changes_requested", "conflicts", "ready_to_merge"),
        },
      }),
    );
    expect(github().title).toBe(
      "GitHub — 1 PR: ci failing, 1 PR: changes requested, 1 PR: conflicts",
    );

    // Open conversations need the user too, and read last.
    act(() =>
      useDashboardStore.setState({
        prsByProject: { 1: withPrs("threads_unresolved", "ci_failing") },
      }),
    );
    expect(github().title).toBe("GitHub — 1 PR: ci failing, 1 PR: unresolved conversations");

    // A behind head (strict protection) needs the user's click and reads last.
    act(() =>
      useDashboardStore.setState({
        prsByProject: { 1: withPrs("behind", "threads_unresolved") },
      }),
    );
    expect(github().title).toBe("GitHub — 1 PR: unresolved conversations, 1 PR: behind base");

    // Waiting or ready PRs are not attention.
    act(() =>
      useDashboardStore.setState({
        prsByProject: { 1: withPrs("review_pending", "ready_to_merge") },
      }),
    );
    expect(github().querySelector(".right-rail-badge")).toBeNull();

    act(() => useDashboardStore.setState({ prsByProject: {} }));
    expect(github().querySelector(".right-rail-badge")).toBeNull();
  });

  it("badges the GitHub rail icon when the default branch CI is failing, alone or with PRs", () => {
    renderSidebar();
    const github = () => screen.getByRole("button", { name: "GitHub" });

    act(() => useDashboardStore.setState({ defaultBranchCiByProject: { 1: "success" } }));
    expect(github().querySelector(".right-rail-badge")).toBeNull();

    act(() => useDashboardStore.setState({ defaultBranchCiByProject: { 1: "failure" } }));
    expect(github().querySelector(".right-rail-badge.alert")).toBeTruthy();
    expect(github().title).toBe("GitHub — default branch CI failing");

    act(() => useDashboardStore.setState({ prsByProject: { 1: withPrs("ci_failing") } }));
    expect(github().title).toBe("GitHub — 1 PR: ci failing, default branch CI failing");
  });

  it("switches views from the rail", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({ rightSidebarOpen: true });
    renderSidebar();

    await user.click(screen.getByRole("button", { name: "GitHub" }));

    expect(screen.getByRole("complementary", { name: "GitHub sidebar" })).toBeTruthy();
    expect(useDashboardStore.getState().rightSidebarView).toBe("github");
  });

  it("is docked at every width where it renders: no scrim, and Escape leaves it open (#3006)", () => {
    for (const tier of ["desktop", "tablet"] as const) {
      useDashboardStore.setState({ rightSidebarOpen: true });
      const { container, unmount } = renderSidebar(tier);

      expect(container.querySelector(".right-sidebar-panel.docked")).toBeTruthy();
      expect(container.querySelector(".right-sidebar-panel.full")).toBeNull();
      expect(container.querySelector(".right-sidebar-scrim")).toBeNull();
      expect(container.querySelector(".right-sidebar-resize-handle")).toBeTruthy();
      expect(screen.queryByRole("button", { name: /pin sidebar/i })).toBeNull();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);
      unmount();
    }
  });

  it("covers the workspace where the window is too narrow to dock, and Escape closes it there", () => {
    narrowWindow();
    useDashboardStore.setState({ rightSidebarOpen: true });
    const { container } = renderSidebar("tablet");
    const panel = container.querySelector(".right-sidebar-panel") as HTMLElement;

    expect(panel.classList.contains("full")).toBe(true);
    // No inline width: the stylesheet stretches it to the rail.
    expect(panel.style.width).toBe("");
    expect(container.querySelector(".right-sidebar-resize-handle")).toBeNull();
    expect(container.querySelector(".right-sidebar-scrim")).toBeNull();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
  });

  it("leaves an Escape that came from inside a terminal (or was already handled) alone", () => {
    narrowWindow();
    useDashboardStore.setState({ rightSidebarOpen: true });
    renderSidebar("tablet");
    const xterm = document.createElement("div");
    xterm.className = "xterm";
    const textarea = document.createElement("textarea");
    xterm.appendChild(textarea);
    document.body.appendChild(xterm);

    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);

    const handled = new KeyboardEvent("keydown", { key: "Escape", cancelable: true });
    handled.preventDefault();
    window.dispatchEvent(handled);
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);

    xterm.remove();
  });

  it("follows an external change to the stored width", () => {
    useDashboardStore.setState({ rightSidebarOpen: true });
    const { container } = renderSidebar();
    const panel = container.querySelector(".right-sidebar-panel") as HTMLElement;
    expect(panel.style.width).toBe("340px");

    act(() => useDashboardStore.getState().setRightSidebarWidth(420));

    expect(panel.style.width).toBe("420px");
  });

  it("tablet: a swipe on the open panel does not close it (#3006)", () => {
    useDashboardStore.setState({ rightSidebarOpen: true });
    const { container } = renderSidebar("tablet");
    const panel = container.querySelector(".right-sidebar-panel") as HTMLElement;
    const touch = (type: string, x: number) =>
      panel.dispatchEvent(
        Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
          touches: [{ clientX: x, clientY: 0 }],
        }),
      );

    touch("touchstart", 100);
    touch("touchmove", 200);

    expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);
  });

  it("desktop: the drawer has no swipe gesture", () => {
    useDashboardStore.setState({ rightSidebarOpen: true });
    const { container } = renderSidebar("desktop");
    const panel = container.querySelector(".right-sidebar-panel") as HTMLElement;
    const touch = (type: string, x: number) =>
      panel.dispatchEvent(
        Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
          touches: [{ clientX: x, clientY: 0 }],
        }),
      );

    touch("touchstart", 100);
    touch("touchmove", 200);

    expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);
  });

  it("the back gesture leaves a docked panel alone and closes one that covers the workspace", () => {
    useDashboardStore.setState({ rightSidebarOpen: true });
    const docked = renderSidebar("tablet");
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);
    docked.unmount();

    narrowWindow();
    renderSidebar("tablet");
    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
  });

  it("does not open a view at start on the phone from the docked sidebar's persisted state", () => {
    useDashboardStore.setState({ rightSidebarOpen: true });
    const { container } = renderSidebar("phone");
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
    expect(container.firstChild).toBeNull();
  });

  it("closes the panel when the tier changes to phone, and keeps it through tablet → desktop", () => {
    useDashboardStore.setState({ rightSidebarOpen: true });
    const { rerender, container } = renderSidebar("tablet");

    rerender(<RightSidebar tier="desktop" actions={actions} />);
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);
    expect(container.querySelector(".right-sidebar-panel.docked")).toBeTruthy();

    rerender(<RightSidebar tier="phone" actions={actions} />);
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
  });

  it("has no resize handle under a touch pointer, which could not drag it", () => {
    matchQueries(COARSE_POINTER_QUERY);
    useDashboardStore.setState({ rightSidebarOpen: true });
    const { container } = renderSidebar("tablet");

    expect(container.querySelector(".right-sidebar-panel.docked")).toBeTruthy();
    expect(container.querySelector(".right-sidebar-resize-handle")).toBeNull();
  });

  it("a forced desktop tier on a narrow window keeps Escape but stays off the back stack", () => {
    narrowWindow();
    useDashboardStore.setState({ rightSidebarOpen: true });
    renderSidebar("desktop");

    act(() => {
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
  });

  it("the close button closes the drawer", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({ rightSidebarOpen: true });
    renderSidebar();

    await user.click(screen.getByRole("button", { name: "Close sidebar" }));
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
  });

  it("a project request from the store pins the drawer to that project", () => {
    useDashboardStore.setState({
      rightSidebarOpen: true,
      rightSidebarView: "git",
      projects: [
        { id: 1, name: "alpha", cwd: "/a", hostId: "local" },
        { id: 2, name: "beta", cwd: "/b", hostId: "local" },
      ] as never,
    });
    renderSidebar();
    act(() => useDashboardStore.getState().openRightSidebarView("git", 2));
    expect(screen.getByText("beta")).toBeTruthy();
  });

  it("a repeat request for the same project re-pins after the user switched away", async () => {
    useDashboardStore.setState({
      rightSidebarOpen: true,
      rightSidebarView: "git",
      projects: [
        { id: 1, name: "alpha", cwd: "/a", hostId: "local" },
        { id: 2, name: "beta", cwd: "/b", hostId: "local" },
      ] as never,
    });
    renderSidebar();
    // The Git view's History section has its own scope <select>; the project
    // picker is the first combobox in the sidebar.
    const select = screen.getAllByRole("combobox")[0] as HTMLSelectElement;
    act(() => useDashboardStore.getState().openRightSidebarView("git", 2));
    expect(select.value).toBe("2");

    pickDropdownOption(select, "__follow__");
    expect(select.value).toBe("__follow__");

    act(() => useDashboardStore.getState().openRightSidebarView("git", 2));
    expect(select.value).toBe("2");
  });

  it("shows an empty state instead of a view when there are no projects", () => {
    useDashboardStore.setState({ projects: [], rightSidebarOpen: true });
    renderSidebar();
    expect(screen.getByText("No projects yet.")).toBeTruthy();
  });

  it("shows the Devices view with no project picker and no 'No projects yet' state (host-global)", () => {
    useDashboardStore.setState({
      projects: [],
      rightSidebarOpen: true,
      rightSidebarView: "devices",
      devices: [],
    });
    renderSidebar();
    expect(screen.getByRole("complementary", { name: "Devices sidebar" })).toBeTruthy();
    expect(screen.queryByText("No projects yet.")).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Project" })).toBeNull();
  });

  it("falls back to the first registered view when the stored view id is unknown", () => {
    useDashboardStore.setState({ rightSidebarOpen: true, rightSidebarView: "gone" });
    renderSidebar();
    expect(screen.getByRole("complementary", { name: "Git sidebar" })).toBeTruthy();
  });

  it("dragging the left handle resizes (inverted) and commits a clamped width", () => {
    useDashboardStore.setState({ rightSidebarOpen: true });
    const { container } = renderSidebar("desktop");
    const handle = container.querySelector(".right-sidebar-resize-handle") as HTMLElement;
    const panel = container.querySelector(".right-sidebar-panel") as HTMLElement;

    fireEvent.mouseDown(handle, { clientX: 800 });
    fireEvent.mouseMove(window, { clientX: 750 });
    expect(panel.style.width).toBe("390px");
    fireEvent.mouseUp(window);

    expect(useDashboardStore.getState().rightSidebarWidth).toBe(390);
    expect(localStorage.getItem("crs.rightSidebarWidth")).toBe("390");
  });
});

// #3010 — the two halves between 800 and 1099px.
describe("RightSidebar in the two halves", () => {
  const half = <div data-testid="right-half-session">session</div>;
  const rail = <button type="button">Right half session</button>;

  it("is exactly the right half: no stored width, no resize handle", () => {
    useDashboardStore.setState({ rightSidebarOpen: true, rightSidebarWidth: 520 });
    const { container } = render(
      <RightSidebar tier="tablet" actions={actions} halves rightHalf={half} railSessions={rail} />,
    );
    const panel = container.querySelector(".right-sidebar-panel.docked") as HTMLElement;
    expect(panel).toHaveClass("half");
    expect(panel.style.width).toBe("");
    expect(container.querySelector(".right-sidebar-resize-handle")).toBeNull();
  });

  it("shows the right half's session while no view covers it, and the view over it", () => {
    useDashboardStore.setState({ rightSidebarOpen: false });
    const { container } = render(
      <RightSidebar tier="tablet" actions={actions} halves rightHalf={half} railSessions={rail} />,
    );
    expect(screen.getByTestId("right-half-session")).toBeInTheDocument();
    expect(container.querySelector('[aria-label="Right half"]')).toHaveClass("half");
    act(() => useDashboardStore.setState({ rightSidebarOpen: true }));
    expect(screen.queryByTestId("right-half-session")).toBeNull();
    act(() => useDashboardStore.setState({ rightSidebarOpen: false }));
    expect(screen.getByTestId("right-half-session")).toBeInTheDocument();
  });

  it("lists the right half's sessions in the rail, below the views", () => {
    render(<RightSidebar tier="tablet" actions={actions} halves railSessions={rail} />);
    const nav = screen.getByRole("navigation", { name: "Right sidebar" });
    const buttons = [...nav.querySelectorAll("button")];
    expect(buttons.at(-1)).toHaveTextContent("Right half session");
  });

  it("renders no right half outside the halves", () => {
    useDashboardStore.setState({ rightSidebarOpen: false });
    render(<RightSidebar tier="desktop" actions={actions} rightHalf={half} />);
    expect(screen.queryByTestId("right-half-session")).toBeNull();
  });

  // #3032's Browser and Dock views exist in this band, and show on the right
  // half like any other view: the panel is exactly the half.
  it.each([
    ["browser", ".browser-sidebar-view"],
    ["dock", ".dock-sidebar-view"],
  ])("shows the %s view on the right half", (view, selector) => {
    matchQueries(TABLET_BREAKPOINT_QUERY, RAILS_HALVES_BAND_QUERY);
    act(() => useDashboardStore.getState().openRightSidebarView(view));
    const { container } = render(
      <RightSidebar tier="tablet" actions={actions} halves rightHalf={half} railSessions={rail} />,
    );
    const panel = container.querySelector(".right-sidebar-panel.docked.half");
    expect(panel?.querySelector(selector)).toBeTruthy();
    expect(screen.queryByTestId("right-half-session")).toBeNull();
    const nav = screen.getByRole("navigation", { name: "Right sidebar" });
    expect(within(nav).getByRole("button", { name: "Browser" })).toBeInTheDocument();
    expect(within(nav).getByRole("button", { name: "Dock" })).toBeInTheDocument();
    act(() => useDashboardStore.getState().closeRightSidebar());
  });

  // Design 9.2 — folding (halves → phone) and unfolding again.
  describe("folding and unfolding", () => {
    const halvesProps = { actions, halves: true, rightHalf: half, railSessions: rail };
    const fold = (lastUsed: FoldHalvesState["lastUsed"], viewMode: "list" | "kanban" = "list") => {
      useDashboardStore.setState({
        viewMode,
        activeWorkspaceId: 1,
        foldHalves: { 1: { ...EMPTY_FOLD_HALVES, lastUsed } },
      });
      useDashboardStore.getState().openRightSidebarView("git");
      const r = render(<RightSidebar tier="tablet" {...halvesProps} />);
      r.rerender(<RightSidebar tier="phone" actions={actions} />);
      return r;
    };
    afterEach(() => {
      useDashboardStore.setState({
        rightSidebarOpen: false,
        viewMode: "list",
        foldHalves: {},
        activeWorkspaceId: null,
      });
    });

    it("keeps the view full screen when it was used last, and on the right half after", () => {
      const { container, rerender } = fold({ kind: "view" });
      expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);
      expect(container.querySelector(".right-sidebar-panel.phone")).toBeTruthy();
      rerender(<RightSidebar tier="tablet" {...halvesProps} />);
      expect(container.querySelector(".right-sidebar-panel.docked.half")).toBeTruthy();
      expect(screen.queryByTestId("right-half-session")).toBeNull();
    });

    it("closes the view for the phone when a session was used last, and brings it back", () => {
      const { container, rerender } = fold({ kind: "pane", panelId: "session-3" });
      expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
      expect(container.querySelector(".right-sidebar-panel")).toBeNull();
      rerender(<RightSidebar tier="tablet" {...halvesProps} />);
      const state = useDashboardStore.getState();
      expect(state.rightSidebarOpen).toBe(true);
      expect(state.rightSidebarView).toBe("git");
    });

    it("brings the view back when unfolding to 700-799px instead", () => {
      const { rerender } = fold({ kind: "pane", panelId: "session-3" });
      expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
      rerender(<RightSidebar tier="tablet" actions={actions} band="rails-full" />);
      expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);
      expect(useDashboardStore.getState().rightSidebarView).toBe("git");
    });

    it("in Tasks mode keeps the task's sidebar open through the fold", () => {
      const { container } = fold({ kind: "pane", panelId: "session-3" }, "kanban");
      expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);
      expect(container.querySelector(".right-sidebar-panel.phone")).toBeTruthy();
    });

    it("a view opened and closed on the phone is not brought back on unfolding", () => {
      const { rerender } = fold({ kind: "pane", panelId: "session-3" });
      act(() => useDashboardStore.getState().openRightSidebarView("files"));
      act(() => useDashboardStore.getState().closeRightSidebar());
      rerender(<RightSidebar tier="tablet" {...halvesProps} />);
      expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
      expect(screen.getByTestId("right-half-session")).toBeInTheDocument();
    });

    describe("back after a fold", () => {
      const popBack = () => act(() => void window.dispatchEvent(new PopStateEvent("popstate")));
      beforeEach(() => {
        resetPhoneBackStackForTests();
        vi.spyOn(window.history, "pushState").mockImplementation(() => {});
        vi.spyOn(window.history, "back").mockImplementation(() => {});
        useDashboardStore.setState({
          selectedTaskId: null,
          sidebarHistory: [],
          taskMasterEnabled: true,
          tasks: [makeTask({ id: 7, projectId: 1, status: "in_progress", title: "Fix focus" })],
        });
      });
      afterEach(() => {
        vi.restoreAllMocks();
        useDashboardStore.setState({ selectedTaskId: null, tasks: [] });
      });

      it("a task kept open in Tasks mode closes back to the board", () => {
        useDashboardStore.setState({ viewMode: "kanban", activeWorkspaceId: 1 });
        act(() => useDashboardStore.getState().openRightSidebarTask(7));
        const { rerender } = render(<RightSidebar tier="tablet" {...halvesProps} />);
        rerender(<RightSidebar tier="phone" actions={actions} />);
        expect(screen.getByTestId("task-detail-view")).toBeInTheDocument();
        popBack();
        const state = useDashboardStore.getState();
        expect(state.rightSidebarOpen).toBe(false);
        expect(state.viewMode).toBe("kanban");
      });

      it("forgets where an earlier phone stretch opened the view", () => {
        useDashboardStore.setState({
          viewMode: "kanban",
          activeWorkspaceId: 1,
          foldHalves: { 1: { ...EMPTY_FOLD_HALVES, lastUsed: { kind: "view" } } },
        });
        const { rerender } = render(<RightSidebar tier="phone" actions={actions} />);
        // On the phone, a task opened from the board: its entry point.
        act(() => useDashboardStore.getState().openRightSidebarTask(7));
        rerender(<RightSidebar tier="tablet" {...halvesProps} />);
        // Back on the halves, the task list; then fold with the view kept.
        act(() => useDashboardStore.getState().selectTask(null));
        rerender(<RightSidebar tier="phone" actions={actions} />);
        expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);
        expect(screen.getByRole("dialog", { name: "Tasks view" })).toBeInTheDocument();
      });
    });

    it("counts working in a view on the right half as using it", () => {
      useDashboardStore.setState({
        activeWorkspaceId: 1,
        foldHalves: {
          1: { ...EMPTY_FOLD_HALVES, lastUsed: { kind: "pane", panelId: "session-3" } },
        },
      });
      act(() => useDashboardStore.getState().openRightSidebarView("git"));
      const { container } = render(<RightSidebar tier="tablet" {...halvesProps} />);
      fireEvent.pointerDown(container.querySelector(".right-sidebar-panel.docked.half")!);
      expect(useDashboardStore.getState().foldHalves[1]?.lastUsed).toEqual({ kind: "view" });
    });

    it("a fold from outside the halves closes the view, as the phone does", () => {
      useDashboardStore.setState({
        activeWorkspaceId: 1,
        foldHalves: { 1: { ...EMPTY_FOLD_HALVES, lastUsed: { kind: "view" } } },
        rightSidebarOpen: true,
      });
      const { rerender } = render(<RightSidebar tier="tablet" actions={actions} />);
      rerender(<RightSidebar tier="phone" actions={actions} />);
      expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
    });
  });
});

// #3014 — the phone has no rail: the mode bar's "more" sheet opens a view,
// which fills the screen above the mode bar with a header naming it. #3216 —
// the bar (PhoneModeBar.test.tsx) and the back gesture leave it; it has no
// back control of its own.
describe("RightSidebar on the phone", () => {
  const popBack = () => act(() => void window.dispatchEvent(new PopStateEvent("popstate")));
  const open = (view: string) => act(() => useDashboardStore.getState().openRightSidebarView(view));

  beforeEach(() => {
    resetPhoneBackStackForTests();
    vi.spyOn(window.history, "pushState").mockImplementation(() => {});
    vi.spyOn(window.history, "back").mockImplementation(() => {});
    useDashboardStore.setState({
      viewMode: "list",
      crossLinkReturn: null,
      selectedTaskId: null,
      sidebarHistory: [],
      taskMasterEnabled: true,
      tasks: [makeTask({ id: 7, projectId: 1, status: "in_progress", title: "Fix focus" })],
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    useDashboardStore.setState({ rightSidebarOpen: false, selectedTaskId: null, tasks: [] });
  });

  it("shows an opened view full screen and named, with no back or close control", () => {
    const { container } = renderSidebar("phone");
    open("git");
    const panel = container.querySelector(".right-sidebar-panel.phone");
    expect(panel).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Source Control" })).toBeInTheDocument();
    // No rail, no close button and no back control: the mode bar is the way out.
    expect(container.querySelector(".right-rail")).toBeNull();
    expect(screen.queryByRole("button", { name: "Close sidebar" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
    act(() => useDashboardStore.getState().closeRightSidebar());
    expect(container.firstChild).toBeNull();
  });

  it("reuses the view's own component for the current session's project", () => {
    renderSidebar("phone");
    open("devices");
    expect(screen.getByRole("heading", { name: "Devices" })).toBeInTheDocument();
    const dialog = screen.getByRole("dialog", { name: "Devices view" });
    // Not modal: the mode bar under it stays reachable.
    expect(dialog).not.toHaveAttribute("aria-modal");
    // Focus moves into it, on its title (no on-screen keyboard).
    expect(document.activeElement).toBe(within(dialog).getByRole("heading", { name: "Devices" }));
  });

  it("lets Tab leave the view for the mode bar, and returns focus on close", () => {
    const outside = document.createElement("button");
    outside.textContent = "outside";
    document.body.appendChild(outside);
    outside.focus();
    renderSidebar("phone");
    open("git");
    const dialog = screen.getByRole("dialog", { name: "Git view" });
    expect(document.activeElement).toBe(
      within(dialog).getByRole("heading", { name: "Source Control" }),
    );
    // No trap: Tab from the view's last control is not turned back into it.
    const focusable = dialog.querySelectorAll<HTMLElement>(
      'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])',
    );
    const last = focusable[focusable.length - 1]!;
    last.focus();
    expect(fireEvent.keyDown(last, { key: "Tab" })).toBe(true);
    act(() => useDashboardStore.getState().closeRightSidebar());
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("leaves focus on the mode bar's button when that is what closed the view", () => {
    const opener = document.createElement("button");
    const modeButton = document.createElement("button");
    document.body.append(opener, modeButton);
    opener.focus();
    renderSidebar("phone");
    open("git");
    modeButton.focus();
    act(() => useDashboardStore.getState().closeRightSidebar());
    expect(document.activeElement).toBe(modeButton);
    opener.remove();
    modeButton.remove();
  });

  it("moves focus to the detail's back control on a drill-in, and back on leaving it", () => {
    const { container } = renderSidebar("phone");
    open("tasks");
    act(() => useDashboardStore.getState().selectTask(7));
    const slot = container.querySelector<HTMLElement>(".right-sidebar-detail-slot")!;
    expect(slot.contains(document.activeElement)).toBe(true);
    act(() => useDashboardStore.getState().selectTask(null));
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Tasks" }));
  });

  it("focuses the detail's back control when the view opens at one", () => {
    useDashboardStore.setState({ viewMode: "kanban" });
    const { container } = renderSidebar("phone");
    act(() => useDashboardStore.getState().openRightSidebarTask(7));
    const slot = container.querySelector<HTMLElement>(".right-sidebar-detail-slot")!;
    expect(document.activeElement).toBe(within(slot).getByRole("button", { name: "Back" }));
  });

  it("a view reached with no way back is a fresh entry point", () => {
    useDashboardStore.setState({ viewMode: "kanban" });
    renderSidebar("phone");
    act(() => useDashboardStore.getState().openRightSidebarTask(7));
    // Another view, no sidebar history: its list must stay open.
    act(() => useDashboardStore.getState().openRightSidebarView("git"));
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);
    expect(screen.getByRole("dialog", { name: "Git view" })).toBeInTheDocument();
  });

  it("a task's PR link keeps the task as the way back", () => {
    useDashboardStore.setState({ viewMode: "kanban" });
    renderSidebar("phone");
    act(() => useDashboardStore.getState().openRightSidebarTask(7));
    act(() => useDashboardStore.getState().openRightSidebarPr(1, 5));
    popBack();
    const state = useDashboardStore.getState();
    expect(state.rightSidebarOpen).toBe(true);
    expect(state.rightSidebarView).toBe("tasks");
    expect(state.selectedTaskId).toBe(7);
    popBack();
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
  });

  // #3748 — a device's screen is a drill-in of the Devices view: opening a
  // device keeps the view open (its screen shows there), and back leaves the
  // screen for the list before it closes the view.
  describe("a device's screen", () => {
    const pixel = {
      id: 1,
      hostId: "local",
      projectId: null,
      name: "Pixel",
      platform: "android",
      kind: "emulator",
      avdName: "pixel_7",
      serial: null,
      status: "active",
      createdAt: "2026-01-01T00:00:00.000Z",
      live: null,
    } as const;
    beforeEach(() => {
      useDashboardStore.setState({ devices: [pixel], devicesLoaded: true });
    });
    afterEach(() => {
      useDashboardStore.setState({ devices: [], devicesView: { mode: "list" } });
    });

    it("opening a device leaves the view open", async () => {
      renderSidebar("phone");
      open("devices");
      await userEvent.click(screen.getByTestId("device-row-1"));
      expect(actions.onOpenDevice).toHaveBeenCalledWith(expect.objectContaining({ id: 1 }));
      expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);
    });

    it("back leaves the screen for the list, then closes the view", () => {
      useDashboardStore.setState({ devicesView: { mode: "screen", deviceId: 1 } });
      renderSidebar("phone");
      open("devices");
      expect(screen.getByRole("button", { name: "Back to devices" })).toBeInTheDocument();
      popBack();
      expect(useDashboardStore.getState().devicesView).toEqual({ mode: "list" });
      expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);
      popBack();
      expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
    });
  });

  it("the back gesture closes the view", () => {
    renderSidebar("phone");
    open("files");
    popBack();
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
  });

  it("closes a sheet, then a drill-in, then the view, in that order", () => {
    function Sheet() {
      const [shown, setShown] = useState(true);
      return (
        <BottomSheet
          open={shown}
          onClose={() => setShown(false)}
          label="A sheet"
          closeLabel="Close"
          title="A sheet"
          backStack
        >
          <p>sheet body</p>
        </BottomSheet>
      );
    }
    const { rerender } = renderSidebar("phone");
    open("tasks");
    // Drill in from the list: the task's detail.
    act(() => useDashboardStore.getState().selectTask(7));
    expect(screen.getByTestId("task-detail-view")).toBeInTheDocument();
    // A sheet opens over it.
    rerender(
      <>
        <RightSidebar tier="phone" actions={actions} />
        <Sheet />
      </>,
    );
    expect(screen.getByRole("dialog", { name: "A sheet" })).toBeInTheDocument();

    popBack();
    expect(screen.queryByRole("dialog", { name: "A sheet" })).toBeNull();
    expect(useDashboardStore.getState().selectedTaskId).toBe(7);

    popBack();
    expect(useDashboardStore.getState().selectedTaskId).toBeNull();
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);
    expect(screen.queryByTestId("task-detail-view")).toBeNull();

    popBack();
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
  });

  it("back from a PR in the GitHub view returns to its list, then closes the view", () => {
    renderSidebar("phone");
    open("github");
    act(() => useDashboardStore.getState().setGithubOpenPr(1, 5));
    expect(useDashboardStore.getState().githubOpenPrByProject[1]).toBe(5);
    popBack();
    expect(useDashboardStore.getState().githubOpenPrByProject[1] ?? null).toBeNull();
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);
    popBack();
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
  });

  it("an action that opens a pane leaves the full screen first, in Workspace mode too", async () => {
    const card = document.createElement("button");
    document.body.appendChild(card);
    card.focus();
    renderSidebar("phone");
    open("tasks");
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "Open task board" }));
    expect(actions.onOpenTasks).toHaveBeenCalled();
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
    // Focus belongs to the pane being opened, not back on what had it before.
    expect(document.activeElement).not.toBe(card);
    card.remove();
  });

  it("a task opened from the board is a full screen whose back returns to the board", () => {
    useDashboardStore.setState({ viewMode: "kanban" });
    renderSidebar("phone");
    act(() => useDashboardStore.getState().openRightSidebarTask(7));
    expect(screen.getByTestId("task-detail-view")).toBeInTheDocument();
    popBack();
    const state = useDashboardStore.getState();
    expect(state.rightSidebarOpen).toBe(false);
    expect(state.viewMode).toBe("kanban");
  });

  it("a view closed and reopened at a task in one flush still treats the task as its entry", () => {
    useDashboardStore.setState({ viewMode: "kanban" });
    renderSidebar("phone");
    open("files");
    act(() => {
      useDashboardStore.getState().closeRightSidebar();
      useDashboardStore.getState().openRightSidebarTask(7);
    });
    expect(screen.getByTestId("task-detail-view")).toBeInTheDocument();
    popBack();
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
  });

  it("the task's own back arrow also returns to the board, not to a task list", async () => {
    useDashboardStore.setState({ viewMode: "kanban" });
    const { container } = renderSidebar("phone");
    act(() => useDashboardStore.getState().openRightSidebarTask(7));
    // The detail's header (in the header's detail slot) carries the back
    // arrow; the view's own header row steps aside for it (right-sidebar.css).
    const slot = container.querySelector<HTMLElement>(".right-sidebar-detail-slot")!;
    await userEvent.click(within(slot).getByRole("button", { name: "Back" }));
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(false);
  });

  it("puts the task's main actions in the block the phone pins to the bottom", () => {
    useDashboardStore.setState({ viewMode: "kanban" });
    const { container } = renderSidebar("phone");
    act(() => useDashboardStore.getState().openRightSidebarTask(7));
    expect(
      container.querySelector(".right-sidebar-panel.phone .tasks-detail > .sb-actions-block"),
    ).toBeTruthy();
  });

  it("a cross-link to a session leaves the full screen, and back returns to the task", () => {
    useDashboardStore.setState({ viewMode: "kanban", requestOpenSession: vi.fn() });
    renderSidebar("phone");
    act(() => useDashboardStore.getState().openRightSidebarTask(7));
    act(() => useDashboardStore.getState().openSessionInWorkspace(3));
    let state = useDashboardStore.getState();
    expect(state.viewMode).toBe("list");
    expect(state.rightSidebarOpen).toBe(false);
    expect(state.crossLinkReturn).toEqual({ taskId: 7 });
    // App registers this with the back stack (App.test.tsx); here, its effect.
    act(() => useDashboardStore.getState().returnFromCrossLink());
    state = useDashboardStore.getState();
    expect(state.viewMode).toBe("kanban");
    expect(state.rightSidebarOpen).toBe(true);
    expect(state.selectedTaskId).toBe(7);
    expect(screen.getByTestId("task-detail-view")).toBeInTheDocument();
  });
});

// #2461 — a stored Tasks view with Task Master off has no rail button to
// highlight: once that is KNOWN (settings and server-info loaded), the list
// falls back to the default view; a task's own detail stays.
describe("RightSidebar Tasks view with Task Master off", () => {
  const known = { settingsLoaded: true, taskMasterEnv: FALLBACK_TASK_MASTER_ENV };
  afterEach(() =>
    useDashboardStore.setState({
      selectedTaskId: null,
      taskMasterEnabled: false,
      settingsLoaded: false,
      taskMasterEnv: null,
    }),
  );

  it("falls back to the default view, keeping the drawer open and the stored view", () => {
    useDashboardStore.setState({
      ...known,
      rightSidebarView: "tasks",
      rightSidebarOpen: true,
      taskMasterEnabled: false,
      selectedTaskId: null,
    });
    localStorage.setItem("crs.rightSidebarView", "tasks");
    renderSidebar();
    expect(useDashboardStore.getState().rightSidebarView).toBe("git");
    expect(useDashboardStore.getState().rightSidebarOpen).toBe(true);
    // The stored choice survives, to come back once Task Master is on again.
    expect(localStorage.getItem("crs.rightSidebarView")).toBe("tasks");
    expect(screen.queryByText(/Task Master is off/)).toBeNull();
    expect(screen.getByRole("button", { name: "Git" })).toHaveAttribute("aria-pressed", "true");
  });

  it("keeps the stored view before Task Master's state has loaded (a cold start)", () => {
    useDashboardStore.setState({
      settingsLoaded: false,
      taskMasterEnv: null,
      rightSidebarView: "tasks",
      rightSidebarOpen: true,
      taskMasterEnabled: false,
    });
    renderSidebar();
    expect(useDashboardStore.getState().rightSidebarView).toBe("tasks");
  });

  it("keeps the view while Task Master is on", () => {
    useDashboardStore.setState({
      ...known,
      rightSidebarView: "tasks",
      rightSidebarOpen: true,
      taskMasterEnabled: true,
    });
    renderSidebar();
    expect(useDashboardStore.getState().rightSidebarView).toBe("tasks");
  });

  it("keeps a task's detail open, and falls back once it is left for the list", () => {
    useDashboardStore.setState({
      ...known,
      tasks: [makeTask({ id: 5, projectId: 1, status: "reviewing" })],
      taskMasterEnabled: false,
    });
    act(() => useDashboardStore.getState().openRightSidebarTask(5));
    renderSidebar();
    expect(useDashboardStore.getState().rightSidebarView).toBe("tasks");
    act(() => useDashboardStore.getState().selectTask(null));
    expect(useDashboardStore.getState().rightSidebarView).toBe("git");
  });
});
