import type * as hostGit from "../../src/services/host-git.js";

type HostGit = typeof hostGit;

// For suites whose tasks use a made-up `worktreePath` (often the project folder
// itself) or host, and are about something else: the worktree check (#4379)
// answers that it cannot apply, so every start behaves as it did without it.
// The check and repair have their own suites, on real worktrees.
//
//   vi.mock("../../src/services/host-git.js", async (io) =>
//     (await import("../helpers/unchecked-worktree.js")).uncheckedWorktrees(io),
//   );
export const checkHostTaskWorktree = async () => ({
  ok: true as const,
  value: { state: "no-repository" as const },
});

export async function uncheckedWorktrees(importOriginal: <T>() => Promise<T>): Promise<HostGit> {
  return { ...(await importOriginal<HostGit>()), checkHostTaskWorktree };
}
