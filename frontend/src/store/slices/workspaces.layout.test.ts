// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { api, ApiError } from "../../api/index.js";
import type { Workspace } from "../../api/index.js";
import { useDashboardStore } from "../index.js";
import { RESTORE_FETCH_TIMEOUT_MS } from "./workspaces.js";

function workspace(revision: string, layout: Record<string, unknown> = {}): Workspace {
  return {
    id: 1,
    name: "Default",
    layout,
    layoutRevision: revision,
    groupId: null,
    position: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    pinnedProjectIds: [],
  };
}

const state = () => useDashboardStore.getState();
const stale = new ApiError("stale", 409);

beforeEach(() => {
  useDashboardStore.setState({
    workspaces: [workspace("r1")],
    layoutConflicts: {},
    layoutReload: null,
  });
  state().adoptLayoutRevision(workspace("r1"));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("workspace layout revisions (#4427)", () => {
  it("sends the second of two quick saves with the revision the first returned", async () => {
    const save = vi
      .spyOn(api, "saveWorkspaceLayout")
      .mockResolvedValueOnce(workspace("r2"))
      .mockResolvedValueOnce(workspace("r3"));
    await Promise.all([
      state().saveWorkspaceLayout(1, { a: 1 }),
      state().saveWorkspaceLayout(1, { a: 2 }),
    ]);
    expect(save.mock.calls.map((c) => c[2])).toEqual(["r1", "r2"]);
  });

  it("keeps the adopted revision when a refetch of the list moves past the grid", async () => {
    vi.spyOn(api, "listWorkspaces").mockResolvedValue([workspace("other")]);
    const save = vi.spyOn(api, "saveWorkspaceLayout").mockResolvedValue(workspace("r2"));
    await state().refreshWorkspaces();
    await state().saveWorkspaceLayout(1, {});
    expect(save.mock.calls[0][2]).toBe("r1");
  });

  it("records a refused save, and overwrites only when told to keep it", async () => {
    const save = vi.spyOn(api, "saveWorkspaceLayout").mockRejectedValueOnce(stale);
    await expect(state().saveWorkspaceLayout(1, { mine: true })).resolves.toBe("conflict");
    expect(state().layoutConflicts).toEqual({ 1: { mine: true } });
    expect(state().workspaces[0].layoutRevision).toBe("r1");

    save.mockResolvedValueOnce(workspace("r9", { mine: true }));
    await state().resolveLayoutConflict(1, "keep");
    expect(save).toHaveBeenLastCalledWith(1, { mine: true }, undefined);
    expect(state().layoutConflicts).toEqual({});
    // The grid already shows it: restoring would remount the panes.
    expect(state().layoutReload).toBeNull();
  });

  it("keeps the notice and the screen when the server's version cannot be fetched", async () => {
    useDashboardStore.setState({ layoutConflicts: { 1: {} } });
    vi.spyOn(api, "listWorkspaces").mockRejectedValue(new Error("offline"));
    await state().resolveLayoutConflict(1, "load");
    expect(state().layoutConflicts).toEqual({ 1: {} });
    expect(state().layoutReload).toBeNull();
  });

  it.each(["keep", "load"] as const)(
    "sends nothing after a 409 until %s, then saves a later change normally (#4806)",
    async (choice) => {
      const save = vi.spyOn(api, "saveWorkspaceLayout").mockRejectedValueOnce(stale);
      vi.spyOn(api, "listWorkspaces").mockResolvedValue([workspace("r5", { theirs: true })]);
      await state().saveWorkspaceLayout(1, { mine: 1 });
      await expect(state().saveWorkspaceLayout(1, { mine: 2 })).resolves.toBe("conflict");
      expect(save).toHaveBeenCalledTimes(1);

      save.mockResolvedValue(workspace("r9", { mine: 2 }));
      await state().resolveLayoutConflict(1, choice);
      if (choice === "keep") {
        expect(save).toHaveBeenLastCalledWith(1, { mine: 2 }, undefined);
      } else {
        expect(state().workspaces[0].layout).toEqual({ theirs: true });
        state().adoptLayoutRevision(state().workspaces[0]);
      }
      await state().saveWorkspaceLayout(1, { later: true });
      expect(save).toHaveBeenLastCalledWith(1, { later: true }, choice === "keep" ? "r9" : "r5");
    },
  );

  it("hands out the server's copy only when its revision is not the one on screen", async () => {
    const list = vi.spyOn(api, "listWorkspaces").mockResolvedValue([workspace("r1")]);
    await expect(state().fetchNewerLayout(1)).resolves.toBeUndefined();
    list.mockResolvedValue([workspace("r2")]);
    await expect(state().fetchNewerLayout(1)).resolves.toEqual(workspace("r2"));
  });

  it("loads the server's version without saving", async () => {
    useDashboardStore.setState({ layoutConflicts: { 1: {} } });
    vi.spyOn(api, "listWorkspaces").mockResolvedValue([workspace("r5", { theirs: true })]);
    const save = vi.spyOn(api, "saveWorkspaceLayout");
    await state().resolveLayoutConflict(1, "load");
    expect(save).not.toHaveBeenCalled();
    expect(state().workspaces[0].layout).toEqual({ theirs: true });
    expect(state().layoutConflicts).toEqual({});
    expect(state().layoutReload).toEqual({ id: 1 });
  });

  it("falls back to the copy in memory when the fetch fails", async () => {
    vi.spyOn(api, "listWorkspaces").mockRejectedValue(new Error("offline"));
    await expect(state().fetchWorkspaceForRestore(1)).resolves.toEqual(workspace("r1"));
  });

  it("falls back to the copy in memory when the fetch takes too long", async () => {
    vi.useFakeTimers();
    vi.spyOn(api, "listWorkspaces").mockReturnValue(new Promise(() => {}));
    const fetched = state().fetchWorkspaceForRestore(1);
    await vi.advanceTimersByTimeAsync(RESTORE_FETCH_TIMEOUT_MS);
    await expect(fetched).resolves.toEqual(workspace("r1"));
  });
});
