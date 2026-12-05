// #2416 — resolveCommitsPastBase tells "no commits" apart from "could not
// find out". Moved out of the reconciler's unknown-state suite: these call
// the function directly and never run a reconciler tick.
import { describe, it, expect, vi, beforeEach } from "vitest";

const { mockResolveHostGitStatus } = vi.hoisted(() => ({ mockResolveHostGitStatus: vi.fn() }));
vi.mock("../../src/services/host-git.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveHostGitStatus: mockResolveHostGitStatus,
}));

const { resolveCommitsPastBase, resetUnknownVerdictWarningsForTests } =
  await import("../../src/services/commits-past-base.js");

// Low-entropy on purpose (not a real commit hash) — a realistic-looking
// 40-char hex string trips detect-secrets' hex-high-entropy heuristic.
const BASE_SHA = "0000000111122223333444455556666777788889"; // pragma: allowlist secret

/** A resolved, clean git status — HEAD is `hash`. */
const gitStatus = (hash: string) => ({
  ok: true,
  value: {
    isRepo: true,
    status: { branch: "b", hash, ahead: 0, behind: 0, files: [], isClean: true },
  },
});

describe("#2416 — the states that used to be swallowed", () => {
  beforeEach(() => {
    mockResolveHostGitStatus.mockReset();
    resetUnknownVerdictWarningsForTests();
  });

  describe("the three-state verdict (resolveCommitsPastBase)", () => {
    const task = {
      id: 42,
      projectId: 7,
      baseSha: BASE_SHA,
      worktreePath: "/tmp/mullion-task-worktree",
    } as never;

    for (const [title, git, state] of [
      ["says 'ahead' when HEAD moved past the base SHA", gitStatus("abcdef1"), "ahead"],
      [
        "says 'none' when the worktree resolved and has no commits past the base",
        gitStatus(BASE_SHA),
        "none",
      ],
      [
        "says 'none' (a resolved answer) when the worktree is not a repo at all",
        { ok: true, value: { isRepo: false, status: null } },
        "none",
      ],
    ] as const) {
      it(title, async () => {
        mockResolveHostGitStatus.mockResolvedValue(git);
        const verdict = await resolveCommitsPastBase(
          { log: { warn: vi.fn() } } as never,
          task,
          "h1",
        );
        expect(verdict).toEqual({ state });
      });
    }

    it("says 'unknown' — and says it out loud — when the host could not be asked", async () => {
      mockResolveHostGitStatus.mockResolvedValue({
        ok: false,
        reason: "unreachable",
        detail: "connection refused",
      });
      const warn = vi.fn();
      const verdict = await resolveCommitsPastBase({ log: { warn } } as never, task, "h1");
      expect(verdict.state).toBe("unknown");
      expect(warn).toHaveBeenCalledTimes(1);
      const [fields, message] = warn.mock.calls[0];
      expect(fields).toMatchObject({
        taskId: 42,
        projectId: 7,
        hostId: "h1",
        worktreePath: "/tmp/mullion-task-worktree",
      });
      expect(message).toContain("unknown");
    });

    it("says 'unknown' when the lookup itself throws", async () => {
      mockResolveHostGitStatus.mockRejectedValue(new Error("boom"));
      const warn = vi.fn();
      const verdict = await resolveCommitsPastBase({ log: { warn } } as never, task, "h1");
      expect(verdict.state).toBe("unknown");
      expect(warn).toHaveBeenCalledTimes(1);
    });
  });
});
