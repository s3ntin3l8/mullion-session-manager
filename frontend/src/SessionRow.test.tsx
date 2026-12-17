// @vitest-environment jsdom
// Integration-level SessionRow tests only — behaviors that only make sense
// at the fully-assembled row (drag-and-drop, click-through, keyboard a11y,
// the depth prop, cascade-aware end-session confirmation, title/status-line
// wiring, and the PromoteDialog trigger/auto-open). Split out of the former
// monolithic 1912-line SessionRow.test.tsx (PR 27 phase 2, Wave 5 of
// .claude/plans/can-we-do-a-warm-cocke.md) — region-specific behavior now
// lives alongside its component in session-row/*.test.tsx:
//   - session-row/Header.test.tsx — kebab menu, status label, rename
//   - session-row/GitLine.test.tsx — row 3, git details
//   - session-row/FileChanges.test.tsx — row 4, file-change chips + diff
//   - session-row/Chips.test.tsx — rows 5/6, subagent + background-task chips
// diffUtils.ts's own parseUnifiedDiff pure-function tests (previously
// piggybacked here) moved to diffUtils.test.ts.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SessionRow } from "./Sidebar.js";
import {
  type GitBranchesResult,
  type GitDiffStats,
  type GitHubPRsStatus,
  type GitStatus,
  type Host,
  type NotificationEvent,
  type Project,
  type Session,
  type Task,
} from "./api/index.js";
import { makeSession, makeProject, makeHost, makeTask } from "./test/fixtures.js";
import { expectNameHasVisibleText, expectNoNestedInteractive } from "./test/a11y.js";

// ConfirmButton checks settings.sessions.confirmBeforeKill from the store —
// default it to false so the test doesn't need a full store hydrate. Every
// mutable slice below is a `let` (not inlined into the factory) so
// individual tests can reassign it before rendering — mirrors
// PaneTab.test.tsx's own mutable-mock-state pattern for this same store
// mock shape.
let events: Record<number, NotificationEvent[]>;
let sessionGitStatuses: Record<number, GitStatus | null>;
let gitDiffStats: Record<number, GitDiffStats | null>;
let gitBranchesByProject: Record<number, GitBranchesResult | undefined>;
let prsByProject: Record<number, GitHubPRsStatus | undefined>;
// Phase 5 (Track B, issue #196 5.6) — the full session list, used to
// compute a row's live child count for the cascade-aware kill confirmation.
// Defaults to [] in beforeEach; tests exercising the cascade UI set it
// before rendering.
let sessions: Session[];
// Issue #3285 — a Task Master worker's row is titled by its task.
let tasks: Task[] = [];
// Issue #1727 — the hosts the fleet knows about, for the per-session host
// badge. Defaults to one remote host so the badge's name lookup has
// something to find.
let hosts: Host[];
let confirmBeforeKill = false;
let activePanelId: string | null = null;
// Issue #271 — PromoteDialog (rendered from SessionRow's kebab menu / the
// promoteState==="pending" auto-open) reads these two store actions.
const promoteSessionMock = vi.fn().mockResolvedValue(undefined);
const declinePromoteMock = vi.fn().mockResolvedValue(undefined);
const renameSessionMock = vi.fn().mockResolvedValue(undefined);
// Issue #351 — session.hookEmits (matched adapter emits surfaced on each
// session) determines whether statusEstimated renders. Tests that don't
// care about estimated status get hookEmits: [] from makeSession's default.
vi.mock("./store/index.js", () => {
  // The state object is built INSIDE the selector callback (call-time, during
  // render) rather than at mock-definition (hoisted) time, so the `let`
  // module-level fixtures (events/sessions/...) are initialized by the time
  // the component actually reads them — referencing them at definition time
  // would hit the temporal-dead-zone error vitest warns about.
  const useDashboardStore = (selector: (s: unknown) => unknown) =>
    selector({
      settings: { sessions: { confirmBeforeKill } },
      theme: "dark",
      activePanelId,
      events,
      sessionGitStatuses,
      gitDiffStats,
      gitBranchesByProject,
      prsByProject,
      tasks,
      openRightSidebarPr: vi.fn(),
      sessions,
      projects: [PROJECT, makeProject({ id: 2, name: "other-proj" })],
      // Issue #1892 — HostStatusLabel subscribes (the name lookup stays on
      // getState below). A remote session with no `hosts` here throws.
      hosts,
      mutedSessionIds: [],
      promoteSession: promoteSessionMock,
      declinePromote: declinePromoteMock,
      renameSession: renameSessionMock,
      toggleSessionMute: vi.fn(),
    });
  useDashboardStore.getState = () => ({
    events,
    sessions,
    mutedSessionIds: [],
    toggleSessionMute: vi.fn(),
    // Issue #1727 — the per-session host badge reads the fleet's host list
    // (non-reactively) to name the host a session runs on.
    hosts,
  });
  return { useDashboardStore };
});

const PROJECT: Project = makeProject();

// jsdom doesn't implement DataTransfer/DragEvent; provide minimal stubs.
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

function createDragEvent(type: string, dataTransfer: DataTransfer): DragEvent {
  const event = new Event(type, { bubbles: true }) as unknown as DragEvent;
  Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  return event;
}

const SESSION: Session = {
  id: 42,
  projectId: 1,
  parentSessionId: null,
  name: null,
  nameLocked: false,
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
  activity: "working",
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
  // Rich statuses (issue: extend surfaced session statuses).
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
  sessionStatus: "working",
  sessionStatusSeverity: "busy",
  sessionStatusDetail: null,
  sessionStatusAttentionRequired: false,
  hookEmits: [],
  pendingDevServerPort: null,
  outstandingBackgroundTasks: [],
};

beforeEach(() => {
  confirmBeforeKill = false;
  events = {};
  sessionGitStatuses = {};
  gitDiffStats = {};
  gitBranchesByProject = {};
  prsByProject = {};
  sessions = [];
  // Issue #1727 — one remote host for the per-session host badge to name.
  hosts = [makeHost({ id: "mac-mini", name: "mac-mini" })];
  localStorage.clear();
});

describe("SessionRow", () => {
  // Issue #1727 / roadmap 8.13 — the per-session host badge. It exists for
  // the case that matters: one project's sessions on DIFFERENT hosts (what
  // automatic placement produces). A local session shows nothing at all —
  // the sidebar already carries a per-PROJECT host badge for that.
  describe("the host badge (issue #1727)", () => {
    it("names the host a REMOTE session runs on", () => {
      render(
        <SessionRow
          session={{ ...SESSION, resolvedHostId: "mac-mini" }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );

      expect(screen.getByText("mac-mini")).toBeInTheDocument();
    });

    it("shows NOTHING for a local session", () => {
      render(
        <SessionRow
          session={{ ...SESSION, resolvedHostId: "local" }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );

      expect(screen.queryByText("mac-mini")).not.toBeInTheDocument();
      expect(document.querySelector(".session-host-badge")).toBeNull();
    });

    it("shows a 'this machine' badge for a local session when the project spans hosts (#2238)", () => {
      render(
        <SessionRow
          session={{ ...SESSION, resolvedHostId: "local" }}
          project={PROJECT}
          spansHosts
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );

      expect(document.querySelector(".session-host-badge")).toHaveTextContent("this machine");
    });

    it("sits OUTSIDE the status label's ellipsis box", () => {
      // The status label ellipsis-overflows its own box (overflow: hidden),
      // so a badge INSIDE it would be clipped by a long status detail. The
      // badge is a sibling of the label, inside the group.
      render(
        <SessionRow
          session={{ ...SESSION, resolvedHostId: "mac-mini" }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );

      const badge = document.querySelector(".session-host-badge");
      expect(badge).not.toBeNull();
      expect(badge?.closest(".session-status-label")).toBeNull();
      expect(badge?.closest(".session-meta-line")).not.toBeNull();
    });

    // Issue #1852 — the placement decision's own words are the answer to
    // "why is this session on that machine?", so the badge's tooltip carries
    // them instead of the bare "which host".
    it("shows the placement REASON in its tooltip when there is one", () => {
      render(
        <SessionRow
          session={{
            ...SESSION,
            resolvedHostId: "mac-mini",
            placementReason: "least loaded: mac-mini at 1.20 load on 12 cores (0.10 per core)",
          }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );

      const badge = document.querySelector(".session-host-badge");
      expect(badge?.getAttribute("title")).toBe(
        "least loaded: mac-mini at 1.20 load on 12 cores (0.10 per core)",
      );
    });

    it("falls back to 'Runs on host: X' when nothing was decided", () => {
      // A row written BEFORE placement existed is the only session without
      // a recorded reason — a pinned project records one too ("pinned to
      // the project's host X"), because the pinned path short-circuits the
      // policy but does not skip the record.
      render(
        <SessionRow
          session={{ ...SESSION, resolvedHostId: "mac-mini", placementReason: null }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );

      const badge = document.querySelector(".session-host-badge");
      expect(badge?.getAttribute("title")).toBe("Runs on host: mac-mini");
    });

    it("falls back to the host id when the fleet does not know that host", () => {
      render(
        <SessionRow
          session={{ ...SESSION, resolvedHostId: "unknown-host" }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );

      // Better a raw id than nothing: the session IS on some host, and the
      // id identifies it even when the fleet's list has no name for it.
      expect(screen.getByText("unknown-host")).toBeInTheDocument();
      // No host record, so no derived status to invent.
      expect(screen.queryByText("unreachable")).not.toBeInTheDocument();
    });

    // Issue #1892 — the row already names the host. The status is the
    // heartbeat's own words, and "parked" (host.drained) is a different
    // sentence from "unreachable".
    it("states unreachable and parked as two different words", () => {
      hosts = [makeHost({ id: "mac-mini", name: "mac-mini", health: "offline", drained: true })];
      render(
        <SessionRow
          session={{ ...SESSION, resolvedHostId: "mac-mini" }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );

      expect(screen.getByText("mac-mini")).toBeInTheDocument();
      expect(screen.getByText("unreachable")).toBeInTheDocument();
      expect(screen.getByText("parked")).toBeInTheDocument();
    });
  });

  // Issue #3286 — the title gets line 1 to itself; status, host and branch
  // move to a dim second line, joined by " · ", each part left out with its
  // separator when it does not apply.
  describe("the meta line (issue #3286)", () => {
    const metaLine = () => document.querySelector(".session-meta-line");

    it("shows only the status for a local idle session", () => {
      render(
        <SessionRow
          session={{ ...SESSION, sessionStatus: "idle", sessionStatusSeverity: "dormant" }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );
      expect(metaLine()?.textContent).toBe("Idle");
      expect(metaLine()?.querySelector(".session-meta-sep")).toBeNull();
      expect(metaLine()?.querySelector(".session-status-label")).toHaveClass("idle");
      // Line 1 holds the title, not the status.
      const strip = document.querySelector(".session-item-row");
      expect(strip?.querySelector(".session-name")).toHaveTextContent("claude code");
      expect(strip?.querySelector(".session-status-label")).toBeNull();
    });

    it("shows status · host for a remote session, the name alone when its host is online", () => {
      hosts = [makeHost({ id: "mac-mini", name: "mac-mini", health: "online" })];
      render(
        <SessionRow
          session={{ ...SESSION, resolvedHostId: "mac-mini" }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );
      expect(metaLine()?.textContent).toBe("Working · mac-mini");
      expect(screen.queryByText("online")).not.toBeInTheDocument();
    });

    it("shows a remote host's state after its name when it is not online", () => {
      hosts = [makeHost({ id: "mac-mini", name: "mac-mini", health: "offline" })];
      render(
        <SessionRow
          session={{ ...SESSION, resolvedHostId: "mac-mini" }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );
      const host = metaLine()?.querySelector(".session-host-badge");
      expect(host?.textContent).toBe("mac-mini unreachable");
    });

    // Issue #3532 / #3619 — the re-pair chip HostStatusLabel shows beside a
    // host with no machine identity is in the badge's accessible name too.
    it("says a host that needs re-pair does so in the row's accessible name", () => {
      hosts = [
        makeHost({
          id: "mac-mini",
          name: "mac-mini",
          health: "offline",
          needsRepair: true,
        }),
      ];
      render(
        <SessionRow
          session={{ ...SESSION, resolvedHostId: "mac-mini", liveBranch: "main" }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );
      expect(metaLine()?.querySelector(".session-host-badge")).toHaveTextContent("needs re-pair");
      expect(
        screen.getByRole("button", {
          name: "Open session claude code, Working, mac-mini unreachable needs re-pair, main",
        }),
      ).toBeInTheDocument();
    });

    it("shows a parked online host's state", () => {
      hosts = [makeHost({ id: "mac-mini", name: "mac-mini", health: "online", drained: true })];
      render(
        <SessionRow
          session={{ ...SESSION, resolvedHostId: "mac-mini" }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );
      expect(metaLine()?.querySelector(".session-host-badge")).toHaveTextContent("parked");
    });

    it("shows status · branch for a session with a branch", () => {
      render(
        <SessionRow
          session={{ ...SESSION, liveBranch: "feat/two-lines" }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );
      expect(metaLine()?.textContent).toBe("Working · feat/two-lines");
    });

    it("shows status · host · branch in that order", () => {
      render(
        <SessionRow
          session={{ ...SESSION, resolvedHostId: "local", liveBranch: "main" }}
          project={PROJECT}
          spansHosts
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );
      expect(metaLine()?.textContent).toBe("Working · this machine · main");
    });

    it("keeps the attention tone on the status word", () => {
      render(
        <SessionRow
          session={{ ...SESSION, sessionStatus: "finished", sessionStatusSeverity: "done" }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );
      expect(metaLine()?.querySelector(".session-status-label")).toHaveClass("finished");
    });

    it("keeps the awaiting-data and stale-hooks indicators with the status word", () => {
      render(
        <SessionRow
          session={{ ...SESSION, stateRestored: false, staleHooks: true }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );
      const label = metaLine()?.querySelector(".session-status-label");
      expect(label?.textContent?.startsWith("?")).toBe(true);
      expect(label?.querySelector(".session-stale-icon")).not.toBeNull();
    });

    it("says line 2 in the row's accessible name, host state included", () => {
      hosts = [makeHost({ id: "mac-mini", name: "mac-mini", health: "offline" })];
      render(
        <SessionRow
          session={{ ...SESSION, resolvedHostId: "mac-mini", liveBranch: "main" }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );
      expect(
        screen.getByRole("button", {
          name: "Open session claude code, Working, mac-mini unreachable, main",
        }),
      ).toBeInTheDocument();
    });

    it("names the agent first when it shows as text (no logo), as the row shows it", () => {
      render(
        <SessionRow
          session={{ ...SESSION, command: "fake-agent.sh", name: "fix login", nameLocked: true }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );
      expect(
        screen.getByRole("button", { name: "Open session fake-agent.sh fix login, Working" }),
      ).toBeInTheDocument();
    });

    it("keeps the row's visible text a run of its accessible name (label-in-name)", () => {
      hosts = [makeHost({ id: "mac-mini", name: "mac-mini", health: "offline", drained: true })];
      render(
        <SessionRow
          session={{
            ...SESSION,
            command: "fake-agent.sh",
            name: "fix login",
            nameLocked: true,
            resolvedHostId: "mac-mini",
            liveBranch: "main",
          }}
          project={PROJECT}
          openInWorkspace
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );
      const row = document.querySelector<HTMLElement>(".session-item")!;
      // No now line here: its text is not part of the name (it never was).
      expect(row.querySelector(".session-now-line")).toBeNull();
      // #3106 — the row's one keyboard control is its hidden open button,
      // which a voice-control user reaches by what the row shows.
      expectNameHasVisibleText(row.querySelector<HTMLElement>(".session-item-open")!, row);
    });

    it("caps a long status detail on the line and in the name; the tooltip keeps it", () => {
      const detail = "x".repeat(200);
      render(
        <SessionRow
          session={{
            ...SESSION,
            sessionStatus: "exited",
            sessionStatusSeverity: "gone",
            sessionStatusDetail: detail,
          }}
          project={PROJECT}
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );
      const label = document.querySelector(".session-meta-line .session-status-label")!;
      expect(label.textContent).toHaveLength(60);
      expect(label.textContent?.endsWith("…")).toBe(true);
      expect(label.getAttribute("title")).toBe(`exited: ${detail}`);
      const open = document.querySelector(".session-item-open")!;
      expect(open.getAttribute("aria-label")).not.toContain(detail);
      expect(open.getAttribute("aria-label")).toContain(label.textContent);
    });

    it("drops the word 'open' for an open session; the title is heavier and the name says it", () => {
      render(
        <SessionRow
          session={SESSION}
          project={PROJECT}
          openInWorkspace
          onOpen={vi.fn()}
          onEnd={vi.fn()}
        />,
      );
      const row = screen
        .getByRole("button", {
          name: "Open session claude code, Working, already open in this workspace",
        })
        .closest(".session-item")!;
      expect(row).not.toHaveTextContent(/\bopen\b/);
      expect(row.querySelector(".session-name")).toHaveClass("open");
    });
  });

  it("sets application/x-mullion-session on drag start", () => {
    const onOpen = vi.fn();
    const onEnd = vi.fn();

    render(<SessionRow session={SESSION} project={PROJECT} onOpen={onOpen} onEnd={onEnd} />);

    const row = screen.getByText("claude code").closest(".session-item")!;

    const dataTransfer = createDataTransfer();
    row.dispatchEvent(createDragEvent("dragstart", dataTransfer));

    expect(dataTransfer.getData("application/x-mullion-session")).toBe("42");
    expect(dataTransfer.getData("text/plain")).toBe("claude code");
    expect(dataTransfer.effectAllowed).toBe("move");
  });

  it("fires onClick on a plain click (not a drag)", async () => {
    const onOpen = vi.fn();
    const onEnd = vi.fn();
    const user = userEvent.setup();

    render(<SessionRow session={SESSION} project={PROJECT} onOpen={onOpen} onEnd={onEnd} />);

    const row = screen.getByText("claude code").closest(".session-item")!;
    await user.click(row);

    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  // P10 — the session row is the single most-used control in the app;
  // before that fix it was a bare <div onClick draggable> with no keyboard
  // support at all. #3106 — the row itself is no longer a role="button"
  // (it nests its own controls, axe's nested-interactive): it holds ONE real
  // button, first in tab order, and its other controls are sibling tab stops.
  describe("keyboard accessibility (P10, #3106)", () => {
    it("has no interactive element inside another interactive element", () => {
      render(<SessionRow session={SESSION} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />);
      const row = document.querySelector<HTMLElement>(".session-item")!;
      expect(row).not.toHaveAttribute("role");
      expect(row).not.toHaveAttribute("tabindex");
      // The row's own controls exist, so the check is not vacuous.
      expect(row.querySelectorAll("button").length).toBeGreaterThanOrEqual(3);
      expectNoNestedInteractive(row);
    });

    it("gives the row one real button, the first tab stop in it", async () => {
      const user = userEvent.setup();
      render(<SessionRow session={SESSION} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />);
      const open = screen.getByRole("button", { name: /^Open session claude code/ });
      expect(open.tagName).toBe("BUTTON");
      await user.tab();
      expect(open).toHaveFocus();
      // The row's other controls follow it as their own tab stops.
      await user.tab();
      expect(document.activeElement).not.toBe(open);
      expect(document.querySelector(".session-item")).toContainElement(
        document.activeElement as HTMLElement,
      );
    });

    it("marks the session shown in the active pane on its open button", () => {
      activePanelId = `session-${SESSION.id}`;
      try {
        render(<SessionRow session={SESSION} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />);
        expect(screen.getByRole("button", { name: /^Open session/ })).toHaveAttribute(
          "aria-current",
          "true",
        );
      } finally {
        activePanelId = null;
      }
    });

    it("fires onOpen once on Enter on the open button", async () => {
      const onOpen = vi.fn();
      const user = userEvent.setup();
      render(<SessionRow session={SESSION} project={PROJECT} onOpen={onOpen} onEnd={vi.fn()} />);

      screen.getByRole("button", { name: /claude code/i }).focus();
      await user.keyboard("{Enter}");

      expect(onOpen).toHaveBeenCalledTimes(1);
    });

    it("fires onOpen once on Space on the open button", async () => {
      const onOpen = vi.fn();
      const user = userEvent.setup();
      render(<SessionRow session={SESSION} project={PROJECT} onOpen={onOpen} onEnd={vi.fn()} />);

      screen.getByRole("button", { name: /claude code/i }).focus();
      await user.keyboard(" ");

      expect(onOpen).toHaveBeenCalledTimes(1);
    });

    it("does not double-fire onOpen when a nested kebab-menu button is clicked", async () => {
      const onOpen = vi.fn();
      const user = userEvent.setup();
      render(<SessionRow session={SESSION} project={PROJECT} onOpen={onOpen} onEnd={vi.fn()} />);

      await user.click(screen.getByTitle("More…"));

      expect(onOpen).not.toHaveBeenCalled();
    });

    it("does not fire onOpen when Enter is pressed while a nested button has focus", async () => {
      const onOpen = vi.fn();
      const user = userEvent.setup();
      render(<SessionRow session={SESSION} project={PROJECT} onOpen={onOpen} onEnd={vi.fn()} />);

      screen.getByTitle("More…").focus();
      await user.keyboard("{Enter}");

      expect(onOpen).not.toHaveBeenCalled();
    });
  });

  // Phase 5 (Track B, issue #195 5.5b) — the CSS custom property styles.css
  // reads for hierarchical indent; SessionRow itself doesn't compute a
  // margin, just forwards `depth` as `--session-depth`.
  describe("depth prop (Phase 5, issue #195 5.5b)", () => {
    it("sets no --session-depth style at the default depth (0)", () => {
      const onOpen = vi.fn();
      const onEnd = vi.fn();
      render(<SessionRow session={SESSION} project={PROJECT} onOpen={onOpen} onEnd={onEnd} />);
      const row = screen.getByText("claude code").closest(".session-item") as HTMLElement;
      expect(row.style.getPropertyValue("--session-depth")).toBe("");
    });

    it("sets --session-depth when depth is 1", () => {
      const onOpen = vi.fn();
      const onEnd = vi.fn();
      render(
        <SessionRow session={SESSION} project={PROJECT} onOpen={onOpen} onEnd={onEnd} depth={1} />,
      );
      const row = screen.getByText("claude code").closest(".session-item") as HTMLElement;
      expect(row.style.getPropertyValue("--session-depth")).toBe("1");
    });
  });

  // Phase 5 (Track B, issue #196 5.6) — the mock store's
  // settings.sessions.confirmBeforeKill is false, so with no live children
  // the end-session button fires onEnd on the very first click (this is
  // the pre-existing behavior every other test in this file relies on).
  // With live children present it must always arm first, regardless of
  // that setting, so the detach consequence is visible before it fires.
  describe("cascade-aware end-session confirmation (issue #196 5.6)", () => {
    it("ends the session on the second rapid click when confirmation is enabled", async () => {
      confirmBeforeKill = true;
      const onOpen = vi.fn();
      const onEnd = vi.fn();
      const user = userEvent.setup();
      render(<SessionRow session={SESSION} project={PROJECT} onOpen={onOpen} onEnd={onEnd} />);
      const button = screen.getByTitle("End this session (the program will be terminated)");

      await user.dblClick(button);

      expect(onEnd).toHaveBeenCalledTimes(1);
      expect(onOpen).not.toHaveBeenCalled();
    });

    it("fires onEnd on the first click when there are no live children", async () => {
      const onEnd = vi.fn();
      const user = userEvent.setup();
      render(<SessionRow session={SESSION} project={PROJECT} onOpen={vi.fn()} onEnd={onEnd} />);
      await user.click(screen.getByTitle("End this session (the program will be terminated)"));
      expect(onEnd).toHaveBeenCalledTimes(1);
    });

    it("requires arming (does not fire on the first click) when a live child exists, even with confirmBeforeKill off", async () => {
      sessions = [SESSION, makeSession({ id: 43, parentSessionId: SESSION.id, status: "active" })];
      const onEnd = vi.fn();
      const user = userEvent.setup();
      render(<SessionRow session={SESSION} project={PROJECT} onOpen={vi.fn()} onEnd={onEnd} />);
      const button = screen.getByTitle(
        "End this session — 1 running child session will keep running independently",
      );
      await user.click(button);
      expect(onEnd).not.toHaveBeenCalled();
      await user.click(button);
      expect(onEnd).toHaveBeenCalledTimes(1);
    });

    it("offers a second control that ends the session with its children", async () => {
      sessions = [SESSION, makeSession({ id: 43, parentSessionId: SESSION.id, status: "active" })];
      const onEnd = vi.fn();
      const user = userEvent.setup();
      render(<SessionRow session={SESSION} project={PROJECT} onOpen={vi.fn()} onEnd={onEnd} />);
      const both = screen.getByTitle("End this session and its 1 running child session");
      await user.click(both);
      expect(onEnd).not.toHaveBeenCalled();
      await user.click(both);
      expect(onEnd).toHaveBeenCalledTimes(1);
      expect(onEnd).toHaveBeenCalledWith("kill");
    });

    it("keeps the plain end control a detach (no cascade argument)", async () => {
      sessions = [SESSION, makeSession({ id: 43, parentSessionId: SESSION.id, status: "active" })];
      const onEnd = vi.fn();
      const user = userEvent.setup();
      render(<SessionRow session={SESSION} project={PROJECT} onOpen={vi.fn()} onEnd={onEnd} />);
      const only = screen.getByTitle(
        "End this session — 1 running child session will keep running independently",
      );
      await user.click(only);
      await user.click(only);
      expect(onEnd).toHaveBeenCalledWith();
    });

    it("has no cascade control without live children", () => {
      sessions = [SESSION];
      render(<SessionRow session={SESSION} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />);
      expect(screen.queryByTitle(/and its \d+ running child/)).toBeNull();
    });

    it("pluralizes the child count in the title", () => {
      sessions = [
        SESSION,
        makeSession({ id: 43, parentSessionId: SESSION.id, status: "active" }),
        makeSession({ id: 44, parentSessionId: SESSION.id, status: "active" }),
      ];
      render(<SessionRow session={SESSION} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />);
      expect(
        screen.getByTitle(
          "End this session — 2 running child sessions will keep running independently",
        ),
      ).toBeTruthy();
    });

    it("ignores a killed child — does not require arming", async () => {
      sessions = [SESSION, makeSession({ id: 43, parentSessionId: SESSION.id, status: "killed" })];
      const onEnd = vi.fn();
      const user = userEvent.setup();
      render(<SessionRow session={SESSION} project={PROJECT} onOpen={vi.fn()} onEnd={onEnd} />);
      await user.click(screen.getByTitle("End this session (the program will be terminated)"));
      expect(onEnd).toHaveBeenCalledTimes(1);
    });
  });
});

describe("SessionRow title display", () => {
  it("shows command when no name and no lastTitle", () => {
    render(
      <SessionRow
        session={makeSession({ command: "npm run build" })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    expect(screen.getByText("npm run build")).toBeTruthy();
  });

  it("shows lastTitle when present and not locked", () => {
    render(
      <SessionRow
        session={makeSession({
          name: "Claude Code · my-project",
          command: "claude -p 'fix bug'",
          lastTitle: "fixing the bug",
        })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    expect(screen.getByText("fixing the bug")).toBeTruthy();
    expect(screen.queryByText("Claude Code · my-project")).toBeNull();
    expect(screen.queryByText("claude -p 'fix bug'")).toBeNull();
  });

  it("shows session.name when nameLocked even with lastTitle present", () => {
    render(
      <SessionRow
        session={makeSession({
          name: "my custom session",
          nameLocked: true,
          command: "claude",
          lastTitle: "ignored osc title",
        })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    expect(screen.getByText("my custom session")).toBeTruthy();
    expect(screen.queryByText("ignored osc title")).toBeNull();
  });

  it("shows a Task Master session's task title (#3285)", () => {
    const session = makeSession({ id: 41, command: "claude", lastTitle: "agent's own title" });
    tasks = [makeTask({ id: 7, sessionId: 41, title: "Fix the login form" })];
    sessions = [session];
    try {
      render(<SessionRow session={session} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />);
      expect(screen.getByText("Fix the login form")).toBeTruthy();
      expect(screen.queryByText("agent's own title")).toBeNull();
    } finally {
      tasks = [];
    }
  });

  it("shows monospace class for command fallback, not for lastTitle", () => {
    const { container: cmdContainer } = render(
      <SessionRow
        session={makeSession({ command: "npm test", lastTitle: null })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    expect(cmdContainer.querySelector(".session-name.mono")).toBeTruthy();

    const { container: oscContainer } = render(
      <SessionRow
        session={makeSession({ command: "npm test", lastTitle: "running tests" })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    expect(oscContainer.querySelector(".session-name.mono")).toBeNull();
  });
});

// Sidebar declutter — the old "status line" (issue #167's eventLine, showing
// the latest describable NotificationEvent verbatim regardless of session
// status) was replaced by lib/sessionNowLine.ts's `deriveNowLine`, which
// picks the single most relevant thing to say given the session's OWN rich
// status, using events only as supporting context (the in-progress todo,
// last file touched, or — for a hookless session — the terminal title).
// deriveNowLine's own priority-chain edge cases live in
// lib/sessionNowLine.test.ts; this file only covers that SessionRow wires
// the store's `events` slice and `session` into it correctly.
describe("SessionRow now line", () => {
  it("renders no now line when there's nothing to show", () => {
    const { container } = render(
      <SessionRow
        session={makeSession({ sessionStatus: "idle", lastAssistantMessage: null })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    expect(container.querySelector(".session-now-line")).toBeNull();
  });

  it("shows the last file touched while working, from a file_change event", () => {
    events = {
      1: [
        {
          seq: 1,
          sessionId: 1,
          kind: "file_change",
          ts: Date.now(),
          payload: { path: "src/a.ts", action: "modify" },
        },
      ],
    };
    const { container } = render(
      <SessionRow
        session={makeSession({ sessionStatus: "working" })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    const line = container.querySelector(".session-now-line");
    expect(line?.textContent).toBe("edited src/a.ts");
    expect(line?.classList.contains("working")).toBe(true);
  });

  it("shows the matching attention event's text, prefixed with a warning glyph, when the status needs attention", () => {
    events = {
      1: [
        {
          seq: 1,
          sessionId: 1,
          kind: "attention",
          ts: Date.now(),
          payload: { attention: true, signal: "hookNotification", title: "Needs a decision" },
        },
      ],
    };
    const { container } = render(
      <SessionRow
        session={makeSession({ sessionStatus: "needs_input", sessionStatusSeverity: "waiting" })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    const line = container.querySelector(".session-now-line");
    expect(line?.textContent).toBe("⚠ Needs a decision");
    expect(line?.classList.contains("attention")).toBe(true);
  });

  it("shows the agent's last message, quoted, once the turn is finished", () => {
    const { container } = render(
      <SessionRow
        session={makeSession({
          sessionStatus: "finished",
          sessionStatusSeverity: "done",
          lastAssistantMessage: "All tests pass.",
          lastTurnEndedAt: Date.now(),
        })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    const line = container.querySelector(".session-now-line");
    expect(line?.textContent).toContain('"All tests pass."');
    expect(line?.classList.contains("idle")).toBe(true);
  });

  it("renders no now line for an exited session", () => {
    const { container } = render(
      <SessionRow
        session={makeSession({
          status: "exited",
          sessionStatus: "exited",
          sessionStatusSeverity: "gone",
          lastAssistantMessage: "leftover message",
        })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );
    expect(container.querySelector(".session-now-line")).toBeNull();
  });
});

describe("SessionRow promote to worktree (issue #271)", () => {
  beforeEach(() => {
    // PromoteDialog fetches branches for its base-ref picker on mount —
    // 204 ("not applicable") is a harmless default these tests don't
    // otherwise care about.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens the promote dialog from the kebab menu for an active session", async () => {
    const user = userEvent.setup();
    render(
      <SessionRow session={makeSession({})} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />,
    );

    expect(screen.queryByText("Promote to worktree")).not.toBeInTheDocument();
    await user.click(screen.getByTitle("More…"));
    await user.click(await screen.findByText("Promote to worktree…"));

    expect(await screen.findByText("Promote to worktree")).toBeInTheDocument();
  });

  it("auto-opens the promote dialog when promoteState is pending (an agent-triggered request)", async () => {
    render(
      <SessionRow
        session={makeSession({
          promoteState: "pending",
          promoteSummary: "start work on the bug fix",
          promoteSuggestedBaseRef: "main",
        })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
      />,
    );

    expect(await screen.findByText("Promote to worktree")).toBeInTheDocument();
    expect(
      screen.getByText("The agent asked to start work in an isolated worktree."),
    ).toBeInTheDocument();
  });

  it("does not auto-open when promoteState is idle", () => {
    render(
      <SessionRow session={makeSession({})} project={PROJECT} onOpen={vi.fn()} onEnd={vi.fn()} />,
    );
    expect(screen.queryByText("Promote to worktree")).not.toBeInTheDocument();
  });

  // 3a — SessionRow's own contribution to the fix: forward PromoteDialog's
  // onPromoted callback through unchanged, so the caller (Sidebar.tsx's
  // ProjectSection/VirtualizedProjectTree, which bind it to
  // onSessionEnded+onOpenSession) actually gets told about the replacement
  // session instead of it silently vanishing into the sidebar.
  it("forwards onPromoted from PromoteDialog with the newly-created session", async () => {
    const newSession = makeSession({ id: 999 });
    promoteSessionMock.mockResolvedValueOnce(newSession);
    const onPromoted = vi.fn();
    const user = userEvent.setup();
    render(
      <SessionRow
        session={makeSession({ promoteSuggestedBaseRef: "main" })}
        project={PROJECT}
        onOpen={vi.fn()}
        onEnd={vi.fn()}
        onPromoted={onPromoted}
      />,
    );

    await user.click(screen.getByTitle("More…"));
    await user.click(await screen.findByText("Promote to worktree…"));
    await user.click(await screen.findByText("Create worktree"));

    await vi.waitFor(() => expect(onPromoted).toHaveBeenCalledWith(newSession));
  });
});

// #3456 — the "spawned by" marker for a session spawned from another project.
describe("SessionRow spawned-by marker", () => {
  const child = makeSession({ id: 20, projectId: 1, command: "worker", parentSessionId: 10 });
  const coordinator = (over: Partial<Session> = {}) =>
    makeSession({ id: 10, projectId: 2, command: "coordinator", ...over });
  const renderChild = (onOpenSpawnParent?: (p: Session) => void, onOpen = vi.fn()) =>
    render(
      <SessionRow
        session={child}
        project={PROJECT}
        onOpen={onOpen}
        onEnd={vi.fn()}
        onOpenSpawnParent={onOpenSpawnParent}
      />,
    );

  it("links a live coordinator and opens it without opening the child", async () => {
    sessions = [coordinator(), child];
    const onOpen = vi.fn();
    const onOpenSpawnParent = vi.fn();
    renderChild(onOpenSpawnParent, onOpen);
    await userEvent.click(
      screen.getByRole("button", { name: "spawned by coordinator · other-proj" }),
    );
    expect(onOpenSpawnParent).toHaveBeenCalledWith(expect.objectContaining({ id: 10 }));
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("dims an exited coordinator's link and says it ended", () => {
    sessions = [coordinator({ status: "exited" }), child];
    renderChild(vi.fn());
    const link = screen.getByRole("button", {
      name: /spawned by coordinator · other-proj · ended/,
    });
    expect(link).toHaveClass("exited");
  });

  it.each([
    ["killed", [coordinator({ status: "killed" }), child]],
    ["missing", [child]],
  ])("renders plain text, no link, for a %s coordinator", (_state, rows) => {
    sessions = rows;
    renderChild(vi.fn());
    expect(screen.getByText("spawned by a removed session").tagName).toBe("SPAN");
    expect(screen.queryByRole("button", { name: /spawned by/ })).toBeNull();
  });

  it("has no marker for a same-project parent", () => {
    sessions = [coordinator({ projectId: 1 }), child];
    renderChild(vi.fn());
    expect(screen.queryByText(/spawned by/)).toBeNull();
  });
});
