// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HostsSection } from "./HostsSection.js";
import { parseMaxTaskWorkers } from "./maxTaskWorkers.js";
import { useDashboardStore } from "../../store/index.js";
import { jsonResponse } from "../../test/jsonResponse.js";
import { makeHost, makeServerInfo } from "../../test/fixtures.js";

describe("parseMaxTaskWorkers (#4016)", () => {
  it("reads empty as no limit and a whole number >= 1 as a limit; anything else is invalid", () => {
    expect(parseMaxTaskWorkers("")).toBeNull();
    expect(parseMaxTaskWorkers("  ")).toBeNull();
    expect(parseMaxTaskWorkers("3")).toBe(3);
    for (const bad of ["0", "-1", "1.5", "two", "1e2"]) {
      expect(parseMaxTaskWorkers(bad)).toBeUndefined();
    }
  });
});

describe("Settings → Hosts: Max task workers (#4016)", () => {
  const updateHost = vi.fn().mockResolvedValue(undefined);

  beforeEach(() => {
    updateHost.mockClear();
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/server-info") return Promise.resolve(jsonResponse(200, makeServerInfo()));
        if (url === "/api/hosts") {
          return Promise.resolve(jsonResponse(200, useDashboardStore.getState().hosts));
        }
        if (url === "/api/host-pairings" || url === "/api/automation-tokens") {
          return Promise.resolve(jsonResponse(200, []));
        }
        return Promise.reject(new Error(`unhandled fetch in test: ${url}`));
      }),
    );
    useDashboardStore.setState({
      updateHost,
      hosts: [
        makeHost({ id: "capped", name: "capped-box", maxConcurrentTasks: 2 }),
        makeHost({ id: "free", name: "free-box", maxConcurrentTasks: null }),
      ],
    });
  });

  const field = (name: string) =>
    screen.getByLabelText(`Max task workers for ${name}`) as HTMLInputElement;

  it("shows the stored limit, and an empty field for a host with no limit", () => {
    render(<HostsSection />);
    expect(field("capped-box").value).toBe("2");
    expect(field("free-box").value).toBe("");
    expect(field("free-box").placeholder).toBe("no limit");
  });

  it("saves a number on Enter", async () => {
    const user = userEvent.setup();
    render(<HostsSection />);
    await user.clear(field("free-box"));
    await user.type(field("free-box"), "4{Enter}");
    expect(updateHost).toHaveBeenCalledWith("free", { maxConcurrentTasks: 4 });
  });

  it("clears to no limit when emptied", async () => {
    const user = userEvent.setup();
    render(<HostsSection />);
    await user.clear(field("capped-box"));
    await user.tab();
    expect(updateHost).toHaveBeenCalledWith("capped", { maxConcurrentTasks: null });
  });

  it("refuses 0 without saving", async () => {
    const user = userEvent.setup();
    render(<HostsSection />);
    await user.clear(field("free-box"));
    await user.type(field("free-box"), "0{Enter}");
    expect(updateHost).not.toHaveBeenCalled();
    expect(screen.getByText(/whole number of 1 or more/)).toHaveAttribute("role", "alert");
  });

  it("does not save an unchanged value", async () => {
    const user = userEvent.setup();
    render(<HostsSection />);
    await user.click(field("capped-box"));
    await user.tab();
    expect(updateHost).not.toHaveBeenCalled();
  });
});
