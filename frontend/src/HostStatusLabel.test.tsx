// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { HostStatusLabel } from "./HostStatusLabel.js";
import { makeHost } from "./test/fixtures.js";
import type { Host } from "./api/index.js";

describe("HostStatusLabel (issue #1892)", () => {
  it("says online, in words, for a host the heartbeat reports online", () => {
    render(<HostStatusLabel host={makeHost({ health: "online" })} />);
    expect(screen.getByText("online")).toBeInTheDocument();
    expect(screen.queryByText("parked")).toBeNull();
  });

  it("says missed a ping for a degraded host — not unreachable", () => {
    render(<HostStatusLabel host={makeHost({ health: "degraded" })} />);
    expect(screen.getByText("missed a ping")).toBeInTheDocument();
    expect(screen.queryByText("unreachable")).toBeNull();
  });

  it("says why a degraded host is degraded when the primary reports a reason (#2702)", () => {
    render(
      <HostStatusLabel
        host={makeHost({ health: "degraded", healthReason: "channel saturated" })}
      />,
    );
    expect(screen.getByText("channel saturated")).toBeInTheDocument();
    expect(screen.queryByText("missed a ping")).toBeNull();
  });

  it("explains a saturated channel on hover, and gives a plain missed ping no tooltip", () => {
    const { unmount } = render(
      <HostStatusLabel
        host={makeHost({ health: "degraded", healthReason: "channel saturated" })}
      />,
    );
    expect(screen.getByText("channel saturated").closest("span")).toHaveAttribute(
      "title",
      expect.stringMatching(/every request slot has been busy/),
    );
    unmount();
    render(<HostStatusLabel host={makeHost({ health: "degraded" })} />);
    expect(screen.getByText("missed a ping").closest("span")).not.toHaveAttribute("title");
  });

  it("says unreachable for a host that did not answer", () => {
    render(<HostStatusLabel host={makeHost({ health: "offline" })} />);
    expect(screen.getByText("unreachable")).toBeInTheDocument();
    expect(screen.queryByText("parked")).toBeNull();
  });

  it("says nothing for a pending host the poller has not swept", () => {
    const { container } = render(<HostStatusLabel host={makeHost({ health: "pending" })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows parked next to the derived status — drained is not a derived value", () => {
    // Settings → Hosts already calls host.drained "parked". deriveHostStatus
    // does not know that word; an unreachable parked host is both.
    render(<HostStatusLabel host={makeHost({ health: "offline", drained: true })} />);
    expect(screen.getByText("unreachable")).toBeInTheDocument();
    expect(screen.getByText("parked")).toBeInTheDocument();
  });

  it("shows parked on its own when the heartbeat has nothing to say", () => {
    render(<HostStatusLabel host={makeHost({ health: "pending", drained: true })} />);
    expect(screen.getByText("parked")).toBeInTheDocument();
    expect(screen.queryByText("unreachable")).toBeNull();
    expect(screen.queryByText("online")).toBeNull();
  });

  it("does not call an unknown or missing health unreachable", () => {
    // KNOWN_HEALTH — a host that has not carried one of the four real
    // values must not fall through deriveHostStatus's final branch. The
    // real Host type always has one; this is the guard for a test double
    // or a row still arriving.
    const unknown = makeHost({ health: "unknown" as Host["health"] });
    const unknownView = render(<HostStatusLabel host={unknown} />);
    expect(unknownView.container).toBeEmptyDOMElement();
    expect(screen.queryByText("unreachable")).toBeNull();

    const missing = makeHost();
    delete (missing as Partial<Host>).health;
    const missingView = render(<HostStatusLabel host={missing} />);
    expect(missingView.container).toBeEmptyDOMElement();
    expect(screen.queryByText("unreachable")).toBeNull();
  });

  // Issue #3578 / #3619 — the "needs re-pair" chip.
  it("marks a host with no machine identity as needs re-pair, with the fix on hover", () => {
    render(<HostStatusLabel host={makeHost({ health: "pending", needsRepair: true })} />);
    const chip = screen.getByText("needs re-pair");
    expect(chip).toHaveAttribute("title", expect.stringMatching(/no machine identity/));
    expect(chip).toHaveAttribute("title", expect.stringMatching(/Re-pair in the host row menu/));
  });

  it("shows no needs re-pair chip for a paired host", () => {
    const { container } = render(
      <HostStatusLabel
        host={makeHost({ health: "online", needsRepair: false, hasMachineIdentity: true })}
      />,
    );
    expect(screen.getByText("online")).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/needs re-pair/);
  });

  it("shows no needs re-pair chip for a revoked host (it reads as revoked instead)", () => {
    const { container } = render(
      <HostStatusLabel
        host={makeHost({ health: "offline", needsRepair: false, machineIdentityRevoked: true })}
      />,
    );
    expect(screen.getByText("Identity revoked")).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/needs re-pair/);
  });
});
