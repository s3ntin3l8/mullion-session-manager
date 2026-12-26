// @vitest-environment jsdom
// #4647 — Approve over open review findings: the confirmation and its choices.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TaskActions } from "./TaskActions.js";
import { useDashboardStore } from "./store/index.js";
import { makeTask } from "./test/fixtures.js";
import { ApiError } from "./api/client.js";

const approveTask = vi.fn();

const conflict = (others: number) =>
  new ApiError("open", 409, "open-review-threads", { openThreads: { own: 3, others } });

async function openDialog(others = 0) {
  approveTask.mockRejectedValueOnce(conflict(others));
  const user = userEvent.setup();
  render(<TaskActions task={makeTask({ id: 5, status: "reviewing" })} />);
  await user.click(screen.getByRole("button", { name: "Approve task" }));
  await screen.findByTestId("open-threads-confirm");
  return user;
}

describe("TaskActions approve over open review findings", () => {
  beforeEach(() => {
    approveTask.mockReset().mockResolvedValue(undefined);
    useDashboardStore.setState({ approveTask, taskMasterEnabled: true });
  });

  it.each([
    ["Resolve them and approve", "resolve"],
    ["Approve and leave them open", "leave"],
  ])("'%s' approves with openThreads %s", async (name, openThreads) => {
    const user = await openDialog();

    await user.click(screen.getByRole("button", { name }));

    expect(approveTask).toHaveBeenLastCalledWith(5, { openThreads });
  });

  it("Cancel approves nothing", async () => {
    const user = await openDialog();

    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByTestId("open-threads-confirm")).toBeNull();
    expect(approveTask).toHaveBeenCalledTimes(1);
  });

  it("says that other people's conversations stay open", async () => {
    await openDialog(2);

    expect(screen.getByTestId("open-threads-confirm")).toHaveTextContent(
      "2 review conversations opened by others stay open and may still block the merge.",
    );
  });

  it("says nothing about others when there are none", async () => {
    await openDialog();

    expect(screen.getByTestId("open-threads-confirm")).not.toHaveTextContent("opened by others");
  });

  it("keeps force when a tracking epic was confirmed first", async () => {
    approveTask
      .mockRejectedValueOnce(new ApiError("epic", 409, "tracking-epic-with-open-sub-issues"))
      .mockRejectedValueOnce(conflict(0));
    const user = userEvent.setup();
    render(<TaskActions task={makeTask({ id: 5, status: "reviewing" })} />);

    await user.click(screen.getByRole("button", { name: "Approve task" }));
    await user.click(await screen.findByRole("button", { name: "Close anyway" }));
    await user.click(await screen.findByRole("button", { name: "Resolve them and approve" }));

    expect(approveTask).toHaveBeenLastCalledWith(5, { force: true, openThreads: "resolve" });
  });

  it("shows another failure on the normal row", async () => {
    const user = await openDialog();
    approveTask.mockRejectedValueOnce(new ApiError("push failed", 502));

    await user.click(screen.getByRole("button", { name: "Resolve them and approve" }));

    expect(await screen.findByText("push failed")).toBeInTheDocument();
  });
});
