// @vitest-environment jsdom
// Issue #4392 — a host row while its update runs: the step, the time it has
// taken on that host, and the note about a slow install.
import { useState } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { HostsSection } from "./HostsSection.js";
import type { OpenPage } from "../ListPage.js";
import { useDashboardStore } from "../../store/index.js";
import type { HostUpdateStatus } from "../../api/index.js";
import { makeHost } from "../../test/fixtures.js";

function Hosts({ at }: { at?: string }) {
  const [open, setOpen] = useState<OpenPage | null>(at ? { id: at, title: "" } : null);
  return <HostsSection layout="columns" open={open} onOpen={setOpen} onOpenAgents={() => {}} />;
}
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
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const renderWith = (update: HostUpdateStatus) => {
    useDashboardStore.setState({
      hosts: [makeHost({ id: "h1", name: "win-pc", hasMachineIdentity: true, update })],
    });
    render(<Hosts />);
  };

  it.each<[number | undefined, string, boolean]>([
    [undefined, "installing…", false],
    [59, "Installing…", false],
    [119, "Installing… 1 min", false],
    [120, "Installing… 2 min", true],
    [200, "Installing… 3 min", true],
  ])("after %s s reads %s", (elapsedSeconds, text, hint) => {
    renderWith(info({ phase: "installing", elapsedSeconds }));

    expect(screen.getByRole("button", { name: text })).toBeDisabled();
    expect(screen.queryByText(SLOW_INSTALL_HINT) !== null).toBe(hint);
  });

  it("shows the step and the time in a safe update's line", () => {
    renderWith(info({ phase: "installing", elapsedSeconds: 200 }, "updating"));

    expect(screen.getByTestId("host-update-run")).toHaveTextContent("Installing… 3 min");
    expect(screen.getAllByText(SLOW_INSTALL_HINT)).toHaveLength(1);
  });

  it.each(["checking", "done", "failed"] as const)(
    "shows no slow-install hint on a %s run",
    (runPhase) => {
      renderWith(info({ phase: "installing", elapsedSeconds: 200 }, runPhase));

      expect(screen.getByTestId("host-update-run")).toBeInTheDocument();
      expect(screen.queryByText(SLOW_INSTALL_HINT)).toBeNull();
    },
  );

  it("keeps a safe update's line as it was for an agent that sends no time", () => {
    renderWith(info({ phase: "installing" }, "updating"));

    expect(screen.getByTestId("host-update-run")).toHaveTextContent(/^Updating$/);
    expect(screen.queryByText(SLOW_INSTALL_HINT)).toBeNull();
  });
});
