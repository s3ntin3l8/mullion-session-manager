// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { WorkflowChangeApproval } from "./WorkflowChangeApproval.js";
import { api, ApiError } from "./api/index.js";
import type { Task } from "./api/index.js";
import { useDashboardStore } from "./store/index.js";

const sha = "a".repeat(40);
const task = {
  id: 7,
  workflowChange: JSON.stringify({ sha, files: [".github/workflows/ci.yml"] }),
} as Task;

const toggle = () => fireEvent.click(screen.getByRole("button", { name: /diff$/ }));

describe("WorkflowChangeApproval diff", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("loads the held commit's patch only when asked, and hides it again", async () => {
    const get = vi.spyOn(api, "getWorkflowDiff").mockResolvedValue({
      patch: "+name: ci\n",
      truncated: false,
    });
    render(<WorkflowChangeApproval task={task} />);
    expect(get).not.toHaveBeenCalled();

    toggle();
    expect(await screen.findByText("+name: ci")).toBeTruthy();
    expect(get).toHaveBeenCalledWith(7, sha);

    toggle();
    expect(screen.queryByText("+name: ci")).toBeNull();
  });

  it("says so when the commit differs in no workflow file", async () => {
    vi.spyOn(api, "getWorkflowDiff").mockResolvedValue({ patch: "", truncated: false });
    render(<WorkflowChangeApproval task={task} />);
    toggle();
    expect(await screen.findByText(/No difference from the default branch/)).toBeTruthy();
  });

  it("spells out characters that would disguise a line", async () => {
    vi.spyOn(api, "getWorkflowDiff").mockResolvedValue({
      patch: "+run: \u202Eevil\u200B\n",
      truncated: false,
    });
    render(<WorkflowChangeApproval task={task} />);
    toggle();
    expect(await screen.findByText("+run: <U+202E>evil<U+200B>")).toBeTruthy();
  });

  it("warns when only part of the patch is shown", async () => {
    vi.spyOn(api, "getWorkflowDiff").mockResolvedValue({ patch: "+name: ci\n", truncated: true });
    render(<WorkflowChangeApproval task={task} />);
    toggle();
    expect((await screen.findByRole("alert")).textContent).toContain("Only part of this diff");
  });

  it("shows why the diff could not be loaded", async () => {
    vi.spyOn(api, "getWorkflowDiff").mockRejectedValue(new ApiError("host unreachable", 502));
    render(<WorkflowChangeApproval task={task} />);
    toggle();
    expect(await screen.findByText("host unreachable")).toBeTruthy();
  });

  it("lets the operator dismiss the held workflow change", async () => {
    const dismiss = vi.spyOn(api, "dismissWorkflowChange").mockResolvedValue({ ok: true });
    useDashboardStore.setState({ taskMasterEnabled: true });
    render(<WorkflowChangeApproval task={task} />);
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(dismiss).toHaveBeenCalledWith(7);
  });
});
