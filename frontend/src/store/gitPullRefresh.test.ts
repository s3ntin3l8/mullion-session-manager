import { describe, it, expect, vi, afterEach } from "vitest";
import { api } from "../api/index.js";
import { useDashboardStore } from "./index.js";

describe("pullProjectGit's Git view refresh (#4519)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("bumps the refresh trigger per pull, unless the caller defers it", async () => {
    const post = vi.spyOn(api, "postProjectGitPull").mockResolvedValue({ pulled: true });
    const { pullProjectGit } = useDashboardStore.getState();
    const before = useDashboardStore.getState().gitRefreshTrigger;

    await pullProjectGit(7, undefined, "box", true);
    expect(post).toHaveBeenCalledWith(7, { hostId: "box" });
    expect(useDashboardStore.getState().gitRefreshTrigger).toBe(before);

    await pullProjectGit(7);
    expect(useDashboardStore.getState().gitRefreshTrigger).toBe(before + 1);
  });
});
