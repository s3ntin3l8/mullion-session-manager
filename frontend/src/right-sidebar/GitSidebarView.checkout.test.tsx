// @vitest-environment jsdom
// Source Control's checkout picker (#4551).
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { GitSidebarView } from "./GitSidebarView.js";
import { CheckoutChip } from "./CheckoutChip.js";
import { useCheckoutTarget } from "../hooks/useCheckoutTarget.js";
import { useDashboardStore } from "../store/index.js";
import { api } from "../api/index.js";
import type * as ApiModule from "../api/index.js";
import { makeHost, makeProject, makeSession } from "../test/fixtures.js";
import { pickDropdownOption } from "../test/dropdown.js";
import { resetStore } from "../test/resetStore.js";

vi.mock("../api/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof ApiModule>();
  return {
    ...actual,
    api: {
      ...actual.api,
      getProjectGitBranches: vi.fn(),
      getProjectGitStatus: vi.fn(),
      getProjectGitFileDiff: vi.fn(),
      getProjectGitBranch: vi.fn(),
      postProjectGitFetch: vi.fn(),
      postProjectGitPull: vi.fn(),
      listProjectActions: vi.fn(),
      listPreviews: vi.fn(),
    },
  };
});

const m = vi.mocked(api);
const actions = { onOpenFile: vi.fn() } as never;

const status = (branch: string, behind = 0, paths: string[] = []) => ({
  branch,
  hash: "abc1234",
  ahead: 0,
  behind,
  files: paths.map((path) => ({ path, status: "M" as const })),
  isClean: paths.length === 0,
  hasConflicts: false,
});

const branches = (name: string) => ({
  branches: [
    { name, isCurrent: true, lastCommitRelative: "now" },
    { name: `${name}-other`, isCurrent: false, lastCommitRelative: "now" },
  ],
  remoteBranches: [],
  worktrees: [{ path: `/srv/${name}`, branch: name, isMain: true }],
  defaultBranch: "main",
});

const MAC = { hostId: "mac" };
const hostRead = (target: unknown) => (target as { hostId?: string } | undefined)?.hostId === "mac";

function seed(mac: Partial<ReturnType<typeof makeHost>> = {}, hostCwds = { mac: "/srv/app" }) {
  resetStore({
    projects: [
      makeProject({ id: 1, name: "proj", cwd: "/repo", hostId: "local", hostCwds } as never),
    ],
    sessions: [makeSession({ id: 9, projectId: 1, cwd: "/srv/app", resolvedHostId: "mac" })],
    hosts: [
      makeHost({ id: "local", name: "Primary", health: "online" }),
      makeHost({ id: "mac", name: "macbook", health: "online", ...mac }),
    ],
    gitStatuses: { 1: status("main", 0, ["local-only.ts"]) },
    refreshGitRefs: vi.fn().mockResolvedValue(undefined),
  } as never);
}

beforeEach(() => {
  localStorage.clear();
  vi.resetAllMocks();
  m.listPreviews.mockResolvedValue([]);
  m.getProjectGitBranches.mockImplementation(async (_id, _detail, target) =>
    branches(hostRead(target) ? "mac-main" : "main"),
  );
  m.getProjectGitStatus.mockImplementation(async () =>
    status("mac-main", 507, ["a.ts", "b.ts", "c.ts"]),
  );
  seed();
});

function Harness() {
  const { checkoutSessionId, choice } = useCheckoutTarget(1);
  return (
    <>
      <GitSidebarView
        projectId={1}
        checkoutSessionId={checkoutSessionId}
        checkoutChoice={choice}
        actions={actions}
      />
      <CheckoutChip projectId={1} sessionId={checkoutSessionId} choice={choice} />
    </>
  );
}

const picker = () => screen.getByRole("combobox", { name: "Checkout" });
const choose = (value: string) => pickDropdownOption(picker(), value);
const chooseMac = async () => {
  render(<Harness />);
  await screen.findByText("main-other");
  choose("host:mac");
};

describe("Source Control checkout picker", () => {
  it("sends the chosen host with the branches, status, fetch and pull requests", async () => {
    m.postProjectGitFetch.mockResolvedValue({ success: true });
    m.postProjectGitPull.mockResolvedValue({ pulled: true } as never);
    await chooseMac();
    await screen.findByText("mac-main-other");
    expect(m.getProjectGitBranches).toHaveBeenLastCalledWith(1, true, MAC);
    expect(m.getProjectGitStatus).toHaveBeenCalledWith(1, { fresh: true }, MAC);
    await waitFor(() =>
      expect(picker()).toHaveTextContent("macbook · mac-main · 507 behind · 3 changed"),
    );
    const reads = m.getProjectGitStatus.mock.calls.length;
    await userEvent.click(screen.getByRole("button", { name: "Fetch" }));
    await waitFor(() => expect(m.postProjectGitFetch).toHaveBeenCalledWith(1, MAC));
    await waitFor(() => expect(m.getProjectGitStatus.mock.calls.length).toBeGreaterThan(reads));
    await userEvent.click(screen.getByRole("button", { name: /^Pull/ }));
    await waitFor(() => expect(m.postProjectGitPull).toHaveBeenCalledWith(1, MAC));
    // The host's answers never land in the project's own status.
    expect(useDashboardStore.getState().gitStatuses[1]?.branch).toBe("main");
  });

  it("shows the host's changes and diff, with nothing to open in the editor", async () => {
    m.getProjectGitFileDiff.mockRejectedValue(new Error("gone"));
    await chooseMac();
    await userEvent.click(await screen.findByRole("button", { name: "a.ts" }));
    expect(await screen.findByText("Could not load the diff from this host.")).toBeInTheDocument();
    expect(m.getProjectGitFileDiff).toHaveBeenCalledWith(1, "a.ts", MAC);
    expect(screen.queryByRole("button", { name: "Edit a.ts" })).toBeNull();
    expect(screen.queryAllByText("local-only.ts")).toHaveLength(0);
  });

  it("does not show an answer that arrives after switching to another checkout", async () => {
    const late: Array<(value: never) => void> = [];
    m.getProjectGitBranches.mockImplementation((_id, _detail, target) =>
      hostRead(target)
        ? new Promise((resolve) => late.push(resolve))
        : Promise.resolve(branches("main")),
    );
    await chooseMac();
    choose("default");
    await screen.findByText("main-other");
    await act(async () => late.forEach((resolve) => resolve(branches("mac-main") as never)));
    expect(screen.queryByText("mac-main-other")).toBeNull();
    expect(screen.getByText("main-other")).toBeInTheDocument();
  });

  it("shows a failed read as an error, never another checkout's data", async () => {
    m.getProjectGitStatus.mockRejectedValue(new Error("status boom"));
    m.getProjectGitBranches.mockImplementation(async (_id, _detail, target) => {
      if (hostRead(target)) throw new Error("branches boom");
      return branches("main");
    });
    await chooseMac();
    expect(await screen.findByText("status boom")).toBeInTheDocument();
    expect(screen.getByText("Host macbook is unreachable")).toBeInTheDocument();
    expect(screen.queryByText("main-other")).toBeNull();
    expect(screen.queryAllByText("local-only.ts")).toHaveLength(0);
    // An entry whose status cannot be read shows only its name.
    expect(picker().textContent?.trim()).toBe("macbook");
  });

  it.each([
    ["offline", { health: "offline" as const }],
    ["drained", { drained: true }],
  ])("lists a host that is %s with that word and reads nothing from it", async (word, host) => {
    seed(host);
    await chooseMac();
    expect(picker()).toHaveTextContent(`macbook · ${word}`);
    expect(screen.getByText(`Host macbook is ${word}`)).toBeInTheDocument();
    expect(screen.queryByText("main-other")).toBeNull();
    expect(screen.getByRole("button", { name: "Fetch" })).toBeDisabled();
    expect(m.getProjectGitStatus).not.toHaveBeenCalled();
  });

  it("is not shown when there is only one entry", async () => {
    seed({}, {} as never);
    render(<Harness />);
    await screen.findByText("main-other");
    expect(screen.queryByRole("combobox", { name: "Checkout" })).toBeNull();
  });

  it("offers the focused session's checkout and follows it first", async () => {
    useDashboardStore.setState({
      activePanelId: "session-9",
      sessionGitStatuses: { 9: status("feat/x") },
    });
    render(<Harness />);
    await screen.findByRole("combobox", { name: "Checkout" });
    expect(picker()).toHaveTextContent("macbook · feat/x");
    await waitFor(() =>
      expect(m.getProjectGitBranches).toHaveBeenLastCalledWith(1, true, { sessionId: 9 }),
    );
  });

  it("names the known branch while an entry's status is not loaded", async () => {
    useDashboardStore.setState({
      activePanelId: "session-9",
      gitStatuses: {},
      projects: useDashboardStore.getState().projects.map((p) => ({ ...p, currentBranch: "main" })),
      sessions: [
        makeSession({
          id: 9,
          projectId: 1,
          cwd: "/srv/app",
          resolvedHostId: "mac",
          liveBranch: "feat/live",
        }),
      ],
    });
    render(<Harness />);
    await screen.findByRole("combobox", { name: "Checkout" });
    expect(picker()).toHaveTextContent("macbook · feat/live");
    choose("default");
    expect(picker()).toHaveTextContent("Primary · main");
  });

  it("says in the Files chip that a named host is not shown there", async () => {
    await chooseMac();
    expect(screen.getByText(/Files can't show macbook yet/)).toBeInTheDocument();
  });

  it("starts sessions on the chosen host and leaves out what only the project's has", async () => {
    useDashboardStore.setState({
      sessions: [
        makeSession({ id: 3, projectId: 1, name: "here", liveBranch: "mac-main" }),
        makeSession({
          id: 4,
          projectId: 1,
          name: "there",
          liveBranch: "mac-main",
          resolvedHostId: "mac",
        }),
      ],
    });
    const createSession = vi.fn().mockResolvedValue({ id: 50 });
    useDashboardStore.setState({ createSession } as never);
    m.listProjectActions.mockResolvedValue([{ id: "a", command: "agent" }] as never);
    await chooseMac();
    await screen.findByText("mac-main-other");
    expect(screen.queryAllByText("there").length).toBeGreaterThan(0);
    expect(screen.queryByText("here")).toBeNull();
    expect(screen.queryByRole("button", { name: "View in History" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Preview/ })).toBeNull();
    const worktrees = screen.getByText("Worktrees").closest("section") as HTMLElement;
    await userEvent.click(within(worktrees).getByRole("button", { name: "Open session here" }));
    await waitFor(() =>
      expect(createSession).toHaveBeenCalledWith(
        1,
        "agent",
        expect.objectContaining({ cwd: "/srv/mac-main", targetHostId: "mac" }),
      ),
    );
  });

  it("says a branch has no detail on another host", async () => {
    m.getProjectGitBranch.mockResolvedValue(undefined);
    await chooseMac();
    await userEvent.click(await screen.findByText("mac-main-other"));
    expect(
      await screen.findByText("Branch details are only available for projects on this host."),
    ).toBeInTheDocument();
    expect(m.getProjectGitBranch).toHaveBeenCalledWith(1, "mac-main-other", MAC);
    expect(screen.queryByRole("button", { name: /History|Preview/ })).toBeNull();
  });
});
