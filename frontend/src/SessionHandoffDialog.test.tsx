// @vitest-environment jsdom
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api/index.js";
import type { Host, Project } from "./api/index.js";
import { handoffHostOptions } from "./handoffHosts.js";
import { SessionHandoffDialog } from "./SessionHandoffDialog.js";
import { useDashboardStore } from "./store/index.js";
import { makeHost, makeProject, makeSession } from "./test/fixtures.js";

const local = makeHost({ id: "local", name: "box", health: "online", agents: ["claude"] });
const mini = makeHost({ id: "mini", name: "mac-mini", health: "online", agents: ["codex"] });
const project = makeProject({ id: 1, hostCwds: { mini: "/x/demo" } });
const session = makeSession({ id: 21, projectId: 1, resolvedHostId: "local" });
const handoffSession = vi.fn();
const onClose = vi.fn();

function open(hosts: Host[] = [local, mini]) {
  useDashboardStore.setState({
    hosts,
    projects: [project],
    handoffSession,
    refreshHosts: vi.fn().mockResolvedValue(undefined),
  });
  render(
    <SessionHandoffDialog
      session={session}
      sourceCli="claude"
      mode="continue"
      onClose={onClose}
      onCreated={vi.fn()}
    />,
  );
  return userEvent.setup();
}

async function pick(user: ReturnType<typeof userEvent.setup>, field: string, option: string) {
  await user.click(await screen.findByRole("combobox", { name: field }));
  await user.click(screen.getByRole("option", { name: option }));
}

describe("SessionHandoffDialog host choice", () => {
  beforeEach(() => {
    handoffSession.mockReset();
    onClose.mockClear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        Response.json(
          url === "/api/hosts"
            ? [local, mini]
            : [{ title: "claude", command: "claude", kind: "agent", available: true }],
        ),
      ),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    useDashboardStore.setState(useDashboardStore.getInitialState());
  });

  it("offers no host choice when no other host is configured", async () => {
    open([local]);
    await screen.findByRole("combobox", { name: "Agent CLI" });
    expect(screen.queryByRole("combobox", { name: "Host" })).toBeNull();
  });

  it("defaults to the current host and sends no target for it", async () => {
    handoffSession.mockResolvedValue(session);
    const user = open();
    expect(screen.getByRole("combobox", { name: "Host" })).toHaveTextContent(
      "this server (current host)",
    );
    expect(screen.queryByRole("note")).toBeNull();
    await pick(user, "Agent CLI", "Claude Code");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(handoffSession.mock.calls[0]?.[1].targetHostId).toBeUndefined();
  });

  it("disables a host that cannot take the session, with the reason", async () => {
    const off = makeHost({ id: "off", name: "laptop", health: "offline" });
    const user = open([local, off]);
    await user.click(screen.getByRole("combobox", { name: "Host" }));
    expect(screen.getByRole("option", { name: "laptop (offline)" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("transfers once, shows progress, and shows the server's error", async () => {
    let fail!: (error: Error) => void;
    handoffSession.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const user = open();
    await pick(user, "Agent CLI", "Claude Code");
    await pick(user, "Host", "mac-mini");
    // The CLI list follows the host: the source's choice does not carry over.
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    expect(screen.getByRole("note")).toHaveTextContent(
      "Ignored files (such as .env) do not move, and the original session keeps running.",
    );
    await pick(user, "Agent CLI", "Codex");
    await user.dblClick(screen.getByRole("button", { name: "Continue" }));
    expect(handoffSession).toHaveBeenCalledExactlyOnceWith(21, {
      command: "codex",
      mode: "continue",
      note: undefined,
      targetHostId: "mini",
    });
    expect(screen.getByRole("status")).toHaveTextContent("to mac-mini…");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => fail(new ApiError("Failed to transfer the source worktree", 502)));
    expect(screen.getByRole("alert")).toHaveTextContent("Failed to transfer the source worktree");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("holds the submit when the chosen host drops out", async () => {
    const user = open();
    await pick(user, "Host", "mac-mini");
    await pick(user, "Agent CLI", "Codex");
    act(() => useDashboardStore.setState({ hosts: [local, { ...mini, health: "offline" }] }));
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });

  it.each([
    ["no other host is left", [local]],
    ["another host remains", [local, makeHost({ id: "other", name: "laptop" })]],
  ])("returns to the current host when the chosen one is removed and %s", async (_, hosts) => {
    handoffSession.mockResolvedValue(session);
    const user = open();
    await pick(user, "Host", "mac-mini");
    await pick(user, "Agent CLI", "Codex");
    act(() => useDashboardStore.setState({ hosts }));

    expect(screen.queryByRole("note")).toBeNull();
    expect(screen.getByText(/on the same host/)).toBeInTheDocument();
    if (hosts.length > 1) {
      expect(screen.getByRole("combobox", { name: "Host" })).toHaveTextContent(
        "this server (current host)",
      );
    }
    // The removed host's CLI choice does not carry over to this one.
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
    await pick(user, "Agent CLI", "Claude Code");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(handoffSession.mock.calls[0]?.[1]).toMatchObject({
      command: "claude",
      targetHostId: undefined,
    });
  });

  it("keeps the error of a transfer whose host was removed while it ran", async () => {
    let fail!: (error: Error) => void;
    handoffSession.mockReturnValue(new Promise((_, reject) => (fail = reject)));
    const user = open();
    await pick(user, "Host", "mac-mini");
    await pick(user, "Agent CLI", "Codex");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    act(() => useDashboardStore.setState({ hosts: [local] }));
    expect(screen.getByRole("button", { name: "Transferring…" })).toBeInTheDocument();
    await act(async () => fail(new ApiError("Host not found", 404)));
    expect(screen.getByRole("alert")).toHaveTextContent("Host not found");
    expect(screen.getByText(/on the same host/)).toBeInTheDocument();
  });
});

describe("handoffHostOptions", () => {
  const blocked = (host: Partial<Host>, target: Partial<Project> = {}) =>
    handoffHostOptions(
      [local, { ...mini, ...host }],
      makeProject({ hostCwds: { mini: "/x/demo" }, ...target }),
      "local",
    )[1]?.label;

  it.each([
    ["awaiting approval", { approvalPending: true }, {}],
    ["degraded", { health: "degraded" }, {}],
    ["parked", { drained: true }, {}],
    ["no capacity reported", { capacity: null }, {}],
    ["no checkout of this project", {}, { hostCwds: {} }],
    [
      "project does not allow this host",
      {},
      {
        placementConstraints: {
          platform: [],
          allowBurst: false,
          capabilities: [],
          hosts: ["local"],
        },
      },
    ],
    [
      "platform not reported",
      { platform: null },
      {
        placementConstraints: {
          platform: ["darwin"],
          allowBurst: false,
          capabilities: [],
          hosts: [],
        },
      },
    ],
    [
      "host lacks capability: xcode",
      { capabilities: [] },
      {
        placementConstraints: {
          platform: [],
          allowBurst: false,
          capabilities: ["xcode"],
          hosts: [],
        },
      },
    ],
    [
      "needs a Mullion update",
      {
        protocol: {
          protocolVersion: 1,
          incompatible: false,
          missingOperations: ["git-worktrees"],
          missingLaunchOptions: [],
          legacy: false,
        },
      },
      {},
    ],
    ["agent CLIs not reported", { agents: null }, {}],
    ["no agent CLIs", { agents: [] }, {}],
  ] as [string, Partial<Host>, Partial<Project>][])("blocks: %s", (reason, host, target) => {
    expect(blocked(host, target)).toBe(`mac-mini (${reason})`);
  });

  it("offers the project's own host to a session running elsewhere", () => {
    expect(handoffHostOptions([local, mini], project, "mini")[1]).toEqual({
      value: "local",
      label: "this server",
      disabled: false,
    });
  });
});
