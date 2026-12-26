// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { IDockviewPanelHeaderProps } from "dockview-react";
import { PaneTab } from "./PaneTab.js";
import type { TerminalPaneParams } from "./TerminalPane.js";
import type { Session } from "./api/index.js";
import { expectNoNestedInteractive } from "./test/a11y.js";

vi.mock("./panelUtils.js", () => ({
  openTimelinePanel: vi.fn(),
  openBrowserPanePanel: vi.fn(),
  balanceSiblingsOf: vi.fn(),
  canBalanceSiblingsOf: vi.fn(() => true),
  panelSessionId: () => undefined,
}));

const { getSessionSetupLog } = vi.hoisted(() => ({
  getSessionSetupLog: vi.fn().mockResolvedValue({ content: "ok", truncated: false }),
}));

vi.mock("./api/index.js", () => ({
  api: { getProjectGitBranches: vi.fn(), getSessionSetupLog },
  ApiError: class ApiError extends Error {
    statusCode: number;
    constructor(statusCode: number, message: string) {
      super(message);
      this.statusCode = statusCode;
    }
  },
}));

const BASE_SESSION = {
  id: 1,
  projectId: 1,
  parentSessionId: null,
  name: "claude code",
  nameLocked: true,
  command: "claude code",
  cwd: null,
  liveCwd: null,
  resolvedHostId: "local",
  placementReason: null,
  status: "active",
  sessionStatus: "idle",
  sessionStatusDetail: null,
  sessionStatusAttentionRequired: false,
} as Session;

let session: Session = BASE_SESSION;

function storeState() {
  return {
    sessions: [session],
    tasks: [],
    hosts: [],
    projects: [],
    gitStatuses: {},
    sessionGitStatuses: {},
    events: {},
    lastSeenSeq: {},
    dismissedEventKeys: {},
    mutedSessionIds: [],
    renameSession: vi.fn().mockResolvedValue(undefined),
    deleteSession: vi.fn().mockResolvedValue(undefined),
    reportError: vi.fn(),
    theme: "dark",
    settings: { sessions: { confirmBeforeKill: false }, layoutMode: "desktop" },
    markEventSeen: vi.fn(),
    requestSplit: vi.fn(),
    ackAttention: vi.fn(),
    newPanelIds: [],
    clearPanelNew: vi.fn(),
  };
}

vi.mock("./store/index.js", () => {
  const useDashboardStore = (selector: (s: unknown) => unknown) => selector(storeState());
  useDashboardStore.getState = () => storeState();
  return { useDashboardStore, eventKey: (sid: number, seq: number) => `${sid}:${seq}` };
});

let activeChangeHandler: ((e: { isActive: boolean }) => void) | null;
let groupChangeHandler: (() => void) | null;

function makeProps(): IDockviewPanelHeaderProps<TerminalPaneParams> {
  activeChangeHandler = null;
  groupChangeHandler = null;
  return {
    api: {
      id: `session-${session.id}`,
      title: "claude code",
      setTitle: vi.fn(),
      close: vi.fn(),
      isActive: false,
      onDidActiveChange: vi.fn((cb: (e: { isActive: boolean }) => void) => {
        activeChangeHandler = cb;
        return { dispose: vi.fn() };
      }),
      isVisible: false,
      onDidVisibilityChange: vi.fn(() => ({ dispose: vi.fn() })),
      onDidTitleChange: vi.fn(() => ({ dispose: vi.fn() })),
      onDidGroupChange: vi.fn((cb: () => void) => {
        groupChangeHandler = cb;
        return { dispose: vi.fn() };
      }),
      onDidLocationChange: vi.fn(() => ({ dispose: vi.fn() })),
      group: { panels: [], api: { isVisible: true } },
    },
    containerApi: { onDidLayoutChange: vi.fn(() => ({ dispose: vi.fn() })) },
    params: { sessionId: session.id },
  } as unknown as IDockviewPanelHeaderProps<TerminalPaneParams>;
}

function renderInHeader(props = makeProps()) {
  return render(
    <div className="dv-tabs-and-actions-container">
      <div className="dv-tabs-container" role="tablist">
        <div className="dv-tab" role="tab" tabIndex={0} aria-label="claude code">
          <PaneTab {...props} />
        </div>
      </div>
    </div>,
  );
}

function mockRects(slotLeft: number) {
  vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains("pane-tab-actions-slot")) {
      return {
        left: slotLeft,
        top: 26,
        right: slotLeft + 56,
        bottom: 50,
        width: 56,
        height: 24,
      } as DOMRect;
    }
    if (this.classList.contains("dv-tabs-container")) {
      return { left: 100, top: 20, right: 420, bottom: 56, width: 320, height: 36 } as DOMRect;
    }
    return { left: 100, top: 20, right: 500, bottom: 56, width: 400, height: 36 } as DOMRect;
  });
}

let resizeCallback: ResizeObserverCallback | null = null;
let observedElements: Element[] = [];
let unobservedElements: Element[] = [];

beforeEach(() => {
  session = { ...BASE_SESSION };
  getSessionSetupLog.mockClear();
  resizeCallback = null;
  observedElements = [];
  unobservedElements = [];
  vi.stubGlobal(
    "ResizeObserver",
    vi.fn(function (cb: ResizeObserverCallback) {
      resizeCallback = cb;
      return {
        observe: vi.fn((el: Element) => {
          observedElements.push(el);
        }),
        unobserve: vi.fn((el: Element) => {
          unobservedElements.push(el);
        }),
        disconnect: vi.fn(),
      };
    }),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// #4083 — close and actions buttons are portaled out of dockview's role="tab"
// and role="tablist" into .dv-tabs-and-actions-container so axe reports no
// nested-interactive node while preserving tablist/tab semantics and layout.
describe("portaled tab actions (#4083)", () => {
  it("portals Close pane and More actions outside role=tab/tablist and keeps them clickable", async () => {
    mockRects(340);
    const props = makeProps();
    const { container } = renderInHeader(props);
    const tab = screen.getByRole("tab");
    const leading = container.querySelector<HTMLElement>(".pane-tab-leading")!;
    const portal = container.querySelector<HTMLElement>(".pane-tab-actions-portal")!;

    expect(tab).toHaveAttribute("aria-labelledby", leading.id);
    expect(tab.querySelectorAll("button")).toHaveLength(0);
    expect(screen.getByRole("tablist").querySelectorAll("button")).toHaveLength(0);
    expect(tab.querySelector(".pane-tab-actions-slot")).toHaveAttribute("aria-hidden", "true");
    expect(portal.closest('[role="tab"], [role="tablist"]')).toBeNull();
    expect(portal).toContainElement(screen.getByRole("button", { name: "More actions" }));

    await userEvent.click(screen.getByRole("button", { name: "Close pane" }));
    expect(props.api.close).toHaveBeenCalledTimes(1);
  });

  it("positions over the spacer and hides when clipped outside the tab strip", async () => {
    mockRects(340);
    const { container } = renderInHeader();
    const portal = container.querySelector<HTMLElement>(".pane-tab-actions-portal")!;
    expect(portal.style).toMatchObject({
      left: "240px",
      top: "6px",
      width: "56px",
      height: "24px",
      visibility: "",
    });

    mockRects(400);
    act(() => activeChangeHandler?.({ isActive: true }));
    await waitFor(() => {
      expect(portal.style.visibility).toBe("hidden");
      expect(portal.style.pointerEvents).toBe("none");
    });
  });

  it("moves the portal to the new header row on group change", () => {
    vi.useFakeTimers();
    const makeGroup = () => {
      const header = document.createElement("div");
      header.className = "dv-tabs-and-actions-container";
      const tab = document.createElement("div");
      tab.className = "dv-tab";
      header.appendChild(tab);
      document.body.appendChild(header);
      return [header, tab] as const;
    };
    const g1 = makeGroup();
    const g2 = makeGroup();
    try {
      render(<PaneTab {...makeProps()} />, { container: g1[1] });
      expect(g1[0].querySelector(".pane-tab-actions-portal")).toBeInTheDocument();
      const content = g1[1].querySelector(".pane-tab")!;
      g2[1].appendChild(content);
      act(() => {
        groupChangeHandler?.();
        vi.runOnlyPendingTimers();
      });
      expect(g2[0].querySelector(".pane-tab-actions-portal")).toBeInTheDocument();
      expect(g1[0].querySelector(".pane-tab-actions-portal")).toBeNull();
      g1[1].appendChild(content);
    } finally {
      g1[0].remove();
      g2[0].remove();
      vi.useRealTimers();
    }
  });

  it("repositions when a sibling tab changes width or tabs are added/removed", async () => {
    mockRects(300);
    const { container } = render(
      <div className="dv-tabs-and-actions-container">
        <div className="dv-tabs-container" role="tablist">
          <div className="dv-tab sibling-tab" role="tab" aria-label="sibling" />
          <div className="dv-tab target-tab" role="tab" aria-label="claude code">
            <PaneTab {...makeProps()} />
          </div>
        </div>
      </div>,
    );
    const sibling = container.querySelector<HTMLElement>(".sibling-tab")!;
    const tablist = container.querySelector<HTMLElement>(".dv-tabs-container")!;
    const portal = container.querySelector<HTMLElement>(".pane-tab-actions-portal")!;
    expect(observedElements).toContain(sibling);
    expect(portal.style.left).toBe("200px");

    // Sibling grows: target tab shifts right by 40px without resizing itself.
    mockRects(340);
    act(() => {
      resizeCallback?.(
        [{ target: sibling } as unknown as ResizeObserverEntry],
        {} as ResizeObserver,
      );
    });
    await waitFor(() => {
      expect(portal.style.left).toBe("240px");
    });

    // Adding a new sibling tab observes it and repositions; removing unobserves it.
    const added = document.createElement("div");
    added.className = "dv-tab added-tab";
    mockRects(360);
    act(() => {
      tablist.insertBefore(added, sibling);
    });
    await waitFor(() => {
      expect(observedElements).toContain(added);
      expect(portal.style.left).toBe("260px");
    });

    act(() => {
      added.remove();
    });
    await waitFor(() => {
      expect(unobservedElements).toContain(added);
    });
  });
});

function mockSetupRects(slotLeft: number, slotWidth: number, leadingRight: number) {
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.classList.contains("pane-tab-actions-slot")) {
      return { left: 340, top: 26, right: 396, bottom: 50, width: 56, height: 24 } as DOMRect;
    }
    if (this.classList.contains("pane-tab-setup-slot")) {
      return {
        left: slotLeft,
        top: 28,
        right: slotLeft + slotWidth,
        bottom: 46,
        width: slotWidth,
        height: 18,
      } as DOMRect;
    }
    if (this.classList.contains("pane-tab-leading")) {
      return {
        left: 110,
        top: 20,
        right: leadingRight,
        bottom: 56,
        width: leadingRight - 110,
        height: 36,
      } as DOMRect;
    }
    if (this.classList.contains("dv-tabs-container")) {
      return { left: 100, top: 20, right: 420, bottom: 56, width: 320, height: 36 } as DOMRect;
    }
    return { left: 100, top: 20, right: 500, bottom: 56, width: 400, height: 36 } as DOMRect;
  });
}

// #4122 — SetupBadge's button is also portaled out of dockview's role="tab"
// and role="tablist" into .dv-tabs-and-actions-container while keeping its
// label text inside .pane-tab-leading (the tab's aria-labelledby target).
describe("portaled SetupBadge (#4122)", () => {
  it("portals SetupBadge outside role=tab/tablist, keeps label text in aria-labelledby, and preserves click and keyboard activation", async () => {
    session = { ...BASE_SESSION, setupStatus: "failed" };
    mockSetupRects(200, 80, 320);
    const { container } = renderInHeader();
    const tab = screen.getByRole("tab");
    const leading = container.querySelector<HTMLElement>(".pane-tab-leading")!;
    const slot = leading.querySelector<HTMLElement>(".pane-tab-setup-slot")!;
    const portal = container.querySelector<HTMLElement>(".pane-tab-setup-portal")!;
    const badgeButton = screen.getByRole("button", {
      name: "dependency install failed, view the setup log",
    });

    const tablist = screen.getByRole("tablist");
    expect(tab).toHaveAttribute("aria-labelledby", leading.id);
    expectNoNestedInteractive(tablist);
    expect(tab.querySelectorAll("button")).toHaveLength(0);
    expect(tablist.querySelectorAll("button")).toHaveLength(0);
    expect(slot).toHaveTextContent("dependency install failed");
    expect(portal.closest('[role="tab"], [role="tablist"]')).toBeNull();
    expect(portal).toContainElement(badgeButton);

    // Keyboard focus and activation open the setup log modal.
    badgeButton.focus();
    expect(badgeButton).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    const dialog = await waitFor(() => screen.getByRole("dialog"));
    expect(getSessionSetupLog).toHaveBeenCalledWith(session.id);
    expect(portal).not.toContainElement(dialog);

    // Closing the modal restores focus to the portaled button.
    await userEvent.keyboard("{Escape}");
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });
    expect(badgeButton).toHaveFocus();

    // Mouse click also opens the modal, and it stays outside the portal even
    // when the badge slot is clipped and hidden.
    await userEvent.click(badgeButton);
    const reopened = await waitFor(() => screen.getByRole("dialog"));
    expect(getSessionSetupLog).toHaveBeenCalledTimes(2);
    expect(portal).not.toContainElement(reopened);
    mockSetupRects(250, 80, 245);
    act(() => activeChangeHandler?.({ isActive: true }));
    await waitFor(() => {
      expect(portal.style.visibility).toBe("hidden");
      expect(portal.style.pointerEvents).toBe("none");
    });
    expect(reopened).toBeVisible();
  });

  it("positions over the slot, clamps to .pane-tab-leading, and hides when clipped", async () => {
    session = { ...BASE_SESSION, setupStatus: "running" };
    mockSetupRects(200, 80, 320);
    const { container } = renderInHeader();
    const portal = container.querySelector<HTMLElement>(".pane-tab-setup-portal")!;
    expect(portal.style).toMatchObject({
      left: "100px",
      top: "8px",
      width: "80px",
      height: "18px",
      visibility: "",
    });

    // Partially clipped by .pane-tab-leading right edge: clamped to visible width.
    mockSetupRects(200, 80, 245);
    act(() => activeChangeHandler?.({ isActive: true }));
    await waitFor(() => {
      expect(portal.style.width).toBe("45px");
      expect(portal.style.visibility).toBe("");
    });

    // Fully pushed past .pane-tab-leading right edge: hidden.
    mockSetupRects(250, 80, 245);
    act(() => activeChangeHandler?.({ isActive: false }));
    await waitFor(() => {
      expect(portal.style.visibility).toBe("hidden");
      expect(portal.style.pointerEvents).toBe("none");
    });
  });

  it("moves the SetupBadge portal to the new header row on group change", () => {
    vi.useFakeTimers();
    mockSetupRects(200, 80, 320);
    session = { ...BASE_SESSION, setupStatus: "ok" };
    const makeGroup = () => {
      const header = document.createElement("div");
      header.className = "dv-tabs-and-actions-container";
      const tab = document.createElement("div");
      tab.className = "dv-tab";
      header.appendChild(tab);
      document.body.appendChild(header);
      return [header, tab] as const;
    };
    const g1 = makeGroup();
    const g2 = makeGroup();
    try {
      render(<PaneTab {...makeProps()} />, { container: g1[1] });
      expect(g1[0].querySelector(".pane-tab-setup-portal")).toBeInTheDocument();
      const content = g1[1].querySelector(".pane-tab")!;
      g2[1].appendChild(content);
      act(() => {
        groupChangeHandler?.();
        vi.runOnlyPendingTimers();
      });
      expect(g2[0].querySelector(".pane-tab-setup-portal")).toBeInTheDocument();
      expect(g1[0].querySelector(".pane-tab-setup-portal")).toBeNull();
      g1[1].appendChild(content);
    } finally {
      g1[0].remove();
      g2[0].remove();
      vi.useRealTimers();
    }
  });
});
