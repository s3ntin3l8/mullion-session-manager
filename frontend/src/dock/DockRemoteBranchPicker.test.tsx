// @vitest-environment jsdom
// #3620 — a dock row's branch picker, when the Start runs on another host
// ("Run on: macbook"), lists what THAT host can check out: its own branches
// and origin's, never the project host's local-only ones (those are listed
// disabled, saying so). Through the real bottom `<Dock>`.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Dock } from "../Dock.js";
import { useDashboardStore } from "../store/index.js";
import type { GitBranchesResult, Session } from "../api/index.js";
import { jsonResponse } from "../test/jsonResponse.js";
import { makeHost, makeProject, makeSession } from "../test/fixtures.js";
import * as dd from "../test/dropdown.js";
import { mockFetch, type MockFetchCtx } from "../test/mockFetch.js";
import { resetStore } from "../test/resetStore.js";

vi.mock("../TerminalPane.js", () => ({
  TerminalPane: ({ params }: { params: { sessionId: number } }) => (
    <div data-testid="terminal-pane" data-session-id={params.sessionId} />
  ),
}));

const PROJECT = makeProject({
  id: 1,
  name: "aurora",
  cwd: "/home/x/aurora",
  hostCwds: { mac: "/Users/x/aurora" },
});
const MAC = makeHost({ id: "mac", name: "macbook", health: "online" });
// The primary's clone: `feat-tasks-mode` was merged and its upstream deleted;
// it exists nowhere else.
const OWN_REFS: GitBranchesResult = {
  branches: [
    { name: "main", isCurrent: true },
    { name: "feat-tasks-mode", isCurrent: false, upstreamGone: true },
    { name: "shared", isCurrent: false },
    // Pushed from here; the Mac has not fetched since.
    { name: "fresh", isCurrent: false, upstream: "origin/fresh" },
  ],
  worktrees: [{ path: "/home/x/aurora", branch: "main", isMain: true }],
  remoteBranches: ["origin/main", "origin/shared", "origin/pushed"],
};
// The Mac's clone: `mac-only` is local there; `pushed` is on origin only.
const MAC_REFS: GitBranchesResult = {
  branches: [
    { name: "main", isCurrent: true },
    { name: "mac-only", isCurrent: false },
  ],
  worktrees: [{ path: "/Users/x/aurora", branch: "main", isMain: true }],
  remoteBranches: ["origin/HEAD", "origin/main", "origin/shared", "origin/pushed"],
};

let branchRequests: MockFetchCtx[];
let branchStatus: number[];

describe("Dock: the branch picker for another host (#3620)", () => {
  let createSession: ReturnType<typeof vi.fn<(...args: unknown[]) => Promise<Session>>>;

  beforeEach(() => {
    localStorage.clear();
    branchRequests = [];
    branchStatus = [];
    const { fetchMock } = mockFetch({
      "GET /api/projects/:id/dock": () =>
        jsonResponse(200, [{ id: "dev", title: "Dev server", command: "make dev" }]),
      "GET /api/projects/:id/github": () => jsonResponse(204),
      "GET /api/projects/:id/github/prs": () => jsonResponse(204),
      "GET /api/projects/:id/git-branches": (ctx) => {
        branchRequests.push(ctx);
        const status = branchStatus.shift() ?? 200;
        return status === 200 ? jsonResponse(200, MAC_REFS) : jsonResponse(status, {});
      },
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal(
      "ResizeObserver",
      vi.fn(function () {
        return { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
      }),
    );
    createSession = vi
      .fn<(...args: unknown[]) => Promise<Session>>()
      .mockResolvedValue(makeSession({ id: 42, projectId: 1, kind: "dock" }));
    resetStore({ projects: [PROJECT], sessions: [], hosts: [MAC] });
    useDashboardStore.setState({
      createSession,
      deleteSession: vi.fn().mockResolvedValue(undefined),
      sessionsLoaded: true,
      gitBranchesByProject: { 1: OWN_REFS },
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    localStorage.clear();
  });

  const renderDock = () =>
    render(<Dock workspaceProjectIds={[1]} onOpenGitHub={vi.fn()} onOpenBrowser={vi.fn()} />);
  const picker = () => screen.getByRole("button", { name: "Dev server worktree" });
  const optionNames = () => screen.getAllByRole("option").map((o) => o.textContent);

  it("marks a branch whose upstream is gone on the project's own host", async () => {
    renderDock();
    await screen.findByText("Dev server");
    await userEvent.click(picker());
    expect(optionNames()).toContain("feat-tasks-mode (preview) — upstream gone");
    expect(branchRequests).toEqual([]);
  });

  it("lists the chosen host's branches and origin's, and the own host's only as disabled", async () => {
    renderDock();
    await screen.findByText("Dev server");
    dd.pickDropdownOption(
      screen.getByRole("combobox", { name: "Run dock controls on host" }),
      "mac",
    );
    await waitFor(() => expect(branchRequests).toHaveLength(1));
    expect(branchRequests[0]!.query.get("hostId")).toBe("mac");
    await waitFor(() => expect(screen.getByRole("button", { name: "Dev server worktree" })));
    await userEvent.click(picker());
    await screen.findByRole("option", { name: "mac-only (preview)" });
    const names = optionNames();
    expect(names).toEqual(
      expect.arrayContaining([
        "mac-only (preview)",
        "shared (from origin)",
        "pushed (from origin)",
        // Pushed from the project's host, not fetched on the Mac yet: the
        // start fetches it there, so it is offered, not disabled.
        "fresh (from origin)",
        "feat-tasks-mode — only on this server; push it first — upstream gone",
      ]),
    );
    // origin/HEAD is not a branch.
    expect(names.some((n) => n?.startsWith("HEAD"))).toBe(false);
    const ownOnly = screen.getByRole("option", {
      name: "feat-tasks-mode — only on this server; push it first — upstream gone",
    });
    expect(ownOnly).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(ownOnly);
    expect(createSession).not.toHaveBeenCalled();
  });

  it("starts a branch that is only on origin on the chosen host", async () => {
    renderDock();
    const header = await screen.findByText("Dev server");
    dd.pickDropdownOption(
      screen.getByRole("combobox", { name: "Run dock controls on host" }),
      "mac",
    );
    await waitFor(() => expect(branchRequests).toHaveLength(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Dev server worktree" })));
    await userEvent.click(picker());
    await userEvent.click(await screen.findByRole("option", { name: "pushed (from origin)" }));
    // Picking a branch on a stopped row selects it; Start launches it.
    await userEvent.click(header);
    await waitFor(() => expect(createSession).toHaveBeenCalledTimes(1));
    expect(createSession.mock.calls[0][2]).toEqual(
      expect.objectContaining({ worktree: { branch: "pushed" }, targetHostId: "mac" }),
    );
  });
  it("retries a failed read of the host's branches instead of offering none", async () => {
    // Two failures in a row: the second retry has to be armed too.
    branchStatus = [503, 503];
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      renderDock();
      await screen.findByText("Dev server");
      dd.pickDropdownOption(
        screen.getByRole("combobox", { name: "Run dock controls on host" }),
        "mac",
      );
      await waitFor(() => expect(branchRequests).toHaveLength(1));
      // The failure lands, then the retry timer fires. (No waitFor here: its
      // own timeout runs on the faked clock.)
      for (let i = 0; i < 40 && branchRequests.length < 3; i++) {
        await act(() => vi.advanceTimersByTimeAsync(1_000));
      }
      expect(branchRequests).toHaveLength(3);
      await userEvent.click(picker());
      expect(await screen.findByRole("option", { name: "mac-only (preview)" })).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });
});
