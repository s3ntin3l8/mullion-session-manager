// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AgentInstallInstructions } from "./AgentInstallInstructions.js";

const base = {
  onClose: vi.fn(),
  token: "tok-123",
  hostName: "win-pc",
};

describe("AgentInstallInstructions", () => {
  it("shows the static .env change and points generated-token hosts at Re-pair", () => {
    render(<AgentInstallInstructions {...base} />);
    expect(screen.getByText("New token for win-pc")).toBeInTheDocument();
    expect(screen.getByText("MULLION_AGENT_TOKEN=tok-123")).toBeInTheDocument();
    const text = document.body.textContent ?? "";
    expect(text).toContain("MULLION_AGENT_TOKEN=tok-123");
    expect(text).toContain("Re-pair");
    // The agent no longer reads either enrollment-token variable (#3577).
    expect(text).not.toContain("MULLION_ENROLLMENT_TOKEN");
    expect(text).not.toContain("MULLION_AGENT_ENROLLMENT_TOKEN");
    expect(screen.queryByText(/mullion-install/)).not.toBeInTheDocument();
  });

  it("copies a block to the clipboard", async () => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    render(<AgentInstallInstructions {...base} />);
    await user.click(screen.getByRole("button", { name: "Copy Token" }));
    expect(writeText).toHaveBeenCalledWith("tok-123");
    expect(await screen.findByText("Copied")).toBeInTheDocument();
  });
});
