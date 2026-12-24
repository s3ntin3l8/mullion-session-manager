// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TaskMasterProjects } from "./TaskMasterProjects.js";
import { useDashboardStore } from "../../store/index.js";
import { makeProject } from "../../test/fixtures.js";

describe("Settings → Task Master: Projects (#4215)", () => {
  const updateProject = vi.fn();

  beforeEach(() => {
    updateProject.mockReset();
    updateProject.mockResolvedValue(undefined);
    useDashboardStore.setState({
      updateProject,
      projects: [
        makeProject({ id: 1, name: "alpha", autoClaim: false, maxConcurrentTasks: 2 }),
        makeProject({ id: 2, name: "beta" }),
      ],
    });
  });

  const field = (name: string) =>
    screen.getByLabelText(`Max tasks at once for ${name}`) as HTMLInputElement;
  const toggle = (name: string) => screen.getByRole("button", { name: `Auto-claim for ${name}` });

  it("lists each project with its switch and limit", () => {
    render(<TaskMasterProjects />);
    expect(field("alpha").value).toBe("2");
    expect(field("beta").value).toBe("");
    expect(field("beta").placeholder).toBe("no limit");
    expect(screen.getByText(/A project limit does not add slots/)).toBeInTheDocument();
  });

  it("saves the switch of its row", async () => {
    const user = userEvent.setup();
    render(<TaskMasterProjects />);
    await user.click(toggle("alpha"));
    expect(updateProject).toHaveBeenLastCalledWith(1, { autoClaim: true });
    await user.click(toggle("beta"));
    expect(updateProject).toHaveBeenLastCalledWith(2, { autoClaim: false });
  });

  it("saves a limit on Enter and clears it when emptied", async () => {
    const user = userEvent.setup();
    render(<TaskMasterProjects />);
    await user.type(field("beta"), "4{Enter}");
    expect(updateProject).toHaveBeenLastCalledWith(2, { maxConcurrentTasks: 4 });
    await user.clear(field("alpha"));
    await user.tab();
    expect(updateProject).toHaveBeenLastCalledWith(1, { maxConcurrentTasks: null });
  });

  it("refuses 0 without saving, and shows a failed save on its row", async () => {
    const user = userEvent.setup();
    render(<TaskMasterProjects />);
    await user.type(field("beta"), "0{Enter}");
    expect(updateProject).not.toHaveBeenCalled();
    const beta = screen.getByTestId("task-master-project-2");
    expect(within(beta).getByRole("alert")).toHaveTextContent("whole number");
    expect(field("beta")).toHaveAttribute("aria-invalid", "true");

    await user.clear(field("alpha"));
    await user.type(field("alpha"), "1e{Enter}");
    expect(updateProject).not.toHaveBeenCalled();

    updateProject.mockRejectedValueOnce(new Error("server said no"));
    await user.click(toggle("alpha"));
    const alpha = screen.getByTestId("task-master-project-1");
    expect(await within(alpha).findByRole("alert")).toHaveTextContent("server said no");
    // A failed toggle does not mark the limit field invalid.
    expect(field("alpha")).toHaveAttribute("aria-invalid", "false");
  });
});
