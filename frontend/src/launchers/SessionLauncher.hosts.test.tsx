// @vitest-environment jsdom
// Issue #4885 — the launcher knows which hosts have the chosen CLI.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SessionLauncherHost } from "./SessionLauncher.js";
import { DEFAULT_SETTINGS } from "../api/index.js";
import type { Host, Launcher } from "../api/index.js";
import type { DetectedAgent } from "../../../src/shared/types.js";
import { __resetRateLimitBreakerForTests } from "../api/client.js";
import { jsonResponse } from "../test/jsonResponse.js";
import { mockFetch } from "../test/mockFetch.js";
import { makeHost, makeProject } from "../test/fixtures.js";
import { resetStore } from "../test/resetStore.js";
import { openDropdown } from "../test/dropdown.js";
import { useDashboardStore } from "../store/index.js";

const detectedClis = (bins: string[]): DetectedAgent[] =>
  bins.map((bin) => ({ ...agent(bin), kind: "agent", available: true, path: bin, emits: [] }));
const agent = (bin: string): Launcher => ({
  id: `agent:${bin}`,
  kind: "agent",
  title: bin,
  command: bin,
});
const host = (id: string, name: string, agents: string[] | null, over: Partial<Host> = {}): Host =>
  makeHost({
    id,
    name,
    health: "online",
    capacity: {} as Host["capacity"],
    agents,
    clis: agents && detectedClis(agents),
    agentsCheckedAt: agents && new Date(Date.now() - 4 * 60_000).toISOString(),
    ...over,
  });
const LOCAL = host("local", "local", ["claude"], { isLocal: true });
const MAC = host("mac", "mac-mini", ["claude", "mcode"]);
const PI_BOX = host("box", "old-box", null);
const PROJECT = makeProject({ id: 5, name: "mullion", hostCwds: { mac: "/m", box: "/b" } });

let unexpectedCalls: string[] = [];
let posted: Record<string, unknown>[] = [];
let jobs: Record<string, unknown>;
let refreshed: () => Response;
let createSession: () => Response | null;
let actions: Launcher[];

function setup(hosts: Host[] = [LOCAL, MAC, PI_BOX], project = PROJECT, stored = hosts) {
  useDashboardStore.setState({ projects: [project], hosts: stored });
  const empty = () => jsonResponse(200, []);
  const result = mockFetch({
    "GET /api/projects/:id/actions": () => jsonResponse(200, actions),
    "GET /api/projects/:id/git-branches": () => new Response(null, { status: 204 }),
    "GET /api/projects/discover": empty,
    "GET /api/models/mcode": empty,
    "GET /api/sessions": empty,
    "GET /api/groups": empty,
    "GET /api/hosts": () => jsonResponse(200, hosts),
    "POST /api/hosts/:id/agents/refresh": () => refreshed(),
    "GET /api/hosts/:id/agents/jobs": () => jsonResponse(200, jobs),
    "POST /api/hosts/:id/agents/:cli/:action": () => {
      jobs = { mcode: { job: { action: "install", state: "done" }, blocked: null } };
      return jsonResponse(202, {});
    },
    "POST /api/sessions": ({ init }) => {
      posted.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return createSession() ?? jsonResponse(201, { id: 42, projectId: 5, command: "mcode" });
    },
  });
  unexpectedCalls = result.unexpectedCalls;
  vi.stubGlobal("fetch", result.fetchMock);
  render(
    <SessionLauncherHost panels={[]} phone={false} onLaunched={vi.fn()} onOpenSession={vi.fn()} />,
  );
  act(() => useDashboardStore.getState().openLauncher());
  return userEvent.setup();
}

const found = (bins: string[]) => () => jsonResponse(200, { clis: detectedClis(bins) });

beforeEach(() => {
  localStorage.clear();
  __resetRateLimitBreakerForTests();
  posted = [];
  createSession = () => null;
  actions = [agent("claude")];
  refreshed = found(["claude"]);
  jobs = {};
  resetStore({ sessions: [], settings: DEFAULT_SETTINGS, viewMode: "list", activePanelId: null });
});

afterEach(() => {
  vi.unstubAllGlobals();
  expect(unexpectedCalls).toEqual([]);
  unexpectedCalls = [];
});

describe("SessionLauncher — which hosts have the CLI (#4885)", () => {
  it("offers another host's CLI, marks hosts known to lack it, and waits for one that has it", async () => {
    const user = setup();
    await user.click(await screen.findByRole("radio", { name: /mcode\s*on mac-mini/ }));

    expect(screen.getByRole("alert")).toHaveTextContent(
      "This server has no mcode CLI, last checked 4m ago. " +
        "Choose a host that has it: mac-mini.",
    );
    expect(screen.getByRole("button", { name: "Launch mcode" })).toBeDisabled();

    const list = openDropdown(screen.getByRole("combobox", { name: "Host" }));
    expect(within(list).getByRole("option", { name: "this server (no mcode)" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    // Unknown is not "not installed".
    expect(within(list).getByRole("option", { name: "old-box" })).not.toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await user.click(within(list).getByRole("option", { name: "mac-mini" }));
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Launch mcode" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ command: "mcode", targetHostId: "mac" });
  });

  it("reads the hosts again on open, so a CLI installed since the last load is offered", async () => {
    setup([LOCAL, MAC], PROJECT, [LOCAL, host("mac", "mac-mini", ["claude"])]);
    expect(await screen.findByRole("radio", { name: /mcode\s*on mac-mini/ })).toBeInTheDocument();
  });

  it("does not ask the host's PATH for a launcher that names its program by path", async () => {
    actions = [{ ...agent("mcode"), id: "custom:mcode", command: "/opt/x/mcode" }];
    const user = setup();
    await user.click(await screen.findByRole("radio", { name: /mcode/ }));
    await user.click(screen.getByRole("button", { name: "Launch mcode" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ command: "/opt/x/mcode" });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("Check again launches once when the CLI is there now", async () => {
    refreshed = found(["claude", "mcode"]);
    const user = setup();
    await user.click(await screen.findByRole("radio", { name: /mcode/ }));
    await user.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ command: "mcode" });
  });

  it("Install runs the host's install, then looks again and launches", async () => {
    refreshed = found(["claude", "mcode"]);
    const user = setup();
    await user.click(await screen.findByRole("radio", { name: /mcode/ }));
    await user.click(screen.getByRole("button", { name: "Install" }));
    await waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toMatchObject({ command: "mcode" });
  });

  it("Check again says so when the CLI is still missing, or the check fails", async () => {
    const user = setup();
    await user.click(await screen.findByRole("radio", { name: /mcode/ }));
    await user.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText(/this server still has no mcode CLI/)).toBeInTheDocument();

    refreshed = () => jsonResponse(503, { message: "the host is unreachable" });
    await user.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText("Could not check: the host is unreachable")).toBeVisible();
    expect(posted).toHaveLength(0);
  });

  it("says a CLI that can't be launched is installed, not missing (#4886)", async () => {
    const clis: DetectedAgent[] = [
      {
        ...detectedClis(["mcode"])[0],
        available: false,
        path: null,
        blocked: { path: "C:\\x\\mcode.cmd", reason: "windows-script" },
      },
    ];
    refreshed = () => jsonResponse(200, { clis });
    const user = setup([host("local", "local", [], { isLocal: true, clis }), MAC, PI_BOX]);
    await user.click(await screen.findByRole("radio", { name: /mcode/ }));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This server has the mcode CLI installed but can't launch it, last checked 4m ago.",
    );
    await user.click(screen.getByRole("button", { name: "Check again" }));
    expect(await screen.findByText(/this server still can't launch mcode/)).toBeInTheDocument();
    expect(posted).toHaveLength(0);
  });

  it("repeats a launch the server refused, with the same options, once", async () => {
    createSession = () =>
      posted.length === 1
        ? jsonResponse(409, {
            code: "agent_cli_missing",
            hostId: "box",
            cli: "claude",
            message: "no eligible host matches host old-box",
          })
        : null;
    refreshed = found(["claude"]);
    const user = setup();
    await screen.findByRole("radio", { name: /claude/ });
    await user.click(
      within(openDropdown(screen.getByRole("combobox", { name: "Host" }))).getByRole("option", {
        name: "old-box",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Launch claude" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "old-box has no claude CLI. Choose a host that has it: this server, mac-mini.",
    );
    await user.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(posted).toHaveLength(2));
    expect(posted[1]).toEqual(posted[0]);
  });

  it("an auto project offers a CLI on a host it has no path on, only when Auto may use it", async () => {
    useDashboardStore.setState({ gitStatuses: { 5: {} as never } });
    setup(
      [LOCAL, MAC, host("lap", "laptop", ["claude", "codex"], { role: "burst" })],
      makeProject({ id: 5, placement: "auto" }),
    );
    expect(await screen.findByRole("radio", { name: /mcode/ })).toBeInTheDocument();
    expect(screen.queryByRole("radio", { name: /codex/ })).toBeNull();
  });
});
