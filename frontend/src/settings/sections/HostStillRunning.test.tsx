// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Host } from "../../api/index.js";
import { HostStillRunning } from "./HostStillRunning.js";

const host = (stillRunningSessions?: number) => ({ id: "h", stillRunningSessions }) as Host;

describe("HostStillRunning", () => {
  it("shows nothing at zero, and for an older primary or a host not loaded", () => {
    for (const value of [host(0), host(), undefined]) {
      const { container, unmount } = render(<HostStillRunning host={value} />);
      expect(container).toBeEmptyDOMElement();
      unmount();
    }
  });

  it("says how many stopped sessions are still running", () => {
    const { rerender } = render(<HostStillRunning host={host(1)} />);
    expect(screen.getByText("1 stopped session still running")).toBeInTheDocument();
    rerender(<HostStillRunning host={host(26)} />);
    expect(screen.getByText("26 stopped sessions still running")).toBeInTheDocument();
  });
});
