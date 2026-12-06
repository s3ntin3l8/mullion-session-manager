// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HostPairingDialog, HostPairings } from "./HostPairings.js";
import {
  HELPER_DOWNLOAD_URL,
  HELPER_MACOS_DMG_URL,
  HELPER_WINDOWS_EXE_URL,
} from "../../hostPairing.js";
import { useDashboardStore } from "../../store/index.js";
import { jsonResponse } from "../../test/jsonResponse.js";
import { makeHost } from "../../test/fixtures.js";

describe("HostPairings (issue #2449)", () => {
  let pairings: unknown[];
  beforeEach(() => {
    pairings = [];
    useDashboardStore.setState({
      hosts: [makeHost({ id: "h1", name: "mac-mini", health: "offline" })],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? "GET";
        if (url === "/api/host-pairings" && method === "GET") {
          return Promise.resolve(jsonResponse(200, pairings));
        }
        if (url === "/api/host-pairings/p1" && method === "DELETE") {
          pairings = [{ ...(pairings[0] as object), state: "revoked" }];
          return Promise.resolve(new Response(null, { status: 204 }));
        }
        return Promise.reject(new Error(`unhandled fetch in test: ${method} ${url}`));
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("shows pending pairing activity and lets the user cancel the code", async () => {
    const user = userEvent.setup();
    pairings = [
      {
        id: "p1",
        label: null,
        state: "pending",
        expires_at: new Date(Date.now() + 600_000).toISOString(),
        created_at: new Date().toISOString(),
        host_id: null,
      },
    ];
    render(<HostPairings />);
    expect(await screen.findByTestId("pairing-stage-p1")).toHaveTextContent(
      "waiting for the agent",
    );
    await user.click(screen.getByText("Cancel"));
    await vi.waitFor(() => expect(screen.queryByTestId("pairing-row-p1")).toBeNull());
  });

  it.each(["pending", "online"] as const)(
    "shows a revoked identity instead of paired or connected (%s)",
    async (health) => {
      useDashboardStore.setState({
        hosts: [makeHost({ id: "h1", health, machineIdentityRevoked: true, unclaimed: true })],
      });
      pairings = [
        {
          id: "p1",
          label: null,
          state: "paired",
          expires_at: "2030-01-01T00:00:00Z",
          created_at: "2030-01-01T00:00:00Z",
          host_id: "h1",
        },
      ];
      render(<HostPairings />);
      expect(await screen.findByTestId("pairing-stage-p1")).toHaveTextContent(/^revoked$/);
      expect(screen.getByTestId("pairing-row-p1")).toHaveTextContent(
        /agent can no longer connect.*Re-pair/,
      );
      expect(
        screen.queryByText(/Identity issued|Agent connected|not reachable yet/),
      ).not.toBeInTheDocument();
    },
  );

  it("distinguishes paired from connected", async () => {
    pairings = [
      {
        id: "p1",
        label: null,
        state: "paired",
        expires_at: "2030-01-01T00:00:00Z",
        created_at: "2030-01-01T00:00:00Z",
        host_id: "h1",
      },
    ];
    render(<HostPairings />);
    expect(await screen.findByTestId("pairing-stage-p1")).toHaveTextContent(
      "paired · not reachable yet",
    );
  });
});

describe("HostPairingDialog downloads (issue #2257)", () => {
  const code = "c".repeat(64);
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === "/api/host-pairings" && init?.method === "POST") {
          return Promise.resolve(
            jsonResponse(200, {
              id: "pair-1",
              pairing_link: `mullion://pair?code=${code}`,
              url: "http://primary.test",
              code,
              expires_at: new Date(Date.now() + 600_000).toISOString(),
            }),
          );
        }
        return Promise.reject(new Error(`unhandled fetch in test: ${String(input)}`));
      }),
    );
  });
  afterEach(() => {
    delete (navigator as { maxTouchPoints?: number }).maxTouchPoints;
    delete (navigator as { userAgentData?: unknown }).userAgentData;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    ["MacIntel", 0, undefined, HELPER_MACOS_DMG_URL, "Download Mullion for macOS (Apple silicon)"],
    ["MacIntel", 5, undefined, HELPER_DOWNLOAD_URL, "Download the Mullion desktop app"],
    ["Win32", 0, undefined, HELPER_WINDOWS_EXE_URL, "Download Mullion for Windows"],
    ["Linux x86_64", 0, undefined, HELPER_DOWNLOAD_URL, "Download the Mullion desktop app"],
    // Chrome/Edge report the OS through userAgentData, which wins.
    ["Linux x86_64", 0, "Windows", HELPER_WINDOWS_EXE_URL, "Download Mullion for Windows"],
  ])(
    "links %s (touch %i, uaData %s) to its Helper download",
    async (platform, touch, uaPlatform, href, name) => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      // jsdom has neither maxTouchPoints nor userAgentData; define them for this test only.
      Object.defineProperty(navigator, "maxTouchPoints", { value: touch, configurable: true });
      if (uaPlatform) {
        Object.defineProperty(navigator, "userAgentData", {
          value: { platform: uaPlatform },
          configurable: true,
        });
      }
      const user = userEvent.setup();
      render(<HostPairingDialog onClose={() => undefined} />);
      await user.click(screen.getByRole("button", { name: "Generate pairing code" }));
      const panel = await screen.findByTestId("pairing-link-panel");
      expect(within(panel).getByRole("link", { name })).toHaveAttribute("href", href);
      expect(
        within(panel).getByRole("button", { name: "Copy Install command (Linux / macOS)" }),
      ).toBeInTheDocument();
      expect(panel).toHaveTextContent("-PairingCodeFromStdin");
      await user.click(
        within(panel).getByRole("button", { name: "Copy Install command (Windows PowerShell)" }),
      );
      expect(await navigator.clipboard.readText()).toContain(`'${code}' | powershell`);
    },
  );
});
