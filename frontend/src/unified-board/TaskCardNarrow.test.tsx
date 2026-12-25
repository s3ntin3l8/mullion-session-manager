// @vitest-environment jsdom
// #4385 — what a card renders for its narrow (under 240px) layout. jsdom has no layout, so
// the lines themselves are task-card-narrow.css's and the `fold-tasks-board-cards` scene's;
// these check the hooks that stylesheet selects on, and what stays readable.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { TaskCard } from "./TaskCard.js";
import { TaskColumn } from "./TaskColumn.js";
import { makeHost, makeProject, makeSession, makeTask } from "../test/fixtures.js";
import type { Session, Task } from "../api/index.js";

vi.mock("../store/index.js", () => {
  const state = { hosts: [] as unknown[], sessionsLoaded: true, prsByProject: {}, tasks: [] };
  const useDashboardStore = (selector: (s: typeof state) => unknown) => selector(state);
  useDashboardStore.getState = () => state;
  return { useDashboardStore };
});
const { useDashboardStore } = await import("../store/index.js");

const project = makeProject({ id: 1, name: "demo", placement: "auto" });
const noop = () => {};

function card(task: Partial<Task>, extra: { session?: Session; singleProject?: boolean } = {}) {
  return render(
    <TaskCard
      task={makeTask({ id: 1, ...task })}
      project={project}
      workerSession={extra.session ?? null}
      reviewSession={null}
      singleProject={extra.singleProject}
      theme="dark"
      taskMasterEnabled
      acceptsDrop={false}
      onOpen={noop}
      onOpenSession={noop}
      onReorder={noop}
      onDragBegin={noop}
      onDragFinish={noop}
    />,
  ).container;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-08T00:00:00.000Z"));
  useDashboardStore.getState().hosts = [
    makeHost({ id: "local" }),
    makeHost({ id: "r1", name: "mac-mini" }),
  ];
});
afterEach(() => vi.useRealTimers());

describe("narrow task card", () => {
  it("renders a short age beside the full one, which is the tooltip", () => {
    const c = card({ status: "backlog", createdAt: "2025-12-18T00:00:00.000Z" });
    expect(c.querySelector(".task-card-age-short")).toHaveTextContent(/^21d$/);
    expect(c.querySelector(".task-card-age-short")).toHaveAttribute("aria-hidden", "true");
    expect(c.querySelector(".task-card-age")).toHaveAttribute("title", "21d ago");
  });

  it("keeps 'created' for a failed task, and says 'now' for a new one", () => {
    const failed = card({ status: "failed", createdAt: "2025-12-18T00:00:00.000Z" });
    expect(failed.querySelector(".task-card-age")).toHaveAttribute("title", "created 21d ago");
    expect(failed.querySelector(".task-card-age-full")).toHaveTextContent("created 21d ago");
    const fresh = card({ status: "backlog", createdAt: "2026-01-08T00:00:00.000Z" });
    expect(fresh.querySelector(".task-card-age-short")).toHaveTextContent(/^now$/);
  });

  it("names the epic tag as an epic, with the word apart from the number", () => {
    const c = card({ parentIssueNumber: 4175, parentIssueRepo: "o/r" });
    expect(screen.getByRole("link", { name: "epic #4175" })).toBeInTheDocument();
    expect(c.querySelector(".task-card-epic-word")).toHaveTextContent("epic");
  });

  it("marks the agent as repeated when a worker row carries it, and names it there", () => {
    const task = { status: "in_progress" as const, sessionId: 5, agentCommand: "claude" };
    const c = card(task, { session: makeSession({ id: 5, command: "claude" }) });
    expect(c.querySelector(".task-card-agent")).toHaveClass("task-card-agent-on-worker");
    expect(screen.getByRole("button", { name: /^worker.*agent claude/ })).toBeInTheDocument();
  });

  it("names the worker row's agent from its session when the task has none", () => {
    card(
      { status: "in_progress", sessionId: 5, agentCommand: null },
      { session: makeSession({ id: 5, command: "codex --full-auto" }) },
    );
    expect(screen.getByRole("button", { name: /^worker.*agent codex/ })).toBeInTheDocument();
  });

  it("keeps the agent on a card with no worker session", () => {
    const c = card({ agentCommand: "claude" });
    expect(c.querySelector(".task-card-agent")).not.toHaveClass("task-card-agent-on-worker");
  });

  it("marks only the default placement 'auto' to be left out", () => {
    expect(card({}).querySelector(".task-card-host")).toHaveClass("task-card-host-auto");
    const chosen = card({ hostOverride: "r1" }).querySelector(".task-card-host");
    expect(chosen).toHaveTextContent("chosen · mac-mini");
    expect(chosen).not.toHaveClass("task-card-host-auto");
  });

  it.each([
    [true, 1],
    [false, 0],
  ])("passes a one-project filter (%s) from the column to its cards", (singleProject, count) => {
    const { container } = render(
      <TaskColumn
        title="Ready"
        status="ready"
        tasks={[makeTask({ id: 1, status: "ready" })]}
        projectsById={new Map([[1, project]])}
        sessionsById={new Map()}
        theme="dark"
        taskMasterEnabled
        acceptsDrop={false}
        onOpen={noop}
        onOpenSession={noop}
        onDrop={noop}
        onDragBegin={noop}
        onDragFinish={noop}
        singleProject={singleProject}
      />,
    );
    expect(container.querySelectorAll(".task-card-one-project")).toHaveLength(count);
  });
});
