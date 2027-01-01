// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { api } from "../../api/index.js";
import { useDashboardStore } from "../../store/index.js";
import { dropdownLabel, getDropdownByLabel, pickDropdownOption } from "../../test/dropdown.js";
import { makeLocalHost, makeServerInfo } from "../../test/fixtures.js";
import { BrowserSection } from "./BrowserSection.js";

vi.mock("./BrowserCookiesSection.js", () => ({ BrowserCookiesSection: () => null }));

describe("Settings -> Browser", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(api, "getServerInfo").mockResolvedValue(makeServerInfo());
    useDashboardStore.setState({ hosts: [makeLocalHost()] });
  });

  it("saves the switch with this machine and asks for the restart it needs", async () => {
    const save = vi.spyOn(api, "setHostSettings").mockResolvedValue({
      ...makeLocalHost().hostSettings!,
      browserEnabled: true,
      restartNeeded: true,
    });
    render(<BrowserSection />);
    expect(screen.queryByText(/Restart required/)).toBeNull();
    pickDropdownOption(getDropdownByLabel("Off"), "on");
    expect(await screen.findByText(/Restart required/)).toBeInTheDocument();
    expect(save).toHaveBeenCalledWith("local", { browserEnabled: true });
    expect(screen.queryByText(/browser pane is turned off/)).toBeNull();
  });

  it("goes back to the stored value, and says so, when saving fails", async () => {
    vi.spyOn(api, "setHostSettings").mockRejectedValue(new Error("no connection"));
    vi.spyOn(api, "listHosts").mockResolvedValue([makeLocalHost()]);
    const reportError = vi.fn();
    useDashboardStore.setState({ reportError });
    render(<BrowserSection />);
    const select = getDropdownByLabel("Off");
    pickDropdownOption(select, "on");
    await waitFor(() =>
      expect(reportError).toHaveBeenCalledWith(expect.any(String), "no connection"),
    );
    await waitFor(() => expect(dropdownLabel(select)).toMatch(/Off/));
  });

  it("says when the browser pane is off on this server", async () => {
    const { features } = makeServerInfo();
    vi.mocked(api.getServerInfo).mockResolvedValue(
      makeServerInfo({ features: { ...features, browser: false } }),
    );
    render(<BrowserSection />);
    expect(await screen.findByText(/browser pane is turned off/)).toBeInTheDocument();
  });
});
