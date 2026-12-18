// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { DockviewApi } from "dockview-react";
import { HtmlItemsHost } from "./HtmlItemsHost.js";
import { foldSummary } from "./htmlItemsSeen.js";
import { jsonResponse } from "./test/jsonResponse.js";

const row = (sessionId: number, latestId: number) => ({
  sessionId,
  count: latestId,
  latestId,
  latestTitle: `Item ${latestId}`,
  latestAt: 1,
});

beforeEach(() => localStorage.clear());
afterEach(() => vi.unstubAllGlobals());

function fakeDockview() {
  const panel = { api: { setActive: vi.fn(), updateParameters: vi.fn() } };
  const api = {
    getPanel: vi.fn(() => undefined),
    addPanel: vi.fn(() => panel),
    panels: [],
    activePanel: undefined,
  };
  return { api: api as unknown as DockviewApi, raw: api, panel };
}

describe("foldSummary", () => {
  it("lists only sessions whose newest item is past the acknowledged one", () => {
    const seen = new Map([[1, 2]]);
    const unseen = foldSummary(seen, [row(1, 2), row(1, 3), row(2, 1)]);
    expect([...unseen.keys()].sort()).toEqual([1, 2]);
    expect(foldSummary(seen, [row(1, 2)]).size).toBe(0);
  });
});

describe("HtmlItemsHost", () => {
  it("announces an item without opening or focusing anything, and opens it on click", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse(200, [row(7, 4)]))),
    );
    const dv = fakeDockview();
    render(<HtmlItemsHost dockviewApi={dv.api} layout={{ tier: "desktop" }} />);
    const open = await screen.findByRole("button", { name: /^Item 4/ });
    // Arrival alone touched no pane and moved no focus.
    expect(dv.raw.addPanel).not.toHaveBeenCalled();
    expect(dv.panel.api.setActive).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(document.body);

    fireEvent.click(open);
    expect(dv.raw.addPanel).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "html-7-4",
        component: "html-item",
        params: { sessionId: 7, itemId: 4 },
      }),
    );
    expect(screen.queryByTestId("html-items-host")).toBeNull();
    expect(JSON.parse(localStorage.getItem("mullion.htmlItemsSeen") ?? "{}")).toEqual({ "7": 4 });
  });

  it("stays hidden for an item already acknowledged, and dismiss opens nothing", async () => {
    localStorage.setItem("mullion.htmlItemsSeen", JSON.stringify({ "7": 4 }));
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse(200, [row(7, 4), row(8, 1)]))),
    );
    const dv = fakeDockview();
    render(<HtmlItemsHost dockviewApi={dv.api} layout={{ tier: "phone" }} />);
    await screen.findByRole("button", { name: /^Item 1/ });
    expect(screen.queryByRole("button", { name: /^Item 4/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss Item 1" }));
    await waitFor(() => expect(screen.queryByTestId("html-items-host")).toBeNull());
    expect(dv.raw.addPanel).not.toHaveBeenCalled();
  });

  it("sits above the phone mode bar on the phone tier only", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse(200, [row(7, 4)]))),
    );
    const phone = render(<HtmlItemsHost dockviewApi={null} layout={{ tier: "phone" }} />);
    const host = await screen.findByTestId("html-items-host");
    expect(host.style.bottom).toContain("--phone-mode-bar-h");
    phone.unmount();
    render(<HtmlItemsHost dockviewApi={null} layout={{ tier: "desktop" }} />);
    expect((await screen.findByTestId("html-items-host")).style.bottom).toBe("12px");
  });
});
