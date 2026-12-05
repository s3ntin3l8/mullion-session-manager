// @vitest-environment jsdom
// Settings -> Storage: the stale developer worktrees section (#1605). Split
// out of StorageSection.test.tsx (#3699); the shared fixtures are in
// ../../test/storageSectionFixtures.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api, type DevWorktreeStatus } from "../../api/index.js";
import { StorageSection } from "./StorageSection.js";
import { makeDevWorktreeCandidate } from "../../test/fixtures.js";
import {
  GIB,
  noWorktrees,
  ready,
  setup,
  mockOrphanRemoval,
} from "../../test/storageSectionFixtures.js";

describe("Settings -> Storage", () => {
  afterEach(() => vi.restoreAllMocks());

  describe("stale developer worktrees (#1605)", () => {
    const worktrees: DevWorktreeStatus = {
      available: true,
      totalBytes: 3 * GIB,
      candidates: [
        makeDevWorktreeCandidate({
          path: "/p/.wt/fix-a",
          slug: "fix-a",
          branch: "fix-a",
          reason: "gone",
          bytes: GIB,
        }),
        makeDevWorktreeCandidate({
          path: "/p/.claude/worktrees/agent-1",
          slug: "agent-1",
          branch: "agent-1",
          kind: "claude-agent",
          reason: "merged",
          detail: "#12",
          bytes: GIB,
        }),
        makeDevWorktreeCandidate({
          projectId: 2,
          projectName: "other",
          path: "/o/.wt/loose",
          slug: "loose",
          reason: "detached-merged",
          bytes: GIB,
        }),
      ],
    };

    it("lists what would be removed, why, and what it frees", async () => {
      setup({ worktrees });
      render(<StorageSection />);
      const row = (key: string) => screen.getByText(key).nextElementSibling;
      expect(await screen.findByText("mullion / fix-a")).toBeInTheDocument();
      expect(row("mullion / fix-a")).toHaveTextContent(
        "worktree, branch deleted on the remote · 1.0 GiB",
      );
      expect(row("mullion / agent-1")).toHaveTextContent("Claude agent, PR #12 merged");
      expect(row("other / loose")).toHaveTextContent("worktree, already in the default branch");
      expect(screen.getByText(/free 3.0 GiB/)).toBeInTheDocument();
    });

    // Issue #1979 — listed apart, and never part of what cleanup frees.
    it("lists orphaned directories separately, without a tier figure of their own", async () => {
      setup({
        worktrees: {
          available: true,
          totalBytes: 0,
          candidates: [
            makeDevWorktreeCandidate({
              path: "/p/.wt/feat",
              slug: "feat",
              bytes: 2 * GIB,
            }),
          ],
        },
      });
      render(<StorageSection />);
      expect(await screen.findByText("mullion / feat")).toBeInTheDocument();
      const value = screen.getByText("mullion / feat").nextElementSibling;
      expect(value).toHaveTextContent("2.0 GiB");
      // The path is on screen, not only in a tooltip: it's what gets deleted by hand.
      expect(value).toHaveTextContent("/p/.wt/feat");
      // ...and in a tooltip, since the cell truncates a long path.
      expect(value).toHaveAttribute("title", "/p/.wt/feat");
      expect(
        screen.getByText(/Directories under a worktree root that git doesn't know/),
      ).toBeInTheDocument();
      expect(screen.getByText(/Cleanup leaves these alone/)).toBeInTheDocument();
      expect(
        screen.queryByText("Developer worktrees aggressive cleanup would remove"),
      ).not.toBeInTheDocument();
      expect(screen.queryByText("Developer worktrees")).not.toBeInTheDocument();
    });

    it("requires confirmation and refreshes after removing one orphan", async () => {
      const worktrees: DevWorktreeStatus = {
        available: true,
        totalBytes: 0,
        candidates: [
          makeDevWorktreeCandidate({
            path: "/p/.wt/stray",
            slug: "stray",
            bytes: 1024,
          }),
        ],
      };
      setup({ worktrees });
      vi.mocked(api.getDevWorktrees)
        .mockResolvedValueOnce(ready(worktrees))
        .mockResolvedValue(ready(noWorktrees));
      const remove = mockOrphanRemoval({ removed: true, reclaimedBytes: 1024 });
      render(<StorageSection />);
      const button = await screen.findByRole("button", { name: "Remove" });
      await userEvent.click(button);
      expect(remove).not.toHaveBeenCalled();
      await userEvent.click(screen.getByRole("button", { name: "Confirm removal" }));
      await waitFor(() => expect(remove).toHaveBeenCalledWith(1, "/p/.wt/stray"));
      expect(
        await screen.findByText(/Removed stray; freed approximately/, {}, { timeout: 5000 }),
      ).toBeInTheDocument();
      await waitFor(() => expect(api.getDevWorktrees).toHaveBeenCalledWith(true));
      expect(screen.queryByText("mullion / stray")).not.toBeInTheDocument();
    });

    it("shows a refusal inline and leaves the orphan visible", async () => {
      setup({
        worktrees: {
          available: true,
          totalBytes: 0,
          candidates: [
            makeDevWorktreeCandidate({
              path: "/p/.wt/stray",
              slug: "stray",
              bytes: 1024,
            }),
          ],
        },
      });
      mockOrphanRemoval({ removed: false, reason: "in-use" });
      render(<StorageSection />);
      await userEvent.click(await screen.findByRole("button", { name: "Remove" }));
      await userEvent.click(screen.getByRole("button", { name: "Confirm removal" }));
      expect(
        await screen.findByText(
          /A session or resumable task is using this directory/,
          {},
          { timeout: 5000 },
        ),
      ).toBeInTheDocument();
      expect(screen.getByText("mullion / stray")).toBeInTheDocument();
    });

    it("keeps a recovery notice visible after the page is reloaded", async () => {
      localStorage.removeItem("mullion.orphanRecoveryPaths");
      setup({
        worktrees: {
          available: true,
          totalBytes: 0,
          candidates: [
            makeDevWorktreeCandidate({
              path: "/p/.wt/stray",
              slug: "stray",
              bytes: 1024,
            }),
          ],
        },
      });
      mockOrphanRemoval({
        removed: false,
        reason: "in-use",
        recoveryPath: "/p/.mullion-orphan-x/directory",
      });
      const view = render(<StorageSection />);
      try {
        await userEvent.click(await screen.findByRole("button", { name: "Remove" }));
        await userEvent.click(screen.getByRole("button", { name: "Confirm removal" }));
        expect(
          await screen.findByText(
            "/p/.mullion-orphan-x/directory",
            { selector: "code" },
            { timeout: 5000 },
          ),
        ).toBeInTheDocument();
        view.unmount();
        render(<StorageSection />);
        expect(
          await screen.findByText(
            "/p/.mullion-orphan-x/directory",
            { selector: "code" },
            { timeout: 5000 },
          ),
        ).toBeInTheDocument();
        await userEvent.click(screen.getByRole("button", { name: "Dismiss recovery notice" }));
        expect(
          screen.queryByText("/p/.mullion-orphan-x/directory", { selector: "code" }),
        ).not.toBeInTheDocument();
      } finally {
        localStorage.removeItem("mullion.orphanRecoveryPaths");
      }
    });

    it("finds a running removal after a page reload and shows its result", async () => {
      const worktrees: DevWorktreeStatus = {
        available: true,
        totalBytes: 0,
        candidates: [
          makeDevWorktreeCandidate({
            path: "/p/.wt/stray",
            slug: "stray",
            bytes: 1024,
          }),
        ],
      };
      setup({ worktrees });
      const running = {
        id: "job-reload",
        projectId: 1,
        path: "/p/.wt/stray",
        state: "running" as const,
        startedAt: new Date().toISOString(),
      };
      vi.mocked(api.getOrphanRemoval)
        .mockResolvedValueOnce({ job: running, recoveries: [] })
        .mockResolvedValue({
          job: {
            ...running,
            state: "done",
            finishedAt: new Date().toISOString(),
            result: { removed: true, reclaimedBytes: 1024 },
          },
          recoveries: [],
        });
      sessionStorage.removeItem("mullion.orphan.lastSuccess");
      const view = render(<StorageSection />);
      expect(await screen.findByText(/You can leave this page and return/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Removing…" })).toBeDisabled();
      view.unmount();
      const completed = render(<StorageSection />);
      expect(await screen.findByText(/Removed stray; freed approximately/)).toBeInTheDocument();
      completed.unmount();
      render(<StorageSection />);
      await waitFor(() => expect(api.getOrphanRemoval).toHaveBeenCalledTimes(3));
      expect(screen.queryByText(/Removed stray; freed approximately/)).not.toBeInTheDocument();
    });

    it("shows a recovery index warning", async () => {
      setup();
      vi.mocked(api.getOrphanRemoval).mockResolvedValue({
        job: { state: "idle" },
        recoveries: [],
        warnings: ["Recovery record /registry/broken.json could not be read"],
      });
      render(<StorageSection />);
      expect(
        await screen.findByText(/Recovery record \/registry\/broken.json/),
      ).toBeInTheDocument();
    });

    it("shows interrupted partial removal even if its original row is gone", async () => {
      localStorage.removeItem("mullion.orphanRecoveryPaths");
      setup();
      vi.mocked(api.getOrphanRemoval).mockResolvedValue({
        job: { state: "idle" },
        recoveries: [
          {
            projectId: 1,
            originalPath: "/p/.wt/stray",
            recoveryPath: "/p/.mullion-orphan-x/directory",
            mayBePartial: true,
          },
        ],
      });
      try {
        render(<StorageSection />);
        expect(
          await screen.findByText(/Removal started; some files may already have been deleted/),
        ).toBeInTheDocument();
        expect(
          screen.getByText("/p/.mullion-orphan-x/directory", { selector: "code" }),
        ).toBeInTheDocument();
      } finally {
        localStorage.removeItem("mullion.orphanRecoveryPaths");
      }
    });

    it("shows a recovery path that cannot currently be verified", async () => {
      localStorage.removeItem("mullion.orphanRecoveryPaths");
      setup();
      vi.mocked(api.getOrphanRemoval).mockResolvedValue({
        job: { state: "idle" },
        recoveries: [
          {
            projectId: 1,
            originalPath: "/p/.wt/stray",
            recoveryPath: "/p/.mullion-orphan-unavailable/directory",
            mayBePartial: false,
            unverified: true,
          },
        ],
      });
      try {
        render(<StorageSection />);
        expect(
          await screen.findByText(/recovery location could not be verified/),
        ).toBeInTheDocument();
        expect(
          screen.getByText("/p/.mullion-orphan-unavailable/directory", { selector: "code" }),
        ).toBeInTheDocument();
      } finally {
        localStorage.removeItem("mullion.orphanRecoveryPaths");
      }
    });

    it("doesn't wait for the worktree preview before showing the rest", async () => {
      setup();
      vi.spyOn(api, "getDevWorktrees").mockReturnValue(new Promise(() => {}));
      render(<StorageSection />);
      expect(await screen.findByText("Disk cleanup")).toBeInTheDocument();
      expect(await screen.findByText("Home, Working directory")).toBeInTheDocument();
      const aggressive = screen.getByRole("button", { name: "Aggressive cleanup…" });
      await waitFor(() => expect(aggressive).toBeEnabled());
    });

    it("shows nothing when there are none, and says so when they can't be listed", async () => {
      setup();
      const { unmount } = render(<StorageSection />);
      await screen.findByText("Disk cleanup");
      expect(screen.queryByText(/Developer worktrees/)).not.toBeInTheDocument();
      unmount();
      vi.restoreAllMocks();
      setup();
      vi.spyOn(api, "getDevWorktrees").mockRejectedValue(new Error("boom"));
      render(<StorageSection />);
      const row = (await screen.findByText("Developer worktrees")).closest(
        ".storage-tier-row",
      ) as HTMLElement;
      await waitFor(() => expect(row).toHaveTextContent("Could not load"));
      // A failed preview never blocks cleanup: the server decides what is stale.
      const aggressive = screen.getByRole("button", { name: "Aggressive cleanup…" });
      await waitFor(() => expect(aggressive).toBeEnabled());
    });
  });
});
