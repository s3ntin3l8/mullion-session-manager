// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { api } from "../../api/index.js";
import { makeServerInfo } from "../../test/fixtures.js";
import { BrowserSection } from "./BrowserSection.js";

vi.mock("./BrowserCookiesSection.js", () => ({ BrowserCookiesSection: () => null }));

describe("Settings -> Projects & previews: browser sign-in", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("says when the browser pane is off on this server", async () => {
    const { features } = makeServerInfo();
    vi.spyOn(api, "getServerInfo").mockResolvedValue(
      makeServerInfo({ features: { ...features, browser: false } }),
    );
    render(<BrowserSection />);
    expect(await screen.findByText(/browser pane is turned off/)).toBeInTheDocument();
  });
});
