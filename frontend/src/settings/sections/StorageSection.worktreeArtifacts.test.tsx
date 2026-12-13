// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { api, type WorktreeArtifactStatus } from "../../api/index.js";
import { StorageSection } from "./StorageSection.js";
import { useDashboardStore } from "../../store/index.js";
import { DEFAULT_SETTINGS } from "../../api/settings.js";
import { GIB, ready, setup } from "../../test/storageSectionFixtures.js";

const status: WorktreeArtifactStatus = {
  idleDays: 7,
  totalBytes: 9 * GIB,
  byType: [
    { id: "src-tauri-target", bytes: 8 * GIB },
    { id: "node-modules", bytes: GIB },
  ],
  worktrees: [
    {
      projectId: 1,
      projectName: "helper",
      path: "/p/helper/.mullion-worktrees/a",
      slug: "a",
      branch: "a",
      reason: "merged",
      bytes: 9 * GIB,
      dirs: [
        { id: "src-tauri-target", bytes: 8 * GIB },
        { id: "node-modules", bytes: GIB },
      ],
    },
  ],
};

function arrange(optIns: string[] = []) {
  const start = vi
    .spyOn(api, "startCleanup")
    .mockResolvedValue({ state: "running", mode: "aggressive", steps: [] } as never);
  setup();
  vi.spyOn(api, "getWorktreeArtifacts").mockResolvedValue(ready(status));
  useDashboardStore.setState({
    settings: {
      ...DEFAULT_SETTINGS,
      diskCleanup: { ...DEFAULT_SETTINGS.diskCleanup, optIns: optIns as never },
    },
    settingsLoaded: true,
  });
  return start;
}

afterEach(() => vi.restoreAllMocks());

describe("Settings -> Storage -> build output in kept worktrees", () => {
  it("lists the bytes by directory type and per worktree, with one toggle per type", async () => {
    arrange();
    render(<StorageSection />);
    const list = await screen.findByTestId("worktree-artifacts-list");
    expect(list.textContent).toContain("helper / a");
    expect(list.textContent).toContain("branch merged or gone");
    const block = screen.getByTestId("worktree-artifacts");
    expect(block.textContent).toContain("8.0 GiB");
    expect(block.textContent).toContain("9.0 GiB");
    // Only the types with something to reclaim are offered.
    expect(screen.getByLabelText(/Also remove src-tauri\/target\//)).toBeTruthy();
    expect(screen.queryByLabelText(/Also remove dist\//)).toBeNull();
  });

  it("persists one type's opt-in without enabling another, and the idle window", async () => {
    arrange();
    const update = vi.spyOn(useDashboardStore.getState(), "updateSettings");
    useDashboardStore.setState({ updateSettings: update });
    render(<StorageSection />);
    fireEvent.click(await screen.findByLabelText(/Also remove node_modules\//));
    expect(update).toHaveBeenLastCalledWith({
      diskCleanup: { optIns: ["worktree-node-modules"] },
    });
    fireEvent.change(screen.getByLabelText(/Days a worktree must be idle/), {
      target: { value: "14" },
    });
    expect(update).toHaveBeenLastCalledWith({ diskCleanup: { worktreeArtifactIdleDays: 14 } });
    fireEvent.change(screen.getByLabelText(/Days a worktree must be idle/), {
      target: { value: "0" },
    });
    expect(update).toHaveBeenCalledTimes(2);
  });

  it("sends the saved type ids with an aggressive cleanup", async () => {
    const start = arrange(["worktree-src-tauri-target"]);
    render(<StorageSection />);
    await screen.findByTestId("worktree-artifacts");
    fireEvent.click(screen.getByText("Aggressive cleanup…"));
    fireEvent.click(await screen.findByText("Confirm aggressive cleanup"));
    await waitFor(() =>
      expect(start).toHaveBeenCalledWith("aggressive", [], ["worktree-src-tauri-target"]),
    );
  });

  it("counts only the ticked types in the aggressive tier's estimate", async () => {
    arrange(["worktree-node-modules"]);
    const { container } = render(<StorageSection />);
    await screen.findByTestId("worktree-artifacts");
    const tier = container.querySelector(".storage-tier.aggressive")!;
    await waitFor(() => expect(tier.textContent).toContain("Build output in kept worktrees"));
    expect(tier.textContent).toContain("1.0 GiB");
    expect(tier.textContent).not.toContain("8.0 GiB");
  });

  it("leaves the tier row out while nothing is ticked, even while measuring", async () => {
    arrange();
    vi.spyOn(api, "getWorktreeArtifacts").mockResolvedValue({
      state: "measuring",
      measuredAt: null,
      startedAt: new Date().toISOString(),
    } as never);
    const { container } = render(<StorageSection />);
    await screen.findByText("Aggressive cleanup…");
    await waitFor(() => expect(api.getWorktreeArtifacts).toHaveBeenCalled());
    const tier = container.querySelector(".storage-tier.aggressive")!;
    expect(tier.textContent).not.toContain("Build output in kept worktrees");
  });

  it("shows nothing when there is no build output and nothing opted in", async () => {
    setup();
    render(<StorageSection />);
    await screen.findByText("Aggressive cleanup…");
    await waitFor(() => expect(api.getWorktreeArtifacts).toHaveBeenCalled());
    expect(screen.queryByTestId("worktree-artifacts")).toBeNull();
  });
});
