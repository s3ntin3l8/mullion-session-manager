// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type * as ApiModule from "../api/index.js";
import type { Host, Project, Session, Task } from "../api/index.js";
import { makeHost, makeProject, makeSession, makeTask } from "../test/fixtures.js";
import { TaskAgents } from "./TaskAgents.js";
import {
  findDropdownByLabel,
  findDropdownsWithOption,
  getDropdownByLabel,
  pickDropdownOption,
} from "../test/dropdown.js";

let settings: unknown;
let projects: Project[];
let hosts: Host[];
let sessions: Session[];
let sessionsLoaded: boolean;
const { updateTask, listProjectActions, taskPlacementPreview } = vi.hoisted(() => ({
  updateTask: vi.fn(async (..._a: unknown[]) => ({})),
  taskPlacementPreview: vi.fn(
    async (
      _id: number,
    ): Promise<{
      hostId: string | null;
      reason: string;
      source: "override" | "issue" | "project";
      placement: "pinned" | "auto";
      requirement: null;
      wouldWait?: boolean;
    }> => ({
      hostId: "local",
      reason: "pinned to the project's host local",
      source: "project",
      placement: "pinned",
      requirement: null,
    }),
  ),
  listProjectActions: vi.fn(async (_id: number) => [
    { id: "agent:claude", title: "Claude Code", kind: "agent" },
    { id: "agent:codex", title: "Codex", kind: "agent" },
  ]),
}));

vi.mock("../store/index.js", () => ({
  useDashboardStore: (selector: (s: unknown) => unknown) =>
    selector({
      settings,
      projects,
      hosts,
      sessions,
      sessionsLoaded,
      updateTask,
    }),
}));
vi.mock("../api/index.js", async () => {
  const actual = await vi.importActual<typeof ApiModule>("../api/index.js");
  return { ...actual, api: { ...actual.api, listProjectActions, taskPlacementPreview } };
});

const task = (o: Partial<Task>) => makeTask({ id: 1, projectId: 1, status: "backlog", ...o });

beforeEach(() => {
  settings = undefined;
  projects = [makeProject({ id: 1, defaultAgent: "claude", defaultReviewAgent: "codex" })];
  hosts = [
    makeHost({ id: "local", name: "local", isLocal: true }),
    makeHost({ id: "remote-macbook", name: "macbook" }),
  ];
  sessions = [];
  sessionsLoaded = true;
  updateTask.mockClear();
  listProjectActions.mockClear();
  taskPlacementPreview.mockClear();
});

describe("TaskAgents", () => {
  it("shows the model a started worker runs on, and the default before that", () => {
    settings = {
      models: {
        tiers: { claude: { medium: "sonnet" } },
        steps: { task: "medium", orchestrator: "high", review: "medium" },
      },
    };
    const { container, rerender } = render(<TaskAgents task={task({})} />);
    expect(container.textContent).toContain("claude · Medium · sonnet");
    const started = { status: "in_progress" as const, sessionId: 5, workerRoundModel: "opus" };
    rerender(<TaskAgents task={task({ ...started, featureMode: true })} />);
    expect(container.textContent).toContain("claude · opus");
    expect(screen.getByText("Orchestrator")).toBeTruthy();
    expect(screen.queryByText("Worker")).toBeNull();
  });

  it("shows the worker's host and preserves the placement reason with its display name", () => {
    sessions = [
      makeSession({
        id: 7,
        resolvedHostId: "remote-macbook",
        placementReason: "least loaded: remote-macbook at 0.10 load per core",
      }),
    ];
    render(<TaskAgents task={task({ sessionId: 7 })} />);
    expect(screen.getByText("Host")).toBeInTheDocument();
    expect(screen.getByText("on macbook")).toHaveAttribute(
      "title",
      "least loaded: macbook at 0.10 load per core",
    );
  });

  it("updates the host when the worker session changes to this machine", () => {
    sessions = [makeSession({ id: 7, resolvedHostId: "remote-macbook" })];
    const { rerender } = render(<TaskAgents task={task({ sessionId: 7 })} />);
    expect(screen.getByText("on macbook")).toBeInTheDocument();
    sessions = [makeSession({ id: 7, resolvedHostId: "local" })];
    rerender(<TaskAgents task={task({ sessionId: 7 })} />);
    expect(screen.getByText("this machine")).toBeInTheDocument();
    expect(screen.queryByText("on macbook")).toBeNull();
  });

  it("shows an unclaimed task's placement requirement", () => {
    render(<TaskAgents task={task({ placementRequirement: '{"platform":"darwin"}' })} />);
    expect(screen.getByText("needs darwin")).toBeInTheDocument();
  });

  it("shows the project's pinned host for an unclaimed task", () => {
    projects = [makeProject({ id: 1, hostId: "remote-macbook" })];
    render(<TaskAgents task={task({})} />);
    expect(screen.getByText("pinned · macbook")).toBeInTheDocument();
  });

  it("shows automatic placement for an unclaimed task without a requirement", () => {
    projects = [makeProject({ id: 1, placement: "auto" })];
    render(<TaskAgents task={task({})} />);
    expect(screen.getByText("auto")).toBeInTheDocument();
  });

  it("reports a missing worker session instead of its requirement or project pin", () => {
    projects = [makeProject({ id: 1, hostId: "remote-macbook" })];
    render(
      <TaskAgents
        task={task({
          sessionId: 7,
          placementRequirement: '{"platform":"darwin"}',
        })}
      />,
    );
    expect(screen.getByText("unknown (session ended)")).toBeInTheDocument();
    expect(screen.queryByText("needs darwin")).toBeNull();
    expect(screen.queryByText("pinned · macbook")).toBeNull();
  });

  it("waits for sessions to load before reporting a missing worker", () => {
    sessionsLoaded = false;
    const claimedTask = task({ sessionId: 7, placementRequirement: '{"platform":"darwin"}' });
    const { rerender } = render(<TaskAgents task={claimedTask} />);
    expect(screen.getByText("needs darwin")).toBeInTheDocument();
    expect(screen.queryByText("unknown (session ended)")).toBeNull();

    sessionsLoaded = true;
    rerender(<TaskAgents task={claimedTask} />);
    expect(screen.getByText("unknown (session ended)")).toBeInTheDocument();
  });

  it("keeps the host visible on an installation without remote hosts", () => {
    hosts = [makeHost({ id: "local", name: "local", isLocal: true })];
    render(<TaskAgents task={task({})} />);
    expect(screen.getByText("Host")).toBeInTheDocument();
    expect(screen.getByText("this machine")).toBeInTheDocument();
  });

  it("shows the effective worker and reviewer with where each comes from", () => {
    render(
      <TaskAgents
        task={task({ agent: "codex", modelOverride: "gpt-5", issueReviewAgent: "none" })}
      />,
    );
    expect(screen.getByText(/codex · gpt-5/)).toBeInTheDocument();
    expect(screen.getByText("(task)")).toBeInTheDocument();
    expect(screen.getByText(/none/)).toBeInTheDocument();
    expect(screen.getByText("(issue)")).toBeInTheDocument();
  });

  it("falls back to the project defaults and names Hermes", () => {
    const { rerender } = render(<TaskAgents task={task({})} />);
    // Worker, Reviewer and Host.
    expect(screen.getAllByText("(default)")).toHaveLength(3);
    expect(screen.getByText(/^codex/)).toBeInTheDocument();
    rerender(<TaskAgents task={task({ reviewAgent: "hermes" })} />);
    expect(screen.getByText(/Hermes/)).toBeInTheDocument();
  });

  it("keeps the dropdowns folded, and does not fetch launchers, until Edit", async () => {
    const user = userEvent.setup();
    render(<TaskAgents task={task({})} />);
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(listProjectActions).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(await screen.findByRole("button", { name: "Done" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(listProjectActions).toHaveBeenCalledWith(1);
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("saves the agent and the review agent as task overrides", async () => {
    const user = userEvent.setup();
    render(<TaskAgents task={task({})} />);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await findDropdownsWithOption("Claude Code");
    const agent = screen.getByRole("combobox", { name: "Worker agent" });
    const review = screen.getByRole("combobox", { name: "Review agent" });
    pickDropdownOption(agent, "claude");
    expect(updateTask).toHaveBeenCalledWith(1, { agent: "claude" });
    pickDropdownOption(review, "none");
    expect(updateTask).toHaveBeenCalledWith(1, { reviewAgent: "none" });
  });

  it("groups the editor into Worker and Reviewer and hides the summary rows", async () => {
    const user = userEvent.setup();
    render(<TaskAgents task={task({})} />);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByText("Worker")).toBeInTheDocument();
    expect(screen.getByText("Reviewer")).toBeInTheDocument();
    expect(screen.queryByText("(default)")).toBeNull();
    expect(screen.getByRole("combobox", { name: "Reviewer model" })).toBeInTheDocument();
  });

  it("names a feature build's worker controls after the orchestrator", async () => {
    render(<TaskAgents task={task({ featureMode: true })} />);
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("combobox", { name: "Orchestrator agent" })).toBeInTheDocument();
    expect(await screen.findByLabelText("Orchestrator model")).toBeInTheDocument();
  });

  it("moves keyboard focus into the editor on Edit and back to Edit on Done", async () => {
    const user = userEvent.setup();
    render(<TaskAgents task={task({})} />);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("combobox", { name: "Worker agent" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.getByRole("button", { name: "Edit" })).toHaveFocus();
  });

  it("keeps focus inside the panel when the task stops being editable mid-edit", async () => {
    const user = userEvent.setup();
    const { container, rerender } = render(<TaskAgents task={task({})} />);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    rerender(<TaskAgents task={task({ status: "done", agentCommand: "claude" })} />);
    expect(container.firstElementChild).toHaveFocus();
  });

  it("says Hermes picks its own model instead of a reviewer model field", async () => {
    const user = userEvent.setup();
    render(<TaskAgents task={task({ reviewAgent: "hermes" })} />);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByText("Hermes picks its own model.")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Reviewer model" })).toBeNull();
  });

  it("shows a failed save inline", async () => {
    updateTask.mockRejectedValueOnce(new Error("agent rejected"));
    const user = userEvent.setup();
    render(<TaskAgents task={task({})} />);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    await findDropdownsWithOption("Claude Code");
    pickDropdownOption(screen.getAllByRole("combobox")[0], "claude");
    expect(await screen.findByText("agent rejected")).toBeInTheDocument();
  });

  it("is read-only once a worker has claimed the task", () => {
    render(
      <TaskAgents
        task={task({
          status: "ready",
          agentCommand: "claude --model x",
          modelOverride: "opus-4.1",
        })}
      />,
    );
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.getByText(/Locked once a worker has claimed/)).toBeInTheDocument();
    expect(screen.getByText(/claude · opus-4.1/)).toBeInTheDocument();
  });

  it("does not print a stale reviewer model next to Hermes or none", () => {
    render(<TaskAgents task={task({ reviewAgent: "hermes", reviewerModel: "gpt-5" })} />);
    expect(screen.getByText(/Hermes/)).toBeInTheDocument();
    expect(screen.queryByText(/gpt-5/)).toBeNull();
  });

  it("marks only task-level overrides with the dot, and locks by status alone", () => {
    const { container, rerender } = render(<TaskAgents task={task({ agent: "codex" })} />);
    expect(container.querySelectorAll(".sb-ov-dot")).toHaveLength(1);
    rerender(<TaskAgents task={task({ status: "done" })} />);
    expect(container.querySelectorAll(".sb-ov-dot")).toHaveLength(0);
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
  });

  it("edits only the reviewer of a task in review (#4624)", async () => {
    const user = userEvent.setup();
    render(<TaskAgents task={task({ status: "reviewing", agentCommand: "claude" })} />);
    expect(screen.getByText(/Only the reviewer can still be changed/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(screen.getByRole("combobox", { name: "Review agent" })).toHaveFocus();
    await findDropdownsWithOption("Claude Code");

    const review = screen.getByRole("combobox", { name: "Review agent" });
    expect(screen.getByRole("combobox", { name: "Reviewer model" })).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Worker agent" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Worker model" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Host" })).toBeNull();
    // Worker and host stay as text.
    expect(screen.getByText("Worker")).toBeInTheDocument();
    expect(screen.getByText("Host")).toBeInTheDocument();
    pickDropdownOption(review, "claude");
    expect(updateTask).toHaveBeenCalledWith(1, { reviewAgent: "claude" });
  });

  it("has no Edit while a review is running or starting, and says why (#4624)", () => {
    render(<TaskAgents task={task({ status: "reviewing", reviewInFlight: true })} />);
    expect(screen.queryByRole("button", { name: "Edit" })).toBeNull();
    expect(screen.getByText(/a review is running or starting/)).toBeInTheDocument();
  });

  it("keeps the editor closed after a review that closed it ends", async () => {
    const user = userEvent.setup();
    const reviewing = { status: "reviewing" as const };
    const { rerender } = render(<TaskAgents task={task(reviewing)} />);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    rerender(<TaskAgents task={task({ ...reviewing, reviewInFlight: true })} />);
    rerender(<TaskAgents task={task(reviewing)} />);
    expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Review agent" })).toBeNull();
  });

  it("says so when the agent list cannot be loaded", async () => {
    listProjectActions.mockRejectedValueOnce(new Error("offline"));
    const user = userEvent.setup();
    render(<TaskAgents task={task({})} />);
    await user.click(screen.getByRole("button", { name: "Edit" }));
    expect(await screen.findByText(/Could not load agents: offline/)).toBeInTheDocument();
  });

  it.each(["backlog", "failed"] as const)("is editable while %s", (status) => {
    render(<TaskAgents task={task({ status })} />);
    expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument();
  });

  describe("host choice and preview", () => {
    it("says where an auto project would place the task right now, with hosts named", async () => {
      projects = [makeProject({ id: 1, placement: "auto" })];
      hosts = [
        makeHost({ id: "local", name: "local", isLocal: true }),
        makeHost({ id: "0cf756ac-e1fa-407f-980f-e82c82fcf5eb", name: "macbook" }),
      ];
      taskPlacementPreview.mockResolvedValueOnce({
        hostId: "0cf756ac-e1fa-407f-980f-e82c82fcf5eb",
        reason: "least loaded: 0cf756ac-e1fa-407f-980f-e82c82fcf5eb at 0.10 load per core",
        source: "project",
        placement: "auto",
        requirement: null,
      });
      render(<TaskAgents task={task({})} />);
      const arrow = await screen.findByText("→ macbook");
      expect(arrow).toHaveAttribute(
        "title",
        "If claimed now: least loaded: macbook at 0.10 load per core",
      );
      expect(taskPlacementPreview).toHaveBeenCalledWith(1);
    });

    it("does not repeat the pinned host as a preview", async () => {
      render(<TaskAgents task={task({})} />);
      expect(screen.getByText("pinned · this machine")).toBeInTheDocument();
      await vi.waitFor(() => expect(taskPlacementPreview).toHaveBeenCalled());
      expect(screen.queryByText(/^→/)).toBeNull();
    });

    it("says the claim would wait when no host can take it", async () => {
      taskPlacementPreview.mockResolvedValueOnce({
        hostId: null,
        reason: "requires host macbook: a matching host is offline",
        source: "override",
        placement: "pinned",
        requirement: null,
        wouldWait: true,
      });
      render(<TaskAgents task={task({ hostOverride: "remote-macbook" })} />);
      expect(screen.getByTitle("Chosen for this task: runs on macbook")).toHaveTextContent(
        /^macbook/,
      );
      expect(await screen.findByText("waits for a host")).toBeInTheDocument();
      expect(screen.getByText("(task)")).toBeInTheDocument();
    });

    it("does not ask for a preview once the task is claimed, or on a local-only install", () => {
      render(<TaskAgents task={task({ status: "in_progress" })} />);
      hosts = [makeHost({ id: "local", name: "local", isLocal: true })];
      render(<TaskAgents task={task({})} />);
      expect(taskPlacementPreview).not.toHaveBeenCalled();
    });

    it("saves and clears the chosen host from the editor", async () => {
      const user = userEvent.setup();
      taskPlacementPreview.mockResolvedValue({
        hostId: null,
        reason:
          "no eligible host matches host macbook (the project has no checkout on a matching host)",
        source: "override",
        placement: "pinned",
        requirement: null,
      });
      const { rerender } = render(<TaskAgents task={task({})} />);
      await user.click(screen.getByRole("button", { name: "Edit" }));
      pickDropdownOption(
        await findDropdownByLabel("Project default (this machine)"),
        "remote-macbook",
      );
      expect(updateTask).toHaveBeenCalledWith(1, { hostOverride: "remote-macbook" });

      rerender(<TaskAgents task={task({ hostOverride: "remote-macbook" })} />);
      expect(
        await screen.findByText(/If claimed now: it would be refused — no eligible host matches/),
      ).toBeInTheDocument();
      pickDropdownOption(getDropdownByLabel("macbook"), "");
      expect(updateTask).toHaveBeenLastCalledWith(1, { hostOverride: null });
    });

    it("offers no host choice or preview for a failed task that resumes its branch", async () => {
      const user = userEvent.setup();
      render(<TaskAgents task={task({ status: "failed", branchName: "mullion/task-1-x" })} />);
      await user.click(screen.getByRole("button", { name: "Edit" }));
      expect(screen.getByText(/resumes the branch on the host it ran on/)).toBeInTheDocument();
      expect(screen.queryByText("Runs on")).toBeNull();
      expect(taskPlacementPreview).not.toHaveBeenCalled();
    });

    it("offers the issue's requirement as the default when it has one", async () => {
      const user = userEvent.setup();
      render(<TaskAgents task={task({ issuePlacementRequirement: '{"platform":"darwin"}' })} />);
      expect(screen.getByText("needs darwin")).toBeInTheDocument();
      expect(screen.getByText("(issue)")).toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Edit" }));
      expect(await findDropdownsWithOption("From the issue")).toHaveLength(1);
    });
  });
});
