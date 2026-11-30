// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { CreateHostModal } from "./CreateHostModal.js";

describe("CreateHostModal (edit mode)", () => {
  it("shows an inline error instead of silently doing nothing when the name is blank", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn();
    render(<CreateHostModal onClose={vi.fn()} onSave={onSave} initialName="home-server" />);

    await user.clear(screen.getByLabelText("Name"));
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("A name is required.");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("submits the trimmed name and closes on success", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockResolvedValue(undefined);
    const onClose = vi.fn();
    render(<CreateHostModal onClose={onClose} onSave={onSave} />);

    await user.type(screen.getByLabelText("Name"), "  home-server  ");
    await user.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith("home-server");
    });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  // Issue #3617 / #3619 — a host's credential comes from pairing and it stores
  // no address, so the edit dialog keeps the name only.
  it("edit mode offers no token or address field", () => {
    render(<CreateHostModal onClose={vi.fn()} onSave={vi.fn()} initialName="home-server" />);

    expect(screen.queryByLabelText(/^Token/)).toBeNull();
    expect(screen.queryByLabelText(/Base URL|Address/)).toBeNull();
    expect(screen.getAllByRole("textbox")).toHaveLength(1);
    expect(screen.getByText("Update this host's name.")).toBeInTheDocument();
  });

  it("surfaces a rejected save as an inline error and keeps the modal open", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockRejectedValue(new Error("host name already in use"));
    const onClose = vi.fn();
    render(<CreateHostModal onClose={onClose} onSave={onSave} initialName="home-server" />);

    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("host name already in use");
    expect(onClose).not.toHaveBeenCalled();
  });
});

// Audit finding 18 — submit could be triggered twice with Enter.
describe("re-entry guard (audit finding 18)", () => {
  it("swallows a second click on the disabled submit button", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockReturnValue(new Promise<void>(() => {}));
    render(<CreateHostModal onClose={vi.fn()} onSave={onSave} initialName="home-server" />);

    const submit = screen.getByRole("button", { name: "Save changes" });
    await user.click(submit);
    await user.click(submit);

    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("does not submit twice when Enter is pressed twice", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockReturnValue(new Promise<void>(() => {}));
    render(<CreateHostModal onClose={vi.fn()} onSave={onSave} initialName="home-server" />);

    await user.type(screen.getByLabelText("Name"), "{Enter}");
    await user.type(screen.getByLabelText("Name"), "{Enter}");

    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("allows a second submission after a failed one", async () => {
    const user = userEvent.setup();
    const onSave = vi.fn().mockRejectedValue(new Error("the server said no"));
    render(<CreateHostModal onClose={vi.fn()} onSave={onSave} initialName="home-server" />);

    await user.click(screen.getByRole("button", { name: "Save changes" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("the server said no");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2));
  });
});
