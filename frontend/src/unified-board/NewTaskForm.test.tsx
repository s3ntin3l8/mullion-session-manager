// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { jsonResponse } from "../test/jsonResponse.js";
import { useDashboardStore } from "../store/index.js";
import { NewTaskForm } from "./NewTaskForm.js";

describe("NewTaskForm, Plan mode", () => {
  afterEach(() => vi.unstubAllGlobals());

  const setup = async (launchers: unknown[]) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse(200, launchers)));
    const createSession = vi.fn().mockResolvedValue({ id: 9 });
    const requestOpenSession = vi.fn();
    useDashboardStore.setState({ createSession, requestOpenSession });
    const createTask = vi.fn();
    const onCreated = vi.fn();
    const user = userEvent.setup();
    render(
      <NewTaskForm
        projects={[
          { id: 1, name: "one" },
          { id: 2, name: "two" },
        ]}
        createTask={createTask}
        onCreated={onCreated}
      />,
    );
    await user.click(screen.getByRole("radio", { name: "Plan" }));
    return { user, createSession, requestOpenSession, createTask, onCreated };
  };
  const brief = () => screen.getByRole("textbox", { name: "What do you want?" });
  const planButton = () => screen.getByRole("button", { name: "Plan" });

  it("starts a default-agent session on the brief, opens it and closes the form", async () => {
    const t = await setup([{ id: "agent:claude", command: "claude" }]);
    await t.user.click(screen.getByRole("combobox", { name: "Project" }));
    await t.user.click(screen.getByRole("option", { name: "two" }));
    await t.user.type(brief(), "Snooze a task for a day");
    await t.user.click(planButton());

    await vi.waitFor(() => expect(t.onCreated).toHaveBeenCalled());
    expect(t.createSession).toHaveBeenCalledTimes(1);
    const [projectId, command, opts] = t.createSession.mock.calls[0];
    expect([projectId, command]).toEqual([2, "claude"]);
    expect(opts).not.toHaveProperty("worktree");
    expect(opts.seedPrompt).toContain("Snooze a task for a day");
    expect(t.requestOpenSession).toHaveBeenCalledWith(9);
    expect(t.createTask).not.toHaveBeenCalled();
  });

  it("disables Plan while the brief is empty", async () => {
    const t = await setup([]);
    expect(planButton()).toBeDisabled();
    await t.user.type(brief(), "   ");
    expect(planButton()).toBeDisabled();
  });

  it("shows the error and creates nothing when the project has no launcher", async () => {
    const t = await setup([]);
    await t.user.type(brief(), "x");
    await t.user.click(planButton());

    expect(await screen.findByText("No launcher is configured for this project.")).toBeVisible();
    expect(t.createSession).not.toHaveBeenCalled();
    expect(t.onCreated).not.toHaveBeenCalled();
  });
});
