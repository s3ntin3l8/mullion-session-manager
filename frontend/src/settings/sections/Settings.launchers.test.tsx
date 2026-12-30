// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, within, fireEvent, waitFor } from "@testing-library/react";
import { Settings } from "../../Settings.js";
import { DEFAULT_SETTINGS } from "../../api/index.js";
import type { Agent, Host } from "../../api/index.js";
import { jsonResponse } from "../../test/jsonResponse.js";
import { useDashboardStore } from "../../store/index.js";

function cli(bin: string, over: Partial<Agent> = {}): Agent {
  const kind = over.kind ?? "agent";
  return {
    id: `${kind}:${bin}`,
    title: bin,
    command: bin,
    kind,
    available: true,
    path: `/usr/bin/${bin}`,
    emits: [],
    ...over,
  };
}

const missing = (bin: string) => cli(bin, { available: false, path: null });

function host(id: string, clis: Agent[] | null, over: Partial<Host> = {}): Host {
  return {
    id,
    name: id,
    isLocal: id === "local",
    health: "online",
    clis,
    agentsCheckedAt: clis ? new Date(Date.now() - 120_000).toISOString() : null,
    latestCliVersions: { claude: "2.0.0" },
    ...over,
  } as Host;
}

describe("Settings -> Agents (detected CLIs)", () => {
  let hosts: Host[];
  let refused: Record<string, string>;
  let posts: string[];

  beforeEach(() => {
    useDashboardStore.setState({
      settingsLoaded: true,
      settings: DEFAULT_SETTINGS,
      hosts: [],
      hostsLoaded: false,
    });
    refused = {};
    posts = [];
    hosts = [
      host("local", [
        cli("zsh", { kind: "shell" }),
        cli("claude", { version: "2.0.0" }),
        missing("pi"),
      ]),
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (method === "POST") posts.push(url);
        const refresh = /^\/api\/hosts\/([^/]+)\/agents\/refresh$/.exec(url);
        if (refresh) {
          const why = refused[refresh[1]!];
          return Promise.resolve(why ? jsonResponse(503, { message: why }) : jsonResponse(200, {}));
        }
        if (url === "/api/agents/latest/refresh") return Promise.resolve(jsonResponse(200, {}));
        if (url === "/api/hosts") return Promise.resolve(jsonResponse(200, hosts));
        if (url === "/api/agents/skip-permissions-flags") {
          return Promise.resolve(jsonResponse(200, { claude: "--dangerously-skip-permissions" }));
        }
        return Promise.resolve(jsonResponse(200, {}));
      }),
    );
  });

  afterEach(() => vi.unstubAllGlobals());

  const show = async () => {
    render(<Settings onClose={vi.fn()} initialSection="launchers" />);
    return screen.findByTestId("cli-row-claude");
  };
  const open = (row: HTMLElement) =>
    fireEvent.click(within(row).getByRole("button", { expanded: false }));
  const lineIds = (row: HTMLElement) =>
    within(row)
      .queryAllByTestId(/^cli-host-/)
      .map((line) => line.dataset.testid!.replace(/^cli-host-[a-z]+-/, ""));

  it("works with only the primary: rows closed, shells without toggles", async () => {
    const claude = await show();
    expect(within(claude).getByText("Up to date")).toBeInTheDocument();
    expect(lineIds(claude)).toEqual([]);

    const shell = screen.getByTestId("cli-row-shell:zsh");
    expect(within(shell).getByText("Installed")).toBeInTheDocument();
    expect(within(shell).queryByRole("button", { name: /skip|show/i })).not.toBeInTheDocument();
    expect(within(screen.getByTestId("cli-row-pi")).getByText("Not installed")).toBeInTheDocument();

    open(claude);
    const line = within(claude).getByTestId("cli-host-claude-local");
    expect(line).toHaveTextContent(/This machine.*2\.0\.0.*Up to date.*\/usr\/bin\/claude/);
    expect(line).toHaveTextContent("checked 2m ago");
  });

  it("keeps the toggles working without opening the row", async () => {
    const claude = await show();
    const skip = await within(claude).findByRole("button", {
      name: "Skip permissions for claude",
    });
    fireEvent.click(skip);
    fireEvent.click(within(claude).getByRole("button", { name: "Show claude in launcher" }));

    const { launchers } = useDashboardStore.getState().settings;
    expect(launchers.skipPermissionsAgents).toEqual(["claude"]);
    expect(launchers.hiddenAgents).toEqual(["claude"]);
    expect(lineIds(claude)).toEqual([]);
  });

  it("gives a CLI only a remote host has a row, and orders hosts by problem", async () => {
    hosts = [
      host("local", [cli("claude", { version: "2.0.0" })]),
      host("bare", [missing("claude")]),
      host("old", null),
      host("behind", [cli("claude", { version: "1.0.0" }), cli("grok")]),
      host("win", [
        { ...missing("claude"), blocked: { path: "C:\\claude.cmd", reason: "windows-script" } },
      ]),
    ];
    const claude = await show();
    expect(screen.getByTestId("cli-row-grok")).toBeInTheDocument();
    expect(claude).toHaveTextContent(
      "Can't launch on 1 · update available on 1 · installed on 3 of 4",
    );
    open(claude);
    expect(lineIds(claude)).toEqual(["win", "behind", "local", "old", "bare"]);
    expect(within(claude).getByTestId("cli-host-claude-old")).toHaveTextContent("Not reported");
    expect(within(claude).getByTestId("cli-host-claude-old")).not.toHaveTextContent(
      "Not installed",
    );
  });

  it("folds the 'Not installed' lines past eight hosts", async () => {
    hosts = [...hosts, ...Array.from({ length: 8 }, (_, i) => host(`h${i}`, [missing("claude")]))];
    const claude = await show();
    open(claude);
    expect(lineIds(claude)).toEqual(["local"]);
    fireEvent.click(within(claude).getByRole("button", { name: "Show 8 hosts without it" }));
    expect(lineIds(claude)).toHaveLength(9);
  });

  it("checks every reachable host, and a failing one keeps its result and says why", async () => {
    hosts = [
      ...hosts,
      host("flaky", [cli("claude", { version: "2.0.0" })]),
      host("asleep", [cli("claude", { version: "2.0.0" })], { health: "offline" }),
      host("waiting", null, { approvalPending: true }),
    ];
    refused = { flaky: "host is unreachable" };
    const claude = await show();
    open(claude);
    expect(within(claude).getByTestId("cli-host-claude-asleep")).toHaveTextContent("unreachable");
    const waiting = within(claude).getByTestId("cli-host-claude-waiting");
    expect(within(waiting).getByRole("button", { name: /^Check / })).toBeDisabled();
    expect(waiting).toHaveTextContent("Approve this host");

    fireEvent.click(screen.getByRole("button", { name: "Check all hosts" }));
    const flaky = within(claude).getByTestId("cli-host-claude-flaky");
    await waitFor(() => expect(flaky).toHaveTextContent("Check failed: host is unreachable"));
    expect(flaky).toHaveTextContent("Up to date");
    await screen.findByRole("button", { name: "Check all hosts" });
    expect([...posts].sort()).toEqual([
      "/api/agents/latest/refresh",
      "/api/hosts/flaky/agents/refresh",
      "/api/hosts/local/agents/refresh",
    ]);

    // The line's own Check reaches an unreachable host too.
    posts = [];
    const asleep = within(claude).getByTestId("cli-host-claude-asleep");
    fireEvent.click(within(asleep).getByRole("button", { name: /^Check / }));
    await waitFor(() => expect(posts).toEqual(["/api/hosts/asleep/agents/refresh"]));
  });

  it("asks the primary for its list when it has none yet", async () => {
    hosts = [host("local", null)];
    render(<Settings onClose={vi.fn()} initialSection="launchers" />);
    await waitFor(() => expect(posts).toEqual(["/api/hosts/local/agents/refresh"]));
    expect(screen.getByText("No host has reported its CLIs yet.")).toBeInTheDocument();
  });
});
