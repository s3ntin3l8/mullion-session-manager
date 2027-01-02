// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Session } from "./api/index.js";
import { useDashboardStore } from "./store/index.js";
import { makeSession } from "./test/fixtures.js";
import { InterruptedSessionsBanner } from "./restoreSession.js";

const lost = (id: number, conversation: string | null): Session =>
  makeSession({
    id,
    name: `s${id}`,
    status: "exited",
    interruptedAt: "2027-01-02T11:22:11.000Z",
    restoreAgentSessionId: conversation,
  });

describe("InterruptedSessionsBanner", () => {
  const restoreSession = vi.fn();
  const reportError = vi.fn();
  beforeEach(() => {
    localStorage.clear();
    restoreSession.mockReset().mockResolvedValue({});
    reportError.mockReset();
    useDashboardStore.setState({
      sessions: [lost(1, "a"), lost(2, null), lost(3, "b"), makeSession({ id: 4 })],
      restoreSession,
      reportError,
    });
  });

  it("restores only the sessions that can reopen their conversation, and names a failure", async () => {
    restoreSession.mockRejectedValueOnce(new Error("directory is gone"));
    render(<InterruptedSessionsBanner />);
    expect(screen.getByText("3 sessions interrupted by a reboot")).toBeInTheDocument();
    expect(screen.getByText(/1 without a saved conversation/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Restore 2" }));
    await waitFor(() =>
      expect(reportError).toHaveBeenCalledWith(
        "Could not restore 1 of them.",
        "s1: directory is gone",
      ),
    );
    expect(restoreSession.mock.calls).toEqual([[1], [3]]);
  });

  it("stays dismissed until another reboot", async () => {
    const { unmount } = render(<InterruptedSessionsBanner />);
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    unmount();
    useDashboardStore.setState({
      sessions: [{ ...lost(7, "c"), interruptedAt: "2027-01-03T11:22:11.000Z" }],
    });
    render(<InterruptedSessionsBanner />);
    expect(screen.getByRole("status")).toBeInTheDocument();
  });

  it("shows nothing when no conversation can be reopened", () => {
    useDashboardStore.setState({ sessions: [lost(2, null)] });
    render(<InterruptedSessionsBanner />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
