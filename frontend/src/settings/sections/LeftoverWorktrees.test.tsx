// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { api } from "../../api/index.js";
import { useDashboardStore } from "../../store/index.js";
import { makeHost } from "../../test/fixtures.js";
import { LeftoverWorktrees } from "./LeftoverWorktrees.js";

const base = { projectId: 1, projectName: "mullion", hostId: "mac" };

function seed() {
  useDashboardStore.setState({ hosts: [makeHost({ id: "mac", name: "Mac mini" })] });
  return vi.spyOn(api, "getLeftoverWorktrees").mockResolvedValue({
    checkouts: [
      {
        ...base,
        status: "ok",
        folders: [
          {
            name: "old",
            path: "/repo/.mullion-worktrees/old",
            modifiedAt: Date.now(),
            kind: "worktree",
            branch: "feat",
            dirty: true,
          },
        ],
      },
      { ...base, projectId: 2, projectName: "other", status: "unreachable", folders: [] },
    ],
  });
}

async function confirm(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole("button", { name }));
  await user.click(screen.getByRole("button", { name: /confirm/i }));
}

afterEach(() => vi.restoreAllMocks());

describe("LeftoverWorktrees", () => {
  it("groups by host and offers Force remove only after a refusal that force lifts", async () => {
    const list = seed();
    const remove = vi
      .spyOn(api, "removeLeftoverWorktree")
      .mockResolvedValueOnce({ removed: false, reason: "dirty" })
      .mockResolvedValue({ removed: true });
    const user = userEvent.setup();
    render(<LeftoverWorktrees />);

    expect(await screen.findByText("Mac mini")).toBeInTheDocument();
    expect(screen.getByText(/The host did not answer/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Force remove" })).not.toBeInTheDocument();
    await confirm(user, "Remove");
    expect(await screen.findByText("It has uncommitted changes.")).toBeInTheDocument();
    await confirm(user, "Force remove");
    expect(remove).toHaveBeenLastCalledWith(1, "mac", "old", true);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("shows a failed request", async () => {
    seed();
    vi.spyOn(api, "removeLeftoverWorktree").mockRejectedValue(new Error("boom"));
    const user = userEvent.setup();
    render(<LeftoverWorktrees />);
    await screen.findByText("Mac mini");
    await confirm(user, "Remove");
    expect(await screen.findByText("boom")).toBeInTheDocument();
  });
});
