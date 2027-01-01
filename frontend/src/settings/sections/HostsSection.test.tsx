// @vitest-environment jsdom
import { useState } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HostsSection, HOST_UPDATE_POLL_MS } from "./HostsSection.js";
import type { OpenPage } from "../ListPage.js";
import { HostStatusLabel } from "../../HostStatusLabel.js";
import { useDashboardStore, LIVE_REFRESH_INTERVAL_MS } from "../../store/index.js";
import { api } from "../../api/index.js";
import type { HostUpdateStatus } from "../../api/index.js";
import { jsonResponse } from "../../test/jsonResponse.js";

const page = (id = "h1") => within(screen.getByTestId(`host-page-${id}`));

function Hosts({ at }: { at?: string }) {
  const [open, setOpen] = useState<OpenPage | null>(at ? { id: at, title: "" } : null);
  return <HostsSection layout="columns" open={open} onOpen={setOpen} onOpenAgents={() => {}} />;
}
import { makeHost, makeServerInfo } from "../../test/fixtures.js";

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
      // Anything else is unavailable here, which the section swallows.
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
    render(<Hosts />);
    expect(screen.getByText(/waiting for the agent to connect/)).toBeInTheDocument();
    expect(screen.queryByText(/http:\/\//)).toBeNull();
  });

  it("edits stale-host days and supports zero to disable flagging", async () => {
    stubFetch({});
    const user = userEvent.setup();
    render(<Hosts at="all-hosts" />);
    const input = screen.getByRole("spinbutton", { name: "Flag offline hosts after" });
    expect(input).toHaveValue(30);
    for (const [typed, stored] of [
      ["45.9", 46],
      ["0", 0],
    ] as const) {
      await user.clear(input);
      await user.type(input, typed);
      await user.tab();
      expect(useDashboardStore.getState().settings.hosts.staleAfterDays).toBe(stored);
    }
  });

  it("says nothing about the connection of an online host (issue #2572)", () => {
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
    render(<Hosts />);
    expect(page("h1").getByText("online")).toBeInTheDocument();
    expect(page("h1").queryByText(/waiting for the agent/)).not.toBeInTheDocument();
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
    render(<Hosts />);
    expect(page("h").getByText("channel saturated")).toHaveAttribute(
      "title",
      expect.stringMatching(/every request slot has been busy/),
    );
  });

  it("flags a host with leaked browsers (issue #2641)", () => {
    stubFetch({});
    useDashboardStore.setState({ hosts: [makeHost({ id: "h", name: "ctr", leakedBrowsers: 2 })] });
    render(<Hosts />);
    expect(page("h").getByText("2 leaked browsers")).toBeInTheDocument();
  });

  it("says how many stopped sessions are still running on a host (issue #4487)", () => {
    stubFetch({});
    useDashboardStore.setState({
      hosts: [makeHost({ id: "h", name: "ctr", stillRunningSessions: 3 })],
    });
    render(<Hosts />);
    expect(page("h").getByText("3 stopped sessions still running")).toBeInTheDocument();
  });

  it("names the CLIs with an update, on this machine too (issue #4883)", async () => {
    stubFetch({});
    const latestCliVersions = { codex: "0.180.0" };
    useDashboardStore.setState({
      hosts: [
        makeHost({
          id: "local",
          name: "This machine",
          isLocal: true,
          agentVersions: { codex: "0.174.0", agy: "1.6.0" },
          latestCliVersions,
        }),
        makeHost({
          id: "h",
          name: "mac",
          agentVersions: { codex: "0.180.0", agy: "1.5.0" },
          latestCliVersions,
        }),
      ],
    });
    render(<Hosts />);
    expect(page("local").getByText("CLI updates available: codex")).toHaveAttribute(
      "title",
      "codex 0.174.0 — 0.180.0 is the latest published version",
    );
    await userEvent.click(screen.getByRole("button", { name: /^mac/ }));
    expect(page("h").getByText("CLI updates available: agy")).toHaveAttribute(
      "title",
      "agy 1.5.0 — another host has the newer 1.6.0",
    );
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
    render(<Hosts at="old" />);
    const chip = page("old").getByText("needs re-pair");
    expect(chip).toHaveAttribute("title", expect.stringMatching(/no machine identity/));
    expect(chip).toHaveAttribute("title", expect.stringMatching(/Re-pair on the host's page/));
    expect(page("old").getAllByText("needs re-pair")).toHaveLength(1);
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
    render(<Hosts at="r" />);
    expect(screen.queryByText(/needs re-pair/)).toBeNull();
    expect(page("r").getByText(/Re-pair to reconnect the agent/)).toBeInTheDocument();
  });

  it("shows the same chip and hover as the places that name a host (issue #3573, #3619)", () => {
    // The row and the sidebar read the same chip from one shared function,
    // so they cannot drift apart again.
    stubFetch({});
    const host = makeHost({ id: "h", name: "macbook", needsRepair: true });
    useDashboardStore.setState({ hosts: [host] });
    render(<Hosts />);
    const rowChip = page("h").getByText("needs re-pair");

    const label = render(<HostStatusLabel host={host} />);
    const labelChip = within(label.container).getByText("needs re-pair");

    expect(labelChip.textContent).toBe(rowChip.textContent);
    expect(labelChip.getAttribute("title")).toBe(rowChip.getAttribute("title"));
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
    render(<Hosts at="new" />);
    expect(page("new").getByText(/Possible duplicate of ctr-old/)).toBeInTheDocument();
    expect(page("new").getByRole("button", { name: "Delete host" })).toBeInTheDocument();
    expect(screen.queryByText("Remove stale host")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^ctr-old/ }));
    expect(page("old").getByRole("button", { name: "Remove stale host" })).toBeInTheDocument();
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
    render(<Hosts at="new" />);
    expect(
      page("new").getByText(/Possible duplicate of desk-old \(same machine\)/),
    ).toBeInTheDocument();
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
    render(<Hosts at="new" />);
    expect(page("new").getByText(/a \(same hostname\), c \(same machine\)/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Replace old host a/ }));
    expect(adopt).not.toHaveBeenCalled();
  });

  it("warns when a host's PATH recovery fell back (#3156)", () => {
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
      ],
    });
    render(<Hosts />);
    expect(
      page("h1").getByText("PATH recovery fell back: timeout — will retry in 4m"),
    ).toBeInTheDocument();
  });

  it("warns about an incompatible protocol, missing operations and launch options", async () => {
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
    render(<Hosts />);
    const open = async (name: string) => {
      await userEvent.click(screen.getByRole("button", { name: new RegExp(`^${name}`) }));
      return screen.getByTestId(`host-page-${name}`);
    };
    expect(await open("ok")).not.toHaveTextContent(/update this host/);
    const old = await open("old");
    expect(old).toHaveTextContent("missing: updates — update this host");
    expect(old).toHaveTextContent("launch options: model unavailable");
    expect(await open("bad")).toHaveTextContent("incompatible — update this host");
  });

  it.each([
    { kind: "live identity", host: { hasLiveMachineIdentity: true } },
    // Issue #3617 / #3619 — a host that needs re-pair (an old manual-token or
    // legacy-agent row) keeps Re-pair and offers no Rotate token.
    { kind: "needs re-pair", host: { origin: "manual", needsRepair: true } },
    { kind: "manual paired", host: { origin: "manual", needsRepair: false } },
    { kind: "enrolled", host: { origin: "enrolled" } },
  ] as const)("shows the allowed actions for a $kind host", async ({ host }) => {
    useDashboardStore.setState({ hosts: [makeHost(host)] });
    stubFetch({});
    render(<Hosts />);

    const park = page().getByRole("button", { name: "Park host" });
    expect(park).toBeInTheDocument();
    for (const name of ["Re-pair", "Revoke identity", "Delete host"]) {
      expect(page().getByRole("button", { name })).toBeInTheDocument();
    }
    expect(screen.queryByText("Identity revoked")).not.toBeInTheDocument();
    expect(screen.queryByText(/rotate token/i)).not.toBeInTheDocument();
  });

  it.each([false, true])(
    "shows a revoked identity and recovery actions (paired: %s)",
    async (paired) => {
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
      render(<Hosts />);

      expect(page().getByText("Identity revoked")).toHaveAttribute(
        "title",
        expect.stringMatching(/agent can no longer connect.*Re-pair/),
      );
      expect(page().queryByText(/paired — waiting/)).not.toBeInTheDocument();
      for (const name of ["Re-pair", "Delete host"]) {
        expect(page().getByRole("button", { name })).toBeInTheDocument();
      }
      expect(screen.queryByRole("button", { name: "Revoke identity" })).not.toBeInTheDocument();
      expect(screen.queryByText(/rotate token/i)).not.toBeInTheDocument();
    },
  );

  it("can revoke a manual host that has no machine identity", async () => {
    const user = userEvent.setup();
    const calls = stubFetch({ revoke: () => new Response(null, { status: 204 }) });
    render(<Hosts />);

    await user.click(screen.getByRole("button", { name: "Revoke identity" }));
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

    render(<Hosts at="h1" />);

    expect(screen.getByTestId("host-identity-replaced-h1")).toHaveTextContent(
      /Identity replaced 5 min ago/,
    );
    expect(page().getByText(/Identity replaced/)).toHaveAttribute(
      "title",
      expect.stringContaining("Re-pairing is the operator's way to replace an agent"),
    );
    expect(screen.getByTestId("host-identity-replaced-h1")).toHaveTextContent("10.0.0.42");
    expect(screen.queryByTestId("host-identity-replaced-h2")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Acknowledge" }));

    await vi.waitFor(() =>
      expect(calls).toContain("POST /api/hosts/h1/identity-events/acknowledge"),
    );
    await vi.waitFor(() =>
      expect(screen.queryByTestId("host-identity-replaced-h1")).not.toBeInTheDocument(),
    );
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

    render(<Hosts at="h-pending" />);

    expect(screen.getByTestId("host-approval-pending-h-pending")).toHaveTextContent(
      "Awaiting approval",
    );
    expect(screen.getByTestId("host-approval-pending-h-pending")).toHaveTextContent("10.0.0.55");

    const pendingDetail = screen.getByTestId("host-approval-pending-h-pending");
    await user.click(within(pendingDetail).getByRole("button", { name: "Approve" }));
    await vi.waitFor(() => expect(calls).toContain("POST /api/hosts/h-pending/approve"));
    await vi.waitFor(() =>
      expect(screen.queryByTestId("host-approval-pending-h-pending")).not.toBeInTheDocument(),
    );

    await user.click(screen.getByRole("button", { name: /^bad-worker/ }));
    const rejectDetail = screen.getByTestId("host-approval-pending-h-reject");
    await user.click(within(rejectDetail).getByRole("button", { name: "Reject" }));
    expect(calls).not.toContain("DELETE /api/hosts/h-reject");
    await user.click(within(rejectDetail).getByRole("button", { name: "Confirm reject" }));
    await vi.waitFor(() => expect(calls).toContain("DELETE /api/hosts/h-reject"));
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
    render(<Hosts />);

    await user.click(screen.getByRole("button", { name: "Re-pair" }));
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
    render(<Hosts />);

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
    render(<Hosts />);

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
    render(<Hosts />);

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
    render(<Hosts />);

    await user.click(screen.getByRole("button", { name: "Add host" }));
    const dialog = within(screen.getByRole("dialog", { name: "Add host" }));
    expect(dialog.getByRole("button", { name: "Generate pairing code" })).toBeInTheDocument();
    expect(dialog.queryByText("Advanced: host the primary dials directly (deprecated)")).toBeNull();
    expect(dialog.queryByRole("button", { name: "Add with a token" })).toBeNull();
  });

  // Issue #4990 — the update state comes with the host list, so no host is
  // asked on its own, and the list is read faster only while an update runs.
  describe("host list refresh during an update", () => {
    const update = (phase: "idle" | "installing"): HostUpdateStatus => ({
      hostVersion: "0.3.0",
      primaryVersion: "0.4.0",
      upToDate: false,
      updatable: true,
      unavailableReason: null,
      status: { phase },
    });
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });

    afterEach(() => {
      vi.useRealTimers();
      Reflect.deleteProperty(document, "visibilityState");
    });

    it.each([
      ["idle", LIVE_REFRESH_INTERVAL_MS],
      ["installing", HOST_UPDATE_POLL_MS],
    ] as const)("reads only the list while %s, every %s ms", async (phase, interval) => {
      const calls = stubFetch({});
      useDashboardStore.setState({
        hosts: [makeHost({ id: "h1", name: "worker", update: update(phase) })],
      });
      vi.useFakeTimers();
      render(<Hosts />);
      await advance(0);
      const listReads = () => calls.filter((c) => c === "GET /api/hosts").length;
      const first = listReads();

      await advance(interval * 3);

      expect(listReads()).toBe(first + 3);
      // The open page reads its host's config once; the update state is not asked per host.
      expect(calls.filter((c) => c.startsWith("GET /api/hosts/"))).toEqual([
        "GET /api/hosts/h1/config",
      ]);
    });

    it("reads nothing while the page is hidden", async () => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "hidden",
      });
      const calls = stubFetch({});
      useDashboardStore.setState({
        hosts: [makeHost({ id: "h1", name: "worker", update: update("installing") })],
      });
      vi.useFakeTimers();
      render(<Hosts />);

      await advance(10_000);

      expect(calls.filter((c) => c === "GET /api/hosts")).toEqual([]);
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
    status: { phase: "idle" },
    ...extra,
  });
  const showHost = (update: HostUpdateStatus) =>
    useDashboardStore.setState({
      hosts: [makeHost({ id: "h1", name: "win-pc", hasMachineIdentity: true, update })],
    });
  const retryAt = new Date(2026, 9, 1, 14, 5).getTime();

  beforeEach(() => {
    stubFetch({});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const renderWith = (status: HostUpdateStatus) => {
    showHost(status);
    render(<Hosts />);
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
  ])("shows %o as %s, with the full reason one tap away", (extra, text) => {
    renderWith(behind(extra));

    const summary = screen.getByText(text);
    expect(summary.tagName).toBe("SUMMARY");
    expect(screen.getByText("The long explanation.")).not.toBeVisible();
    fireEvent.click(summary);
    expect(screen.getByText("The long explanation.")).toBeVisible();
  });

  it("changes to the Update button once the list reports updatable", () => {
    renderWith(behind({ unavailableCode: "no-asset" }));
    expect(screen.getByText("release still building")).toBeInTheDocument();

    act(() => {
      showHost(behind({ updatable: true, unavailableReason: null, unavailableCode: null }));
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
    status: { phase: "failed", version: "0.4.0", ...state },
    ...extra,
  });

  beforeEach(() => {
    stubFetch({});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const showHost = (update: HostUpdateStatus) =>
    useDashboardStore.setState({
      hosts: [makeHost({ id: "h1", name: "mac", hasMachineIdentity: true, update })],
    });
  // The section has other alerts of its own; only the host row's matter here.
  const row = () => page();
  const renderWith = (info: HostUpdateStatus) => {
    showHost(info);
    render(<Hosts />);
  };

  it("announces the reason and offers to try again, clearing it on click", () => {
    renderWith(status({ error: "checksum mismatch" }));
    expect(screen.getByText("Online, Mullion update failed")).toBeInTheDocument();
    expect(row().getByRole("alert")).toHaveTextContent("Update failed: checksum mismatch");
    vi.spyOn(api, "applyHostUpdate").mockReturnValue(new Promise(() => {}));

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(row().queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "starting…" })).toBeDisabled();
  });

  it("says unknown error when the agent gave none", () => {
    renderWith(status({}));
    expect(row().getByRole("alert")).toHaveTextContent("Update failed: unknown error");
  });

  it.each<[string, HostUpdateStatus]>([
    ["an up-to-date host", status({}, { upToDate: true })],
    ["another target version", status({ version: "0.3.9" })],
    ["an update in progress", status({ phase: "downloading" })],
  ])("shows nothing for %s", (_name, info) => {
    renderWith(info);
    expect(row().queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("shows the failure once the list moves from downloading to failed", () => {
    renderWith(status({ phase: "downloading" }));

    act(() => {
      showHost(status({ error: "disk full" }));
    });

    expect(row().getByRole("alert")).toHaveTextContent("Update failed: disk full");
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  it("replaces the old Mac wrapper advice with the installer command", () => {
    renderWith(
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
