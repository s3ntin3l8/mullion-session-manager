// @vitest-environment jsdom
// Issue #4177 — the task detail's Rounds section body.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { Session, Task } from "../api/index.js";
import type { TaskSessionUsage, TaskUsage } from "../../../src/shared/types.js";
import { makeSession, makeTask } from "../test/fixtures.js";
import { TaskRounds } from "./TaskRounds.js";
import { formatTokens } from "./taskRoundsModel.js";

const getTaskUsage = vi.fn<(id: number) => Promise<TaskUsage>>();
const openSessionInWorkspace = vi.fn();
let sessions: Session[] = [];

vi.mock("../api/index.js", () => ({ api: { getTaskUsage: (id: number) => getTaskUsage(id) } }));
vi.mock("../store/index.js", () => ({
  useDashboardStore: (selector: (s: unknown) => unknown) =>
    selector({ sessions, openSessionInWorkspace }),
}));

function row(overrides: Partial<TaskSessionUsage>): TaskSessionUsage {
  return {
    sessionId: 1,
    taskId: 1,
    role: "worker",
    roundReason: "claim",
    agent: "claude",
    model: "claude-opus",
    inputTokens: 800_000,
    cacheCreationInputTokens: 1_000_000,
    cacheReadInputTokens: 12_345,
    outputTokens: 950,
    updatedAt: "2026-10-01T09:00:00.000Z",
    startedAt: "2026-10-01T08:00:00.000Z",
    endedAt: "2026-10-01T08:12:00.000Z",
    ...overrides,
  };
}

const usage = (
  rows: TaskSessionUsage[],
  externalReviews: TaskUsage["externalReviews"] = [],
): TaskUsage => ({ sessions: rows, externalReviews, byRoundReason: {} });

const roundTexts = () => screen.getAllByRole("listitem").map((li) => li.textContent);
const task = (overrides: Partial<Task> = {}) =>
  makeTask({ id: 1, status: "in_progress", sessionId: 3, ...overrides });

beforeEach(() => {
  getTaskUsage.mockReset();
  openSessionInWorkspace.mockClear();
  sessions = [];
});

describe("TaskRounds", () => {
  it("lists rounds oldest first with tokens, duration, total and the running one", async () => {
    sessions = [makeSession({ id: 3, status: "active" })];
    getTaskUsage.mockResolvedValue(
      usage(
        [
          row({ sessionId: 1 }),
          row({
            sessionId: 2,
            role: "reviewer",
            roundReason: "review",
            agent: "opencode",
            model: null,
            startedAt: "2026-10-01T08:20:00.000Z",
            endedAt: null,
          }),
          row({
            sessionId: 3,
            roundReason: "ci",
            updatedAt: null,
            startedAt: "2026-10-01T09:00:00.000Z",
            endedAt: null,
          }),
        ],
        [{ startedAt: "2026-10-01T08:30:00.000Z", endedAt: null, running: false }],
      ),
    );
    render(<TaskRounds task={task()} />);
    await screen.findAllByRole("listitem");

    const [first, second, hermes, last] = roundTexts();
    expect(first).toContain("Implementation");
    expect(first).toContain("claude · claude-opus");
    expect(first).toContain("1.8M new input · 12k cache read · 950 output");
    expect(first).toContain("ran 12m 0s");
    expect(first).not.toContain("running");
    expect(second).toContain("Review");
    expect(second).toContain("tokens not recorded");
    expect(second).not.toContain("ran ");
    expect(hermes).toContain("Hermes");
    expect(hermes).toContain("tokens not recorded");
    expect(last).toContain("CI fix");
    expect(last).toContain("running");
    expect(last).toContain("tokens not recorded");
    expect(document.querySelector(".task-rounds-total")?.textContent).toBe(
      "Total: 1.8M new input · 12k cache read · 950 output · 3 rounds not recorded",
    );
  });

  it("shows a feature build as the orchestrator, its summed parts and the total", async () => {
    sessions = [makeSession({ id: 12, status: "active" })];
    getTaskUsage.mockResolvedValue(
      usage([
        row({ sessionId: 3 }),
        row({ sessionId: 11, roundReason: "part" }),
        row({ sessionId: 12, roundReason: "part" }),
        row({ sessionId: 13, roundReason: "part", updatedAt: null }),
      ]),
    );
    const part = (sessionId: number, title: string) => ({
      key: title,
      title,
      state: "merged" as const,
      issueNumber: null,
      sessionId,
      prNumber: null,
      prUrl: null,
    });
    const featureParts = [part(12, "Schedule form"), part(13, "Run due exports")];
    render(<TaskRounds task={task({ featureMode: true, featureParts })} />);
    await screen.findByText("Orchestrator");

    const [orchestrator, parts, first, second] = roundTexts();
    expect(orchestrator).toContain("1.8M new input");
    expect(parts).toContain("3 sessions");
    expect(parts).toContain("3.6M new input · 25k cache read · 1.9k output · 1 round not recorded");
    expect(first).toContain("Part");
    expect(second).toContain("Schedule form");
    expect(document.querySelector(".task-rounds-total")?.textContent).toBe(
      "Total: 5.4M new input · 37k cache read · 2.9k output · 1 round not recorded",
    );
    fireEvent.click(screen.getByRole("button", { name: "Schedule form" }));
    expect(openSessionInWorkspace).toHaveBeenCalledWith(12);
  });

  it("opens a session that still exists, and offers nothing for a removed one", async () => {
    sessions = [makeSession({ id: 1, status: "killed" })];
    getTaskUsage.mockResolvedValue(
      usage([row({ sessionId: 1 }), row({ sessionId: 2, roundReason: "retry" })]),
    );
    render(<TaskRounds task={task()} />);

    fireEvent.click(await screen.findByRole("button", { name: "Implementation" }));
    expect(openSessionInWorkspace).toHaveBeenCalledWith(1);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByText("Retry")).toBeInTheDocument();
  });

  it("marks a running Hermes review and never totals unknown tokens as zero", async () => {
    getTaskUsage.mockResolvedValue(
      usage([], [{ startedAt: "2026-10-01T08:30:00.000Z", endedAt: null, running: true }]),
    );
    render(<TaskRounds task={task()} />);
    await screen.findByText("running");

    expect(document.querySelector(".task-rounds-total")?.textContent).toBe(
      "Total: tokens not recorded",
    );
  });

  it("says when there is nothing recorded", async () => {
    getTaskUsage.mockResolvedValue(usage([]));
    render(<TaskRounds task={task()} />);
    expect(await screen.findByText("No rounds recorded.")).toBeInTheDocument();
  });

  it("reports a failed request", async () => {
    getTaskUsage.mockRejectedValue(new Error("boom"));
    render(<TaskRounds task={task()} />);
    expect(await screen.findByText("Could not load the rounds.")).toBeInTheDocument();
  });

  it("reads again when the session or status changes, and not otherwise", async () => {
    getTaskUsage.mockResolvedValue(usage([row({})]));
    const { rerender } = render(<TaskRounds task={task()} />);
    await screen.findAllByRole("listitem");

    rerender(<TaskRounds task={task({ title: "renamed" })} />);
    expect(getTaskUsage).toHaveBeenCalledTimes(1);
    rerender(<TaskRounds task={task({ sessionId: 4 })} />);
    rerender(<TaskRounds task={task({ sessionId: 4, status: "reviewing" })} />);
    expect(getTaskUsage).toHaveBeenCalledTimes(3);
    await screen.findAllByRole("listitem");
  });
});

describe("formatTokens", () => {
  it.each([
    [0, "0"],
    [999, "999"],
    [1500, "1.5k"],
    [12_345, "12k"],
    [999_499, "999k"],
    [999_500, "1M"],
    [999_999, "1M"],
    [1_800_000, "1.8M"],
  ])("shortens %d to %s", (count, text) => {
    expect(formatTokens(count)).toBe(text);
  });
});
