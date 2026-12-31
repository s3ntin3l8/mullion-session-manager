// @vitest-environment jsdom
// Issue #4217 — "Back to Ready" for a queued task, on the task panel and the
// GitHub sidebar row, and the note the store adds after the move.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TaskActions } from "./TaskActions.js";
import { TaskRowActions } from "./github/TaskRowActions.js";
import { useDashboardStore } from "./store/index.js";
import { ApiError, api, DEFAULT_SETTINGS } from "./api/index.js";
import { makeProject, makeTask } from "./test/fixtures.js";

const NOTE = "Auto-claim can queue this again. Move it to Backlog to keep it out.";
const queued = makeTask({ id: 1, status: "ready", queuedAt: "2026-01-01T00:00:00.000Z" });
const realUnclaim = useDashboardStore.getState().unclaimTask;
const unclaimTask = vi.fn(async () => makeTask({ id: 1, status: "ready" }));
const onError = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  useDashboardStore.setState({ taskMasterEnabled: true, tasks: [queued], unclaimTask });
});

describe("Back to Ready buttons", () => {
  it.each([
    ["a queued task", queued],
    [
      "a retry waiting for its host",
      makeTask({
        id: 1,
        status: "ready",
        queuedAt: "2026-01-01T00:00:00.000Z",
        retryHostId: "mac",
      }),
    ],
  ])("unclaims %s from the task actions, by keyboard too", async (_what, task) => {
    const user = userEvent.setup();
    render(<TaskActions task={task} />);
    expect(screen.queryByRole("button", { name: "Claim" })).toBeNull();
    screen.getByRole("button", { name: "Back to Ready" }).focus();
    await user.keyboard("{Enter}");
    expect(unclaimTask).toHaveBeenCalledExactlyOnceWith(1);
  });

  it("shows the server's message when the task has already started", async () => {
    unclaimTask.mockRejectedValueOnce(new ApiError("This task has already started", 409));
    render(<TaskActions task={queued} />);
    await userEvent.click(screen.getByRole("button", { name: "Back to Ready" }));
    expect(await screen.findByText("This task has already started")).toBeInTheDocument();
  });

  it("unclaims from the sidebar row", async () => {
    render(<TaskRowActions taskId={1} onError={onError} />);
    await userEvent.click(screen.getByRole("button", { name: "Back to Ready" }));
    expect(unclaimTask).toHaveBeenCalledExactlyOnceWith(1);
  });
});

describe("store.unclaimTask", () => {
  const pushToast = vi.fn(() => 1);

  it.each([
    ["auto-claim is on", true, false, null, true],
    ["auto-claim is paused", true, true, null, false],
    ["Task Master is off", false, false, null, false],
    ["the project's auto-claim is off", true, false, false, false],
  ])("toasts the re-queue note correctly when %s", async (_c, enabled, paused, own, said) => {
    vi.spyOn(api, "unclaimTask").mockResolvedValue(makeTask({ id: 1, status: "ready" }));
    useDashboardStore.setState({
      taskMasterEnabled: enabled,
      projects: [{ ...makeProject(), id: makeTask().projectId, autoClaim: own }],
      settings: {
        ...DEFAULT_SETTINGS,
        taskMaster: { ...DEFAULT_SETTINGS.taskMaster, autoClaimPaused: paused },
      },
      refreshTasks: async () => {},
      pushToast,
    });
    await realUnclaim(1);
    expect(api.unclaimTask).toHaveBeenCalledWith(1);
    if (said) expect(pushToast).toHaveBeenCalledWith({ kind: "info", message: NOTE });
    else expect(pushToast).not.toHaveBeenCalled();
  });
});
