// @vitest-environment jsdom
// Saving, a failed save, invalid input, Escape and limits are checked here
// once, at the shared form parts. A page's own tests check which setting each
// field writes and what is special about that page.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SettingsNumber, SettingsText } from "./settingsForm.js";

const field = () => screen.getByLabelText("Name");

describe("SettingsText", () => {
  const onSave = vi.fn();
  const show = () =>
    render(
      <SettingsText
        label="Name"
        stored="box"
        parse={(text) => text || undefined}
        invalid="A name is required."
        onSave={onSave}
      />,
    );

  beforeEach(() => {
    onSave.mockReset();
  });

  it("saves the trimmed value once, on Enter or on leaving the field", async () => {
    const user = userEvent.setup();
    show();
    await user.clear(field());
    await user.type(field(), "  attic {Enter}");
    await user.tab();
    expect(onSave.mock.calls).toEqual([["attic"]]);
  });

  it("does not save an unchanged value", async () => {
    const user = userEvent.setup();
    show();
    await user.clear(field());
    await user.type(field(), "box{Enter}");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("refuses an invalid entry without saving", async () => {
    const user = userEvent.setup();
    show();
    await user.clear(field());
    await user.type(field(), " {Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent("A name is required.");
    expect(field()).toHaveAttribute("aria-invalid", "true");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("drops the draft on Escape, and only then lets Escape through", async () => {
    const user = userEvent.setup();
    const outer = vi.fn();
    document.body.addEventListener("keydown", outer);
    show();
    await user.type(field(), "-hal{Escape}");
    expect(field()).toHaveValue("box");
    expect(outer.mock.calls.filter(([e]) => e.key === "Escape")).toHaveLength(0);
    await user.keyboard("{Escape}");
    expect(outer.mock.calls.filter(([e]) => e.key === "Escape")).toHaveLength(1);
    expect(onSave).not.toHaveBeenCalled();
    document.body.removeEventListener("keydown", outer);
  });

  it("sends a running save once, and what was typed meanwhile after it", async () => {
    let finish = () => {};
    onSave.mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    const user = userEvent.setup();
    show();
    await user.type(field(), "A{Enter}{Enter}BC");
    await act(async () => finish());
    expect(onSave.mock.calls).toEqual([["boxA"]]);
    expect(field()).toHaveValue("boxABC");
    await user.type(field(), "{Enter}");
    await user.type(field(), "D{Enter}");
    expect(onSave).toHaveBeenCalledTimes(2);
    await act(async () => finish());
    expect(onSave.mock.calls.at(-1)).toEqual(["boxABCD"]);
  });

  it("keeps what was typed and says why when a save fails", async () => {
    onSave.mockRejectedValue(new Error("nope"));
    const user = userEvent.setup();
    show();
    await user.type(field(), "x{Enter}");
    expect(await screen.findByRole("alert")).toHaveTextContent("nope");
    expect(field()).toHaveValue("boxx");
  });
});

describe("SettingsNumber", () => {
  const onCommit = vi.fn();
  const show = () =>
    render(
      <SettingsNumber
        setting="taskMaster.maxConcurrent"
        value={2}
        ariaLabel="Name"
        suffix={(v) => (v === 0 ? "none" : "tasks")}
        onCommit={onCommit}
      />,
    );

  beforeEach(() => {
    onCommit.mockReset();
  });

  it("takes the table's limits and saves when left, not while typing", async () => {
    const user = userEvent.setup();
    show();
    expect(field()).toHaveAttribute("min", "1");
    expect(field()).toHaveAttribute("max", "20");
    await user.clear(field());
    // The unit follows the draft.
    expect(screen.getByText("none")).toBeInTheDocument();
    await user.type(field(), "5");
    expect(onCommit).not.toHaveBeenCalled();
    await user.tab();
    expect(onCommit.mock.calls).toEqual([[5]]);
  });

  it.each([
    ["25", 20],
    ["", 1],
  ])("saves '%s' as %d, inside the limits", async (typed, saved) => {
    const user = userEvent.setup();
    show();
    await user.clear(field());
    if (typed) await user.type(field(), typed);
    await user.tab();
    expect(onCommit.mock.calls).toEqual([[saved]]);
  });

  it("keeps a half-typed decimal as it is, and saves nothing for an empty one", () => {
    render(
      <SettingsNumber
        setting="taskMaster.pacing.maxLoadPerCore"
        value={1}
        decimal
        ariaLabel="Name"
        suffix="load"
        onCommit={onCommit}
      />,
    );
    // What a browser reports while the text is "1.".
    fireEvent.change(field(), { target: { value: "" } });
    expect(field()).toHaveValue(null);
    fireEvent.blur(field());
    expect(field()).toHaveValue(1);
    expect(onCommit).not.toHaveBeenCalled();
  });
});
