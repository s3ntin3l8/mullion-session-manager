// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PaneActionsMenu } from "./PaneActionsMenu.js";
import { api } from "./api/index.js";
import type { DockviewApi, DockviewPanelApi } from "dockview";
import type { Session, Project } from "./api/index.js";
import type { TerminalPaneParams } from "./TerminalPane.js";
import {
  flushRaf,
  installFakeVisualViewport,
  uninstallFakeVisualViewport,
} from "./test/fakeVisualViewport.js";
import { stubPxWidth } from "./test/appHarness.js";
import { clearHeaderSplitHidden, setHeaderSplitHidden } from "./lib/paneHeaderSplit.js";

// Code review finding on PR #613 — PaneActionsMenu is now a standalone
// component (api/params/containerApi/onRename/triggerClassName, not
// IDockviewPanelHeaderProps) reused by both PaneTab.tsx's desktop tab strip
// and the phone session switcher (MobileSessionBar.tsx). PaneTab.test.tsx already exercises its
// full behavior (kill-arm, focus management, promote, timeline) through
// PaneTab — this file covers it as the standalone contract both callers
// actually depend on: the trigger's own accessibility attributes, the
// `onRename` callback wiring (PaneTab and the phone switcher each own a
// different rename UI — see PaneActionsMenu.tsx's own comment on why), and
// the non-terminal-panel (`params: undefined`) case the phone switcher hits for
// every non-session panel in `dockviewApi.panels`.
const balanceSiblingsOf = vi.fn();
// Untyped (no inline implementation, unlike a `vi.fn(() => true)` initial
// value would give it) so the `(...args) => fn(...args)` spread wrapper
// below type-checks the same way balanceSiblingsOf's own does — an
// initial implementation narrows vi.fn's inferred signature to that
// implementation's own arity, which a spread call can't satisfy. Defaults
// to eligible via beforeEach's own `.mockReturnValue(true)` below, so the
// existing click-through tests don't each have to opt back in — the
// dedicated "disabled" describe block overrides it per-test.
const canBalanceSiblingsOf = vi.fn();
const otherTiledGroups = vi.fn();
let layoutModeSetting = "desktop";

vi.mock("./panelUtils.js", () => ({
  openTimelinePanel: vi.fn(),
  openBrowserPanePanel: vi.fn(),
  openOrFocusSessionPanel: vi.fn(),
  balanceSiblingsOf: (...args: unknown[]) => balanceSiblingsOf(...args),
  canBalanceSiblingsOf: (...args: unknown[]) => canBalanceSiblingsOf(...args),
  otherTiledGroups: (...args: unknown[]) => otherTiledGroups(...args),
}));

vi.mock("./api/index.js", () => ({
  api: {
    getProjectGitBranches: vi.fn(),
    listQueuedPrompts: vi.fn().mockResolvedValue({ messages: [] }),
  },
}));

let session: Session;
let projects: Project[];
let promoteSessionMock: ReturnType<typeof vi.fn>;
// Issue: narrow headers overflow — "Split right"/"Split down" (a fallback
// for PaneHeaderActions.tsx's own header-level buttons, which hide entirely
// below a certain group width) read this off the store.
const requestSplit = vi.fn();
// #719 — per-session mute. Mocked so the mute-item test can assert on the
// toggle call; `mutedSessionIds` is mutable so the label reflects mute state.
const toggleSessionMute = vi.fn();
let mutedSessionIds: number[] = [];
// Stable spies for the kill path: the store's deleteSession and the
// app-wide failure channel (store/slices/toasts.ts).
const deleteSession = vi.fn();
const reportError = vi.fn();
// Extra store sessions (children of `session`) for the cascade-kill tests.
let extraSessions: Session[] = [];

function storeState() {
  return {
    sessions: [session, ...extraSessions],
    projects,
    deleteSession,
    theme: "dark",
    settings: {
      sessions: { confirmBeforeKill: false },
      layoutMode: layoutModeSetting,
    },
    promoteSession: promoteSessionMock,
    declinePromote: vi.fn().mockResolvedValue(undefined),
    requestSplit,
    mutedSessionIds,
    toggleSessionMute,
    reportError,
  };
}

vi.mock("./store/index.js", () => {
  const useDashboardStore = (selector: (s: unknown) => unknown) => selector(storeState());
  useDashboardStore.getState = () => storeState();
  return { useDashboardStore };
});

const BASE_SESSION: Session = {
  id: 1,
  projectId: 1,
  parentSessionId: null,
  name: "claude code",
  nameLocked: true,
  command: "claude code",
  cwd: null,
  env: null,
  liveCwd: null,
  previewBranch: null,
  kind: "terminal",
  status: "active",
  // Issue #1727 — the session's host: the raw column (null = inherits
  // its project's) and the resolved one the host badge shows.
  hostId: null,
  resolvedHostId: "local",
  // Issue #1852 — the placement decision's own words; null when
  // nothing was decided here (a test session's default).
  placementReason: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  lastAttachedAt: "2026-01-01T00:00:00.000Z",
  alive: true,
  subscriberCount: 1,
  activity: "idle",
  lastActivityAt: Date.now(),
  attention: false,
  attentionAt: null,
  lastTitle: null,
  gateState: "idle",
  gates: [],
  gatePrompt: null,
  promoteState: "idle",
  promoteSummary: null,
  promoteSuggestedBaseRef: null,
  permissionState: "idle",
  planState: "idle",
  errorState: "idle",
  endedReason: null,
  liveBranch: null,
  exitCode: null,
  attentionKind: null,
  errorDetail: null,
  lastAssistantMessage: null,
  currentTodo: null,
  compactState: "idle",
  subagentCount: 0,
  subagents: [],
  elicitationState: "idle",
  elicitationServer: null,
  lastTurnEndedAt: null,
  stateRestored: true,
  staleHooks: false,
  restoredVersion: null,
  sessionStatus: "idle",
  sessionStatusSeverity: "dormant",
  sessionStatusDetail: null,
  hookEmits: [],
  pendingDevServerPort: null,
  outstandingBackgroundTasks: [],
  sessionStatusAttentionRequired: false,
};

function makeApi(overrides: Partial<DockviewPanelApi> = {}): DockviewPanelApi {
  return {
    id: "session-1",
    title: "claude code",
    close: vi.fn(),
    ...overrides,
  } as unknown as DockviewPanelApi;
}

const CONTAINER_API = { __marker: "containerApi" } as unknown as DockviewApi;

beforeEach(() => {
  session = { ...BASE_SESSION };
  projects = [];
  promoteSessionMock = vi.fn();
  requestSplit.mockClear();
  toggleSessionMute.mockClear();
  extraSessions = [];
  deleteSession.mockReset();
  deleteSession.mockResolvedValue(undefined);
  reportError.mockClear();
  mutedSessionIds = [];
  canBalanceSiblingsOf.mockClear();
  canBalanceSiblingsOf.mockReturnValue(true);
  otherTiledGroups.mockReset();
  otherTiledGroups.mockReturnValue([]);
  layoutModeSetting = "desktop";
});

describe("PaneActionsMenu", () => {
  it("renders the trigger with the caller's own className and accessible attributes", () => {
    render(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="mobile-tab-btn"
      />,
    );

    const trigger = screen.getByTitle("More…");
    expect(trigger).toHaveClass("mobile-tab-btn");
    expect(trigger).toHaveAttribute("aria-label", "More actions");
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("opens the menu on click and flips aria-expanded", async () => {
    const user = userEvent.setup();
    render(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="pane-tab-btn"
      />,
    );

    const trigger = screen.getByTitle("More…");
    await user.click(trigger);

    expect(screen.getByRole("menu")).toBeInTheDocument();
    expect(trigger).toHaveAttribute("aria-expanded", "true");
  });

  it("invokes the onRename callback (not an internal rename UI) and closes the menu", async () => {
    const user = userEvent.setup();
    const onRename = vi.fn();
    render(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={onRename}
        triggerClassName="pane-tab-btn"
      />,
    );

    await user.click(screen.getByTitle("More…"));
    await user.click(screen.getByText("Rename"));

    expect(onRename).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("closes the pane via the passed-in api.close(), not a resolved panel handle", async () => {
    const user = userEvent.setup();
    const closeSpy = vi.fn();
    render(
      <PaneActionsMenu
        api={makeApi({ close: closeSpy })}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="pane-tab-btn"
      />,
    );

    await user.click(screen.getByTitle("More…"));
    await user.click(screen.getByText("Kill session"));

    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  // #3053 — a fold half's header has no "x": its menu closes the pane.
  it("offers Close pane above Kill session only when given onClose, and leaves the session running", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const { rerender } = render(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="half-header-btn"
        onClose={onClose}
      />,
    );

    await user.click(screen.getByTitle("More…"));
    const items = screen.getAllByRole("menuitem").map((i) => i.textContent);
    const close = items.indexOf("Close pane");
    expect(close).toBeGreaterThanOrEqual(0);
    expect(close).toBeLessThan(items.findIndex((t) => t?.startsWith("Kill session")));
    await user.click(screen.getByRole("menuitem", { name: "Close pane" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(deleteSession).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    // A tab strip has its own "x": no Close pane there.
    rerender(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="pane-tab-btn"
      />,
    );
    await user.click(screen.getByTitle("More…"));
    expect(screen.queryByRole("menuitem", { name: "Close pane" })).toBeNull();
  });

  // Issue: narrow headers overflow — fallback for PaneHeaderActions.tsx's
  // own split-right/split-down buttons, which hide entirely below a certain
  // group width; this menu item is what keeps split reachable from a pane
  // that's narrow enough to need it.
  describe("Split right/down", () => {
    it("calls requestSplit with the passed-in api.id and 'right', closing the menu", async () => {
      const user = userEvent.setup();
      render(
        <PaneActionsMenu
          api={makeApi({ id: "session-42" })}
          params={{ sessionId: session.id }}
          containerApi={CONTAINER_API}
          onRename={vi.fn()}
          triggerClassName="pane-tab-btn"
        />,
      );

      await user.click(screen.getByTitle("More…"));
      await user.click(screen.getByText("Split right"));

      expect(requestSplit).toHaveBeenCalledWith("session-42", "right", 1);
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    });

    it("calls requestSplit with the passed-in api.id and 'below'", async () => {
      const user = userEvent.setup();
      render(
        <PaneActionsMenu
          api={makeApi({ id: "session-42" })}
          params={{ sessionId: session.id }}
          containerApi={CONTAINER_API}
          onRename={vi.fn()}
          triggerClassName="pane-tab-btn"
        />,
      );

      await user.click(screen.getByTitle("More…"));
      await user.click(screen.getByText("Split down"));

      expect(requestSplit).toHaveBeenCalledWith("session-42", "below", 1);
    });
  });

  // Manual repair for the fold/unfold pane-skew bug — offered from every
  // panel type (no `session` gate), since it acts on
  // the whole tiled grid rather than this specific pane.
  describe("Move between panes (tablet only)", () => {
    const openMenu = async (apiOverrides: Partial<DockviewPanelApi> = {}) => {
      const user = userEvent.setup();
      render(
        <PaneActionsMenu
          api={makeApi(apiOverrides)}
          params={undefined}
          containerApi={CONTAINER_API}
          onRename={vi.fn()}
          triggerClassName="pane-tab-btn"
        />,
      );
      await user.click(screen.getByTitle("More…"));
      return user;
    };
    const ownGroup = { id: "g1", panels: [{}, {}], api: { location: { type: "grid" } } };
    // 750px: the tablet tier, still presented as a grid (#3214).
    const useGridTablet = () => {
      layoutModeSetting = "auto";
      stubPxWidth(750);
    };
    afterEach(() => vi.unstubAllGlobals());

    it("offers one 'Move to other pane' for a single target and moves into it", async () => {
      useGridTablet();
      const target = { id: "g2" };
      otherTiledGroups.mockReturnValue([{ group: target, number: 2 }]);
      const moveTo = vi.fn();
      const user = await openMenu({ group: ownGroup, moveTo } as never);
      await user.click(screen.getByText("Move to other pane"));
      expect(moveTo).toHaveBeenCalledWith({ group: target });
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    });

    it("numbers the targets when there are several", async () => {
      useGridTablet();
      otherTiledGroups.mockReturnValue([
        { group: { id: "g2" }, number: 2 },
        { group: { id: "g3" }, number: 3 },
      ]);
      await openMenu({ group: ownGroup, moveTo: vi.fn() } as never);
      expect(screen.getByText("Move to pane 2")).toBeInTheDocument();
      expect(screen.getByText("Move to pane 3")).toBeInTheDocument();
    });

    it("splits a tab out into a new pane to the right when its group has several tabs", async () => {
      useGridTablet();
      const moveTo = vi.fn();
      const user = await openMenu({ group: ownGroup, moveTo } as never);
      await user.click(screen.getByText("Move to new pane"));
      expect(moveTo).toHaveBeenCalledWith({ group: ownGroup, position: "right" });
    });

    it("hides 'Move to new pane' for a group's only tab", async () => {
      useGridTablet();
      await openMenu({
        group: { id: "g1", panels: [{}], api: { location: { type: "grid" } } },
        moveTo: vi.fn(),
      } as never);
      expect(screen.queryByText("Move to new pane")).toBeNull();
    });

    it("hides 'Move to new pane' for a floating group", async () => {
      useGridTablet();
      await openMenu({
        group: { id: "g1", panels: [{}, {}], api: { location: { type: "floating" } } },
        moveTo: vi.fn(),
      } as never);
      expect(screen.queryByText("Move to new pane")).toBeNull();
    });

    it("offers neither in the two halves (the tablet override)", async () => {
      layoutModeSetting = "tablet";
      otherTiledGroups.mockReturnValue([{ group: { id: "g2" }, number: 2 }]);
      await openMenu({ group: ownGroup, moveTo: vi.fn() } as never);
      expect(screen.queryByText("Move to other pane")).toBeNull();
      expect(screen.queryByText("Move to new pane")).toBeNull();
    });

    it("offers neither off tablet", async () => {
      otherTiledGroups.mockReturnValue([{ group: { id: "g2" }, number: 2 }]);
      await openMenu({ group: ownGroup, moveTo: vi.fn() } as never);
      expect(screen.queryByText("Move to other pane")).toBeNull();
      expect(screen.queryByText("Move to new pane")).toBeNull();
    });
  });

  describe("Reset pane sizes", () => {
    it("calls balanceSiblingsOf with the containerApi and the pane's own group id, closing the menu", async () => {
      const user = userEvent.setup();
      balanceSiblingsOf.mockClear();
      render(
        <PaneActionsMenu
          api={makeApi({ id: "session-42", group: { id: "g7" } } as never)}
          params={{ sessionId: session.id }}
          containerApi={CONTAINER_API}
          onRename={vi.fn()}
          triggerClassName="pane-tab-btn"
        />,
      );

      await user.click(screen.getByTitle("More…"));
      await user.click(screen.getByText("Reset pane sizes"));

      expect(balanceSiblingsOf).toHaveBeenCalledWith(CONTAINER_API, "g7");
      expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    });

    it("is still offered on a panel with no resolvable session", async () => {
      const user = userEvent.setup();
      render(
        <PaneActionsMenu
          api={makeApi({ id: "timeline-1", group: { id: "g7" } } as never)}
          params={undefined}
          containerApi={CONTAINER_API}
          onRename={vi.fn()}
          triggerClassName="pane-tab-btn"
        />,
      );

      await user.click(screen.getByTitle("More…"));

      expect(screen.getByText("Reset pane sizes")).toBeInTheDocument();
    });

    // Independent code review — canBalanceSiblingsOf shares
    // balanceSiblingsOf's own guards (no siblings in the row/column, or a
    // maximized layout), so the menu item disables itself
    // instead of staying clickable-but-silently-inert when there's nothing
    // to redistribute.
    it("disables itself with an explanatory title when canBalanceSiblingsOf is false", async () => {
      canBalanceSiblingsOf.mockReturnValue(false);
      balanceSiblingsOf.mockClear();
      const user = userEvent.setup();
      render(
        <PaneActionsMenu
          api={makeApi({ id: "session-42", group: { id: "g7" } } as never)}
          params={{ sessionId: session.id }}
          containerApi={CONTAINER_API}
          onRename={vi.fn()}
          triggerClassName="pane-tab-btn"
        />,
      );

      await user.click(screen.getByTitle("More…"));
      const item = screen.getByText("Reset pane sizes").closest("button");

      // aria-disabled, not the native `disabled` attribute — issue #1106:
      // a disabled button can't reliably carry the explanatory title.
      expect(item).toHaveAttribute("aria-disabled", "true");
      expect(item).not.toBeDisabled();
      expect(item).toHaveAttribute(
        "title",
        "No neighbouring panes in this row or column to balance",
      );

      await user.click(item!);

      expect(balanceSiblingsOf).not.toHaveBeenCalled();
    });
  });

  // The phone switcher renders this for any tiled panel, not
  // just terminal ones — a github/git/timeline/browser panel has no plain
  // `sessionId` at all (timeline's params carry `sessionIds`, plural).
  // Hermes review, PR #613 — Rename and Kill must be GATED on session, not
  // just left to silently no-op: ungated, Rename opened an input whose
  // commit silently discarded the typed name, and Kill was a no-op button
  // that looked destructive but did nothing. "Reset pane sizes" is
  // session-independent by design.
  describe("panel with no resolvable session (non-terminal panel)", () => {
    it("hides Rename, the kill divider, and Kill session — shows only Reset pane sizes", async () => {
      const user = userEvent.setup();
      render(
        <PaneActionsMenu
          api={makeApi()}
          params={undefined as TerminalPaneParams | undefined}
          containerApi={CONTAINER_API}
          onRename={vi.fn()}
          triggerClassName="pane-tab-btn"
        />,
      );

      await user.click(screen.getByTitle("More…"));

      expect(screen.queryByText("Rename")).not.toBeInTheDocument();
      expect(screen.queryByText("Kill session")).not.toBeInTheDocument();
      // Split is meaningless without a resolvable session — same gate as
      // Rename/Kill above.
      expect(screen.queryByText("Split right")).not.toBeInTheDocument();
      expect(screen.queryByText("Split down")).not.toBeInTheDocument();
      expect(screen.queryByText("Move (drag tab)")).not.toBeInTheDocument();
      expect(screen.getAllByRole("menuitem").map((el) => el.textContent)).toEqual([
        "Reset pane sizes",
      ]);
    });

    it("hides View timeline, Open browser, and Promote to worktree", async () => {
      const user = userEvent.setup();
      render(
        <PaneActionsMenu
          api={makeApi()}
          params={undefined as TerminalPaneParams | undefined}
          containerApi={CONTAINER_API}
          onRename={vi.fn()}
          triggerClassName="pane-tab-btn"
        />,
      );

      await user.click(screen.getByTitle("More…"));

      expect(screen.queryByText("View timeline")).not.toBeInTheDocument();
      expect(screen.queryByText("Open browser")).not.toBeInTheDocument();
      expect(screen.queryByText("Promote to worktree…")).not.toBeInTheDocument();
    });
  });

  it("opens the QueuedPromptsModal for agent sessions and hides the item for plain shells", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="pane-tab-btn"
      />,
    );

    await user.click(screen.getByTitle("More…"));
    expect(screen.queryByRole("menuitem", { name: "Queue prompt…" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");

    session = { ...BASE_SESSION, hookEmits: ["stop"], canQueuePrompts: false };
    rerender(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="pane-tab-btn"
      />,
    );
    await user.click(screen.getByTitle("More…"));
    expect(screen.queryByRole("menuitem", { name: "Queue prompt…" })).not.toBeInTheDocument();
    await user.keyboard("{Escape}");

    session = { ...BASE_SESSION, hookEmits: ["stop"], canQueuePrompts: true };
    rerender(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="pane-tab-btn"
      />,
    );

    await user.click(screen.getByTitle("More…"));
    await user.click(screen.getByRole("menuitem", { name: "Queue prompt…" }));
    expect(await screen.findByRole("dialog", { name: "Queue prompt" })).toBeInTheDocument();
  });

  // Real HTTP call inside PromoteDialog's own effect — not this component's
  // concern, just needs to not blow up when the item is clicked.
  it("opens the PromoteDialog on Promote to worktree", async () => {
    projects = [
      {
        id: session.projectId,
        name: "mullion",
        cwd: "/home/x/mullion",
        hostId: "local",
        placement: "pinned",
        hostCwds: {},
        devServerUrl: null,
        detectedDevServerPort: null,
        currentBranch: "main",
        autoFetch: null,
        ruleFiles: [],
        defaultAgent: null,
        defaultReviewAgent: null,
        mergeOnApprove: null,
        pushTaskBranchOnFailure: false,
        autoApprove: null,
        allowCrossProjectSpawn: null,
        maxAutoReturnRounds: null,
        autoClaim: null,
        maxConcurrentTasks: null,
        conventionalCommitTitles: null,
        autoTagRelease: null,
        injectAgentGuide: null,
        injectProjectBriefing: null,
        injectWorkflowConventions: null,
        suppressConventionsInjectionAfterScaffold: null,
        conventionsHash: null,
        conventionsDrifted: false,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    vi.mocked(api.getProjectGitBranches).mockResolvedValue({
      branches: [{ name: "main", isCurrent: true }],
      remoteBranches: [],
      worktrees: [],
    });
    const user = userEvent.setup();
    render(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="pane-tab-btn"
      />,
    );

    await user.click(screen.getByTitle("More…"));
    await user.click(screen.getByText("Promote to worktree…"));

    expect(screen.getByText("Base ref")).toBeInTheDocument();
  });

  // 3a — a promote used to just kill the source pane with nothing visibly
  // replacing it (the new session only ever showed up in the sidebar after
  // its own next refresh). This pane's own session IS the one promote
  // kills, so on success it must close itself and hand off to the
  // replacement, not go quietly dead.
  it("closes this pane and opens the replacement session's panel once promote succeeds", async () => {
    projects = [
      {
        id: session.projectId,
        name: "mullion",
        cwd: "/home/x/mullion",
        hostId: "local",
        placement: "pinned",
        hostCwds: {},
        devServerUrl: null,
        detectedDevServerPort: null,
        currentBranch: "main",
        autoFetch: null,
        ruleFiles: [],
        defaultAgent: null,
        defaultReviewAgent: null,
        mergeOnApprove: null,
        pushTaskBranchOnFailure: false,
        autoApprove: null,
        allowCrossProjectSpawn: null,
        maxAutoReturnRounds: null,
        autoClaim: null,
        maxConcurrentTasks: null,
        conventionalCommitTitles: null,
        autoTagRelease: null,
        injectAgentGuide: null,
        injectProjectBriefing: null,
        injectWorkflowConventions: null,
        suppressConventionsInjectionAfterScaffold: null,
        conventionsHash: null,
        conventionsDrifted: false,
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    vi.mocked(api.getProjectGitBranches).mockResolvedValue({
      branches: [{ name: "main", isCurrent: true }],
      remoteBranches: [],
      worktrees: [],
    });
    const newSession = { ...session, id: 999, cwd: "/home/x/mullion/.mullion-worktrees/x" };
    promoteSessionMock.mockResolvedValue(newSession);
    const { openOrFocusSessionPanel } = await import("./panelUtils.js");
    const paneApi = makeApi();
    const user = userEvent.setup();
    render(
      <PaneActionsMenu
        api={paneApi}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="pane-tab-btn"
      />,
    );

    await user.click(screen.getByTitle("More…"));
    await user.click(screen.getByText("Promote to worktree…"));
    await screen.findByText("Base ref");
    await user.click(screen.getByText("Create worktree"));

    await vi.waitFor(() => expect(promoteSessionMock).toHaveBeenCalled());
    expect(paneApi.close).toHaveBeenCalled();
    expect(openOrFocusSessionPanel).toHaveBeenCalledWith(
      CONTAINER_API,
      newSession,
      { tier: "desktop" },
      projects,
    );
  });
});

// #719 — per-session mute toggle in the overflow menu.
// #3214 — the whole item list per presentation: split entries only while the
// pane's header hides its own split buttons, and no grid actions (split, move,
// reset sizes, a browser pane) in the two halves or on the phone.
describe("PaneActionsMenu — items per layout (#3214)", () => {
  const GROUP = { id: "g-3214", panels: [{}], api: { location: { type: "grid" } } };

  async function itemLabels(onClose?: () => void) {
    projects = [{ id: 1 } as Project];
    const user = userEvent.setup();
    render(
      <PaneActionsMenu
        api={makeApi({ id: "session-1", group: GROUP } as never)}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        onClose={onClose}
        triggerClassName="pane-tab-btn"
      />,
    );
    await user.click(screen.getByTitle("More…"));
    return screen.getAllByRole("menuitem").map((el) => el.textContent);
  }

  afterEach(() => clearHeaderSplitHidden(GROUP.id));

  it("grid, header split buttons showing: no split entries", async () => {
    setHeaderSplitHidden(GROUP.id, false);
    expect(await itemLabels()).toEqual([
      "Rename↵",
      "Reset pane sizes",
      "View timeline",
      "Open browser",
      "Ask in side session…",
      "Continue in…",
      "Promote to worktree…",
      "Mute notifications",
      "Kill session",
    ]);
  });

  it("grid, header split buttons hidden: the split entries are the fallback", async () => {
    setHeaderSplitHidden(GROUP.id, true);
    expect(await itemLabels()).toEqual([
      "Rename↵",
      "Split right",
      "Split down",
      "Reset pane sizes",
      "View timeline",
      "Open browser",
      "Ask in side session…",
      "Continue in…",
      "Promote to worktree…",
      "Mute notifications",
      "Kill session",
    ]);
  });

  it("the two halves: no grid actions, Close pane kept", async () => {
    layoutModeSetting = "tablet";
    setHeaderSplitHidden(GROUP.id, true);
    otherTiledGroups.mockReturnValue([{ group: { id: "g2" }, number: 2 }]);
    expect(await itemLabels(vi.fn())).toEqual([
      "Rename↵",
      "View timeline",
      "Ask in side session…",
      "Continue in…",
      "Promote to worktree…",
      "Mute notifications",
      "Close pane",
      "Kill session",
    ]);
  });

  it("the phone: no grid actions", async () => {
    layoutModeSetting = "phone";
    setHeaderSplitHidden(GROUP.id, true);
    expect(await itemLabels()).toEqual([
      "Rename↵",
      "View timeline",
      "Ask in side session…",
      "Continue in…",
      "Promote to worktree…",
      "Mute notifications",
      "Kill session",
    ]);
  });

  // #3370 — the entry follows the band, not the presentation: rails-full
  // presents a grid but has the rail's Browser view, so no entry there.
  it.each([
    [1400, "desktop", true],
    [1200, "desktop-narrow", true],
    [900, "rails-halves", false],
    [750, "rails-full", false],
    [500, "phone", false],
  ])("at %ipx (%s) Open browser shown: %s", async (width, _band, shown) => {
    layoutModeSetting = "auto";
    stubPxWidth(width);
    try {
      setHeaderSplitHidden(GROUP.id, false);
      const labels = await itemLabels();
      expect(labels.includes("Open browser")).toBe(shown);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("never lists Move (drag tab)", async () => {
    expect(await itemLabels()).not.toContain("Move (drag tab)");
  });
});

describe("PaneActionsMenu — mute notifications (#719)", () => {
  it("offers 'Mute notifications' and toggles the session on click", async () => {
    const user = userEvent.setup();
    render(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="pane-tab-btn"
      />,
    );

    await user.click(screen.getByTitle("More…"));
    const muteItem = screen.getByText("Mute notifications");
    await user.click(muteItem);

    expect(toggleSessionMute).toHaveBeenCalledWith(session.id);
    // closeMenuAfterAction closes the menu after the toggle.
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("labels the item 'Unmute notifications' and toggles when already muted", async () => {
    mutedSessionIds = [session.id];
    const user = userEvent.setup();
    render(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="pane-tab-btn"
      />,
    );

    await user.click(screen.getByTitle("More…"));
    const unmuteItem = screen.getByText("Unmute notifications");
    await user.click(unmuteItem);

    expect(toggleSessionMute).toHaveBeenCalledWith(session.id);
  });
});

describe("PaneActionsMenu — viewport-bottom flip", () => {
  it("flips the menu above a trigger near the bottom of the viewport", async () => {
    render(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="mobile-tab-btn"
      />,
    );
    const trigger = screen.getByTitle("More…");
    // jsdom's innerHeight is 768: a trigger at y=700..744 with a 300px menu
    // below it would end at 1048.
    trigger.getBoundingClientRect = () =>
      ({ top: 700, bottom: 744, left: 300, right: 344, width: 44, height: 44 }) as DOMRect;
    const original = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.getAttribute("role") === "menu") {
        return {
          top: 748,
          bottom: 1048,
          left: 130,
          right: 344,
          width: 214,
          height: 300,
        } as DOMRect;
      }
      return original.call(this);
    };
    try {
      await userEvent.setup().click(trigger);
      const menu = screen.getByRole("menu");
      expect(menu.style.top).toBe(`${700 - 4 - 300}px`);
      expect(menu.style.overflowY).toBe("auto");
    } finally {
      HTMLElement.prototype.getBoundingClientRect = original;
    }
  });
});

// Issue #1399 — since #1398 the trigger moves with the iOS visual viewport
// when it pans with the keyboard open; the portaled menu must follow it, and
// the clamp/flip layout effect must re-run against the new position.
describe("PaneActionsMenu — visual-viewport pan (issue #1399)", () => {
  function renderMenu() {
    render(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="pane-tab-btn"
      />,
    );
    return screen.getByTitle("More…");
  }

  // A 300px-tall menu measured wherever its inline `top` currently puts it.
  function stubMenuRect() {
    const original = HTMLElement.prototype.getBoundingClientRect;
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      if (this.getAttribute("role") === "menu") {
        const top = parseFloat(this.style.top) || 0;
        return {
          top,
          bottom: top + 300,
          left: 130,
          right: 344,
          width: 214,
          height: 300,
        } as DOMRect;
      }
      return original.call(this);
    };
    return () => {
      HTMLElement.prototype.getBoundingClientRect = original;
    };
  }

  it("re-anchors the open menu under the trigger's moved rect", async () => {
    const vv = installFakeVisualViewport();
    const restore = stubMenuRect();
    try {
      const trigger = renderMenu();
      let triggerTop = 10;
      trigger.getBoundingClientRect = () =>
        ({ top: triggerTop, bottom: triggerTop + 20, left: 300, right: 344 }) as DOMRect;
      await userEvent.setup().click(trigger);
      const menu = screen.getByRole("menu");
      expect(menu.style.top).toBe("34px");

      triggerTop = 150;
      await act(async () => {
        vv.panTo(140);
        await flushRaf();
      });
      expect(menu.style.top).toBe("174px");
    } finally {
      restore();
      uninstallFakeVisualViewport();
    }
  });

  it("re-anchors the open menu on a window resize", async () => {
    const restore = stubMenuRect();
    try {
      const trigger = renderMenu();
      let triggerTop = 10;
      trigger.getBoundingClientRect = () =>
        ({ top: triggerTop, bottom: triggerTop + 20, left: 300, right: 344 }) as DOMRect;
      await userEvent.setup().click(trigger);
      const menu = screen.getByRole("menu");
      expect(menu.style.top).toBe("34px");

      triggerTop = 150;
      await act(async () => {
        window.dispatchEvent(new Event("resize"));
        await flushRaf();
      });
      expect(menu.style.top).toBe("174px");
    } finally {
      restore();
    }
  });

  it("re-applies the viewport-bottom flip after a reposition", async () => {
    const vv = installFakeVisualViewport();
    const restore = stubMenuRect();
    try {
      const trigger = renderMenu();
      let triggerTop = 10;
      trigger.getBoundingClientRect = () =>
        ({ top: triggerTop, bottom: triggerTop + 44, left: 300, right: 344 }) as DOMRect;
      await userEvent.setup().click(trigger);
      const menu = screen.getByRole("menu");
      expect(menu.style.top).toBe("58px");

      // jsdom's innerHeight is 768: a menu dropped below y=744 would end at
      // 1048, so it has to flip above the trigger instead.
      triggerTop = 700;
      await act(async () => {
        vv.resizeTo(500);
        await flushRaf();
      });
      expect(menu.style.top).toBe(`${700 - 4 - 300}px`);
    } finally {
      restore();
      uninstallFakeVisualViewport();
    }
  });

  // Issue #1402 — innerHeight 800 would not flip a menu ending at 528, and
  // would clamp a flip to y=8. The visible region here is [100, 500].
  it("flips against the visible viewport, not innerHeight", async () => {
    installFakeVisualViewport(400, 100);
    const originalInnerHeight = window.innerHeight;
    Object.defineProperty(window, "innerHeight", { value: 800, configurable: true });
    const restore = stubMenuRect();
    try {
      const trigger = renderMenu();
      trigger.getBoundingClientRect = () =>
        ({ top: 180, bottom: 224, left: 300, right: 344, width: 44, height: 44 }) as DOMRect;
      await userEvent.setup().click(trigger);
      const menu = screen.getByRole("menu");
      // Menu would start at 228 and run to 528, past the visible bottom (492).
      // Flipping above the trigger (180 - 4 - 300) is above the visible top,
      // so the clamp is offsetTop + margin, not the layout-viewport margin.
      expect(menu.style.top).toBe("108px");
      expect(menu.style.maxHeight).toBe("384px");
    } finally {
      restore();
      uninstallFakeVisualViewport();
      Object.defineProperty(window, "innerHeight", {
        value: originalInnerHeight,
        configurable: true,
      });
    }
  });

  // The trigger itself is past the visible bottom, so the flip lands below
  // visible.top + margin. A cap of visible.height - 2*margin (384) would
  // leave this 300px menu running past the keyboard; the cap has to start
  // from the resolved top.
  it("caps a flipped menu from its resolved top, not the visible height", async () => {
    installFakeVisualViewport(400, 100);
    const restore = stubMenuRect();
    try {
      const trigger = renderMenu();
      trigger.getBoundingClientRect = () =>
        ({ top: 560, bottom: 580, left: 300, right: 344, width: 44, height: 20 }) as DOMRect;
      await userEvent.setup().click(trigger);
      const menu = screen.getByRole("menu");
      expect(menu.style.top).toBe("256px");
      expect(menu.style.maxHeight).toBe("236px");
    } finally {
      restore();
      uninstallFakeVisualViewport();
    }
  });
});

// Audit finding 11 — the pane-overflow kill closed the pane FIRST and
// then logged the failure to the console only. The pane is already gone
// by then, so the console was the only place the failure could surface:
// the user was told nothing while the session kept running on the host.
describe("failed kill (audit finding 11)", () => {
  it("reports the failure to the user", async () => {
    deleteSession.mockRejectedValue(new Error("the host said no"));
    const user = userEvent.setup();
    render(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="pane-tab-btn"
      />,
    );

    await user.click(screen.getByTitle("More…"));
    await user.click(screen.getByText("Kill session"));

    await waitFor(() => {
      expect(reportError).toHaveBeenCalledWith(
        "Could not kill the session.",
        expect.stringContaining("the host said no"),
      );
    });
  });

  it("reports nothing when the kill succeeds", async () => {
    const user = userEvent.setup();
    render(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="pane-tab-btn"
      />,
    );

    await user.click(screen.getByTitle("More…"));
    await user.click(screen.getByText("Kill session"));

    await waitFor(() => {
      expect(deleteSession).toHaveBeenCalledWith(session.id);
    });
    expect(reportError).not.toHaveBeenCalled();
  });
});

// #3054 — under a coarse pointer the menu is a bottom sheet: the same items
// as rows of at least 44px (styles/terminal.css), portaled to the body so no
// tab strip or phone session sheet clips it. A fine pointer keeps the popover.
describe("PaneActionsMenu -> touch sheet (#3054)", () => {
  function stubPointer(coarse: boolean) {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: coarse && query === "(pointer: coarse)",
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
  }

  function renderMenu(onRename = vi.fn()) {
    render(
      <div data-testid="tab-strip" style={{ overflow: "hidden" }}>
        <PaneActionsMenu
          api={makeApi({ id: "session-42" })}
          params={{ sessionId: session.id }}
          containerApi={CONTAINER_API}
          onRename={onRename}
          triggerClassName="mobile-tab-btn"
        />
      </div>,
    );
    return onRename;
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens as a sheet of menu rows outside the trigger's container under a coarse pointer", async () => {
    stubPointer(true);
    const user = userEvent.setup();
    renderMenu();

    const trigger = screen.getByRole("button", { name: "More actions" });
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    await user.click(trigger);

    const sheet = screen.getByRole("dialog", { name: "claude code actions" });
    expect(sheet).toHaveClass("mobile-session-sheet", "pane-actions-sheet");
    expect(screen.getByTestId("tab-strip")).not.toContainElement(sheet);
    const menu = within(sheet).getByRole("menu", { name: "claude code actions" });
    expect(menu).toHaveClass("pane-actions-sheet-menu");
    expect(within(menu).getByRole("menuitem", { name: /Rename/ })).toHaveClass(
      "pane-tab-overflow-item",
    );
    expect(document.querySelector(".pane-tab-overflow-menu")).toBeNull();
  });

  it("an item acts and closes the sheet; the close button and Escape close it too", async () => {
    stubPointer(true);
    const user = userEvent.setup();
    renderMenu();

    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: /Split right/ }));
    expect(requestSplit).toHaveBeenCalledWith("session-42", "right", 1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("button", { name: "Close pane actions" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("arrow keys move between the sheet's items", async () => {
    stubPointer(true);
    const user = userEvent.setup();
    renderMenu();

    await user.click(screen.getByRole("button", { name: "More actions" }));
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    items[0]!.focus();
    await user.keyboard("{ArrowDown}");
    expect(items[1]).toHaveFocus();
    await user.keyboard("{End}");
    expect(items[items.length - 1]).toHaveFocus();
  });

  it("Rename hands focus to the rename field instead of back to the trigger", async () => {
    stubPointer(true);
    const user = userEvent.setup();
    const onRename = renderMenu();

    const trigger = screen.getByRole("button", { name: "More actions" });
    await user.click(trigger);
    await user.click(screen.getByRole("menuitem", { name: /Rename/ }));
    expect(onRename).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(trigger).not.toHaveFocus();
  });

  // #3053's "Close pane" (a fold half's header) is in the shared items, so
  // the touch sheet offers it too.
  it("offers Close pane in the sheet when given onClose", async () => {
    stubPointer(true);
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <PaneActionsMenu
        api={makeApi({ id: "session-42" })}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        onClose={onClose}
        triggerClassName="half-header-btn half-header-menu"
      />,
    );

    await user.click(screen.getByRole("button", { name: "More actions" }));
    const sheet = screen.getByRole("dialog", { name: "claude code actions" });
    await user.click(within(sheet).getByRole("menuitem", { name: "Close pane" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("stays a popover under a fine pointer", async () => {
    stubPointer(false);
    const user = userEvent.setup();
    renderMenu();

    const trigger = screen.getByRole("button", { name: "More actions" });
    expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    await user.click(trigger);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("menu")).toHaveClass("pane-tab-overflow-menu");
  });
});

// Killing a session that has live children offers two separately armed
// choices: this session only (children detach — the API default) or it and
// its children (`cascade=kill`).
describe("kill with live children", () => {
  const renderMenu = async () => {
    extraSessions = [
      { ...BASE_SESSION, id: 2, parentSessionId: session.id, status: "active" },
      { ...BASE_SESSION, id: 3, parentSessionId: session.id, status: "active" },
    ];
    const user = userEvent.setup();
    const api = makeApi();
    render(
      <PaneActionsMenu
        api={api}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="pane-tab-btn"
      />,
    );
    await user.click(screen.getByTitle("More…"));
    return { user, api };
  };

  it("offers both choices, each armed on its own", async () => {
    const { user } = await renderMenu();
    await user.click(screen.getByText("Kill this session only (2 children keep running)"));
    expect(deleteSession).not.toHaveBeenCalled();
    // Arming one choice leaves the other un-armed.
    expect(screen.getByText("Click again to kill")).toBeInTheDocument();
    expect(screen.getByText("Kill with 2 children")).toBeInTheDocument();
  });

  it("kills this session only, without a cascade", async () => {
    const { user, api } = await renderMenu();
    await user.click(screen.getByText("Kill this session only (2 children keep running)"));
    await user.click(screen.getByText("Click again to kill"));
    expect(api.close).toHaveBeenCalledTimes(1);
    expect(deleteSession).toHaveBeenCalledTimes(1);
    expect(deleteSession).toHaveBeenCalledWith(session.id);
  });

  it("kills the session with its children via cascade=kill", async () => {
    const { user, api } = await renderMenu();
    await user.click(screen.getByText("Kill with 2 children"));
    expect(deleteSession).not.toHaveBeenCalled();
    await user.click(screen.getByText("Click again to kill all"));
    expect(api.close).toHaveBeenCalledTimes(1);
    expect(deleteSession).toHaveBeenCalledWith(session.id, "kill");
  });

  it("does not fire the other choice when the second click lands on it", async () => {
    const { user } = await renderMenu();
    await user.click(screen.getByText("Kill with 2 children"));
    await user.click(screen.getByText("Kill this session only (2 children keep running)"));
    expect(deleteSession).not.toHaveBeenCalled();
  });

  it("offers a single kill item when there are no live children", async () => {
    const user = userEvent.setup();
    render(
      <PaneActionsMenu
        api={makeApi()}
        params={{ sessionId: session.id }}
        containerApi={CONTAINER_API}
        onRename={vi.fn()}
        triggerClassName="pane-tab-btn"
      />,
    );
    await user.click(screen.getByTitle("More…"));
    expect(screen.getByText("Kill session")).toBeInTheDocument();
    expect(screen.queryByText(/Kill with/)).toBeNull();
  });
});
