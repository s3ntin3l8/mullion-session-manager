// @vitest-environment jsdom
// The copy sheet through TerminalPane: what each of its three entry points
// shows for a program that runs on the alternate screen, and what opening it
// does to focus.

import { describe, it, expect, vi } from "vitest";

// IMPORT ORDER MATTERS: the mocks module is imported BEFORE the harness, see
// ./test/terminal-pane-mocks.ts.
import {
  mockApiFactory,
  mockRepaintRegistryFactory,
  mockInputRegistryFactory,
  mockXtermFactory,
  mockFitAddonFactory,
  mockWebglAddonFactory,
  mockUnicode11AddonFactory,
  mockSearchAddonFactory,
} from "./test/terminal-pane-mocks.js";

import { screen, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import { registerTerminalInput } from "./terminalInputRegistry.js";
import {
  renderPane,
  stubFakeWebSocket,
  getLatestTermInstance,
  stubAlternateScreen,
  setupTerminalPaneTestLifecycle,
} from "./test/terminal-pane-harness.js";

vi.mock("./api/index.js", () => mockApiFactory());
vi.mock("./terminalRepaintRegistry.js", () => mockRepaintRegistryFactory());
vi.mock("./terminalInputRegistry.js", () => mockInputRegistryFactory());
vi.mock("@xterm/xterm", () => mockXtermFactory());
vi.mock("@xterm/addon-fit", () => mockFitAddonFactory());
vi.mock("@xterm/addon-webgl", () => mockWebglAddonFactory());
vi.mock("@xterm/addon-unicode11", () => mockUnicode11AddonFactory());
vi.mock("@xterm/addon-search", () => mockSearchAddonFactory());

setupTerminalPaneTestLifecycle();

type Container = ReturnType<typeof renderPane>["container"];

function openFromKeyBar() {
  const calls = vi.mocked(registerTerminalInput).mock.calls;
  act(() => calls[calls.length - 1]![1].openCopyMode());
}

function openFromLongPress(container: Container) {
  const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "pointerType", { value: "touch" });
  act(() => {
    container.querySelector("div[style*='inset']")!.dispatchEvent(event);
  });
}

function openFromFindBar() {
  const calls = getLatestTermInstance().attachCustomKeyEventHandler.mock.calls;
  const handler = calls[calls.length - 1]![0] as (event: unknown) => boolean;
  act(() => {
    handler({
      type: "keydown",
      key: "f",
      ctrlKey: true,
      shiftKey: true,
      metaKey: false,
      altKey: false,
      preventDefault: vi.fn(),
    });
  });
  fireEvent.click(screen.getByRole("button", { name: "View scrollback as text" }));
}

const ENTRY_POINTS: [string, (container: Container) => void][] = [
  ["the key bar's Copy", openFromKeyBar],
  ["a long-press", openFromLongPress],
  ["the find bar", openFromFindBar],
];

const textbox = () => screen.getByRole("textbox", { name: "Terminal text" });

describe.each(ENTRY_POINTS)("TerminalPane copy sheet from %s", (_name, open) => {
  it("shows and copies the screen of a fullscreen program", async () => {
    stubFakeWebSocket(true);
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText");
    const { container } = renderPane();
    stubAlternateScreen(getLatestTermInstance(), [], ["> fix the test", "Done."]);

    open(container);

    expect(screen.getByText("Current screen")).toBeInTheDocument();
    expect(textbox()).toHaveValue("> fix the test\nDone.");
    await user.click(screen.getByRole("button", { name: "Copy all" }));
    expect(writeText).toHaveBeenCalledWith("> fix the test\nDone.");
  });
});

describe("TerminalPane copy sheet", () => {
  it("says there is nothing to copy and disables Copy all", () => {
    stubFakeWebSocket(true);
    renderPane();
    stubAlternateScreen(getLatestTermInstance(), []);
    openFromKeyBar();
    expect(textbox()).toHaveValue("");
    expect(textbox()).toHaveAttribute("placeholder", "Nothing to copy yet.");
    expect(screen.getByRole("button", { name: "Copy all" })).toBeDisabled();
  });

  it("moves focus into the sheet without asking for a keyboard, and not back on close", async () => {
    stubFakeWebSocket(true);
    const { container } = renderPane();
    // Stands in for xterm's own input, which has focus while typing.
    const terminalInput = container.appendChild(document.createElement("textarea"));
    const term = getLatestTermInstance() as unknown as { blur: ReturnType<typeof vi.fn> };
    term.blur.mockImplementation(() => terminalInput.blur());
    terminalInput.focus();

    openFromKeyBar();

    expect(textbox()).toHaveFocus();
    expect(textbox()).toHaveAttribute("inputmode", "none");
    await userEvent.setup().click(screen.getByRole("button", { name: "Done" }));
    expect(terminalInput).not.toHaveFocus();
  });
});
