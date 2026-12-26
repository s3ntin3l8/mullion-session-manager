// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expectNameHasVisibleText } from "./test/a11y.js";
import { PaneTab } from "./PaneTab.js";
import { putDraft } from "./lib/fileDrafts.js";
import { api } from "./api/index.js";
import type { GitStatus, Host, NotificationEvent, Project, Session } from "./api/index.js";
import { makeHost, makeProject } from "./test/fixtures.js";
import type { IDockviewPanel, IDockviewPanelHeaderProps } from "dockview-react";
import type { TerminalPaneParams } from "./TerminalPane.js";

// Issue #212's "View timeline" overflow-menu item (now PaneActionsMenu.tsx,
// rendered as a normal child of PaneTab — see that file's own extraction
// comment) calls openTimelinePanel directly with props.containerApi —
// mocked so this file's own tests never need a real DockviewApi, only
// somewhere to point containerApi at (see makeProps below) and something to
// assert the call landed correctly. openBrowserPanePanel is the same shape
// for "Open Agent Browser", not currently exercised by name here but still
// needed so PaneActionsMenu's import resolves to a callable. panelSessionId
// is real (not a spy) — PaneTab.tsx's own groupHasAttention needs its actual
// narrowing behavior, not a mock.
vi.mock("./panelUtils.js", () => ({
  openTimelinePanel: vi.fn(),
  openBrowserPanePanel: vi.fn(),
  balanceSiblingsOf: vi.fn(),
  canBalanceSiblingsOf: vi.fn(() => true),
  panelSessionId: (panel: { params?: { sessionId?: unknown } }) => {
    const id = panel.params?.sessionId;
    return typeof id === "number" ? id : undefined;
  },
}));

vi.mock("./api/index.js", () => ({
  api: {
    getProjectGitBranches: vi.fn(),
  },
}));

// PaneTab only reads sessions/projects/gitStatuses/events/lastSeenSeq/
// dismissedEventKeys/renameSession/deleteSession/theme/
// settings.sessions.confirmBeforeKill/markEventSeen off the store — mirrors
// SessionRow.test.tsx's minimal selector-based mock rather than hydrating
// the real store. `useDashboardStore` also needs a `.getState()` — PaneTab's
// mark-seen effect reads/writes through that rather than the reactive
// selector (see its own comment) — backed by the same mutable state so a
// test can call markEventSeen (via the captured onDidActiveChange handler)
// and then assert against updated `lastSeenSeq`.
let session: Session;
// Sibling sessions in the same dockview group (#98 item 1's group-attention
// test) — empty by default; `sessions` below is always `[session,
// ...extraSessions]` so most tests never need to touch this.
let extraSessions: Session[];
let projects: Project[];
let gitStatuses: Record<number, GitStatus | null>;
let sessionGitStatuses: Record<number, GitStatus | null>;
let events: Record<number, NotificationEvent[]>;
let lastSeenSeq: Record<number, number>;
let dismissedEventKeys: Record<string, true>;
// #719 — per-session mute set. Mutable so the mute test can flip it without
// re-mocking the store; defaults empty (unmuted) like the real store init.
let mutedSessionIds: number[] = [];
// Issue #1892 — mutable so a test can give the named host a real health
// value. The default is a full Host with health "pending", which renders
// no status words (same as before this issue, when the fixture had no
// health field at all).
let hosts: Host[];
const markEventSeen = vi.fn((sessionId: number, seq: number) => {
  const current = lastSeenSeq[sessionId] ?? 0;
  if (seq > current) lastSeenSeq = { ...lastSeenSeq, [sessionId]: seq };
});
// Issue #1430 — PaneTab's own active-tab effect must NEVER call this: a
// passive view advancing the read cursor is not the same as a user's
// explicit action (see store/types.ts's markSessionRead doc comment).
// PaneTab.tsx doesn't reference `ackAttention` at all today; this spy
// exists purely so a future refactor that accidentally wires it in gets
// caught by this file's own assertion, not just left to Hermes review.
const ackAttention = vi.fn();
// Issue: narrow headers overflow — PaneActionsMenu.tsx's own "Split right"/
// "Split down" items (a fallback for PaneHeaderActions.tsx's header-level
// buttons, which hide entirely below a certain group width) read this.
const requestSplit = vi.fn();
// Stable spies for the rename path: the store's renameSession and the
// app-wide failure channel (store/slices/toasts.ts) the rejected rename
// is reported through.
const renameSession = vi.fn();
const reportError = vi.fn();
// #3122 — panels marked "new" by useApplyPendingOpens. Mutable, like the
// real slice, so clearPanelNew's effect shows on the next render.
let newPanelIds: string[] = [];
const clearPanelNew = vi.fn((id: string) => {
  newPanelIds = newPanelIds.filter((x) => x !== id);
});

function storeState() {
  return {
    sessions: [session, ...extraSessions],
    // #3285 — the timeline/browser openers name the pane by the session's task.
    tasks: [],
    // Issue #1727 — the fleet's hosts, for the per-session host badge.
    hosts,
    projects,
    gitStatuses,
    sessionGitStatuses,
    events,
    lastSeenSeq,
    dismissedEventKeys,
    mutedSessionIds,
    renameSession,
    deleteSession: vi.fn().mockResolvedValue(undefined),
    reportError,
    theme: "dark",
    settings: {
      sessions: { confirmBeforeKill: false },
      layoutMode: "desktop",
    },
    markEventSeen,
    requestSplit,
    ackAttention,
    newPanelIds,
    clearPanelNew,
  };
}

// eventKey (real implementation, not a mock) — PaneTab.tsx imports this as a
// plain named export alongside useDashboardStore, so the mock module below
// must still provide it.
function eventKey(sessionId: number, seq: number): string {
  return `${sessionId}:${seq}`;
}

vi.mock("./store/index.js", () => {
  const useDashboardStore = (selector: (s: unknown) => unknown) => selector(storeState());
  useDashboardStore.getState = () => storeState();
  return { useDashboardStore, eventKey };
});

// Captures the handler passed to props.api.onDidActiveChange so a test can
// simulate dockview firing it (the "tab became active" transition PaneTab
// clears its badge on).
let activeChangeHandler: ((e: { isActive: boolean }) => void) | null;
let visibilityChangeHandler: ((e: { isVisible: boolean }) => void) | null;
let titleChangeHandler: ((e: { title: string }) => void) | null;
let groupChangeHandler: (() => void) | null;

function makeProps(
  overrides: {
    isActive?: boolean;
    isVisible?: boolean;
    groupPanels?: Partial<IDockviewPanel>[];
  } = {},
): IDockviewPanelHeaderProps<TerminalPaneParams> {
  activeChangeHandler = null;
  visibilityChangeHandler = null;
  titleChangeHandler = null;
  groupChangeHandler = null;
  return {
    api: {
      // Split (PaneActionsMenu.tsx's "Split right"/"Split down" items)
      // passes this straight through to requestSplit as the reference
      // panel — a real value here (not left undefined) is what lets those
      // tests actually prove it's THIS tab's own id being forwarded.
      id: `session-${session.id}`,
      title: "claude code",
      setTitle: vi.fn(),
      close: vi.fn(),
      isActive: overrides.isActive ?? false,
      onDidActiveChange: vi.fn((cb: (e: { isActive: boolean }) => void) => {
        activeChangeHandler = cb;
        return { dispose: vi.fn() };
      }),
      isVisible: overrides.isVisible ?? false,
      onDidVisibilityChange: vi.fn((cb: (e: { isVisible: boolean }) => void) => {
        visibilityChangeHandler = cb;
        return { dispose: vi.fn() };
      }),
      onDidTitleChange: vi.fn((cb: (e: { title: string }) => void) => {
        titleChangeHandler = cb;
        return { dispose: vi.fn() };
      }),
      onDidGroupChange: vi.fn((cb: () => void) => {
        groupChangeHandler = cb;
        return { dispose: vi.fn() };
      }),
      onDidLocationChange: vi.fn(() => ({ dispose: vi.fn() })),
      group: { panels: overrides.groupPanels ?? [], api: { isVisible: true } },
    },
    // A stable marker object, not a real DockviewApi — the "View timeline"
    // test below only asserts this exact reference was forwarded to
    // openTimelinePanel, never calls anything on it.
    containerApi: { __marker: "containerApi" },
    params: { sessionId: session.id },
  } as unknown as IDockviewPanelHeaderProps<TerminalPaneParams>;
}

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
  // Rich statuses (issue: extend surfaced session statuses) — matches the
  // `activity: "idle"`/`attention: false` defaults above. PaneTab.tsx's
  // status badge/dot and its group-attention/just-fired-burst tracking now
  // read sessionStatus/sessionStatusAttentionRequired directly, not the raw
  // attention/activity fields above — tests exercising those override these
  // too (see the group-attention and "just fired" describe blocks below).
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

function makeEvent(overrides: Partial<NotificationEvent> = {}): NotificationEvent {
  return {
    seq: 1,
    sessionId: session.id,
    kind: "attention",
    ts: 1000,
    payload: { attention: true },
    ...overrides,
  };
}

// jsdom's ResizeObserver doesn't exist; PaneTab only needs observe/disconnect
// to not throw — the mount-time callback-ref measurement (not this observer)
// is what these tests exercise.
beforeEach(() => {
  session = { ...BASE_SESSION };
  extraSessions = [];
  projects = [];
  gitStatuses = {};
  sessionGitStatuses = {};
  events = {};
  lastSeenSeq = {};
  dismissedEventKeys = {};
  mutedSessionIds = [];
  newPanelIds = [];
  clearPanelNew.mockClear();
  hosts = [makeHost({ id: "mac-mini", name: "mac-mini" })];
  markEventSeen.mockClear();
  requestSplit.mockClear();
  renameSession.mockReset();
  renameSession.mockResolvedValue(undefined);
  reportError.mockClear();
  ackAttention.mockClear();
  vi.stubGlobal(
    "ResizeObserver",
    vi.fn(function () {
      return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
    }),
  );
  vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 250,
  } as DOMRect);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

// Phase 5 (Track B, issue #196 5.6) — same cascade-aware confirmation as
// Sidebar.tsx's SessionRow ConfirmButton, via the overflow menu's own
// arm-then-click-again kill item instead.
describe("kill session cascade confirmation (issue #196 5.6)", () => {
  async function openOverflowMenu(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByTitle("More…"));
  }

  it("kills immediately on first click with no live children (confirmBeforeKill off)", async () => {
    const user = userEvent.setup();
    const props = makeProps();
    render(<PaneTab {...props} />);
    await openOverflowMenu(user);
    await user.click(screen.getByText("Kill session"));
    expect(props.api.close).toHaveBeenCalledTimes(1);
  });

  it("requires arming (does not close on the first click) with a live child, even with confirmBeforeKill off", async () => {
    extraSessions = [{ ...BASE_SESSION, id: 2, parentSessionId: session.id, status: "active" }];
    const user = userEvent.setup();
    const props = makeProps();
    render(<PaneTab {...props} />);
    await openOverflowMenu(user);
    const killItem = screen.getByText("Kill this session only (1 child keeps running)");
    await user.click(killItem);
    expect(props.api.close).not.toHaveBeenCalled();
    expect(screen.getByText("Click again to kill")).toBeInTheDocument();
    await user.click(screen.getByText("Click again to kill"));
    expect(props.api.close).toHaveBeenCalledTimes(1);
  });

  it("pluralizes and ignores a killed child in the count", async () => {
    extraSessions = [
      { ...BASE_SESSION, id: 2, parentSessionId: session.id, status: "active" },
      { ...BASE_SESSION, id: 3, parentSessionId: session.id, status: "active" },
      { ...BASE_SESSION, id: 4, parentSessionId: session.id, status: "killed" },
    ];
    const user = userEvent.setup();
    render(<PaneTab {...makeProps()} />);
    await openOverflowMenu(user);
    expect(
      screen.getByText("Kill this session only (2 children keep running)"),
    ).toBeInTheDocument();
  });
});

describe("PaneTab", () => {
  it("keeps the full title on hover and the actions present for a very long title", () => {
    const longTitle = "x".repeat(150);
    const base = makeProps();
    render(<PaneTab {...base} api={{ ...base.api, title: longTitle }} />);
    expect(screen.getByText(longTitle)).toHaveAttribute(
      "title",
      `${longTitle} — double-click to rename`,
    );
    expect(screen.getByRole("button", { name: "Close pane" })).toBeInTheDocument();
  });

  it("falls back to the plain rename hint when the pane has no title", () => {
    const base = makeProps();
    const { container } = render(<PaneTab {...base} api={{ ...base.api, title: "" }} />);
    expect(container.querySelector(".pane-tab-name")).toHaveAttribute(
      "title",
      "Double-click to rename",
    );
  });

  it("shows the setup-recipe badge on a session whose recipe ran (#2245)", () => {
    session = { ...session, setupStatus: "failed" };
    render(<PaneTab {...makeProps()} />);
    expect(screen.getByRole("button", { name: /dependency install failed/ })).toBeInTheDocument();
  });

  it("shows the status badge when the tab mounts at or above the narrow threshold", () => {
    render(<PaneTab {...makeProps()} />);

    expect(screen.getByText("Idle")).toBeInTheDocument();
  });

  // Issue #1727 / roadmap 8.13 — the per-session host badge on the tab. The
  // sidebar's own badge has the same contract; these three pin it on this
  // surface too.
  describe("the host badge (issue #1727)", () => {
    it("names the host a REMOTE session runs on", () => {
      session = { ...BASE_SESSION, resolvedHostId: "mac-mini" };
      render(<PaneTab {...makeProps()} />);

      expect(screen.getByText("mac-mini")).toBeInTheDocument();
    });

    it("shows NOTHING for a local session", () => {
      session = { ...BASE_SESSION, resolvedHostId: "local" };
      render(<PaneTab {...makeProps()} />);

      expect(screen.queryByText("mac-mini")).not.toBeInTheDocument();
      expect(document.querySelector(".pane-tab-host-badge")).toBeNull();
    });

    it("badges a local tab 'this machine' when its project spans hosts (#2238)", () => {
      session = { ...BASE_SESSION, resolvedHostId: "local" };
      projects = [makeProject({ id: BASE_SESSION.projectId })];
      extraSessions = [{ ...BASE_SESSION, id: BASE_SESSION.id + 1, resolvedHostId: "mac-mini" }];
      render(<PaneTab {...makeProps()} />);

      expect(document.querySelector(".pane-tab-host-badge")).toHaveTextContent("this machine");
    });

    it("badges a local tab when the project has hostCwds entries (#2238)", () => {
      session = { ...BASE_SESSION, resolvedHostId: "local" };
      projects = [
        { ...makeProject({ id: BASE_SESSION.projectId }), hostCwds: { "mac-mini": "/x" } },
      ];
      render(<PaneTab {...makeProps()} />);

      expect(document.querySelector(".pane-tab-host-badge")).toHaveTextContent("this machine");
    });

    // Issue #1852 — the same tooltip the sidebar's host badge carries, so
    // the two surfaces cannot disagree about why a session is where it is.
    it("shows the placement REASON in its tooltip when there is one", () => {
      session = {
        ...BASE_SESSION,
        resolvedHostId: "mac-mini",
        placementReason: "least loaded: mac-mini at 1.20 load on 12 cores (0.10 per core)",
      };
      render(<PaneTab {...makeProps()} />);

      const badge = document.querySelector(".pane-tab-host-badge");
      expect(badge?.getAttribute("title")).toBe(
        "least loaded: mac-mini at 1.20 load on 12 cores (0.10 per core)",
      );
    });

    it("falls back to 'Runs on host: X' when nothing was decided", () => {
      session = { ...BASE_SESSION, resolvedHostId: "mac-mini", placementReason: null };
      render(<PaneTab {...makeProps()} />);

      const badge = document.querySelector(".pane-tab-host-badge");
      expect(badge?.getAttribute("title")).toBe("Runs on host: mac-mini");
    });

    it("falls back to the host id when the fleet does not know that host", () => {
      session = { ...BASE_SESSION, resolvedHostId: "unknown-host" };
      render(<PaneTab {...makeProps()} />);

      expect(screen.getByText("unknown-host")).toBeInTheDocument();
    });

    it("hides the badge on a narrow tab, like the status badge", () => {
      // The tab has no room for it below the narrow threshold — the same
      // rule the status badge and the branch label follow. The derived
      // status hides with the name: a status with no host name is a host
      // the tab was not showing.
      vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockReturnValue({
        width: 100,
      } as DOMRect);
      session = { ...BASE_SESSION, resolvedHostId: "mac-mini" };
      hosts = [makeHost({ id: "mac-mini", name: "mac-mini", health: "offline", drained: true })];

      render(<PaneTab {...makeProps()} />);

      expect(screen.queryByText("mac-mini")).not.toBeInTheDocument();
      expect(screen.queryByText("unreachable")).not.toBeInTheDocument();
      expect(screen.queryByText("parked")).not.toBeInTheDocument();
    });

    it("states unreachable and parked next to the host name", () => {
      session = { ...BASE_SESSION, resolvedHostId: "mac-mini" };
      hosts = [makeHost({ id: "mac-mini", name: "mac-mini", health: "offline", drained: true })];
      render(<PaneTab {...makeProps()} />);

      expect(screen.getByText("mac-mini")).toBeInTheDocument();
      expect(screen.getByText("unreachable")).toBeInTheDocument();
      expect(screen.getByText("parked")).toBeInTheDocument();
    });
  });

  it("hides the status badge when the tab mounts already narrower than the threshold", () => {
    // Regression check for the callback-ref fix: without it, `narrow` starts
    // false and the badge would render for one frame before the
    // ResizeObserver (which never fires in this test) corrected it.
    vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 100,
    } as DOMRect);

    render(<PaneTab {...makeProps()} />);

    expect(screen.queryByText("Idle")).not.toBeInTheDocument();
  });

  it("still shows the status dot when narrow, just not the badge", () => {
    vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockReturnValue({
      width: 100,
    } as DOMRect);

    const { container } = render(<PaneTab {...makeProps()} />);

    expect(screen.queryByText("Idle")).not.toBeInTheDocument();
    expect(container.querySelector(".pane-tab-dot-idle")).toBeInTheDocument();
  });

  describe("branch sub-label (issue #96)", () => {
    beforeEach(() => {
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
    });

    it("shows the project's current branch", () => {
      render(<PaneTab {...makeProps()} />);
      expect(screen.getByText("main")).toBeInTheDocument();
    });

    it("carries the full label as a title, so an ellipsized branch stays readable (#3388)", () => {
      gitStatuses = {
        [session.projectId]: {
          branch: "main",
          hash: "abc1234",
          ahead: 0,
          behind: 0,
          files: [{ path: "a.ts", status: "M" }],
          isClean: false,
          hasConflicts: false,
        },
      };
      render(<PaneTab {...makeProps()} />);
      expect(screen.getByText("main *")).toHaveAttribute("title", "main *");
    });

    it("appends a dirty marker when the project's git status is unclean", () => {
      gitStatuses = {
        [session.projectId]: {
          branch: "main",
          hash: "abc1234",
          ahead: 0,
          behind: 0,
          files: [{ path: "a.ts", status: "M" }],
          isClean: false,
          hasConflicts: false,
        },
      };
      render(<PaneTab {...makeProps()} />);
      expect(screen.getByText("main *")).toBeInTheDocument();
    });

    it("renders nothing when the project has no known branch", () => {
      projects = [{ ...projects[0], currentBranch: null }];
      const { container } = render(<PaneTab {...makeProps()} />);
      expect(container.querySelector(".pane-tab-branch")).not.toBeInTheDocument();
    });

    it("hides the branch label when narrow, same as the status badge", () => {
      vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockReturnValue({
        width: 100,
      } as DOMRect);
      const { container } = render(<PaneTab {...makeProps()} />);
      expect(container.querySelector(".pane-tab-branch")).not.toBeInTheDocument();
    });

    describe("worktree branch precedence", () => {
      beforeEach(() => {
        session.liveBranch = "main";
        session.liveCwd = "/home/x/mullion/.worktrees/feat/x";
        sessionGitStatuses = {
          [session.id]: {
            branch: "feature/x",
            hash: "def5678",
            ahead: 0,
            behind: 0,
            files: [],
            isClean: true,
            hasConflicts: false,
          },
        };
      });

      it("prefers sessionGitStatus over liveBranch when session is in a worktree", () => {
        render(<PaneTab {...makeProps()} />);
        expect(screen.getByText("feature/x")).toBeInTheDocument();
        expect(screen.queryByText("main")).not.toBeInTheDocument();
      });

      it("prefers liveBranch over sessionGitStatus when session is NOT in a worktree", () => {
        session.liveCwd = null;
        render(<PaneTab {...makeProps()} />);
        expect(screen.getByText("main")).toBeInTheDocument();
        expect(screen.queryByText("feature/x")).not.toBeInTheDocument();
      });

      it("falls back to liveBranch when in a worktree but sessionGitStatus is null", () => {
        sessionGitStatuses = {};
        render(<PaneTab {...makeProps()} />);
        expect(screen.getByText("main")).toBeInTheDocument();
      });

      it("falls back to project.currentBranch when both liveBranch and sessionGitStatus are missing in a worktree", () => {
        session.liveBranch = null;
        sessionGitStatuses = {};
        render(<PaneTab {...makeProps()} />);
        expect(screen.getByText("main")).toBeInTheDocument();
      });
    });
  });

  describe("unread badge (issue #168)", () => {
    it("shows no badge when there are no buffered events", () => {
      const { container } = render(<PaneTab {...makeProps()} />);
      expect(container.querySelector(".pane-tab-unread-badge")).not.toBeInTheDocument();
    });

    it("counts only notification-worthy events, not routine title/status-change ones", () => {
      events = {
        [session.id]: [
          makeEvent({ seq: 1, kind: "attention", payload: { attention: true } }),
          // Routine, high-frequency kinds — must not inflate the count.
          makeEvent({ seq: 2, kind: "title_change", payload: { title: "zsh" } }),
          makeEvent({ seq: 3, kind: "status_change", payload: { screen: "alt" } }),
          makeEvent({ seq: 4, kind: "status_change", payload: { reason: "exited" } }),
        ],
      };
      render(<PaneTab {...makeProps()} />);
      // 2 notify-worthy: the attention event and the "exited" status_change.
      expect(screen.getByText("2")).toBeInTheDocument();
    });

    it("shows the bell icon when any unread event is an attention signal", () => {
      events = {
        [session.id]: [makeEvent({ seq: 1, kind: "attention", payload: { attention: true } })],
      };
      const { container } = render(<PaneTab {...makeProps()} />);
      const badge = container.querySelector(".pane-tab-unread-badge");
      expect(badge).toHaveClass("attention");
    });

    it("shows no unread badge for a muted session (#719)", () => {
      // Same single attention event that produces a badge above — muting the
      // session must suppress the tab's unread badge entirely (the events
      // still exist; only the disturbance is silenced).
      mutedSessionIds = [session.id];
      events = {
        [session.id]: [makeEvent({ seq: 1, kind: "attention", payload: { attention: true } })],
      };
      const { container } = render(<PaneTab {...makeProps()} />);
      expect(container.querySelector(".pane-tab-unread-badge")).not.toBeInTheDocument();
    });

    it("shows the check icon when the only unread event is an exit", () => {
      events = {
        [session.id]: [makeEvent({ seq: 1, kind: "status_change", payload: { reason: "exited" } })],
      };
      const { container } = render(<PaneTab {...makeProps()} />);
      const badge = container.querySelector(".pane-tab-unread-badge");
      expect(badge).toHaveClass("exited");
      expect(badge).not.toHaveClass("attention");
    });

    it("excludes events at or below the already-seen cursor", () => {
      events = {
        [session.id]: [
          makeEvent({ seq: 1, kind: "attention", payload: { attention: true } }),
          makeEvent({ seq: 2, kind: "attention", payload: { attention: true } }),
        ],
      };
      lastSeenSeq = { [session.id]: 1 };
      render(<PaneTab {...makeProps()} />);
      expect(screen.getByText("1")).toBeInTheDocument();
    });

    it("excludes events dismissed from the notification panel (issue #169) even if still unread", () => {
      events = {
        [session.id]: [
          makeEvent({ seq: 1, kind: "attention", payload: { attention: true } }),
          makeEvent({ seq: 2, kind: "attention", payload: { attention: true } }),
        ],
      };
      dismissedEventKeys = { [`${session.id}:1:${events[session.id][0].ts}`]: true };
      render(<PaneTab {...makeProps()} />);
      // Only seq 2 counts — seq 1 was dismissed, not marked read, so it must
      // not inflate the badge even though its own seq is still > lastSeenSeq.
      expect(screen.getByText("1")).toBeInTheDocument();
    });

    it("marks events seen (clearing the badge) once the tab becomes active", () => {
      events = {
        [session.id]: [makeEvent({ seq: 1 }), makeEvent({ seq: 5 })],
      };
      const { container, rerender } = render(<PaneTab {...makeProps({ isActive: false })} />);
      expect(container.querySelector(".pane-tab-unread-badge")).toBeInTheDocument();
      expect(markEventSeen).not.toHaveBeenCalled();

      // Simulate dockview firing the active-change event. Wrapped in act()
      // since the handler now only calls setIsActive (a state update, not a
      // direct side effect) — the actual markEventSeen call happens in a
      // follow-up effect that needs a flushed render to run.
      act(() => activeChangeHandler?.({ isActive: true }));
      expect(markEventSeen).toHaveBeenCalledWith(session.id, 5);
      // Issue #1430 — a passive view becoming active must NOT acknowledge
      // server-side attention, unlike every explicit read action.
      expect(ackAttention).not.toHaveBeenCalled();

      // Re-render with the store's lastSeenSeq now reflecting that call
      // (the mock's markEventSeen updates the shared `lastSeenSeq`, same as
      // the real store action would) — the badge should be gone.
      rerender(<PaneTab {...makeProps({ isActive: true })} />);
      expect(container.querySelector(".pane-tab-unread-badge")).not.toBeInTheDocument();
    });

    it("marks events seen immediately when the tab is already active on mount", () => {
      events = {
        [session.id]: [makeEvent({ seq: 3 })],
      };
      render(<PaneTab {...makeProps({ isActive: true })} />);
      expect(markEventSeen).toHaveBeenCalledWith(session.id, 3);
    });

    it("marks a new event seen immediately if it arrives while the tab is already active — doesn't wait for a re-focus", () => {
      events = { [session.id]: [makeEvent({ seq: 1 })] };
      const { container, rerender } = render(<PaneTab {...makeProps({ isActive: true })} />);
      expect(markEventSeen).toHaveBeenCalledWith(session.id, 1);
      // The mock's markEventSeen already updated the shared `lastSeenSeq`
      // (same as the real store action would) — re-rendering off that,
      // same two-step pattern as the "becomes active" test above, confirms
      // the badge reflects it.
      rerender(<PaneTab {...makeProps({ isActive: true })} />);
      expect(container.querySelector(".pane-tab-unread-badge")).not.toBeInTheDocument();

      // A second event arrives while this tab is still the active one —
      // simulated by a re-render with a new `events` value, same as a real
      // store update from the /ws/events stream would trigger.
      events = { [session.id]: [makeEvent({ seq: 1 }), makeEvent({ seq: 2 })] };
      rerender(<PaneTab {...makeProps({ isActive: true })} />);
      expect(markEventSeen).toHaveBeenCalledWith(session.id, 2);
      rerender(<PaneTab {...makeProps({ isActive: true })} />);
      expect(container.querySelector(".pane-tab-unread-badge")).not.toBeInTheDocument();
    });
  });

  describe("narrow headers overflow — tight mode", () => {
    it("still shows the agent logo and full unread badge above the tight threshold", () => {
      // 170px is below NARROW_TAB_BADGE_THRESHOLD_PX (190, hides branch/
      // status badge) but above TIGHT_TAB_THRESHOLD_PX (150) — only the
      // narrow-mode drops should have kicked in yet.
      vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockReturnValue({
        width: 170,
      } as DOMRect);
      events = {
        [session.id]: [makeEvent({ seq: 1, kind: "attention", payload: { attention: true } })],
      };

      const { container } = render(<PaneTab {...makeProps()} />);

      expect(container.querySelector(".pane-tab-agent-logo")).toBeInTheDocument();
      const badge = container.querySelector(".pane-tab-unread-badge");
      expect(badge).not.toHaveClass("compact");
      expect(screen.getByText("1")).toBeInTheDocument();
    });

    it("drops the agent logo and collapses the unread badge to a bare dot below the tight threshold", () => {
      vi.spyOn(HTMLDivElement.prototype, "getBoundingClientRect").mockReturnValue({
        width: 120,
      } as DOMRect);
      events = {
        [session.id]: [makeEvent({ seq: 1, kind: "attention", payload: { attention: true } })],
      };

      const { container } = render(<PaneTab {...makeProps()} />);

      expect(container.querySelector(".pane-tab-agent-logo")).not.toBeInTheDocument();
      const badge = container.querySelector(".pane-tab-unread-badge");
      expect(badge).toHaveClass("compact");
      // The count digit is dropped — the icon's title attribute still
      // carries the actual count for anyone who hovers.
      expect(screen.queryByText("1")).not.toBeInTheDocument();
      expect(badge).toHaveAttribute("title", expect.stringContaining("1 unread"));
    });

    it("reacts to a live resize crossing the tight threshold, same as the narrow one already does", () => {
      let resizeCallback: ResizeObserverCallback = () => {};
      vi.stubGlobal(
        "ResizeObserver",
        vi.fn(function (this: unknown, callback: ResizeObserverCallback) {
          resizeCallback = callback;
          return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
        }),
      );

      const { container } = render(<PaneTab {...makeProps()} />);
      expect(container.querySelector(".pane-tab-agent-logo")).toBeInTheDocument();

      act(() => {
        resizeCallback(
          [{ contentRect: { width: 120 } } as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });

      expect(container.querySelector(".pane-tab-agent-logo")).not.toBeInTheDocument();
    });
  });

  describe("tab-group attention accent (#98 item 1)", () => {
    it("adds the group-attention class when a sibling panel's session has attention", () => {
      const sibling: Session = {
        ...BASE_SESSION,
        id: 2,
        attention: true,
        sessionStatus: "needs_input",
        sessionStatusSeverity: "waiting",
        sessionStatusAttentionRequired: true,
      };
      extraSessions = [sibling];
      const props = makeProps({
        groupPanels: [
          { params: { sessionId: session.id } } as unknown as IDockviewPanel,
          { params: { sessionId: sibling.id } } as unknown as IDockviewPanel,
        ],
      });
      const { container } = render(<PaneTab {...props} />);
      expect(container.querySelector(".pane-tab-group-attention")).toBeInTheDocument();
    });

    it("does not add the class when no panel in the group has attention", () => {
      const sibling: Session = { ...BASE_SESSION, id: 2, attention: false };
      extraSessions = [sibling];
      const { container } = render(
        <PaneTab
          {...makeProps({
            groupPanels: [
              { params: { sessionId: session.id } } as unknown as IDockviewPanel,
              { params: { sessionId: sibling.id } } as unknown as IDockviewPanel,
            ],
          })}
        />,
      );
      expect(container.querySelector(".pane-tab-group-attention")).not.toBeInTheDocument();
    });

    it("skips group panels with no sessionId (non-terminal panels) without erroring", () => {
      expect(() =>
        render(
          <PaneTab
            {...makeProps({
              groupPanels: [
                { params: {} } as unknown as IDockviewPanel,
                { params: undefined } as unknown as IDockviewPanel,
              ],
            })}
          />,
        ),
      ).not.toThrow();
    });
  });

  describe('"just fired" burst (#98 item 6)', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("does not play the burst for a session already in attention on mount", () => {
      session.attention = true;
      session.sessionStatus = "needs_input";
      session.sessionStatusSeverity = "waiting";
      session.sessionStatusAttentionRequired = true;
      const { container } = render(<PaneTab {...makeProps()} />);
      expect(container.querySelector(".attention-just-fired")).not.toBeInTheDocument();
      // The steady-state ring is still there — only the one-shot burst is
      // gated on an observed transition.
      expect(container.querySelector(".attention-ring")).toBeInTheDocument();
    });

    it("plays the burst on a false->true transition, then settles back to steady state", () => {
      vi.useFakeTimers();
      const { container, rerender } = render(<PaneTab {...makeProps()} />);
      expect(container.querySelector(".attention-just-fired")).not.toBeInTheDocument();

      session = {
        ...session,
        attention: true,
        sessionStatus: "needs_input",
        sessionStatusSeverity: "waiting",
        sessionStatusAttentionRequired: true,
      };
      rerender(<PaneTab {...makeProps()} />);
      expect(container.querySelector(".attention-just-fired")).toBeInTheDocument();

      vi.advanceTimersByTime(1800);
      rerender(<PaneTab {...makeProps()} />);
      expect(container.querySelector(".attention-just-fired")).not.toBeInTheDocument();
      // Still flagged as attention throughout — only the extra burst class
      // is timed out, not the underlying state.
      expect(container.querySelector(".attention-ring")).toBeInTheDocument();
    });
  });

  describe("View timeline (issue #212)", () => {
    it("opens the overflow menu and calls openTimelinePanel with containerApi and this session", async () => {
      const { openTimelinePanel } = await import("./panelUtils.js");
      const props = makeProps();
      render(<PaneTab {...props} />);

      await userEvent.click(screen.getByTitle("More…"));
      await userEvent.click(screen.getByText("View timeline"));

      expect(openTimelinePanel).toHaveBeenCalledWith(
        props.containerApi,
        session,
        { tier: "desktop" },
        // The session's title context (#3285): none, it has no task or number.
        undefined,
      );
    });
  });

  describe("Split right/down from the overflow menu (issue: narrow headers overflow)", () => {
    // Fallback for PaneHeaderActions.tsx's own split buttons, which hide
    // entirely below a certain group width — this menu item is what keeps
    // split reachable from a pane that's narrow enough to need it.
    it("calls requestSplit with this tab's own api.id and 'right'", async () => {
      const props = makeProps();
      render(<PaneTab {...props} />);

      await userEvent.click(screen.getByTitle("More…"));
      await userEvent.click(screen.getByText("Split right"));

      expect(requestSplit).toHaveBeenCalledWith(props.api.id, "right", 1);
    });

    it("calls requestSplit with this tab's own api.id and 'below'", async () => {
      const props = makeProps();
      render(<PaneTab {...props} />);

      await userEvent.click(screen.getByTitle("More…"));
      await userEvent.click(screen.getByText("Split down"));

      expect(requestSplit).toHaveBeenCalledWith(props.api.id, "below", 1);
    });
  });

  describe("Promote to worktree (issue #271, option 2)", () => {
    it("opens the overflow menu and shows the PromoteDialog", async () => {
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
      // Prevent real HTTP call in PromoteDialog's useEffect
      vi.mocked(api.getProjectGitBranches).mockResolvedValue({
        branches: [{ name: "main", isCurrent: true }],
        remoteBranches: [],
        worktrees: [],
      });
      const props = makeProps();
      render(<PaneTab {...props} />);

      await userEvent.click(screen.getByTitle("More…"));
      await userEvent.click(screen.getByText("Promote to worktree…"));

      expect(screen.getByText("Base ref")).toBeInTheDocument();
      expect(screen.getByText("Create worktree")).toBeInTheDocument();
    });
  });

  describe("bidirectional rename sync", () => {
    it("syncs the dockview tab title when the store session name changes", () => {
      session = { ...BASE_SESSION, name: "Renamed from Sidebar", nameLocked: true };
      const props = makeProps();
      render(<PaneTab {...props} />);

      expect(props.api.setTitle).toHaveBeenCalledWith("Renamed from Sidebar");
    });

    it("does not call setTitle when the titles already match", () => {
      session = { ...BASE_SESSION }; // name: "claude code" matches makeProps default
      const props = makeProps();
      render(<PaneTab {...props} />);

      expect(props.api.setTitle).not.toHaveBeenCalled();
    });
  });

  // The .pane-tab-actions cluster keeps close + ⋯ pinned to the right
  // edge of the dockview tab strip regardless of title length — the
  // 1fr/auto grid split guarantees it. These tests assert the rendered
  // structure rather than specific computed widths because jsdom can't
  // lay out CSS; the live-viewport Playwright check in the original PR's
  // /tmp/opencode/verify.mjs is what proves the visual effect.
  describe("rename input rendering", () => {
    it("replaces the title span with an input on rename entry", async () => {
      const props = makeProps();
      render(<PaneTab {...props} />);

      const title = screen.getByText("claude code");
      await userEvent.dblClick(title);

      const input = screen.getByDisplayValue("claude code");
      expect(input.tagName).toBe("INPUT");
    });

    it("commits a typed name on Enter, exercising the input's onChange + onKeyDown arms", async () => {
      session = { ...BASE_SESSION, nameLocked: true };
      const props = makeProps();
      render(<PaneTab {...props} />);

      await userEvent.dblClick(screen.getByText("claude code"));
      const input = screen.getByDisplayValue("claude code") as HTMLInputElement;

      await userEvent.clear(input);
      await userEvent.type(input, "renamed");
      await userEvent.keyboard("{Enter}");

      // commitRename() calls props.api.setTitle BEFORE renameSession()
      // (per its own comment). The dockview API sync is the only assertable
      // side effect from this test's POV without coupling to the mock
      // store's own renameSession shape — that's covered separately by the
      // existing "syncs the dockview tab title when the store session name
      // changes" / "does not call setTitle when the titles already match"
      // block above.
      expect(props.api.setTitle).toHaveBeenCalledWith("renamed");
      // Exits rename mode on Enter.
      expect(screen.queryByDisplayValue("renamed")).not.toBeInTheDocument();
      expect(screen.getByText("claude code")).toBeInTheDocument();
    });

    it("renders close + PaneActionsMenu inside .pane-tab-actions so the grid can pin them right", () => {
      const props = makeProps();
      const { container } = render(<PaneTab {...props} />);

      const actions = container.querySelector(".pane-tab-actions");
      expect(actions).toBeInTheDocument();
      // Close button + kebab trigger, in DOM order.
      expect(actions?.querySelector('[aria-label="Close pane"]')).toBeInTheDocument();
      expect(actions?.querySelector('[aria-label="More actions"]')).toBeInTheDocument();
    });

    it("renders leading content (dot + name) inside .pane-tab-leading", () => {
      const props = makeProps();
      const { container } = render(<PaneTab {...props} />);

      const leading = container.querySelector(".pane-tab-leading");
      expect(leading).toBeInTheDocument();
      // Status dot is always rendered (even if it's invisible for idle).
      expect(leading?.querySelector(".pane-tab-dot-idle")).toBeInTheDocument();
      expect(leading?.querySelector(".pane-tab-name")).toBeInTheDocument();
    });
  });
});

// P11 — the overflow menu previously had no focus management at all and
// only `mousedown` outside-click could close it (a keyboard user who
// tabbed into it had no way to close it). Uses the shared useFocusTrap.ts
// hook, plus a menu-scoped Escape handler and role="menu"/role="menuitem".
describe("PaneTab overflow menu — focus management (P11)", () => {
  function openMenu() {
    const props = makeProps();
    render(<PaneTab {...props} />);
    return { toggle: screen.getByTitle("More…"), props };
  }

  it("is a role=menu with role=menuitem children, no aria-modal (no backdrop, same rule as UnifiedBoard's drawer)", async () => {
    const { toggle } = openMenu();
    await userEvent.click(toggle);

    const menu = screen.getByRole("menu");
    expect(menu).not.toHaveAttribute("aria-modal");
    expect(screen.getAllByRole("menuitem").length).toBeGreaterThan(0);
  });

  it("moves focus into the menu (onto the first item) when it opens", async () => {
    const { toggle } = openMenu();
    await userEvent.click(toggle);

    expect(screen.getByText("Rename").closest("button")).toHaveFocus();
  });

  it("restores focus to the toggle button when closed via outside click", async () => {
    const { toggle } = openMenu();
    await userEvent.click(toggle);
    expect(screen.getByText("Rename").closest("button")).toHaveFocus();

    // mousedown outside the menu and the toggle button both close it.
    await userEvent.click(document.body);

    expect(toggle).toHaveFocus();
  });

  it("closes on Escape, unlike before this fix (previously only mousedown outside-click worked)", async () => {
    const { toggle } = openMenu();
    await userEvent.click(toggle);
    expect(screen.getByRole("menu")).toBeInTheDocument();

    await userEvent.keyboard("{Escape}");

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(toggle).toHaveFocus();
  });

  it("traps Tab within the menu", async () => {
    const { toggle } = openMenu();
    await userEvent.click(toggle);

    const menu = screen.getByRole("menu");
    const items = Array.from(menu.querySelectorAll<HTMLElement>("button:not([disabled])"));
    const first = items[0]!;
    const last = items[items.length - 1]!;

    last.focus();
    await userEvent.tab();
    expect(first).toHaveFocus();

    first.focus();
    await userEvent.tab({ shift: true });
    expect(last).toHaveFocus();
  });

  // Hermes review (PR #592): role="menu" implies APG arrow-key navigation
  // among role="menuitem" children, on top of (not instead of) the Tab
  // trap above. The disabled "Move (drag tab)" item must be skipped, same
  // as it already is from the Tab order.
  it("moves focus among menu items with ArrowDown/ArrowUp, skipping the disabled item, and wraps at both ends", async () => {
    const { toggle } = openMenu();
    await userEvent.click(toggle);

    const menu = screen.getByRole("menu");
    const items = Array.from(
      menu.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])'),
    );
    const rename = screen.getByText("Rename").closest("button")!;
    const killItem = items[items.length - 1]!;
    expect(rename).toHaveFocus();

    // Issue: narrow headers overflow — "Split right"/"Split down" now sit
    // between Rename and Move/View timeline (PaneActionsMenu.tsx), so
    // that's the next item ArrowDown reaches from Rename.
    await userEvent.keyboard("{ArrowDown}");
    expect(screen.getByText("Split right").closest("button")).toHaveFocus();

    await userEvent.keyboard("{ArrowUp}");
    expect(rename).toHaveFocus();

    // Wraps backward past the first item to the last (non-disabled) one.
    await userEvent.keyboard("{ArrowUp}");
    expect(killItem).toHaveFocus();

    // Wraps forward past the last item back to the first.
    await userEvent.keyboard("{ArrowDown}");
    expect(rename).toHaveFocus();
  });

  it("moves focus to the first/last menu item with Home/End", async () => {
    const { toggle } = openMenu();
    await userEvent.click(toggle);

    const menu = screen.getByRole("menu");
    const items = Array.from(
      menu.querySelectorAll<HTMLElement>('[role="menuitem"]:not([disabled])'),
    );
    const rename = items[0]!;
    const killItem = items[items.length - 1]!;

    await userEvent.keyboard("{End}");
    expect(killItem).toHaveFocus();

    await userEvent.keyboard("{Home}");
    expect(rename).toHaveFocus();
  });

  it("does not restore focus to the toggle button when closing by opening the timeline panel", async () => {
    const { toggle } = openMenu();
    await userEvent.click(toggle);

    await userEvent.click(screen.getByText("View timeline"));

    expect(toggle).not.toHaveFocus();
  });

  it("does not restore focus to the toggle button when the kill click closes the pane", async () => {
    const { toggle, props } = openMenu();
    await userEvent.click(toggle);

    await userEvent.click(screen.getByText("Kill session"));

    expect(props.api.close).toHaveBeenCalled();
    expect(toggle).not.toHaveFocus();
  });

  // Pins the trade-off documented alongside the outside-click handler's
  // `e.preventDefault()` (added to fix a focus-restore race — see that
  // handler's own comment in PaneTab.tsx): preventing mousedown's default
  // action only suppresses the browser's own focus-shift-on-mousedown, not
  // the click event itself, so a real interactive element sitting outside
  // the menu (here, the tab's own "Close pane" button, a sibling in the tab
  // bar, not the overflow menu) must still fire its own click handler
  // normally when clicked while the menu happens to be open.
  it("still fires a real button's own click handler when it closes the menu as an outside click", async () => {
    const { toggle, props } = openMenu();
    await userEvent.click(toggle);
    expect(screen.getByRole("menu")).toBeInTheDocument();

    await userEvent.click(
      screen.getByTitle("Close pane — detaches your view, session keeps running"),
    );

    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(props.api.close).toHaveBeenCalled();
  });
});

// Audit finding 9 — the rename was optimistic with no rollback, and the
// rejection was dropped by the call site (`void renameSession(...)`), so a
// failed rename left the tab showing a name the server never accepted and
// told the user nothing.
describe("failed rename (audit finding 9)", () => {
  async function renameTo(newName: string) {
    const props = makeProps();
    render(<PaneTab {...props} />);
    await userEvent.dblClick(screen.getByText("claude code"));
    const input = screen.getByDisplayValue("claude code") as HTMLInputElement;
    await userEvent.clear(input);
    await userEvent.type(input, newName);
    await userEvent.keyboard("{Enter}");
    return props;
  }

  it("reports the failure to the user", async () => {
    renameSession.mockRejectedValue(new Error("server said no"));
    await renameTo("renamed");
    await waitFor(() => {
      expect(reportError).toHaveBeenCalledWith(
        "Could not rename the session.",
        expect.stringContaining("server said no"),
      );
    });
  });

  it("puts the dockview tab title back", async () => {
    renameSession.mockRejectedValue(new Error("server said no"));
    const props = await renameTo("renamed");
    await waitFor(() => {
      expect(props.api.setTitle).toHaveBeenLastCalledWith("claude code");
    });
  });

  it("leaves the optimistic title in place when the rename succeeds", async () => {
    const props = await renameTo("renamed");
    await waitFor(() => {
      expect(props.api.setTitle).toHaveBeenCalledWith("renamed");
    });
    expect(reportError).not.toHaveBeenCalled();
  });
});

// #3106 — dockview names its tab element with an aria-label of the bare
// title, but the tab shows more than that (the branch, the status badge);
// axe's label-content-name-mismatch. The tab is named by what it shows.
describe("dock tab name (#3106)", () => {
  it("names dockview's tab by its visible content, not by the bare title", () => {
    session.liveBranch = "feat/login";
    const { container } = render(
      <div className="dv-tab" role="tab" aria-label="claude code">
        <PaneTab {...makeProps()} />
      </div>,
    );
    const tab = screen.getByRole("tab");
    const leading = container.querySelector<HTMLElement>(".pane-tab-leading")!;
    expect(tab).toHaveAttribute("aria-labelledby", leading.id);
    expect(leading).toHaveTextContent("feat/login");
    expectNameHasVisibleText(tab, leading);
    // The close and actions buttons are not part of it.
    expect(tab).not.toHaveAccessibleName(/close pane|more actions/i);
  });

  it("names the new tab element dockview builds when the pane moves to another group", () => {
    vi.useFakeTimers();
    try {
      const first = document.createElement("div");
      first.className = "dv-tab";
      document.body.appendChild(first);
      render(<PaneTab {...makeProps()} />, { container: first });
      const content = first.querySelector(".pane-tab")!;
      // What dockview does: a new tab element in the new group, this
      // component's element moved into it, no remount.
      const second = document.createElement("div");
      second.className = "dv-tab";
      document.body.appendChild(second);
      second.appendChild(content);
      act(() => {
        groupChangeHandler?.();
        vi.runOnlyPendingTimers();
      });
      expect(second).toHaveAttribute("aria-labelledby");
      expect(first).not.toHaveAttribute("aria-labelledby");
      // Back where React put it, so the test's own unmount finds it.
      first.appendChild(content);
      second.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the tab a frame later when it mounts before dockview attaches it", () => {
    vi.useFakeTimers();
    try {
      const loose = document.createElement("div");
      document.body.appendChild(loose);
      render(<PaneTab {...makeProps()} />, { container: loose });
      const tab = document.createElement("div");
      tab.className = "dv-tab";
      document.body.appendChild(tab);
      tab.appendChild(loose);
      act(() => {
        vi.runOnlyPendingTimers();
      });
      expect(tab).toHaveAttribute("aria-labelledby");
      document.body.appendChild(loose);
      tab.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the reference when the tab unmounts", () => {
    const host = document.createElement("div");
    host.className = "dv-tab";
    document.body.appendChild(host);
    const { unmount } = render(<PaneTab {...makeProps()} />, { container: host });
    expect(host).toHaveAttribute("aria-labelledby");
    unmount();
    expect(host).not.toHaveAttribute("aria-labelledby");
    host.remove();
  });
});

// #3122 — a pane a fold or phone open added here in the background carries a
// "new" dot until it is first shown on this desktop.
describe("new-pane mark (#3122)", () => {
  const panelId = () => `session-${BASE_SESSION.id}`;
  // dockview's own tab element, which it names with the bare title. #3106 —
  // the tab is named by its visible content instead (the title, then the
  // status badge; jsdom has no layout, so it runs the parts together).
  const inDvTab = (props: ReturnType<typeof makeProps>) => (
    <div className="dv-tab" role="tab" aria-label="claude code">
      <PaneTab {...props} />
    </div>
  );

  it("shows the dot and ', new' in the tab's name while marked", () => {
    newPanelIds = [panelId()];
    const { container } = render(inDvTab(makeProps()));
    expect(container.querySelector(".pane-tab-new-dot")).not.toBeNull();
    expect(screen.getByRole("tab", { name: /^claude code.*, new$/ })).toBeInTheDocument();
  });

  it("shows neither when the pane is not marked", () => {
    const { container } = render(inDvTab(makeProps()));
    expect(container.querySelector(".pane-tab-new-dot")).toBeNull();
    expect(screen.getByRole("tab", { name: /^claude code(?!.*new)/ })).toBeInTheDocument();
  });

  it("clears both when the tab is activated", async () => {
    newPanelIds = [panelId()];
    const props = makeProps();
    const { container, rerender } = render(inDvTab(props));
    expect(screen.getByRole("tab", { name: /^claude code.*, new$/ })).toBeInTheDocument();
    expect(clearPanelNew).not.toHaveBeenCalled();
    (props.api as { isActive: boolean }).isActive = true;
    act(() => activeChangeHandler?.({ isActive: true }));
    await waitFor(() => expect(clearPanelNew).toHaveBeenCalledWith(panelId()));
    rerender(inDvTab(props));
    expect(container.querySelector(".pane-tab-new-dot")).toBeNull();
    expect(screen.getByRole("tab", { name: /^claude code(?!.*new)/ })).toBeInTheDocument();
  });

  it("clears when a background tab becomes its group's visible one", () => {
    newPanelIds = [panelId()];
    render(<PaneTab {...makeProps()} />);
    act(() => visibilityChangeHandler?.({ isVisible: false }));
    expect(clearPanelNew).not.toHaveBeenCalled();
    act(() => visibilityChangeHandler?.({ isVisible: true }));
    expect(clearPanelNew).toHaveBeenCalledWith(panelId());
  });

  it("keeps ', new' in the name when dockview rewrites the label on a title change", () => {
    newPanelIds = [panelId()];
    const props = makeProps();
    const { container } = render(inDvTab(props));
    const dvTab = container.querySelector<HTMLElement>(".dv-tab")!;
    // What dockview's own Tab listener does: the label is no longer the name.
    dvTab.setAttribute("aria-label", "renamed by the agent");
    act(() => titleChangeHandler?.({ title: "renamed by the agent" }));
    expect(dvTab).toHaveAccessibleName(/^claude code.*, new$/);
  });

  it("keeps the mark on a split pane its group hides and shows again", () => {
    newPanelIds = [panelId()];
    const props = makeProps({ isVisible: true });
    render(<PaneTab {...props} />);
    // Another group maximized: this group, and so this pane, hidden.
    (props.api.group.api as { isVisible: boolean }).isVisible = false;
    act(() => visibilityChangeHandler?.({ isVisible: false }));
    (props.api.group.api as { isVisible: boolean }).isVisible = true;
    act(() => visibilityChangeHandler?.({ isVisible: true }));
    expect(clearPanelNew).not.toHaveBeenCalled();
  });

  it("clears a split pane shown again after another tab of its group was in front", () => {
    newPanelIds = [panelId()];
    render(<PaneTab {...makeProps({ isVisible: true })} />);
    act(() => visibilityChangeHandler?.({ isVisible: false }));
    act(() => visibilityChangeHandler?.({ isVisible: true }));
    expect(clearPanelNew).toHaveBeenCalledWith(panelId());
  });

  it("clears on a pane that is already the active one", async () => {
    newPanelIds = [panelId()];
    render(<PaneTab {...makeProps({ isActive: true })} />);
    await waitFor(() => expect(clearPanelNew).toHaveBeenCalledWith(panelId()));
  });

  // A click on another tab of the same group activates the group, and so
  // this panel, for an instant before the clicked tab takes over.
  it("keeps the mark through a momentary activation", async () => {
    newPanelIds = [panelId()];
    render(<PaneTab {...makeProps()} />);
    act(() => {
      activeChangeHandler?.({ isActive: true });
      activeChangeHandler?.({ isActive: false });
    });
    act(() => activeChangeHandler?.({ isActive: true }));
    await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    expect(clearPanelNew).not.toHaveBeenCalled();
  });

  it("shows the mark and the attention state together, neither hiding the other", () => {
    newPanelIds = [panelId()];
    session = {
      ...BASE_SESSION,
      attention: true,
      sessionStatus: "needs_input",
      sessionStatusAttentionRequired: true,
    } as Session;
    const { container } = render(<PaneTab {...makeProps()} />);
    const tab = container.querySelector(".pane-tab")!;
    expect(tab).toHaveClass("attention-ring");
    expect(container.querySelector(".pane-tab-new-dot")).not.toBeNull();
    expect(container.querySelector(".pane-tab-badge")).not.toBeNull();
  });
});

// The tab button is one of the close routes that must not drop unsaved edits.
describe("closing a pane with unsaved file edits", () => {
  it("does not close it outright", async () => {
    const props = makeProps();
    putDraft(1, undefined, { path: ".env", content: "", size: 0, mtimeMs: 1 }, "x", props.api.id);
    render(<PaneTab {...props} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Close pane" }));
    expect(props.api.close).not.toHaveBeenCalled();
  });
});
