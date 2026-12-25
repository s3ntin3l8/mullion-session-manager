// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { HostUpdateRun } from "../../api/index.js";
import { HostUpdateRunStatus } from "./HostUpdateRun.js";

const run = (over: Partial<HostUpdateRun>): HostUpdateRun => ({
  phase: "done",
  version: "1.0.0",
  waitingFor: [],
  blocked: false,
  error: null,
  sessionCount: null,
  lost: [],
  unchecked: [],
  ...over,
});

describe("HostUpdateRunStatus", () => {
  it.each([
    [run({ phase: "waiting", waitingFor: ["a", "b"] }), "Waiting for 2 steps to finish"],
    [run({ phase: "waiting" }), "Waiting"],
    [run({ phase: "updating" }), "Updating"],
    [run({ phase: "checking", sessionCount: 5 }), "Checking 5 sessions"],
    [run({ sessionCount: 5 }), "Updated, all 5 sessions still running"],
    [run({ sessionCount: 1 }), "Updated, the session is still running"],
    [run({ sessionCount: 0 }), "Updated"],
    [run({ phase: "failed", error: "no disk space" }), "Update failed: no disk space"],
  ])("words each state (%#)", (state, text) => {
    render(<HostUpdateRunStatus run={state} onForce={vi.fn()} onDismiss={vi.fn()} />);
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it("leaves the reason to the failure line when that already gives it", () => {
    render(
      <HostUpdateRunStatus
        run={run({ phase: "failed", error: "no disk space" })}
        errorShownAbove
        onForce={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    expect(screen.getByText("Not updated")).toBeInTheDocument();
    expect(screen.queryByText(/no disk space/)).not.toBeInTheDocument();
  });
});
