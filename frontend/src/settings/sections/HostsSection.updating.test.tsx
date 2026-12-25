// @vitest-environment jsdom
// Issue #4392 — a host row while its update runs: the step, the time it has
// taken on that host, and the note about a slow install.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen } from "@testing-library/react";
import { HostsSection } from "./HostsSection.js";
import { useDashboardStore } from "../../store/index.js";
import { api } from "../../api/index.js";
import type { HostUpdateStatus } from "../../api/index.js";
import { makeHost } from "../../test/fixtures.js";
import { HOST_UPDATE_POLL_MS } from "../useHostUpdateStatusPoll.js";
import { SLOW_INSTALL_HINT } from "../updatePhaseText.js";

const info = (
  status: HostUpdateStatus["status"],
  runPhase?: "updating" | "checking" | "done" | "failed",
): HostUpdateStatus => ({
  hostVersion: "0.3.0",
  primaryVersion: "0.4.0",
  upToDate: false,
  updatable: true,
  unavailableReason: null,
  assetUrl: null,
  checksumUrl: null,
  status,
  ...(runPhase
    ? {
        run: {
          phase: runPhase,
          version: "0.4.0",
          waitingFor: [],
          blocked: false,
          error: null,
          sessionCount: 0,
          lost: [],
          unchecked: [],
        },
      }
    : {}),
});

describe("HostsSection — an update under way", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise(() => {})), // nothing else answers
    );
    useDashboardStore.setState({
      hosts: [makeHost({ id: "h1", name: "win-pc", hasMachineIdentity: true })],
    });
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const renderWith = async (answer: HostUpdateStatus) => {
    vi.spyOn(api, "getHostUpdateStatus").mockResolvedValue(answer);
    render(<HostsSection />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(HOST_UPDATE_POLL_MS);
    });
  };

  it.each<[number | undefined, string, boolean]>([
    [undefined, "installing…", false],
    [59, "Installing…", false],
    [119, "Installing… 1 min", false],
    [120, "Installing… 2 min", true],
    [200, "Installing… 3 min", true],
  ])("after %s s reads %s", async (elapsedSeconds, text, hint) => {
    await renderWith(info({ phase: "installing", elapsedSeconds }));

    expect(screen.getByRole("button", { name: text })).toBeDisabled();
    expect(screen.queryByText(SLOW_INSTALL_HINT) !== null).toBe(hint);
  });

  it("shows the step and the time in a safe update's line", async () => {
    await renderWith(info({ phase: "installing", elapsedSeconds: 200 }, "updating"));

    expect(screen.getByTestId("host-update-run")).toHaveTextContent("Installing… 3 min");
    expect(screen.getAllByText(SLOW_INSTALL_HINT)).toHaveLength(1);
  });

  it.each(["checking", "done", "failed"] as const)(
    "shows no slow-install hint on a %s run",
    async (runPhase) => {
      await renderWith(info({ phase: "installing", elapsedSeconds: 200 }, runPhase));

      expect(screen.getByTestId("host-update-run")).toBeInTheDocument();
      expect(screen.queryByText(SLOW_INSTALL_HINT)).toBeNull();
    },
  );

  it("keeps a safe update's line as it was for an agent that sends no time", async () => {
    await renderWith(info({ phase: "installing" }, "updating"));

    expect(screen.getByTestId("host-update-run")).toHaveTextContent(/^Updating$/);
    expect(screen.queryByText(SLOW_INSTALL_HINT)).toBeNull();
  });
});
