// @vitest-environment jsdom
// SessionRow row 1 — the `.session-item-row` strip: status label, kebab
// menu, and rename-in-place. Split out of the former monolithic
// SessionRow.test.tsx (PR 27 phase 2, Wave 5 of
// .claude/plans/can-we-do-a-warm-cocke.md) — owns every test that exercises
// Header.tsx's own region. Still mounts the full `<SessionRow>` (see
// GitLine.test.tsx's own header comment for why — same reasoning: the
// status label's text/tooltip is derived from STATUS_PRESENTATION/
// formatStatusLabel/isStatusReachable in SessionRow itself, which Header
// only receives inside an already-built `metaLine` node). Rename IS entirely
// local to Header's own state, but a full mount is still the simplest way
// to drive it through real DOM events (double-click/Enter/Escape/blur)
// without hand-building Header's dozen other props.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SessionRow } from "../Sidebar.js";
import { useDashboardStore } from "../store/index.js";
import {
  type GitBranchesResult,
  type GitDiffStats,
  type GitHubPRsStatus,
  type GitStatus,
  type NotificationEvent,
  type Project,
  type Session,
} from "../api/index.js";
import { makeSession, makeProject } from "../test/fixtures.js";

let events: Record<number, NotificationEvent[]>;
let sessionGitStatuses: Record<number, GitStatus | null>;
let gitDiffStats: Record<number, GitDiffStats | null>;
let gitBranchesByProject: Record<number, GitBranchesResult | undefined>;
let prsByProject: Record<number, GitHubPRsStatus | undefined>;
let sessions: Session[];
let tasks: Array<{
  sessionId: number | null;
  reviewSessionId: number | null;
  prNumber: number | null;
}>;
const promoteSessionMock = vi.fn().mockResolvedValue(undefined);
const declinePromoteMock = vi.fn().mockResolvedValue(undefined);
const renameSessionMock = vi.fn().mockResolvedValue(undefined);
const setSessionWatchPrMock = vi.fn().mockResolvedValue(undefined);
const restoreSessionMock = vi.fn().mockResolvedValue({ resumed: true });
const pushToastMock = vi.fn();
const reportErrorMock = vi.fn();
// #719 — stable per-session mute toggle mock, defined at module scope (NOT
// inside the hoisted vi.mock factory) so both the reactive selector and
// getState() return the SAME instance — the kebab test asserts on
// getState().toggleSessionMute after a click, which would miss a fresh
// vi.fn() created per getState() call.
const toggleSessionMuteMock = vi.fn();
let layoutMode = "desktop";
const openBranchMock = vi.fn();
const openViewMock = vi.fn();
vi.mock("../store/index.js", () => {
  const useDashboardStore = (selector: (s: unknown) => unknown) =>
    selector({
      settings: { sessions: { confirmBeforeKill: false }, layoutMode },
      theme: "dark",
      events,
      sessionGitStatuses,
      gitDiffStats,
      gitBranchesByProject,
      prsByProject,
      tasks,
      openRightSidebarPr: vi.fn(),
      sessions,
      mutedSessionIds: [],
      promoteSession: promoteSessionMock,
      declinePromote: declinePromoteMock,
      renameSession: renameSessionMock,
      setSessionWatchPr: setSessionWatchPrMock,
      toggleSessionMute: toggleSessionMuteMock,
    });
  useDashboardStore.getState = () => ({
    events,
    sessions,
    mutedSessionIds: [],
    toggleSessionMute: toggleSessionMuteMock,
    restoreSession: restoreSessionMock,
    reportError: reportErrorMock,
    pushToast: pushToastMock,
    requestOpenSession: vi.fn(),
    openRightSidebarBranch: openBranchMock,
    openRightSidebarView: openViewMock,
  });
  return { useDashboardStore };
});

const PROJECT: Project = makeProject();

beforeEach(() => {
  events = {};
  sessionGitStatuses = {};
  gitDiffStats = {};
  gitBranchesByProject = {};
  prsByProject = {};
  sessions = [];
  tasks = [];
  setSessionWatchPrMock.mockReset();
  setSessionWatchPrMock.mockResolvedValue(undefined);
  reportErrorMock.mockClear();
  layoutMode = "desktop";
  localStorage.clear();
});

describe("SessionRow row 1 — header: kebab menu", () => {
  it("does not show the kebab menu for a killed session", () => {
    render(
      <SessionRow
        session={makeSession({ status: "killed" })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    expect(screen.queryByTitle("More…")).not.toBeInTheDocument();
  });

  it("offers 'Mute notifications' in the kebab and toggles the session (#719)", async () => {
    const user = userEvent.setup();
    render(
      <SessionRow
        session={makeSession({ status: "active" })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );

    await user.click(screen.getByTitle("More…"));
    const muteItem = screen.getByText("Mute notifications");
    await user.click(muteItem);

    expect(useDashboardStore.getState().toggleSessionMute).toHaveBeenCalledWith(expect.any(Number));
  });
});

describe("SessionRow row 1 — header: restore after a host reboot", () => {
  const interrupted = () =>
    makeSession({
      status: "exited",
      sessionStatus: "exited",
      interruptedAt: "2026-12-11T10:00:00.000Z",
      restoreAgentSessionId: "conv-1",
    });
  const renderRow = (session: Session) =>
    render(<SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />);

  it("says the session was interrupted by the reboot, not that it exited", () => {
    renderRow(interrupted());
    expect(screen.getAllByText(/interrupted by reboot/).length).toBeGreaterThan(0);
  });

  it("offers Restore for an interrupted session and calls the store with its id", async () => {
    const session = interrupted();
    renderRow(session);
    await userEvent.click(screen.getByTitle("Restore session"));
    expect(restoreSessionMock).toHaveBeenCalledWith(session.id);
  });

  it("tells the human whether the conversation was reopened or relaunched fresh", async () => {
    for (const [resumed, text] of [
      [true, /reopened its conversation/],
      [false, /relaunched fresh/],
    ] as const) {
      pushToastMock.mockClear();
      restoreSessionMock.mockResolvedValueOnce({ resumed });
      const { unmount } = renderRow(interrupted());
      await userEvent.click(screen.getByTitle("Restore session"));
      await vi.waitFor(() =>
        expect(pushToastMock).toHaveBeenCalledWith({ message: expect.stringMatching(text) }),
      );
      unmount();
    }
  });

  it("asks for a second click when there is no conversation to reopen", async () => {
    restoreSessionMock.mockClear();
    renderRow({ ...interrupted(), restoreAgentSessionId: null });
    await userEvent.click(screen.getByTitle(/it starts empty/));
    expect(restoreSessionMock).not.toHaveBeenCalled();
    await userEvent.click(screen.getByTitle(/click again to confirm/));
    expect(restoreSessionMock).toHaveBeenCalledTimes(1);
  });

  it("reports a failed restore instead of dropping it", async () => {
    restoreSessionMock.mockRejectedValueOnce(new Error("working directory is gone"));
    renderRow(interrupted());
    await userEvent.click(screen.getByTitle("Restore session"));
    await vi.waitFor(() =>
      expect(reportErrorMock).toHaveBeenCalledWith(
        "Could not restore the session.",
        expect.stringContaining("working directory is gone"),
      ),
    );
  });

  it("does not offer Restore for a session that simply exited, or a live one", async () => {
    for (const session of [
      makeSession({ status: "exited", sessionStatus: "exited", interruptedAt: null }),
      makeSession({ status: "active", interruptedAt: null }),
    ]) {
      const { unmount } = renderRow(session);
      expect(screen.queryByTitle(/Restore session/)).not.toBeInTheDocument();
      unmount();
    }
  });
});

describe("SessionRow row 1 — header: Reveal in Git", () => {
  const renderRow = (liveBranch: string | null) =>
    render(
      <SessionRow
        session={makeSession({ status: "active", liveBranch })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );

  it("opens the Source Control view on the session's branch", async () => {
    sessionGitStatuses = {};
    renderRow("feat/x");
    await userEvent.click(screen.getByTitle("More…"));
    await userEvent.click(screen.getByText("Reveal in Git"));
    expect(openBranchMock).toHaveBeenCalledWith(PROJECT.id, "feat/x");
  });

  it("is not offered on phone, where there is no right sidebar", async () => {
    layoutMode = "phone";
    renderRow("feat/x");
    await userEvent.click(screen.getByTitle("More…"));
    expect(screen.queryByText("Reveal in Git")).not.toBeInTheDocument();
    expect(openBranchMock).not.toHaveBeenCalled();
  });

  it("falls back to just opening the Git view when the branch is unknown", async () => {
    renderRow(null);
    await userEvent.click(screen.getByTitle("More…"));
    await userEvent.click(screen.getByText("Reveal in Git"));
    expect(openViewMock).toHaveBeenCalledWith("git", PROJECT.id);
  });
});

describe("SessionRow row 1 — header: status label", () => {
  it("shows 'Needs permission' label when sessionStatus is awaiting_permission", async () => {
    const session = makeSession({
      permissionState: "pending",
      sessionStatus: "awaiting_permission",
      sessionStatusSeverity: "blocked",
    });
    const { findByText } = render(
      <SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />,
    );
    expect(await findByText("Needs permission")).toBeInTheDocument();
  });

  it("shows 'Plan ready' label when sessionStatus is awaiting_plan", async () => {
    const session = makeSession({
      planState: "pending",
      sessionStatus: "awaiting_plan",
      sessionStatusSeverity: "blocked",
    });
    const { findByText } = render(
      <SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />,
    );
    expect(await findByText("Plan ready")).toBeInTheDocument();
  });

  it("shows 'API error' label when sessionStatus is api_error", async () => {
    const session = makeSession({
      errorState: "api_error",
      sessionStatus: "api_error",
      sessionStatusSeverity: "failed",
    });
    const { findByText } = render(
      <SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />,
    );
    expect(await findByText("API error")).toBeInTheDocument();
  });

  it("shows 'exited: clear' label when sessionStatus is exited with a matching detail", async () => {
    const session = makeSession({
      status: "exited",
      endedReason: "clear",
      sessionStatus: "exited",
      sessionStatusSeverity: "gone",
      sessionStatusDetail: "clear",
    });
    const { findByText } = render(
      <SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />,
    );
    expect(await findByText("exited: clear")).toBeInTheDocument();
  });

  // Issue #1886 — the ended-row fade stops short of `.session-meta-line`
  // (#3286 moved the label there, onto the row's second line). The contrast
  // guard models that chain by hand; this render is what makes moving the
  // label out of the line fail a test. Direct parents, matching the `>`
  // combinators in sidebar.css: a wrapper inserted between any two of these
  // is the same break.
  it("nests the status label in the meta line, inside the session item", () => {
    const { container } = render(
      <SessionRow
        session={makeSession({
          status: "exited",
          endedReason: "clear",
          sessionStatus: "exited",
          sessionStatusSeverity: "gone",
          sessionStatusDetail: "clear",
        })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    const label = container.querySelector(".session-status-label");
    expect(label).not.toBeNull();
    const line = label!.parentElement;
    expect(line).toHaveClass("session-meta-line");
    const item = line!.parentElement;
    expect(item).toHaveClass("session-item");
    expect(item).toHaveClass("status-exited");
    // The title strip is a sibling, above it.
    expect(line!.previousElementSibling).toHaveClass("session-item-row");
  });

  it("shows 'Finished' label when sessionStatus is finished", async () => {
    const session = makeSession({
      lastTurnEndedAt: Date.now(),
      sessionStatus: "finished",
      sessionStatusSeverity: "done",
    });
    const { findByText } = render(
      <SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />,
    );
    expect(await findByText("Finished")).toBeInTheDocument();
  });

  it("renders a long sessionStatusDetail as a single truncating label with a title, not a spilling one (sidebar overflow fix)", async () => {
    const longDetail =
      'Bash: grep -n "OUTPUT_IMMUNE_KINDS" -A 30 /home/bjoern/projects/claude-remote-session/src';
    const session = makeSession({
      errorState: "tool_failure",
      sessionStatus: "tool_failure",
      sessionStatusSeverity: "failed",
      sessionStatusDetail: longDetail,
    });
    const { container, findByText } = render(
      <SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />,
    );
    // #3286 — the meta line caps the text at 60 characters (the name a
    // screen reader reads carries the same capped text); the tooltip keeps it all.
    const label = await findByText(/^Tool failure: Bash: grep .*…$/);
    expect(label.textContent).toHaveLength(60);
    expect(label).toHaveClass("session-status-label");
    expect(label).toHaveAttribute("title", `Tool failure: ${longDetail}`);
    // Exactly one label span — the overflow guard is CSS (ellipsis), not a
    // second truncated element rendered alongside the full text.
    expect(container.querySelectorAll(".session-status-label")).toHaveLength(1);
  });

  // Issue #319 — estimated status rendering: when an agent's emits DON'T
  // cover a session's status, the row gets .status-estimated styling and the
  // dot gets the .estimated class + a tooltip explaining it's inferred.
  it("renders estimated styling when agent emits don't cover the session status", async () => {
    const session = makeSession({
      command: "claude code",
      sessionStatus: "api_error",
      sessionStatusSeverity: "failed",
      hookEmits: [], // no emits -> api_error is unreachable
      pendingDevServerPort: null,
      outstandingBackgroundTasks: [],
    });
    render(<SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />);

    // Row-level: should have both status-attention (severity stripe) and
    // status-estimated (dotted border-left) classes.
    const row = await screen.findByText("API error").then((el) => el.closest(".session-item"));
    expect(row).toBeTruthy();
    expect(row!.classList.contains("status-attention")).toBe(true);
    expect(row!.classList.contains("status-estimated")).toBe(true);

    // Dot: should carry .estimated class and tooltip.
    const dot = row!.querySelector(".session-dot-wrap");
    expect(dot).toBeTruthy();
    expect(dot!.getAttribute("title")).toBe(
      "Estimated status — this agent doesn't report this state directly",
    );
    expect(dot!.querySelector(".session-dot-error.estimated")).toBeTruthy();
  });

  it("does not render estimated styling when agent emits cover the session status", async () => {
    const session = makeSession({
      command: "claude code",
      sessionStatus: "api_error",
      sessionStatusSeverity: "failed",
      hookEmits: ["stop_failure"], // covers api_error
      pendingDevServerPort: null,
      outstandingBackgroundTasks: [],
    });
    render(<SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />);

    const row = await screen.findByText("API error").then((el) => el.closest(".session-item"));
    expect(row).toBeTruthy();
    expect(row!.classList.contains("status-attention")).toBe(true);
    expect(row!.classList.contains("status-estimated")).toBe(false);

    const dot = row!.querySelector(".session-dot-wrap");
    expect(dot).toBeTruthy();
    expect(dot!.getAttribute("title")).toBeNull();
    expect(dot!.querySelector(".session-dot-error:not(.estimated)")).toBeTruthy();
  });
});

describe("SessionRow row 1 — header: rename", () => {
  it("double-clicking the session name opens rename input pre-filled with the current title", async () => {
    const session = makeSession({ lastTitle: "My Shell Session", command: "bash" });
    const user = userEvent.setup();
    const { container } = render(
      <SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />,
    );

    const nameEl = container.querySelector(".session-name")!;
    await user.dblClick(nameEl);

    const input = container.querySelector(".session-rename-input") as HTMLInputElement;
    expect(input).toBeTruthy();
    expect(input.value).toBe("My Shell Session");
    expect(container.querySelector(".session-name")).toBeNull();
  });

  it("double-clicking the session name fills the rename input with the nameLocked name", async () => {
    const session = makeSession({
      name: "Renamed Title",
      nameLocked: true,
      lastTitle: "Original Title",
      command: "bash",
    });
    const user = userEvent.setup();
    const { container } = render(
      <SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />,
    );

    const nameEl = container.querySelector(".session-name")!;
    await user.dblClick(nameEl);

    const input = container.querySelector(".session-rename-input") as HTMLInputElement;
    expect(input.value).toBe("Renamed Title");
  });

  it("commits the rename on Enter and calls renameSession", async () => {
    renameSessionMock.mockClear();
    const session = makeSession({ command: "bash" });
    const user = userEvent.setup();
    const { container } = render(
      <SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />,
    );

    const nameEl = container.querySelector(".session-name")!;
    await user.dblClick(nameEl);
    const input = container.querySelector(".session-rename-input") as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "New Name");
    await user.keyboard("{Enter}");

    expect(renameSessionMock).toHaveBeenCalledWith(session.id, "New Name");
    // Should revert to showing the span, not the input
    expect(container.querySelector(".session-name")).toBeTruthy();
    expect(container.querySelector(".session-rename-input")).toBeNull();
  });

  it("does not call renameSession on Enter when the input is empty", async () => {
    renameSessionMock.mockClear();
    const session = makeSession({ command: "bash" });
    const user = userEvent.setup();
    const { container } = render(
      <SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />,
    );

    const nameEl = container.querySelector(".session-name")!;
    await user.dblClick(nameEl);
    const input = container.querySelector(".session-rename-input") as HTMLInputElement;
    await user.clear(input);
    await user.keyboard("{Enter}");

    expect(renameSessionMock).not.toHaveBeenCalled();
    expect(container.querySelector(".session-name")).toBeTruthy();
  });

  it("cancels the rename on Escape", async () => {
    renameSessionMock.mockClear();
    const session = makeSession({ lastTitle: "Original", command: "bash" });
    const user = userEvent.setup();
    const { container } = render(
      <SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />,
    );

    const nameEl = container.querySelector(".session-name")!;
    await user.dblClick(nameEl);
    const input = container.querySelector(".session-rename-input") as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "Typed But Cancelled");
    await user.keyboard("{Escape}");

    expect(renameSessionMock).not.toHaveBeenCalled();
    expect(container.querySelector(".session-name")).toBeTruthy();
    expect(container.querySelector(".session-rename-input")).toBeNull();
    expect(container.querySelector(".session-name")!.textContent).toBe("Original");
  });

  it("commits the rename on blur (click away)", async () => {
    renameSessionMock.mockClear();
    const session = makeSession({ command: "bash" });
    const user = userEvent.setup();
    const { container } = render(
      <SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />,
    );

    const nameEl = container.querySelector(".session-name")!;
    await user.dblClick(nameEl);
    const input = container.querySelector(".session-rename-input") as HTMLInputElement;
    await user.clear(input);
    await user.type(input, "Blur Rename");
    // Click somewhere else to blur the input
    await user.click(container.querySelector(".session-item")!);

    expect(renameSessionMock).toHaveBeenCalledWith(session.id, "Blur Rename");
    expect(container.querySelector(".session-name")).toBeTruthy();
  });

  it("opens the rename input from the kebab menu Rename item", async () => {
    const session = makeSession({
      command: "bash",
      status: "active",
      lastTitle: "Kebab Rename",
    });
    const user = userEvent.setup();
    const { container } = render(
      <SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />,
    );

    await user.click(screen.getByTitle("More…"));
    await user.click(await screen.findByText("Rename"));

    const input = container.querySelector(".session-rename-input") as HTMLInputElement;
    expect(input).toBeTruthy();
    expect(input.value).toBe("Kebab Rename");
  });
});

describe("SessionRow row 1 — watch pull request (#3983)", () => {
  beforeEach(() => {
    prsByProject = {
      [PROJECT.id]: {
        configured: true,
        prs: [{ number: 42, headBranch: "feat/watch", title: "Watch PR" }],
      } as unknown as GitHubPRsStatus,
    };
  });

  it("shows the indicator only while watchPr is true", () => {
    const { rerender, container } = render(
      <SessionRow
        session={makeSession({ status: "active", watchPr: false })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    expect(container.querySelector(".session-watch-pr-indicator")).toBeNull();

    rerender(
      <SessionRow
        session={makeSession({ status: "active", watchPr: true })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    expect(container.querySelector(".session-watch-pr-indicator")).toBeTruthy();
  });

  it("shows a checkable kebab item only for eligible non-task agent sessions with a matching PR", async () => {
    const user = userEvent.setup();
    const { unmount } = render(
      <SessionRow
        session={makeSession({
          status: "active",
          canQueuePrompts: true,
          liveBranch: "feat/watch",
          watchPr: false,
        })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    await user.click(screen.getByTitle("More…"));
    const item = await screen.findByRole("menuitemcheckbox", { name: "Watch pull request" });
    expect(item).toHaveAttribute("aria-checked", "false");
    await user.click(item);
    expect(setSessionWatchPrMock).toHaveBeenCalledWith(1, true);
    unmount();

    // Hidden when task-owned or missing canQueuePrompts.
    tasks = [{ sessionId: 1, reviewSessionId: null, prNumber: 42 }];
    render(
      <SessionRow
        session={makeSession({
          status: "active",
          canQueuePrompts: true,
          liveBranch: "feat/watch",
          watchPr: true,
        })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    await user.click(screen.getByTitle("More…"));
    expect(screen.queryByRole("menuitemcheckbox", { name: "Watch pull request" })).toBeNull();
  });

  it("uses a short non-interactive label on the indicator and keeps Stop watching when no PR matches", async () => {
    const user = userEvent.setup();
    const { container, unmount } = render(
      <SessionRow
        session={makeSession({
          status: "active",
          canQueuePrompts: true,
          liveBranch: "feat/watch",
          watchPr: true,
        })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    const indicator = container.querySelector(".session-watch-pr-indicator");
    expect(indicator).toHaveAttribute("aria-label", "Watching PR #42");
    expect(indicator).toHaveAttribute("title", "Watching PR #42");
    unmount();

    // Even after moving to a branch with no matching open PR, watchPr can still be turned off.
    render(
      <SessionRow
        session={makeSession({
          status: "active",
          canQueuePrompts: true,
          liveBranch: "other-branch",
          watchPr: true,
        })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    await user.click(screen.getByTitle("More…"));
    const item = await screen.findByRole("menuitemcheckbox", { name: "Watch pull request" });
    expect(item).toHaveAttribute("aria-checked", "true");
    expect(item).toHaveAttribute("title", "Stop watching");
    await user.click(item);
    expect(setSessionWatchPrMock).toHaveBeenCalledWith(1, false);
  });
});
