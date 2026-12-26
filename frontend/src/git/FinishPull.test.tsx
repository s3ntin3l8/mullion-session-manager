// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../api/index.js";
import { useDashboardStore } from "../store/index.js";
import { makeHost, makeProject } from "../test/fixtures.js";
import { FinishPull } from "./FinishPull.js";
import { HostPullControls } from "./HostPullControls.js";

const INTERRUPTED = "An earlier pull was cut off before it finished.";

beforeEach(() => {
  useDashboardStore.setState({
    hosts: [makeHost({ id: "box", name: "Build box", health: "online" })],
    refreshGitRefs: vi.fn().mockResolvedValue(undefined),
  });
  vi.spyOn(api, "getProjectGitStatus").mockResolvedValue(undefined as never);
});
afterEach(() => vi.restoreAllMocks());

describe("Finish pull (#4549)", () => {
  it("lists the files that would be overwritten and sends exactly that list", async () => {
    const post = vi
      .spyOn(api, "postProjectGitPull")
      .mockResolvedValueOnce({ pulled: false, reason: "interrupted", files: ["a.txt", "b/c"] })
      .mockResolvedValueOnce({ pulled: true });
    const onDone = vi.fn();
    render(<FinishPull projectId={4} onDone={onDone} />);

    fireEvent.click(screen.getByRole("button", { name: "Finish pull" }));
    expect(await screen.findByText("b/c")).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Overwrite and finish pull" }));
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith(null));

    expect(post.mock.calls).toEqual([
      [4, undefined, { confirm: undefined }],
      [4, undefined, { confirm: ["a.txt", "b/c"] }],
    ]);
    expect(api.getProjectGitStatus).toHaveBeenCalledWith(4, { fresh: true });
  });

  it("overwrites nothing when the list is cancelled", async () => {
    const post = vi
      .spyOn(api, "postProjectGitPull")
      .mockResolvedValue({ pulled: false, reason: "interrupted", files: ["a.txt"] });
    render(<FinishPull projectId={4} onDone={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Finish pull" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(screen.queryByText("a.txt")).not.toBeInTheDocument();
    expect(post).toHaveBeenCalledOnce();
  });

  it.each([
    ["a refusal", () => Promise.resolve({ pulled: false, reason: "busy" as const }), /already/],
    ["a failed request", () => Promise.reject(new Error("too old")), /too old/],
  ])("hands back %s in words", async (_name, answer, words) => {
    vi.spyOn(api, "postProjectGitPull").mockImplementation(answer);
    const onDone = vi.fn();
    render(<FinishPull projectId={4} sessionId={9} onDone={onDone} />);
    fireEvent.click(screen.getByRole("button", { name: "Finish pull" }));
    await vi.waitFor(() => expect(onDone).toHaveBeenCalledWith(expect.stringMatching(words)));
  });

  it("is offered under a host's cut-off pull, and finishes on that host", async () => {
    const post = vi
      .spyOn(api, "postProjectGitPull")
      .mockResolvedValueOnce({ pulled: false, reason: "interrupted" })
      .mockResolvedValueOnce({ pulled: true });
    render(
      <HostPullControls
        project={makeProject({ id: 42, hostId: "local", hostCwds: { box: "/r" } })}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Pull on Build box" }));
    expect(await screen.findByText(`Build box: ${INTERRUPTED}`)).toBeInTheDocument();
    expect(screen.queryByText(/uncommitted changes/)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Finish pull on Build box" }));
    expect(await screen.findByText("Build box: Pulled successfully.")).toBeInTheDocument();
    expect(post).toHaveBeenLastCalledWith(42, { hostId: "box" }, { confirm: undefined });
  });
});
