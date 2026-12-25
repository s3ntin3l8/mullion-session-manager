// @vitest-environment jsdom
// Issue #4490 — the Undo message: ten seconds, reachable by keyboard, held
// while focused, and one at a time.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ToastHost } from "./ToastHost.js";
import { useDashboardStore } from "../store/index.js";

beforeEach(() => {
  vi.useFakeTimers();
  useDashboardStore.getState().clearToasts();
});
afterEach(() => vi.useRealTimers());

const push = (message: string, run = vi.fn()) => {
  act(() => void useDashboardStore.getState().pushUndo(message, run));
  return run;
};

describe("the Undo toast", () => {
  it("replaces the message of the action before", () => {
    render(<ToastHost />);
    push("first");
    push("second");
    expect(screen.queryByText("first")).toBeNull();
    expect(screen.getByText("second")).toBeInTheDocument();
  });

  it("stays while its button has focus, then goes after ten seconds", () => {
    render(<ToastHost />);
    push("moved");
    const button = screen.getByRole("button", { name: "Undo" });
    fireEvent.focus(button);
    act(() => void vi.advanceTimersByTime(60_000));
    expect(screen.getByText("moved")).toBeInTheDocument();
    fireEvent.blur(button);
    act(() => void vi.advanceTimersByTime(10_000));
    expect(screen.queryByText("moved")).toBeNull();
  });

  it("runs the undo and leaves", () => {
    render(<ToastHost />);
    const run = push("moved");
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    expect(run).toHaveBeenCalledOnce();
    expect(screen.queryByText("moved")).toBeNull();
  });
});
