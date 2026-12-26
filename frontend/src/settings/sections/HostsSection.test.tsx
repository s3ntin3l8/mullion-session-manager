// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HostsSection } from "./HostsSection.js";
import { HostStatusLabel } from "../../HostStatusLabel.js";
import { useDashboardStore } from "../../store/index.js";
import { api, ApiError } from "../../api/index.js";
import type { HostUpdateStatus } from "../../api/index.js";
import { jsonResponse } from "../../test/jsonResponse.js";
import { makeHost, makeServerInfo } from "../../test/fixtures.js";
import { HOST_UPDATE_POLL_MAX_MS, HOST_UPDATE_POLL_MS } from "../useHostUpdateStatusPoll.js";
import type { PlacementCapability } from "../../../../src/shared/constants.js";

// Token rotation and the "waiting for the agent" row state. The rest of the
// section is exercised through its own components' tests.

function stubFetch(opts: {
  acknowledge?: () => Response;
  approve?: () => Response;
  deleteHost?: () => Response;
  createPairing?: (body: unknown) => Response | Promise<Response>;
  revoke?: () => Response;
  serverInfo?: Record<string, unknown>;
}) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      calls.push(`${method} ${url}`);
      if (url === "/api/server-info" && method === "GET") {
        return Promise.resolve(jsonResponse(200, makeServerInfo(opts.serverInfo)));
      }
      if (url === "/api/hosts" && method === "GET") {
        return Promise.resolve(jsonResponse(200, useDashboardStore.getState().hosts));
      }
      if (url.endsWith("/revoke") && method === "POST" && opts.revoke) {
        return Promise.resolve(opts.revoke());
      }
      if (url === "/api/host-pairings" && method === "GET") {
        return Promise.resolve(jsonResponse(200, []));
      }
      if (url === "/api/settings/addresses" && method === "GET") {
        return Promise.resolve(
          jsonResponse(200, {
            publicUrl: { value: null, source: null },
            agentUrl: { value: "http://primary.test:4000", source: "request" },
          }),
        );
      }
      if (url === "/api/automation-tokens" && method === "GET") {
        return Promise.resolve(jsonResponse(200, []));
      }
      if (url === "/api/host-pairings" && method === "POST" && opts.createPairing) {
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        return Promise.resolve(opts.createPairing(body));
      }
      if (url.endsWith("/identity-events/acknowledge") && method === "POST" && opts.acknowledge) {
        return Promise.resolve(opts.acknowledge());
      }
      if (url.endsWith("/approve") && method === "POST" && opts.approve) {
        return Promise.resolve(opts.approve());
      }
      if (url.startsWith("/api/hosts/") && method === "DELETE" && opts.deleteHost) {
        return Promise.resolve(opts.deleteHost());
      }
      // Per-host update status etc.: unavailable here, which the section swallows.
      return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
    }),
  );
  return calls;
}

describe("HostsSection", () => {
  beforeEach(() => {
    useDashboardStore.setState({
      hosts: [makeHost({ id: "h1", name: "win-pc", hasMachineIdentity: true })],
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("shows a host whose agent has not connected yet as waiting, with no address line", () => {
    stubFetch({});
    render(<HostsSection />);
    expect(screen.getByText(/waiting for the agent to connect/)).toBeInTheDocument();
    expect(screen.queryByText(/http:\/\//)).toBeNull();
  });

  it("shows an online host as connected over the outbound channel (issue #2572)", () => {
    stubFetch({});
    useDashboardStore.setState({
      hosts: [
        makeHost({
          id: "h1",
          name: "laptop",
          health: "online",
          hasMachineIdentity: true,
        }),
      ],
    });
    render(<HostsSection />);
    expect(screen.getByText(/connected over the outbound channel/)).toBeInTheDocument();
    expect(screen.queryByText(/waiting for the agent/)).not.toBeInTheDocument();
  });

  it("shows a saturated channel's reason on the row, with an explanation on hover (issue #2702)", () => {
    stubFetch({});
    useDashboardStore.setState({
      hosts: [
        makeHost({
          id: "h",
          name: "busy-box",
          health: "degraded",
          healthReason: "channel saturated",
          lastCheckedAt: "2026-01-01T00:00:10.000Z",
        }),
      ],
    });
    render(<HostsSection />);
    expect(screen.getByText("channel saturated")).toHaveAttribute(
      "title",
      expect.stringMatching(/every request slot has been busy/),
    );
  });

  it("flags a host with leaked browsers (issue #2641)", () => {
    stubFetch({});
    useDashboardStore.setState({ hosts: [makeHost({ id: "h", name: "ctr", leakedBrowsers: 2 })] });
    render(<HostsSection />);
    expect(screen.getByText("2 leaked browsers")).toBeInTheDocument();
  });

  it("says how many stopped sessions are still running on a host (issue #4487)", () => {
    stubFetch({});
    useDashboardStore.setState({
      hosts: [makeHost({ id: "h", name: "ctr", stillRunningSessions: 3 })],
    });
    render(<HostsSection />);
    expect(screen.getByText("3 stopped sessions still running")).toBeInTheDocument();
  });

  it("shows each host's Mullion and agent CLI versions, and flags one older than the primary's (issue #3812)", () => {
    stubFetch({});
    useDashboardStore.setState({
      hosts: [
        makeHost({
          id: "h",
          name: "mac",
          health: "online",
          agents: ["claude", "codex"],
          agentVersions: { claude: "2.1.331", codex: "0.170.0" },
          agentVersionWarnings: [
            {
              agent: "codex",
              version: "0.170.0",
              primaryVersion: "0.174.0",
              message: "codex 0.170.0 on this host is older than the primary's 0.174.0",
            },
          ],
          mullionVersion: "0.3.75",
        }),
      ],
    });
    render(<HostsSection />);
    const line = screen.getByTestId("host-agent-versions-h");
    expect(line).toHaveTextContent("Mullion 0.3.75");
    expect(line).toHaveTextContent("claude 2.1.331");
    const stale = screen.getByText(/codex 0\.170\.0 \(older than this machine's 0\.174\.0\)/);
    expect(stale).toHaveAttribute("title", expect.stringMatching(/older than the primary's/));
  });

  it("reads a missing or unparseable agent version as unknown, never older (issue #3812)", () => {
    stubFetch({});
    useDashboardStore.setState({
      hosts: [
        makeHost({
          id: "h",
          name: "mac",
          health: "online",
          agents: ["claude", "codex"],
          agentVersions: { claude: "2.1.331" },
          agentVersionWarnings: [],
          mullionVersion: "0.3.75",
        }),
      ],
    });
    render(<HostsSection />);
    expect(screen.getByText("codex version unknown")).toBeInTheDocument();
    expect(screen.queryByText(/older than this machine/)).toBeNull();
  });

  it("still renders a host that predates the agent-version field (issue #3812)", () => {
    stubFetch({});
    useDashboardStore.setState({
      hosts: [
        makeHost({
          id: "h",
          name: "old",
          health: "online",
          agents: ["claude"],
          // No agentVersions/agentVersionWarnings/mullionVersion at all.
        }),
      ],
    });
    render(<HostsSection />);
    expect(screen.getByText("old")).toBeInTheDocument();
    expect(screen.queryByTestId("host-agent-versions-h")).toBeNull();
  });

  // Issue #3573 / #3578 / #3619 — the row shows the same chip as the places
  // that name a host, so a host with no machine identity says "needs re-pair"
  // where the operator looks.
  it("shows needs re-pair for a host with no machine identity (issue #3619)", () => {
    stubFetch({});
    useDashboardStore.setState({
      hosts: [
        makeHost({ id: "local", name: "This machine", isLocal: true }),
        makeHost({ id: "old", name: "macbook", needsRepair: true }),
        makeHost({ id: "new", name: "current", needsRepair: false, hasMachineIdentity: true }),
      ],
    });
    render(<HostsSection />);
    const chip = screen.getByText("needs re-pair");
    expect(chip).toHaveAttribute("title", expect.stringMatching(/no machine identity/));
    expect(chip).toHaveAttribute("title", expect.stringMatching(/Re-pair in the host row menu/));
    expect(screen.getAllByText("needs re-pair")).toHaveLength(1);
    expect(screen.getByText(/no machine identity ·/)).toBeInTheDocument();
  });

  it("shows no chip for a paired host or a revoked one (issue #3619)", () => {
    stubFetch({});
    useDashboardStore.setState({
      hosts: [
        makeHost({
          id: "h",
          name: "macbook",
          hasMachineIdentity: true,
          hasLiveMachineIdentity: true,
          needsRepair: false,
        }),
        makeHost({
          id: "r",
          name: "revoked-box",
          machineIdentityRevoked: true,
          needsRepair: false,
        }),
      ],
    });
    render(<HostsSection />);
    expect(screen.queryByText(/needs re-pair/)).toBeNull();
    expect(screen.getByText(/Re-pair to reconnect the agent/)).toBeInTheDocument();
  });

  it("shows the same chip and hover as the places that name a host (issue #3573, #3619)", () => {
    // The row and the sidebar read the same chip from one shared function,
    // so they cannot drift apart again.
    stubFetch({});
    const host = makeHost({ id: "h", name: "macbook", needsRepair: true });
    useDashboardStore.setState({ hosts: [host] });
    render(<HostsSection />);
    const rowChip = screen.getByText("needs re-pair");

    const label = render(<HostStatusLabel host={host} />);
    const labelChip = within(label.container).getByText("needs re-pair");

    expect(labelChip.textContent).toBe(rowChip.textContent);
    expect(labelChip.getAttribute("title")).toBe(rowChip.getAttribute("title"));
  });

  it("edits the name only: the dialog has no address field (issue #3619)", async () => {
    const patches: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === "PATCH") {
          patches.push(JSON.parse(String(init.body)));
          return Promise.resolve(jsonResponse(200, useDashboardStore.getState().hosts[0]));
        }
        if (url === "/api/hosts") {
          return Promise.resolve(jsonResponse(200, useDashboardStore.getState().hosts));
        }
        return Promise.reject(new Error(`unhandled fetch in test: ${url}`));
      }),
    );
    useDashboardStore.setState({
      hosts: [
        makeHost({
          id: "mac",
          name: "macbook",
          hasMachineIdentity: true,
          hasLiveMachineIdentity: true,
        }),
      ],
    });
    const user = userEvent.setup();
    render(<HostsSection />);
    await user.click(screen.getByRole("button", { name: "More…" }));
    await user.click(screen.getByText("Edit"));
    expect(screen.queryByLabelText(/Base URL|Address/)).toBeNull();
    await user.clear(screen.getByLabelText("Name"));
    await user.type(screen.getByLabelText("Name"), "mac-studio");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await vi.waitFor(() => expect(patches).toEqual([{ name: "mac-studio" }]));
  });

  it("flags a possible duplicate and offers Remove stale host on the older row only (issue #2582)", async () => {
    stubFetch({});
    useDashboardStore.setState({
      hosts: [
        makeHost({ id: "old", name: "ctr-old", health: "offline" }),
        makeHost({ id: "new", name: "ctr-new", possibleDuplicateOf: ["old"] }),
      ],
    });
    const user = userEvent.setup();
    render(<HostsSection />);
    expect(screen.getByText(/Possible duplicate of ctr-old/)).toBeInTheDocument();
    const [oldMenu, newMenu] = screen.getAllByRole("button", { name: "More…" });
    await user.click(oldMenu);
    expect(screen.getByText("Remove stale host")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.click(newMenu);
    expect(screen.queryByText("Remove stale host")).not.toBeInTheDocument();
    expect(screen.getByText("Delete host")).toBeInTheDocument();
  });

  it("names the match reason and adopts the old host on confirmation (issue #3181)", async () => {
    stubFetch({});
    const adopt = vi.spyOn(api, "adoptHost").mockResolvedValue({ projectsMoved: 1 });
    useDashboardStore.setState({
      hosts: [
        makeHost({ id: "old", name: "desk-old", health: "offline" }),
        makeHost({
          id: "new",
          name: "desk-new",
          possibleDuplicateOf: ["old"],
          duplicateReason: "machine",
        }),
      ],
    });
    const user = userEvent.setup();
    render(<HostsSection />);
    expect(screen.getByText(/Possible duplicate of desk-old \(same machine\)/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Replace old host/ }));
    expect(adopt).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Confirm replace/ }));
    await vi.waitFor(() => expect(adopt).toHaveBeenCalledWith("new", "old"));
  });

  it("labels each old host with its own rule and does not adopt on the first click (issue #3181)", async () => {
    stubFetch({});
    const adopt = vi.spyOn(api, "adoptHost").mockResolvedValue({ projectsMoved: 0 });
    useDashboardStore.setState({
      hosts: [
        makeHost({ id: "o1", name: "a", health: "offline" }),
        makeHost({ id: "o2", name: "c", health: "offline" }),
        makeHost({
          id: "new",
          name: "b",
          possibleDuplicateOf: ["o1", "o2"],
          duplicateReason: "machine",
          duplicateReasons: ["hostname", "machine"],
        }),
      ],
    });
    const user = userEvent.setup();
    render(<HostsSection />);
    expect(screen.getByText(/a \(same hostname\), c \(same machine\)/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Replace old host a/ }));
    expect(adopt).not.toHaveBeenCalled();
  });

  it("shows capability chips, or says capabilities are unknown", () => {
    stubFetch({});
    useDashboardStore.setState({
      hosts: [
        makeHost({ id: "h1", name: "mac", capabilities: ["xcode", "android-emulator"] }),
        makeHost({ id: "h2", name: "old", capabilities: null }),
        makeHost({ id: "h3", name: "bare", capabilities: [] }),
        // A newer agent may report an id this build has no label for.
        makeHost({
          id: "h4",
          name: "newer",
          capabilities: ["xcode", "future-cap"] as unknown as PlacementCapability[],
        }),
      ],
    });
    render(<HostsSection />);
    expect(screen.getByText("Xcode · future-cap")).toBeInTheDocument();
    expect(screen.getByText("Xcode · Android emulator")).toBeInTheDocument();
    expect(screen.getByText("capabilities unknown")).toBeInTheDocument();
    expect(screen.getByText("no extra capabilities")).toBeInTheDocument();
  });

  it("shows the session environment, a fallback warning, and 'not reported' (#3156)", () => {
    stubFetch({});
    useDashboardStore.setState({
      hosts: [
        makeHost({
          id: "h1",
          name: "mac",
          sessionEnv: {
            shell: "/bin/zsh",
            interactiveResolve: "fallback",
            reason: "timeout",
            retryAt: Date.now() + 4 * 60_000,
            path: ["/usr/bin", "/bin"],
            recoveredKeys: [],
          },
        }),
        makeHost({ id: "h2", name: "old", sessionEnv: null }),
        makeHost({
          id: "h3",
          name: "fine",
          sessionEnv: {
            shell: "/bin/bash",
            interactiveResolve: "ok",
            reason: null,
            path: ["/opt/bin"],
            recoveredKeys: ["ANDROID_HOME"],
          },
        }),
        makeHost({
          id: "h4",
          name: "desktop",
          sessionEnv: {
            shell: null,
            interactiveResolve: "not-applicable",
            reason: null,
            path: ["C:\\Windows\\system32"],
            recoveredKeys: [],
          },
        }),
      ],
    });
    render(<HostsSection />);
    const warning = screen.getByTestId("host-session-env-warning-h1");
    expect(warning).toHaveTextContent("PATH recovery fell back: timeout — will retry in 4m");
    expect(screen.getByTestId("host-session-env-h1")).not.toHaveAttribute("open");
    expect(screen.getByText("/usr/bin")).toBeInTheDocument();
    expect(screen.getByTestId("host-session-env-h2")).toHaveTextContent("not reported");
    expect(screen.queryByTestId("host-session-env-warning-h3")).not.toBeInTheDocument();
    // Windows never resolves, by design: no warning, and it says so.
    expect(screen.queryByTestId("host-session-env-warning-h4")).not.toBeInTheDocument();
    expect(screen.getByTestId("host-session-env-h4")).toHaveTextContent(
      "Interactive resolve: not applicable (Windows)",
    );
    expect(screen.getByText("Recovered: ANDROID_HOME")).toBeInTheDocument();
  });

  it("shows the protocol version, legacy hosts, incompatibility and missing operations", () => {
    stubFetch({});
    useDashboardStore.setState({
      hosts: [
        makeHost({
          id: "ok",
          name: "ok",
          protocol: {
            protocolVersion: 1,
            incompatible: false,
            missingOperations: [],
            missingLaunchOptions: [],
            legacy: false,
          },
        }),
        makeHost({
          id: "old",
          name: "old",
          protocol: {
            protocolVersion: null,
            incompatible: false,
            missingOperations: ["updates"],
            missingLaunchOptions: ["model"],
            legacy: true,
          },
        }),
        makeHost({
          id: "bad",
          name: "bad",
          protocol: {
            protocolVersion: 9,
            incompatible: true,
            missingOperations: [],
            missingLaunchOptions: [],
            legacy: false,
          },
        }),
        makeHost({ id: "unk", name: "unk", protocol: null }),
      ],
    });
    render(<HostsSection />);
    expect(screen.getByTestId("host-protocol-ok")).toHaveTextContent("protocol v1");
    expect(screen.getByTestId("host-protocol-old")).toHaveTextContent(
      "protocol: legacy · missing: updates — update this host · launch options: model unavailable",
    );
    expect(screen.getByTestId("host-protocol-bad")).toHaveTextContent(
      "protocol v9 · incompatible — update this host",
    );
    expect(screen.queryByTestId("host-protocol-unk")).not.toBeInTheDocument();
  });

  it.each([
    { kind: "live identity", host: { hasLiveMachineIdentity: true } },
    // Issue #3617 / #3619 — a host that needs re-pair (an old manual-token or
    // legacy-agent row) keeps Re-pair and offers no Rotate token.
    { kind: "needs re-pair", host: { origin: "manual", needsRepair: true } },
    { kind: "manual paired", host: { origin: "manual", needsRepair: false } },
    { kind: "enrolled", host: { origin: "enrolled" } },
  ] as const)("shows the allowed actions for a $kind host", async ({ host }) => {
    const user = userEvent.setup();
    useDashboardStore.setState({ hosts: [makeHost(host)] });
    stubFetch({});
    render(<HostsSection />);

    await user.click(screen.getByRole("button", { name: "More…" }));
    const menu = within(screen.getByRole("menu"));
    for (const action of [
      "View config",
      "Edit",
      "Park host",
      "Re-pair",
      "Revoke identity",
      "Delete host",
    ]) {
      expect(menu.getByText(action, { exact: action !== "Park host" })).toBeInTheDocument();
    }
    expect(screen.queryByText("Identity revoked")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Test" })).toBeEnabled();
    expect(menu.queryByText(/rotate token and discard/i)).not.toBeInTheDocument();
    expect(menu.queryByText(/rotate token/i)).not.toBeInTheDocument();
  });

  it.each([false, true])(
    "shows a revoked identity and recovery actions (paired: %s)",
    async (paired) => {
      const user = userEvent.setup();
      useDashboardStore.setState({
        hosts: [
          makeHost({
            id: "h1",
            health: "pending",
            paired,
            machineIdentityRevoked: true,
            hasMachineIdentity: false,
            hasLiveMachineIdentity: false,
          }),
        ],
      });
      stubFetch({});
      render(<HostsSection />);

      const row = within(screen.getByTestId("host-row-h1"));
      expect(row.getByText("Identity revoked")).toHaveAttribute(
        "title",
        expect.stringMatching(/agent can no longer connect.*Re-pair/),
      );
      expect(row.queryByText(/paired — waiting for the agent to connect/)).not.toBeInTheDocument();
      expect(row.getByRole("button", { name: "Test" })).toBeDisabled();
      await user.click(row.getByRole("button", { name: "More…" }));
      const menu = within(screen.getByRole("menu"));
      for (const action of ["View config", "Edit", "Park host", "Re-pair", "Delete host"]) {
        expect(menu.getByText(action, { exact: action !== "Park host" })).toBeInTheDocument();
      }
      expect(menu.queryByText("Revoke identity")).not.toBeInTheDocument();
      expect(menu.queryByText(/rotate token/i)).not.toBeInTheDocument();
    },
  );

  it("can revoke a manual host that has no machine identity", async () => {
    const user = userEvent.setup();
    const calls = stubFetch({ revoke: () => new Response(null, { status: 204 }) });
    render(<HostsSection />);

    await user.click(screen.getByRole("button", { name: "More…" }));
    await user.click(screen.getByText("Revoke identity"));
    await user.click(screen.getByText("Click again to revoke"));
    expect(calls).toContain("POST /api/hosts/h1/revoke");
  });

  it("renders identity replacement badge and detail when recentIdentityReplacement is set, and Acknowledge clears it", async () => {
    const user = userEvent.setup();
    const recentAt = new Date(Date.now() - 5 * 60_000).toISOString();
    useDashboardStore.setState({
      hosts: [
        makeHost({
          id: "h1",
          name: "worker-1",
          recentIdentityReplacement: { id: 10, at: recentAt, peer: "10.0.0.42" },
        }),
        makeHost({
          id: "h2",
          name: "worker-2",
          recentIdentityReplacement: null,
        }),
      ],
    });
    const calls = stubFetch({
      acknowledge: () => {
        useDashboardStore.setState((state) => ({
          hosts: state.hosts.map((h) =>
            h.id === "h1" ? { ...h, recentIdentityReplacement: null } : h,
          ),
        }));
        return jsonResponse(200, { ok: true });
      },
    });

    render(<HostsSection />);

    expect(screen.getByTestId("host-row-h1")).toHaveClass("stacked");
    expect(screen.getByTestId("host-row-h2")).not.toHaveClass("stacked");
    expect(screen.getByTestId("host-identity-replaced-h1")).toHaveTextContent(
      /Identity replaced 5 min ago/,
    );
    expect(screen.getByTestId("host-identity-replaced-h1")).toHaveAttribute(
      "title",
      expect.stringContaining("Re-pairing is the operator's way to replace an agent"),
    );
    expect(screen.getByTestId("host-identity-replaced-h1").getAttribute("title")).not.toContain(
      "rotate the per-host token",
    );
    expect(screen.getByTestId("host-identity-replaced-detail-h1")).toHaveTextContent("10.0.0.42");
    expect(screen.queryByTestId("host-identity-replaced-h2")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Acknowledge" }));

    await vi.waitFor(() =>
      expect(calls).toContain("POST /api/hosts/h1/identity-events/acknowledge"),
    );
    await vi.waitFor(() =>
      expect(screen.queryByTestId("host-identity-replaced-h1")).not.toBeInTheDocument(),
    );
    expect(screen.getByTestId("host-row-h1")).not.toHaveClass("stacked");
  });

  it("shows Awaiting approval with peer address, Approve, and Reject on pending hosts (issue #3441)", async () => {
    const user = userEvent.setup();
    useDashboardStore.setState({
      hosts: [
        makeHost({
          id: "h-pending",
          name: "new-worker",
          health: "online",
          approvalPending: true,
          enrollmentPeer: "10.0.0.55",
        }),
        makeHost({
          id: "h-reject",
          name: "bad-worker",
          approvalPending: true,
          enrollmentPeer: "10.0.0.99",
        }),
      ],
    });
    const calls = stubFetch({
      approve: () => {
        useDashboardStore.setState((state) => ({
          hosts: state.hosts.map((h) =>
            h.id === "h-pending" ? { ...h, approvalPending: false, enrollmentPeer: null } : h,
          ),
        }));
        return jsonResponse(200, { ok: true });
      },
      deleteHost: () => jsonResponse(204, null),
    });

    render(<HostsSection />);

    expect(screen.getByTestId("host-approval-pending-h-pending")).toHaveTextContent(
      "Awaiting approval",
    );
    expect(screen.getByTestId("host-approval-detail-h-pending")).toHaveTextContent("10.0.0.55");

    const pendingDetail = screen.getByTestId("host-approval-detail-h-pending");
    await user.click(within(pendingDetail).getByRole("button", { name: "Approve" }));
    await vi.waitFor(() => expect(calls).toContain("POST /api/hosts/h-pending/approve"));
    await vi.waitFor(() =>
      expect(screen.queryByTestId("host-approval-pending-h-pending")).not.toBeInTheDocument(),
    );

    const rejectDetail = screen.getByTestId("host-approval-detail-h-reject");
    await user.click(within(rejectDetail).getByRole("button", { name: "Reject" }));
    expect(calls).not.toContain("DELETE /api/hosts/h-reject");
    await user.click(within(rejectDetail).getByRole("button", { name: "Click again to reject" }));
    await vi.waitFor(() => expect(calls).toContain("DELETE /api/hosts/h-reject"));
  });

  it("arms Reject for 3s, disarms on timeout or blur, uses touch wording, and keeps Approve single-click", async () => {
    vi.useFakeTimers();
    try {
      useDashboardStore.setState({
        hosts: [
          makeHost({
            id: "h-pending",
            name: "new-worker",
            health: "online",
            approvalPending: true,
            enrollmentPeer: "10.0.0.55",
          }),
          makeHost({
            id: "h-reject",
            name: "bad-worker",
            health: "online",
            approvalPending: true,
            enrollmentPeer: "10.0.0.99",
          }),
        ],
      });
      const calls = stubFetch({
        approve: () => {
          useDashboardStore.setState((state) => ({
            hosts: state.hosts.map((h) =>
              h.id === "h-pending" ? { ...h, approvalPending: false, enrollmentPeer: null } : h,
            ),
          }));
          return jsonResponse(200, { ok: true });
        },
        deleteHost: () => jsonResponse(204, null),
      });

      const { unmount } = render(<HostsSection />);

      const rejectDetail = screen.getByTestId("host-approval-detail-h-reject");
      const rejectBtn = within(rejectDetail).getByRole("button", { name: "Reject" });

      // First click arms Reject without deleting.
      fireEvent.click(rejectBtn);
      expect(rejectBtn).toHaveTextContent("Click again to reject");
      expect(calls.filter((c) => c === "DELETE /api/hosts/h-reject")).toHaveLength(0);

      // After 3s without a second click, label returns to "Reject" and nothing was deleted.
      act(() => {
        vi.advanceTimersByTime(3000);
      });
      expect(rejectBtn).toHaveTextContent("Reject");
      expect(calls.filter((c) => c === "DELETE /api/hosts/h-reject")).toHaveLength(0);

      // Focus leaving also disarms without deleting.
      fireEvent.click(rejectBtn);
      expect(rejectBtn).toHaveTextContent("Click again to reject");
      fireEvent.blur(rejectBtn);
      expect(rejectBtn).toHaveTextContent("Reject");
      expect(calls.filter((c) => c === "DELETE /api/hosts/h-reject")).toHaveLength(0);

      // Second click of a native double-click (detail: 2) must not delete; a
      // real follow-up click (detail: 1) within 3s calls DELETE once.
      fireEvent.click(rejectBtn, { detail: 1 });
      expect(rejectBtn).toHaveTextContent("Click again to reject");
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(rejectBtn).toHaveTextContent("Click again to reject");
      fireEvent.click(rejectBtn, { detail: 2 });
      await act(async () => {
        await Promise.resolve();
      });
      expect(rejectBtn).toHaveTextContent("Click again to reject");
      expect(calls.filter((c) => c === "DELETE /api/hosts/h-reject")).toHaveLength(0);
      fireEvent.click(rejectBtn, { detail: 1 });
      await act(async () => {
        await Promise.resolve();
      });
      expect(calls.filter((c) => c === "DELETE /api/hosts/h-reject")).toHaveLength(1);

      // Approve still acts on a single click.
      const pendingDetail = screen.getByTestId("host-approval-detail-h-pending");
      fireEvent.click(within(pendingDetail).getByRole("button", { name: "Approve" }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(calls.filter((c) => c === "POST /api/hosts/h-pending/approve")).toHaveLength(1);

      unmount();

      // Coarse pointer uses "Tap again to reject".
      const origMatchMedia = window.matchMedia;
      vi.stubGlobal(
        "matchMedia",
        vi.fn((query: string) => ({
          matches: query === "(pointer: coarse)",
          media: query,
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      );
      try {
        render(<HostsSection />);
        const touchRejectDetail = screen.getByTestId("host-approval-detail-h-reject");
        const touchRejectBtn = within(touchRejectDetail).getByRole("button", { name: "Reject" });
        fireEvent.click(touchRejectBtn);
        expect(touchRejectBtn).toHaveTextContent("Tap again to reject");
      } finally {
        window.matchMedia = origMatchMedia;
      }
    } finally {
      vi.useRealTimers();
    }
  });

  const code = "a".repeat(64);
  const pairingLink = `mullion://pair?url=http%3A%2F%2Fprimary.test&code=${code}`;
  const pairingResponse = () =>
    jsonResponse(200, {
      id: "pair-1",
      pairing_link: pairingLink,
      url: "http://primary.test",
      code,
      expires_at: new Date(Date.now() + 10 * 60_000).toISOString(),
    });

  it("confirms Re-pair before issuing a host-bound code and showing its install command", async () => {
    const user = userEvent.setup();
    const createPairing = vi.fn(pairingResponse);
    stubFetch({ createPairing });
    render(<HostsSection />);

    await user.click(screen.getByRole("button", { name: "More…" }));
    await user.click(screen.getByText("Re-pair"));
    const dialog = within(screen.getByRole("dialog", { name: "Re-pair win-pc" }));
    expect(dialog.getByText(/disconnects the running agent immediately/)).toBeInTheDocument();
    expect(createPairing).not.toHaveBeenCalled();

    await user.click(dialog.getByRole("button", { name: "Generate pairing code" }));
    expect(createPairing).toHaveBeenCalledExactlyOnceWith({ hostId: "h1" });
    const panel = await dialog.findByTestId("pairing-link-panel");
    expect(panel).toHaveTextContent(code);
    expect(panel).toHaveTextContent("MULLION_AGENT_PAIRING_FORCE=1");
  });

  it("adds a host with a one-time code, the Helper link and the headless install command", async () => {
    const user = userEvent.setup();
    const createPairing = vi.fn(pairingResponse);
    stubFetch({ createPairing });
    render(<HostsSection />);

    expect(screen.queryByText("Pair a desktop")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add host" }));
    const dialog = within(screen.getByRole("dialog", { name: "Add host" }));
    await user.click(dialog.getByRole("button", { name: "Generate pairing code" }));

    expect(createPairing).toHaveBeenCalledExactlyOnceWith({});
    const panel = await dialog.findByTestId("pairing-link-panel");
    expect(panel).toHaveTextContent("http://primary.test");
    expect(within(panel).getByText(code)).toBeInTheDocument();
    expect(within(panel).getByRole("link", { name: "Open in Mullion" })).toHaveAttribute(
      "href",
      pairingLink,
    );
    expect(
      within(panel).getByRole("link", { name: "Download the Mullion desktop app" }),
    ).toBeInTheDocument();
    expect(panel).toHaveTextContent("MULLION_AGENT_PAIRING_CODE_STDIN=1");
    expect(panel).not.toHaveTextContent("MULLION_AGENT_PAIRING_FORCE=1");
    await user.click(within(panel).getByRole("button", { name: "Copy Pairing code" }));
    expect(await navigator.clipboard.readText()).toBe(code);
    await user.click(
      within(panel).getByRole("button", { name: "Copy Install command (Linux / macOS)" }),
    );
    const command = await navigator.clipboard.readText();
    const stdin = `<<'MULLION_PAIRING_CODE'\n${code}\nMULLION_PAIRING_CODE`;
    expect(command.endsWith(stdin)).toBe(true);
    expect(command.slice(0, -stdin.length)).not.toContain(code);
  });

  it("keeps the pending pairing dialog open and sends only one request", async () => {
    const user = userEvent.setup();
    let resolvePairing!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      resolvePairing = resolve;
    });
    const createPairing = vi.fn(() => pending);
    stubFetch({ createPairing });
    render(<HostsSection />);

    await user.click(screen.getByRole("button", { name: "Add host" }));
    const dialog = within(screen.getByRole("dialog", { name: "Add host" }));
    await user.click(dialog.getByRole("button", { name: "Generate pairing code" }));

    await user.click(dialog.getByRole("button", { name: "Generating…" }));
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    await user.keyboard("{Escape}");
    expect(createPairing).toHaveBeenCalledTimes(1);

    resolvePairing(pairingResponse());
    expect(await dialog.findByTestId("pairing-link-panel")).toBeInTheDocument();
  });

  it("shows pairing errors and allows retry", async () => {
    const user = userEvent.setup();
    const createPairing = vi
      .fn(pairingResponse)
      .mockReturnValueOnce(jsonResponse(500, { message: "Pairing failed" }));
    stubFetch({ createPairing });
    render(<HostsSection />);

    await user.click(screen.getByRole("button", { name: "Add host" }));
    const generate = screen.getByRole("button", { name: "Generate pairing code" });
    await user.click(generate);
    expect(await screen.findByText("Pairing failed")).toBeInTheDocument();
    await user.click(generate);
    expect(await screen.findByTestId("pairing-link-panel")).toBeInTheDocument();
  });

  // Issue #3535 — the legacy token-host entry point is gone; Add host offers
  // only the pairing flow.
  it("offers no advanced token-host disclosure and keeps the pairing flow untouched", async () => {
    const user = userEvent.setup();
    stubFetch({});
    render(<HostsSection />);

    await user.click(screen.getByRole("button", { name: "Add host" }));
    const dialog = within(screen.getByRole("dialog", { name: "Add host" }));
    expect(dialog.getByRole("button", { name: "Generate pairing code" })).toBeInTheDocument();
    expect(dialog.queryByText("Advanced: host the primary dials directly (deprecated)")).toBeNull();
    expect(dialog.queryByRole("button", { name: "Add with a token" })).toBeNull();
  });

  // Issue #3574 — the update-status poll must not ask a host that cannot
  // answer, and must back off when one answers 409/503.
  describe("update-status poll (issue #3574)", () => {
    const status = (): HostUpdateStatus => ({
      hostVersion: "0.3.70",
      primaryVersion: "0.3.70",
      upToDate: true,
      updatable: false,
      unavailableReason: null,
      assetUrl: null,
      checksumUrl: null,
      status: { phase: "idle" },
    });

    const advance = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    };

    const setVisibility = (state: "visible" | "hidden") => {
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
    };

    afterEach(() => {
      vi.useRealTimers();
      Reflect.deleteProperty(document, "visibilityState");
    });

    it("never polls a host that is awaiting approval, and polls it once it is approved", async () => {
      stubFetch({});
      const getHostUpdateStatus = vi.spyOn(api, "getHostUpdateStatus").mockResolvedValue(status());
      useDashboardStore.setState({
        hosts: [makeHost({ id: "h-pending", name: "new-worker", approvalPending: true })],
      });
      vi.useFakeTimers();
      render(<HostsSection />);

      await advance(10_000);
      expect(getHostUpdateStatus).not.toHaveBeenCalled();

      // The operator approves it: the host's own state changes.
      await act(async () => {
        useDashboardStore.setState({
          hosts: [makeHost({ id: "h-pending", name: "new-worker", approvalPending: false })],
        });
      });
      await advance(2_000);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(1);
      expect(getHostUpdateStatus).toHaveBeenCalledWith("h-pending");

      getHostUpdateStatus.mockRestore();
    });

    it("does not poll a host whose machine identity is revoked", async () => {
      stubFetch({});
      const getHostUpdateStatus = vi.spyOn(api, "getHostUpdateStatus").mockResolvedValue(status());
      useDashboardStore.setState({
        hosts: [makeHost({ id: "h-revoked", name: "old-worker", machineIdentityRevoked: true })],
      });
      vi.useFakeTimers();
      render(<HostsSection />);

      await advance(10_000);
      expect(getHostUpdateStatus).not.toHaveBeenCalled();

      getHostUpdateStatus.mockRestore();
    });

    it("polls a host that can answer on the normal cadence, and never asks the local host", async () => {
      stubFetch({});
      const getHostUpdateStatus = vi.spyOn(api, "getHostUpdateStatus").mockResolvedValue(status());
      useDashboardStore.setState({
        hosts: [
          makeHost({ id: "local", name: "This machine", isLocal: true }),
          makeHost({ id: "h1", name: "worker" }),
        ],
      });
      vi.useFakeTimers();
      render(<HostsSection />);

      // A new row's first tick is immediate: the row's version label lands
      // with the row, as it did before this poll was keyed per host.
      await advance(0);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(1);
      expect(getHostUpdateStatus).toHaveBeenCalledWith("h1");
      // Then the normal cadence takes over.
      await advance(HOST_UPDATE_POLL_MS - 1);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(1);
      await advance(1);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(2);

      getHostUpdateStatus.mockRestore();
    });

    it("does not ask a host while the tab is hidden, and picks it up again when it comes back", async () => {
      stubFetch({});
      const getHostUpdateStatus = vi.spyOn(api, "getHostUpdateStatus").mockResolvedValue(status());
      useDashboardStore.setState({ hosts: [makeHost({ id: "h1", name: "worker" })] });
      // The tab starts hidden.
      setVisibility("hidden");
      vi.useFakeTimers();
      render(<HostsSection />);

      await advance(10_000);
      expect(getHostUpdateStatus).not.toHaveBeenCalled();

      // The tab comes back: the host is polled again, on the normal cadence.
      setVisibility("visible");
      document.dispatchEvent(new Event("visibilitychange"));
      await advance(2_000);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(1);

      getHostUpdateStatus.mockRestore();
    });

    it("backs off a host that answers 503, and returns to the normal cadence after a success", async () => {
      stubFetch({});
      const getHostUpdateStatus = vi
        .spyOn(api, "getHostUpdateStatus")
        .mockRejectedValue(new ApiError("Host h1 is unreachable", 503));
      useDashboardStore.setState({ hosts: [makeHost({ id: "h1", name: "worker" })] });
      vi.useFakeTimers();
      render(<HostsSection />);

      // The row's first tick is immediate, and every answer the host could
      // not give doubles the wait before the next one: the polls land at
      // 0s, 2s, 6s, 14s, 30s, 62s …
      await advance(0);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(1);
      await advance(1_999);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(1);
      await advance(1);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(2);
      await advance(3_999);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(2);
      await advance(1);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(3);
      await advance(7_999);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(3);
      await advance(1);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(4);
      await advance(15_999);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(4);
      await advance(1);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(5);
      await advance(31_999);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(5);
      await advance(1);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(6);

      // The cap is the constant the wait is measured against, and a minute
      // is what the issue's acceptance criteria name.
      expect(HOST_UPDATE_POLL_MAX_MS).toBe(60_000);

      // Never more often than a minute apart, however long the host stays
      // silent.
      await advance(HOST_UPDATE_POLL_MAX_MS - 1);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(6);
      await advance(1);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(7);

      // A host that answers again is back on the normal cadence.
      getHostUpdateStatus.mockResolvedValue(status());
      await advance(HOST_UPDATE_POLL_MAX_MS);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(8);
      await advance(HOST_UPDATE_POLL_MS - 1);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(8);
      await advance(1);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(9);

      getHostUpdateStatus.mockRestore();
    });

    it("drops the backoff when the host's state changes, and polls it again within one interval", async () => {
      stubFetch({});
      const getHostUpdateStatus = vi
        .spyOn(api, "getHostUpdateStatus")
        .mockRejectedValue(new ApiError("Host h1 is unreachable", 503));
      useDashboardStore.setState({
        hosts: [makeHost({ id: "h1", name: "worker", health: "offline" })],
      });
      vi.useFakeTimers();
      render(<HostsSection />);

      // The immediate poll is answered with a 503, so the wait doubles: the
      // next poll is 2s out, the one after that 4s.
      await advance(0);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(1);
      await advance(2_000);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(2);

      // The host's health changes: the backoff is dropped and the host is
      // polled again within one interval — not after the 4s it was backed
      // off to.
      await act(async () => {
        useDashboardStore.setState({
          hosts: [makeHost({ id: "h1", name: "worker", health: "online" })],
        });
      });
      await advance(HOST_UPDATE_POLL_MS - 1);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(2);
      await advance(1);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(3);

      // And the host is back on the normal cadence: the 503 it answers
      // with earns the base interval again, not the doubled one it was
      // backed off to.
      await advance(HOST_UPDATE_POLL_MS - 1);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(3);
      await advance(1);
      expect(getHostUpdateStatus).toHaveBeenCalledTimes(4);

      getHostUpdateStatus.mockRestore();
    });
  });
});

// Issue #4252 — the row says why a behind agent cannot be updated.
describe("HostsSection — why an agent update is unavailable", () => {
  const behind = (extra: Partial<HostUpdateStatus>): HostUpdateStatus => ({
    hostVersion: "0.3.0",
    primaryVersion: "0.4.0",
    upToDate: false,
    updatable: false,
    unavailableReason: "The long explanation.",
    assetUrl: null,
    checksumUrl: null,
    status: { phase: "idle" },
    ...extra,
  });
  const retryAt = new Date(2026, 9, 1, 14, 5).getTime();

  beforeEach(() => {
    stubFetch({});
    useDashboardStore.setState({
      hosts: [makeHost({ id: "h1", name: "win-pc", hasMachineIdentity: true })],
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const renderWith = async (status: HostUpdateStatus) => {
    vi.useFakeTimers();
    const poll = vi.spyOn(api, "getHostUpdateStatus").mockResolvedValue(status);
    render(<HostsSection />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOST_UPDATE_POLL_MS);
    });
    return poll;
  };

  it.each<[Partial<HostUpdateStatus>, string]>([
    [{ unavailableCode: "agent-too-old" }, "update by hand once"],
    [{ unavailableCode: "no-asset" }, "release still building"],
    [
      { unavailableCode: "github-rate-limited", unavailableRetryAt: retryAt },
      "GitHub limit, retry at 14:05",
    ],
    [
      { unavailableCode: "github-rate-limited", unavailableRetryAt: null },
      "GitHub limit, retrying soon",
    ],
    [{ unavailableCode: "lookup-failed" }, "GitHub lookup failed, retrying"],
    // An older backend sends neither field.
    [{}, "update unavailable"],
  ])("shows %o as %s, with the full reason one tap away", async (extra, text) => {
    await renderWith(behind(extra));

    const summary = screen.getByText(text);
    expect(summary.tagName).toBe("SUMMARY");
    expect(screen.getByText("The long explanation.")).not.toBeVisible();
    fireEvent.click(summary);
    expect(screen.getByText("The long explanation.")).toBeVisible();
  });

  it("changes to the Update button once a later poll returns updatable", async () => {
    const poll = await renderWith(behind({ unavailableCode: "no-asset" }));
    expect(screen.getByText("release still building")).toBeInTheDocument();

    poll.mockResolvedValue(
      behind({ updatable: true, unavailableReason: null, unavailableCode: null }),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOST_UPDATE_POLL_MS);
    });

    expect(screen.getByRole("button", { name: "Update" })).toBeInTheDocument();
    expect(screen.queryByText("release still building")).toBeNull();
  });
});

describe("HostsSection — a failed agent update", () => {
  const status = (
    state: Partial<HostUpdateStatus["status"]>,
    extra: Partial<HostUpdateStatus> = {},
  ): HostUpdateStatus => ({
    hostVersion: "0.3.0",
    primaryVersion: "0.4.0",
    upToDate: false,
    updatable: true,
    unavailableReason: null,
    assetUrl: null,
    checksumUrl: null,
    status: { phase: "failed", version: "0.4.0", ...state },
    ...extra,
  });

  beforeEach(() => {
    stubFetch({});
    useDashboardStore.setState({
      hosts: [makeHost({ id: "h1", name: "mac", hasMachineIdentity: true })],
    });
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const tick = () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(HOST_UPDATE_POLL_MS);
    });
  // The section has other alerts of its own; only the host row's matter here.
  const row = () => within(screen.getByTestId("host-row-h1"));
  const renderWith = async (info: HostUpdateStatus) => {
    const poll = vi.spyOn(api, "getHostUpdateStatus").mockResolvedValue(info);
    render(<HostsSection />);
    await tick();
    return poll;
  };

  it("announces the reason and offers to try again, clearing it on click", async () => {
    await renderWith(status({ error: "checksum mismatch" }));
    expect(row().getByRole("alert")).toHaveTextContent("Update failed: checksum mismatch");
    vi.spyOn(api, "applyHostUpdate").mockReturnValue(new Promise(() => {}));

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(row().queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "starting…" })).toBeDisabled();
  });

  it("says unknown error when the agent gave none", async () => {
    await renderWith(status({}));
    expect(row().getByRole("alert")).toHaveTextContent("Update failed: unknown error");
  });

  it.each<[string, HostUpdateStatus]>([
    ["an up-to-date host", status({}, { upToDate: true })],
    ["another target version", status({ version: "0.3.9" })],
    ["an update in progress", status({ phase: "downloading" })],
  ])("shows nothing for %s", async (_name, info) => {
    await renderWith(info);
    expect(row().queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows the failure once a poll moves from downloading to failed", async () => {
    const poll = await renderWith(status({ phase: "downloading" }));
    poll.mockResolvedValue(status({ error: "disk full" }));

    await tick();

    expect(row().getByRole("alert")).toHaveTextContent("Update failed: disk full");
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  it("replaces the old Mac wrapper advice with the installer command", async () => {
    await renderWith(
      status({
        error:
          "the Mullion Server wrapper is missing or its signature does not verify; run `scripts/macos-app-wrapper.sh build`",
      }),
    );
    const alert = row().getByRole("alert");
    expect(alert).toHaveTextContent("This Mac still uses the old Mullion Server app.");
    expect(alert).not.toHaveTextContent("macos-app-wrapper.sh build");
    expect(alert.querySelector("code")).toHaveTextContent(
      "~/opt/mullion/current/deploy/install.sh --role agent ~/opt/mullion",
    );
  });
});
