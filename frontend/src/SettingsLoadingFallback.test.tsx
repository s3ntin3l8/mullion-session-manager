// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SettingsLoadingFallback } from "./SettingsLoadingFallback.js";

// Issue #1885 — the Settings chunk used to fall back to a centered spinner
// in an empty modal. The shell now keeps the modal's shape (rail + section
// body) and does not print the word "Loading…".
describe("SettingsLoadingFallback", () => {
  it("renders a skeleton instead of the word Loading… while the chunk loads", async () => {
    const onClose = vi.fn();
    const { container } = render(<SettingsLoadingFallback onClose={onClose} />);

    const dialog = screen.getByRole("dialog", { name: "Settings" });
    expect(dialog).not.toHaveAttribute("aria-busy");
    const body = container.querySelector(".settings-modal-body");
    // The body is hidden, so a busy flag on it would never be exposed.
    expect(body).not.toHaveAttribute("aria-busy");
    expect(body).toHaveAttribute("aria-hidden", "true");
    expect(screen.queryByText("Loading…")).not.toBeInTheDocument();
    expect(container.querySelector(".terminal-status-spinner")).not.toBeInTheDocument();

    const bones = container.querySelectorAll(".ui-skeleton");
    expect(bones.length).toBeGreaterThan(0);
    for (const bone of bones) {
      expect(bone).toHaveAttribute("aria-hidden", "true");
    }
    // The announcement is clipped off screen, not a second visible label,
    // and it is not inside the busy subtree.
    const status = screen.getByRole("status");
    expect(status).toHaveClass("visually-hidden");
    expect(status).toHaveTextContent("Loading settings");
    expect(status.closest("[aria-busy='true']")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Close settings" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("as the phone's page it is a region with no close button, like the real one", () => {
    render(<SettingsLoadingFallback onClose={vi.fn()} page />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("region", { name: "Settings" })).toHaveClass("settings-page");
    expect(screen.queryByRole("button", { name: "Close settings" })).toBeNull();
  });
});
