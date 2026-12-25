// @vitest-environment jsdom
// The copy sheet's Conversation view through TerminalPane (#4383): when it is
// offered, what it shows and copies, paging back, and each way it falls back to
// the screen.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// IMPORT ORDER MATTERS: the mocks module is imported BEFORE the harness, see
// ../test/terminal-pane-mocks.ts.
import {
  mockApiFactory,
  mockRepaintRegistryFactory,
  mockInputRegistryFactory,
  mockXtermFactory,
  mockFitAddonFactory,
  mockWebglAddonFactory,
  mockUnicode11AddonFactory,
  mockSearchAddonFactory,
} from "../test/terminal-pane-mocks.js";

import { screen, fireEvent } from "@testing-library/react";
import { act } from "react";
import { api, ApiError } from "../api/index.js";
import { TerminalPane } from "../TerminalPane.js";
import type { SessionTranscriptTail } from "../api/sessions.js";
import { useDashboardStore } from "../store/index.js";
import { registerTerminalInput } from "../terminalInputRegistry.js";
import {
  renderPane,
  makeMinimalSession,
  stubFakeWebSocket,
  getLatestTermInstance,
  stubAlternateScreen,
  setupTerminalPaneTestLifecycle,
} from "../test/terminal-pane-harness.js";

vi.mock("../api/index.js", () => mockApiFactory());
vi.mock("../terminalRepaintRegistry.js", () => mockRepaintRegistryFactory());
vi.mock("../terminalInputRegistry.js", () => mockInputRegistryFactory());
vi.mock("@xterm/xterm", () => mockXtermFactory());
vi.mock("@xterm/addon-fit", () => mockFitAddonFactory());
vi.mock("@xterm/addon-webgl", () => mockWebglAddonFactory());
vi.mock("@xterm/addon-unicode11", () => mockUnicode11AddonFactory());
vi.mock("@xterm/addon-search", () => mockSearchAddonFactory());

setupTerminalPaneTestLifecycle();

type Entry = SessionTranscriptTail["entries"][number];

const entry = (seq: number, role: Entry["role"], text: string, truncated?: true): Entry => ({
  seq,
  role,
  text,
  ts: null,
  ...(truncated ? { truncated } : {}),
});

const page = (
  entries: Entry[],
  extra: Partial<SessionTranscriptTail> = {},
): SessionTranscriptTail => ({
  entries,
  nextSeq: 9999,
  more: false,
  older: false,
  file: "aaaa",
  ...extra,
});

const NEWEST = [
  entry(3000, "user", "fix the <b>test</b>"),
  entry(4000, "tool", "Bash npm test"),
  entry(5000, "assistant", "Done.", true),
];
const NEWEST_TEXT = "You\nfix the <b>test</b>\n\nBash npm test\n\nAgent\nDone.\n(shortened)";

const read = vi.fn<typeof api.getSessionTranscript>();
const writeText = vi.fn(() => Promise.resolve());

beforeEach(() => {
  read.mockReset().mockResolvedValue(page(NEWEST));
  vi.spyOn(api, "getSessionTranscript").mockImplementation(read);
  writeText.mockClear();
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
});

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "clipboard");
});

function setup({ hasTranscript = true, alternate = true } = {}) {
  stubFakeWebSocket(true);
  const view = renderPane();
  act(() =>
    useDashboardStore.setState({
      sessions: [1, 2].map((id) => makeMinimalSession({ id, hasTranscript })),
    }),
  );
  if (alternate) stubAlternateScreen(getLatestTermInstance(), [], ["the screen"]);
  return view;
}

async function openSheet() {
  const calls = vi.mocked(registerTerminalInput).mock.calls;
  await act(async () => calls[calls.length - 1]![1].openCopyMode());
}

async function openFromFindBar() {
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
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "View scrollback as text" }));
  });
}

const click = (role: "button" | "radio", name: string) =>
  act(async () => {
    fireEvent.click(screen.getByRole(role, { name }));
  });

// The pane has status regions of its own; this is the sheet's note.
const note = () => document.querySelector(".copy-mode-note");

const textbox = () => screen.getByRole<HTMLTextAreaElement>("textbox");

describe("TerminalPane copy sheet, conversation", () => {
  it.each([
    ["the key bar", openSheet],
    ["the find bar", openFromFindBar],
  ])("shows the newest messages when opened from %s", async (_name, open) => {
    setup();
    await open();

    expect(read).toHaveBeenCalledExactlyOnceWith(1, 50);
    expect(screen.getByRole("radio", { name: "Conversation" })).toBeChecked();
    expect(textbox()).toHaveAccessibleName("Conversation text");
    expect(textbox().value).toBe(NEWEST_TEXT);
    expect(textbox()).toHaveClass("wrap");
    expect(screen.queryByRole("button", { name: "Load older" })).not.toBeInTheDocument();
  });

  it("copies whichever of the two is showing", async () => {
    setup();
    await openSheet();
    await click("button", "Copy all");
    expect(writeText).toHaveBeenLastCalledWith(NEWEST_TEXT);
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();

    await click("radio", "Screen");
    expect(textbox()).toHaveValue("the screen");
    await click("button", "Copy all");
    expect(writeText).toHaveBeenLastCalledWith("the screen");

    await click("radio", "Conversation");
    expect(textbox().value).toBe(NEWEST_TEXT);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("says it is loading, and drops an answer for a sheet that has closed", async () => {
    setup();
    let answer!: (value: SessionTranscriptTail) => void;
    read.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await openSheet();
    expect(textbox()).toHaveAttribute("placeholder", "Loading the conversation…");
    expect(screen.getByRole("button", { name: "Copy all" })).toBeDisabled();

    await click("button", "Done");
    read.mockReturnValueOnce(new Promise(() => {}));
    await openSheet();
    await act(async () => answer(page(NEWEST)));
    expect(textbox()).toHaveValue("");
  });

  it("drops an answer for the session the pane has switched away from", async () => {
    const view = setup();
    let answer!: (value: SessionTranscriptTail) => void;
    read.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await openSheet();

    act(() => view.rerender(<TerminalPane params={{ sessionId: 2 }} />));
    stubAlternateScreen(getLatestTermInstance(), [], ["the other screen"]);
    read.mockResolvedValueOnce(page([entry(1000, "user", "the other talk")]));
    await openSheet();
    expect(read).toHaveBeenLastCalledWith(2, 50);
    await act(async () => answer(page(NEWEST)));

    expect(textbox()).toHaveValue("You\nthe other talk");
  });

  it("opens at the end, and keeps the reader's place when older messages load", async () => {
    setup();
    // jsdom lays nothing out: a line is 10px tall.
    vi.spyOn(HTMLTextAreaElement.prototype, "scrollHeight", "get").mockImplementation(function (
      this: HTMLTextAreaElement,
    ) {
      return this.value.split("\n").length * 10;
    });
    read.mockResolvedValueOnce(page(NEWEST, { older: true }));
    await openSheet();
    expect(textbox().scrollTop).toBe(textbox().scrollHeight);
    const before = textbox().scrollHeight;
    textbox().scrollTop = 20;

    read.mockResolvedValueOnce(page([entry(1000, "user", "first")]));
    await click("button", "Load older");

    expect(read).toHaveBeenLastCalledWith(1, 50, 3000);
    expect(textbox().value).toBe(`You\nfirst\n\n${NEWEST_TEXT}`);
    expect(textbox().scrollTop).toBe(20 + textbox().scrollHeight - before);
    expect(textbox()).toHaveFocus();
    expect(screen.queryByRole("button", { name: "Load older" })).not.toBeInTheDocument();
  });

  it("starts again from the newest page when the transcript file changed", async () => {
    setup();
    read.mockResolvedValueOnce(page(NEWEST, { older: true }));
    await openSheet();
    read.mockResolvedValueOnce(page([entry(1000, "user", "other")], { file: "bbbb" }));
    read.mockResolvedValueOnce(page([entry(2000, "user", "new talk")], { file: "bbbb" }));
    await click("button", "Load older");

    expect(read).toHaveBeenLastCalledWith(1, 50);
    expect(textbox()).toHaveValue("You\nnew talk");
  });

  it("keeps what is loaded when only the older messages cannot be read", async () => {
    setup();
    read.mockResolvedValueOnce(page(NEWEST, { older: true }));
    await openSheet();
    read.mockRejectedValueOnce(new ApiError("the session's host is unreachable", 503));
    await click("button", "Load older");

    expect(textbox().value).toBe(NEWEST_TEXT);
    expect(note()).toHaveTextContent(
      "Older messages could not be read: the session's host is unreachable",
    );
    expect(screen.getByRole("button", { name: "Load older" })).toBeEnabled();

    await click("radio", "Screen");
    expect(note()).not.toBeInTheDocument();
  });

  it.each([
    [501, "this agent CLI does not expose a readable transcript (not-supported)"],
    [409, "the session has not reported its transcript yet"],
    [404, "the session is not running"],
    [503, "the session's host is unreachable"],
  ])("shows the screen and says why on a %i", async (status, message) => {
    setup();
    read.mockRejectedValueOnce(new ApiError(message, status));
    await openSheet();

    expect(screen.getByRole("radio", { name: "Screen" })).toBeChecked();
    expect(textbox()).toHaveValue("the screen");
    expect(note()).toHaveTextContent(message);

    // Asking for the conversation again tries again.
    await click("radio", "Conversation");
    expect(read).toHaveBeenCalledTimes(2);
    expect(textbox().value).toBe(NEWEST_TEXT);
    expect(note()).not.toBeInTheDocument();
  });

  it.each([
    ["on the normal screen", { alternate: false }],
    ["for an agent with no transcript", { hasTranscript: false }],
  ])("has no switch %s", async (_name, options) => {
    setup(options);
    await openSheet();

    expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
    expect(textbox()).toHaveAccessibleName("Terminal text");
    expect(read).not.toHaveBeenCalled();
  });
});
