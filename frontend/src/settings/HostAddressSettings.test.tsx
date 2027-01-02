// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HostAddressSettings } from "./HostAddressSettings.js";
import { jsonResponse } from "../test/jsonResponse.js";

describe("HostAddressSettings (issue #3938)", () => {
  let stored: string;
  let storedAgent: string;
  let refusal: string | null;
  const patches: unknown[] = [];

  beforeEach(() => {
    stored = "";
    storedAgent = "";
    refusal = null;
    patches.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/api/settings/addresses") {
          return Promise.resolve(
            jsonResponse(200, {
              publicUrl: stored
                ? { value: stored, source: "setting" }
                : { value: null, source: null },
              agentUrl: storedAgent
                ? { value: storedAgent, source: "setting" }
                : stored
                  ? { value: stored, source: "publicUrl" }
                  : { value: "http://primary.test:4000", source: "request" },
            }),
          );
        }
        if (url === "/api/settings" && init?.method === "PATCH") {
          const body = JSON.parse(String(init.body));
          patches.push(body);
          if (refusal) return Promise.resolve(jsonResponse(400, { message: refusal }));
          stored = body.hosts.publicUrl ?? stored;
          storedAgent = body.hosts.agentUrl ?? storedAgent;
          return Promise.resolve(jsonResponse(200, {}));
        }
        return Promise.reject(new Error(`unhandled fetch in test: ${url}`));
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const field = () => screen.getByRole("textbox", { name: "Dashboard URL" });

  it("shows the effective value and its source, then saves and clears", async () => {
    const user = userEvent.setup();
    render(<HostAddressSettings />);
    await vi.waitFor(() => expect(field()).toHaveAttribute("placeholder", "Not set"));
    const agentField = screen.getByRole("textbox", { name: "Agent pairing address" });
    expect(agentField).toHaveAttribute(
      "placeholder",
      "http://primary.test:4000 (from this request)",
    );

    await user.type(field(), "https://dash.example.com{Enter}");
    expect(await screen.findByText(/Set here/)).toBeInTheDocument();
    expect(field()).toHaveValue("https://dash.example.com");
    expect(agentField).toHaveAttribute(
      "placeholder",
      "https://dash.example.com (from Dashboard URL)",
    );

    await user.clear(field());
    await user.tab();
    await vi.waitFor(() => expect(screen.queryByText(/Set here/)).toBeNull());
    expect(patches).toEqual([
      { hosts: { publicUrl: "https://dash.example.com" } },
      { hosts: { publicUrl: "" } },
    ]);
  });

  it("saves the agent pairing address under its own key", async () => {
    const user = userEvent.setup();
    render(<HostAddressSettings />);
    const agent = screen.getByRole("textbox", { name: "Agent pairing address" });
    await vi.waitFor(() => expect(agent).not.toHaveAttribute("readonly"));

    await user.type(agent, "http://10.0.0.5:3000{Enter}");
    await vi.waitFor(() =>
      expect(agent).toHaveAttribute("placeholder", "http://10.0.0.5:3000 (from this setting)"),
    );
    expect(agent).toHaveValue("http://10.0.0.5:3000");
    expect(patches).toEqual([{ hosts: { agentUrl: "http://10.0.0.5:3000" } }]);
  });

  it("stays read-only and says so when the current values cannot be loaded", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse(500, { message: "boom" }))),
    );
    render(<HostAddressSettings />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load");
    expect(field()).toHaveAttribute("readonly");
  });

  it("validates inline and surfaces a server refusal", async () => {
    const user = userEvent.setup();
    render(<HostAddressSettings />);
    await vi.waitFor(() => expect(field()).not.toHaveAttribute("readonly"));
    await user.type(field(), "https://dash.example.com/app{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent("without a path");
    expect(patches).toEqual([]);

    refusal = "hosts.publicUrl must be an http(s) origin";
    await user.clear(field());
    await user.type(field(), "https://dash.example.com{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent(refusal);
    expect(field()).toHaveValue("https://dash.example.com");
  });
});
