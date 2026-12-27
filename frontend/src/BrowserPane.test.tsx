// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, fireEvent, act, cleanup } from "@testing-library/react";
import { BrowserPane } from "./BrowserPane.js";
import { browserApi } from "./api/browser.js";
import { useVisualViewportInset } from "./hooks/useVisualViewportInset.js";
import {
  FakeVisualViewport,
  flushRaf,
  uninstallFakeVisualViewport,
} from "./test/fakeVisualViewport.js";

// Same fake-WebSocket shape as the TerminalPane test harness, extended to
// also track message/close handlers (that harness only ever needed "open").
// BrowserPane has no xterm/dockview dependency, so this is otherwise a much
// simpler component test.
interface FakeSocket {
  readyState: number;
  send: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  binaryType: string;
  _openHandlers: Array<() => void>;
  _messageHandlers: Array<(event: { data: unknown }) => void>;
  _closeHandlers: Array<() => void>;
}

let fakeSocket: FakeSocket;

function makeFakeSocket(): FakeSocket {
  const openHandlers: Array<() => void> = [];
  const messageHandlers: Array<(event: { data: unknown }) => void> = [];
  const closeHandlers: Array<() => void> = [];
  return {
    readyState: 0,
    send: vi.fn(),
    addEventListener: vi.fn((event: string, handler: (arg?: unknown) => void) => {
      if (event === "open") openHandlers.push(handler as () => void);
      else if (event === "message")
        messageHandlers.push(handler as (event: { data: unknown }) => void);
      else if (event === "close") closeHandlers.push(handler as () => void);
    }),
    close: vi.fn(),
    binaryType: "",
    _openHandlers: openHandlers,
    _messageHandlers: messageHandlers,
    _closeHandlers: closeHandlers,
  };
}

function stubFakeWebSocket() {
  fakeSocket = makeFakeSocket();
  const fakeWebSocketCtor: object = Object.assign(
    function () {
      return fakeSocket;
    },
    { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 },
  );
  vi.stubGlobal("WebSocket", fakeWebSocketCtor as unknown as typeof WebSocket);
}

function openSocket() {
  fakeSocket.readyState = 1;
  act(() => {
    fakeSocket._openHandlers.forEach((h) => h());
  });
}

function emitControlMessage(payload: Record<string, unknown>) {
  act(() => {
    fakeSocket._messageHandlers.forEach((h) => h({ data: JSON.stringify(payload) }));
  });
}

async function emitBinaryFrame(bytes = 4) {
  await act(async () => {
    fakeSocket._messageHandlers.forEach((h) => h({ data: new ArrayBuffer(bytes) }));
    // paintFrame chains through createImageBitmap's promise before drawing.
    await Promise.resolve();
    await Promise.resolve();
  });
}

let fakeCtx: { drawImage: ReturnType<typeof vi.fn> };

beforeEach(() => {
  stubFakeWebSocket();
  fakeCtx = { drawImage: vi.fn() };
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
    fakeCtx as unknown as CanvasRenderingContext2D,
  );
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(async () => ({ width: 10, height: 10, close: vi.fn() })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("BrowserPane", () => {
  it("connects to /ws/browser/:sessionId on mount", () => {
    render(<BrowserPane params={{ sessionId: 42 }} />);
    expect(fakeSocket.binaryType).toBe("arraybuffer");
  });

  it("shows a connecting overlay before the socket opens, then clears it", () => {
    const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
    expect(container.querySelector(".terminal-status-overlay.connecting")).not.toBeNull();

    openSocket();
    expect(container.querySelector(".terminal-status-overlay")).toBeNull();
  });

  it("updates the address bar from a url control message", () => {
    const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
    openSocket();
    emitControlMessage({ type: "url", url: "https://example.com/page" });

    const input = container.querySelector<HTMLInputElement>(".browser-panel-address")!;
    expect(input.value).toBe("https://example.com/page");
  });

  // #3215: a session with no page yet reports about:blank. The address bar
  // shows its placeholder, and Go/Enter on it sends nothing, so the server's
  // non-http(s) refusal never surfaces as an error toast.
  it("shows a fresh about:blank page as an empty address and never navigates to it", () => {
    const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
    openSocket();
    emitControlMessage({ type: "url", url: "about:blank" });

    const input = container.querySelector<HTMLInputElement>(".browser-panel-address")!;
    expect(input.value).toBe("");
    expect(input.placeholder).toBe("https://example.com");

    fireEvent.click(container.querySelector(".browser-panel-go")!);
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.change(input, { target: { value: "  ABOUT:BLANK " } });
    fireEvent.click(container.querySelector(".browser-panel-go")!);

    expect(fakeSocket.send).not.toHaveBeenCalled();
    expect(container.querySelector(".browser-pane-error-toast")).toBeNull();
  });

  it("calls onTitleChange on a title control message", () => {
    const onTitleChange = vi.fn();
    render(<BrowserPane params={{ sessionId: 1 }} onTitleChange={onTitleChange} />);
    openSocket();
    emitControlMessage({ type: "title", title: "My Page" });

    expect(onTitleChange).toHaveBeenCalledWith("My Page");
  });

  it("shows a disconnected overlay with retry on an exited control message", () => {
    const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
    openSocket();
    emitControlMessage({ type: "exited" });

    const overlay = container.querySelector(".terminal-status-overlay.failed");
    expect(overlay).not.toBeNull();
    expect(overlay!.textContent).toContain("Disconnected");
  });

  it("shows an error toast on an error control message", () => {
    const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
    openSocket();
    emitControlMessage({ type: "error", message: "Refusing to navigate to file://" });

    expect(container.querySelector(".browser-pane-error-toast")?.textContent).toBe(
      "Refusing to navigate to file://",
    );
  });

  it("ignores malformed and unrecognized control messages", () => {
    const onTitleChange = vi.fn();
    const { container } = render(
      <BrowserPane params={{ sessionId: 1 }} onTitleChange={onTitleChange} />,
    );
    openSocket();

    emitControlMessage({ type: "something-unknown" });
    act(() => {
      fakeSocket._messageHandlers.forEach((h) => h({ data: "not json{{{" }));
    });

    expect(onTitleChange).not.toHaveBeenCalled();
    expect(container.querySelector(".terminal-status-overlay")).toBeNull();
  });

  it("paints a binary frame via createImageBitmap + drawImage", async () => {
    render(<BrowserPane params={{ sessionId: 1 }} />);
    openSocket();
    await emitBinaryFrame();

    expect(vi.mocked(createImageBitmap)).toHaveBeenCalled();
    expect(fakeCtx.drawImage).toHaveBeenCalled();
  });

  it("sends a navigate control message when Go is clicked", () => {
    const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
    openSocket();

    const input = container.querySelector<HTMLInputElement>(".browser-panel-address")!;
    fireEvent.change(input, { target: { value: "https://example.com" } });
    fireEvent.click(container.querySelector(".browser-panel-go")!);

    expect(fakeSocket.send).toHaveBeenCalledWith(
      JSON.stringify({ type: "navigate", url: "https://example.com" }),
    );
  });

  it("does not send navigate for an empty address", () => {
    const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
    openSocket();
    fireEvent.click(container.querySelector(".browser-panel-go")!);
    expect(fakeSocket.send).not.toHaveBeenCalled();
  });

  it("sends back/forward/reload control messages from the toolbar", () => {
    const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
    openSocket();

    fireEvent.click(container.querySelector('[title="Back"]')!);
    fireEvent.click(container.querySelector('[title="Forward"]')!);
    fireEvent.click(container.querySelector('[title="Reload"]')!);

    expect(fakeSocket.send).toHaveBeenCalledWith(JSON.stringify({ type: "back" }));
    expect(fakeSocket.send).toHaveBeenCalledWith(JSON.stringify({ type: "forward" }));
    expect(fakeSocket.send).toHaveBeenCalledWith(JSON.stringify({ type: "reload" }));
  });

  it("forwards mouse click/move/wheel events from the canvas", () => {
    const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
    openSocket();
    const canvas = container.querySelector("canvas")!;
    // Canvas defaults to 300x150 (the HTML spec default, not 0) — pin both
    // the backing-buffer size and the mocked CSS rect to the same 100x100 so
    // the scale factor is a clean 1:1 and expected coordinates below aren't
    // scaled.
    canvas.width = 100;
    canvas.height = 100;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 100,
      height: 100,
      right: 100,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.mouseMove(canvas, { clientX: 10, clientY: 20 });
    fireEvent.mouseDown(canvas, { clientX: 10, clientY: 20, button: 0 });
    fireEvent.mouseUp(canvas, { button: 0 });
    fireEvent.wheel(canvas, { deltaX: 1, deltaY: 2 });

    const sentTypes = fakeSocket.send.mock.calls.map((c) => JSON.parse(c[0] as string));
    expect(sentTypes).toContainEqual({ type: "mouse", action: "move", x: 10, y: 20 });
    expect(sentTypes).toContainEqual({
      type: "mouse",
      action: "down",
      x: 10,
      y: 20,
      button: "left",
    });
    expect(sentTypes).toContainEqual({ type: "mouse", action: "up", button: "left" });
    expect(sentTypes).toContainEqual({ type: "mouse", action: "wheel", deltaX: 1, deltaY: 2 });
  });

  it("scrolls the page with a one-finger drag (#3012)", () => {
    const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
    openSocket();
    const canvas = container.querySelector("canvas")!;
    canvas.width = 200;
    canvas.height = 200;
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      left: 0,
      top: 0,
      width: 100,
      height: 100,
      right: 100,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.touchStart(canvas, { touches: [{ clientX: 10, clientY: 50 }] });
    fireEvent.touchMove(canvas, { touches: [{ clientX: 10, clientY: 40 }] });
    // A second finger is a pinch, not a scroll: ignored.
    fireEvent.touchMove(canvas, {
      touches: [
        { clientX: 10, clientY: 30 },
        { clientX: 50, clientY: 30 },
      ],
    });
    // Lifting one finger of the pinch does not scroll from a stale point.
    fireEvent.touchMove(canvas, { touches: [{ clientX: 10, clientY: 0 }] });
    fireEvent.touchEnd(canvas, { touches: [] });
    // After the finger lifts, a stray move sends nothing.
    fireEvent.touchMove(canvas, { touches: [{ clientX: 10, clientY: 10 }] });

    const sent = fakeSocket.send.mock.calls.map((c) => JSON.parse(c[0] as string));
    // The start point (scaled to the frame's pixels) positions the pointer.
    expect(sent).toContainEqual({ type: "mouse", action: "move", x: 20, y: 100 });
    // Dragging up by 10 CSS px scrolls the page down by 20 frame px.
    const wheels = sent.filter((m) => m.action === "wheel");
    expect(wheels).toEqual([{ type: "mouse", action: "wheel", deltaX: 0, deltaY: 20 }]);
  });

  it("forwards keydown/keyup from the canvas", () => {
    const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
    openSocket();
    const canvas = container.querySelector("canvas")!;

    fireEvent.keyDown(canvas, { key: "Enter" });
    fireEvent.keyUp(canvas, { key: "Enter" });

    const sentTypes = fakeSocket.send.mock.calls.map((c) => JSON.parse(c[0] as string));
    expect(sentTypes).toContainEqual({ type: "key", action: "down", key: "Enter" });
    expect(sentTypes).toContainEqual({ type: "key", action: "up", key: "Enter" });
  });

  describe("macOS Cmd mapping (#1503)", () => {
    function sent() {
      return fakeSocket.send.mock.calls.map((c) => JSON.parse(c[0] as string));
    }
    function setup(platform: string) {
      vi.spyOn(navigator, "platform", "get").mockReturnValue(platform);
      const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
      openSocket();
      return container.querySelector("canvas")!;
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("sends Cmd+A as one Control+a press and never forwards Meta", () => {
      const canvas = setup("MacIntel");

      fireEvent.keyDown(canvas, { key: "Meta", code: "MetaLeft", metaKey: true });
      fireEvent.keyDown(canvas, { key: "a", code: "KeyA", metaKey: true });
      fireEvent.keyUp(canvas, { key: "a", code: "KeyA", metaKey: true });
      fireEvent.keyUp(canvas, { key: "Meta", code: "MetaLeft" });

      expect(sent()).toEqual([{ type: "key", action: "press", key: "Control+a" }]);
    });

    it("maps Cmd+Left/Right to Home/End and Cmd+Up/Down to Control+Home/End", () => {
      const canvas = setup("MacIntel");

      for (const [key, code] of [
        ["ArrowLeft", "ArrowLeft"],
        ["ArrowRight", "ArrowRight"],
        ["ArrowUp", "ArrowUp"],
        ["ArrowDown", "ArrowDown"],
      ]) {
        fireEvent.keyDown(canvas, { key, code, metaKey: true });
        fireEvent.keyUp(canvas, { key, code, metaKey: true });
      }
      fireEvent.keyDown(canvas, { key: "Backspace", code: "Backspace", metaKey: true });

      expect(sent()).toEqual([
        { type: "key", action: "press", key: "Home" },
        { type: "key", action: "press", key: "End" },
        { type: "key", action: "press", key: "Control+Home" },
        { type: "key", action: "press", key: "Control+End" },
        { type: "key", action: "press", key: "Control+Backspace" },
      ]);
    });

    it("keeps the real Shift down and leaves it out of the chord (Cmd+Shift+Z)", () => {
      const canvas = setup("MacIntel");

      fireEvent.keyDown(canvas, { key: "Shift", code: "ShiftLeft", shiftKey: true });
      fireEvent.keyDown(canvas, { key: "Meta", code: "MetaLeft", metaKey: true, shiftKey: true });
      fireEvent.keyDown(canvas, { key: "Z", code: "KeyZ", metaKey: true, shiftKey: true });

      expect(sent()).toEqual([
        { type: "key", action: "down", key: "Shift" },
        { type: "key", action: "press", key: "Control+z" },
      ]);
    });

    it("suppresses the chord key's keyup even when Shift was released first", () => {
      const canvas = setup("MacIntel");

      fireEvent.keyDown(canvas, { key: "Z", code: "KeyZ", metaKey: true, shiftKey: true });
      // Shift released before z, so the keyup's event.key is now lowercase.
      fireEvent.keyUp(canvas, { key: "z", code: "KeyZ", metaKey: true });

      expect(sent()).toEqual([{ type: "key", action: "press", key: "Control+z" }]);
    });

    it("keeps Cmd+C/V/X on the clipboard path", () => {
      const canvas = setup("MacIntel");

      fireEvent.keyDown(canvas, { key: "c", code: "KeyC", metaKey: true });
      fireEvent.keyDown(canvas, { key: "x", code: "KeyX", metaKey: true });
      fireEvent.keyDown(canvas, { key: "v", code: "KeyV", metaKey: true });

      expect(sent()).toEqual([{ type: "copy" }, { type: "cut" }]);
    });

    it("forwards a real Ctrl chord and Cmd+Alt unchanged on a Mac", () => {
      const canvas = setup("MacIntel");

      fireEvent.keyDown(canvas, { key: "a", code: "KeyA", ctrlKey: true });
      fireEvent.keyDown(canvas, { key: "a", code: "KeyA", metaKey: true, altKey: true });

      expect(sent()).toEqual([
        { type: "key", action: "down", key: "a" },
        { type: "key", action: "down", key: "a" },
      ]);
    });

    it("leaves Meta untouched on a non-Mac client", () => {
      const canvas = setup("Linux x86_64");

      fireEvent.keyDown(canvas, { key: "Meta", code: "MetaLeft", metaKey: true });
      fireEvent.keyDown(canvas, { key: "a", code: "KeyA", metaKey: true });
      fireEvent.keyUp(canvas, { key: "Meta", code: "MetaLeft" });

      expect(sent()).toEqual([
        { type: "key", action: "down", key: "Meta" },
        { type: "key", action: "down", key: "a" },
        { type: "key", action: "up", key: "Meta" },
      ]);
    });

    it("prefers userAgentData.platform over navigator.platform", () => {
      vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
      Object.defineProperty(navigator, "userAgentData", {
        value: { platform: "macOS" },
        configurable: true,
      });
      try {
        const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
        openSocket();
        fireEvent.keyDown(container.querySelector("canvas")!, {
          key: "a",
          code: "KeyA",
          metaKey: true,
        });
        expect(sent()).toEqual([{ type: "key", action: "press", key: "Control+a" }]);
      } finally {
        delete (navigator as { userAgentData?: unknown }).userAgentData;
      }
    });
  });

  describe("clipboard", () => {
    it("does not prevent or forward a Ctrl+V keydown, leaving it to the native paste event", () => {
      const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
      openSocket();
      const canvas = container.querySelector("canvas")!;

      const event = fireEvent.keyDown(canvas, { key: "v", ctrlKey: true });
      // testing-library's fireEvent returns false when preventDefault() was
      // called during dispatch.
      expect(event).toBe(true);
      expect(fakeSocket.send).not.toHaveBeenCalled();

      // Cmd+V (macOS) behaves the same.
      const metaEvent = fireEvent.keyDown(canvas, { key: "v", metaKey: true });
      expect(metaEvent).toBe(true);
      expect(fakeSocket.send).not.toHaveBeenCalled();
    });

    it("does not forward the matching Ctrl+V keyup either, since the keydown was never sent", () => {
      const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
      openSocket();
      const canvas = container.querySelector("canvas")!;

      fireEvent.keyDown(canvas, { key: "v", ctrlKey: true });
      fireEvent.keyUp(canvas, { key: "v", ctrlKey: true });

      // A raw "up" with no matching "down" would be an orphaned keyup on
      // the page — the keydown above was deliberately never forwarded (see
      // the previous test), so the keyup must be suppressed too.
      expect(fakeSocket.send).not.toHaveBeenCalled();
    });

    it("forwards Ctrl+Shift+V/C/X as ordinary keys, not as the clipboard gesture", () => {
      const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
      openSocket();
      const canvas = container.querySelector("canvas")!;

      fireEvent.keyDown(canvas, { key: "v", ctrlKey: true, shiftKey: true });
      fireEvent.keyDown(canvas, { key: "c", ctrlKey: true, shiftKey: true });
      fireEvent.keyDown(canvas, { key: "x", ctrlKey: true, shiftKey: true });

      const sentTypes = fakeSocket.send.mock.calls.map((c) => JSON.parse(c[0] as string));
      expect(sentTypes).toContainEqual({ type: "key", action: "down", key: "v" });
      expect(sentTypes).toContainEqual({ type: "key", action: "down", key: "c" });
      expect(sentTypes).toContainEqual({ type: "key", action: "down", key: "x" });
      expect(sentTypes).not.toContainEqual({ type: "copy" });
      expect(sentTypes).not.toContainEqual({ type: "cut" });
    });

    it("sends a paste's clipboard text as a clipboard control message", () => {
      const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
      openSocket();
      const canvas = container.querySelector("canvas")!;

      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.assign(paste, { clipboardData: { getData: () => "hällö \u{1F600}" } });
      canvas.dispatchEvent(paste);

      expect(paste.defaultPrevented).toBe(true);
      expect(fakeSocket.send).toHaveBeenCalledWith(
        JSON.stringify({ type: "clipboard", text: "hällö \u{1F600}" }),
      );
    });

    it("sends nothing on paste when the clipboard text is empty", () => {
      const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
      openSocket();
      const canvas = container.querySelector("canvas")!;

      const paste = new Event("paste", { bubbles: true, cancelable: true });
      Object.assign(paste, { clipboardData: { getData: () => "" } });
      canvas.dispatchEvent(paste);

      expect(fakeSocket.send).not.toHaveBeenCalled();
    });

    it("sends a copy control message on Ctrl+C and does not forward the raw key", () => {
      const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
      openSocket();
      const canvas = container.querySelector("canvas")!;

      const event = fireEvent.keyDown(canvas, { key: "c", ctrlKey: true });
      expect(event).toBe(false); // preventDefault() was called
      expect(fakeSocket.send).toHaveBeenCalledWith(JSON.stringify({ type: "copy" }));
      expect(fakeSocket.send).not.toHaveBeenCalledWith(
        JSON.stringify({ type: "key", action: "down", key: "c" }),
      );

      // The matching keyup for the intercepted key must also not forward.
      fireEvent.keyUp(canvas, { key: "c", ctrlKey: true });
      expect(fakeSocket.send).not.toHaveBeenCalledWith(
        JSON.stringify({ type: "key", action: "up", key: "c" }),
      );
    });

    it("sends a cut control message on Cmd+X", () => {
      const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
      openSocket();
      const canvas = container.querySelector("canvas")!;

      fireEvent.keyDown(canvas, { key: "x", metaKey: true });
      expect(fakeSocket.send).toHaveBeenCalledWith(JSON.stringify({ type: "cut" }));
    });

    it("still forwards other Ctrl chords (e.g. Ctrl+A) as a raw key", () => {
      const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
      openSocket();
      const canvas = container.querySelector("canvas")!;

      fireEvent.keyDown(canvas, { key: "a", ctrlKey: true });
      expect(fakeSocket.send).toHaveBeenCalledWith(
        JSON.stringify({ type: "key", action: "down", key: "a" }),
      );
    });

    it("writes an inbound clipboard message to the host clipboard only while focused", () => {
      const writeText = vi.fn(() => Promise.resolve());
      vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
      render(<BrowserPane params={{ sessionId: 1 }} />);
      openSocket();

      const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
      emitControlMessage({ type: "clipboard", text: "from page" });
      expect(writeText).not.toHaveBeenCalled();

      hasFocus.mockReturnValue(true);
      emitControlMessage({ type: "clipboard", text: "from page" });
      expect(writeText).toHaveBeenCalledWith("from page");
      hasFocus.mockRestore();
    });

    it("swallows a rejected host clipboard write silently", async () => {
      const writeText = vi.fn(() => Promise.reject(new Error("denied")));
      vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
      render(<BrowserPane params={{ sessionId: 1 }} />);
      openSocket();
      vi.spyOn(document, "hasFocus").mockReturnValue(true);

      expect(() => {
        emitControlMessage({ type: "clipboard", text: "x" });
      }).not.toThrow();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(writeText).toHaveBeenCalled();
    });
  });

  // #3030 — typing into the page from a touch screen's soft keyboard.
  // Each test asserts the whole sent list (toEqual, not toContainEqual), so
  // a character that arrives twice fails.
  describe("touch keyboard (#3030)", () => {
    function stubCoarsePointer(coarse: boolean) {
      vi.stubGlobal(
        "matchMedia",
        vi.fn((query: string) => ({
          matches: coarse && query === "(pointer: coarse)",
          media: query,
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        })),
      );
    }
    function sent() {
      return fakeSocket.send.mock.calls.map((c) => JSON.parse(c[0] as string));
    }
    function renderTouchPane() {
      stubCoarsePointer(true);
      const view = render(<BrowserPane params={{ sessionId: 1 }} />);
      openSocket();
      const toggle = view.getByRole("button", { name: "Type into the page" });
      const input = view.container.querySelector<HTMLTextAreaElement>(
        ".browser-pane-typing-input",
      )!;
      return { ...view, toggle, input };
    }
    function openKeyboard(toggle: HTMLElement) {
      fireEvent.click(toggle);
    }
    function beforeInput(target: HTMLElement, init: InputEventInit) {
      const event = new InputEvent("beforeinput", { bubbles: true, cancelable: true, ...init });
      act(() => {
        target.dispatchEvent(event);
      });
      return event;
    }
    function composition(target: HTMLElement, type: string, data: string) {
      act(() => {
        target.dispatchEvent(new CompositionEvent(type, { bubbles: true, data }));
      });
    }

    it("offers no keyboard button or input on a fine pointer", () => {
      stubCoarsePointer(false);
      const { container, queryByRole } = render(<BrowserPane params={{ sessionId: 1 }} />);
      expect(queryByRole("button", { name: "Type into the page" })).toBeNull();
      expect(container.querySelector(".browser-pane-typing-input")).toBeNull();
    });

    it("the keyboard button opens and closes the keyboard by focusing the input", () => {
      const { toggle, input, getByRole } = renderTouchPane();
      expect(toggle.getAttribute("aria-pressed")).toBe("false");

      openKeyboard(toggle);
      expect(document.activeElement).toBe(input);
      const hide = getByRole("button", { name: "Hide keyboard" });
      expect(hide.getAttribute("aria-pressed")).toBe("true");
      // Pressing the button must not blur the input before the click.
      expect(fireEvent.mouseDown(hide)).toBe(false);

      fireEvent.click(hide);
      expect(document.activeElement).not.toBe(input);
      expect(getByRole("button", { name: "Type into the page" })).toBeTruthy();
    });

    it("sends typed text once, as a clipboard insert, and keeps the input empty", () => {
      const { toggle, input } = renderTouchPane();
      openKeyboard(toggle);

      // A hardware or iOS keyboard reports a printable key as a keydown AND
      // a beforeinput: only the beforeinput sends.
      fireEvent.keyDown(input, { key: "h" });
      const event = beforeInput(input, { inputType: "insertText", data: "h" });
      fireEvent.input(input);
      // A soft keyboard's placeholder keydown sends nothing either.
      fireEvent.keyDown(input, { key: "Unidentified", keyCode: 229 });
      beforeInput(input, { inputType: "insertText", data: "i!" });
      beforeInput(input, { inputType: "insertReplacementText", data: "there" });

      expect(event.defaultPrevented).toBe(true);
      expect(input.value).toBe("");
      expect(sent()).toEqual([
        { type: "clipboard", text: "h" },
        { type: "clipboard", text: "i!" },
        { type: "clipboard", text: "there" },
      ]);
    });

    it("sends an IME or autocomplete composition once, when it ends", () => {
      const { toggle, input } = renderTouchPane();
      openKeyboard(toggle);

      composition(input, "compositionstart", "");
      beforeInput(input, { inputType: "insertCompositionText", data: "n", isComposing: true });
      input.value = "n";
      fireEvent.input(input);
      // A keydown or a plain insert raised mid-composition is ignored too.
      fireEvent.keyDown(input, { key: "Backspace", isComposing: true });
      beforeInput(input, { inputType: "insertText", data: "ni" });
      input.value = "你好";
      composition(input, "compositionend", "你好");
      // Safari's trailing commit step and input event add nothing.
      beforeInput(input, { inputType: "insertFromComposition", data: "你好" });
      fireEvent.input(input);

      expect(input.value).toBe("");
      expect(sent()).toEqual([{ type: "clipboard", text: "你好" }]);
    });

    it("sends Enter, Backspace and the arrow keys as key presses", () => {
      const { toggle, input } = renderTouchPane();
      openKeyboard(toggle);

      for (const key of ["Backspace", "Enter", "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) {
        expect(fireEvent.keyDown(input, { key })).toBe(false);
      }
      // A soft keyboard that reports its delete or return only as a
      // beforeinput (its keydown a 229 placeholder) still reaches the page.
      fireEvent.keyDown(input, { key: "Unidentified", keyCode: 229 });
      beforeInput(input, { inputType: "deleteContentBackward" });
      fireEvent.keyDown(input, { key: "Unidentified", keyCode: 229 });
      beforeInput(input, { inputType: "insertLineBreak" });
      beforeInput(input, { inputType: "deleteContentForward" });

      const press = (key: string) => ({ type: "key", action: "press", key });
      expect(sent()).toEqual([
        press("Backspace"),
        press("Enter"),
        press("ArrowLeft"),
        press("ArrowRight"),
        press("ArrowUp"),
        press("ArrowDown"),
        press("Backspace"),
        press("Enter"),
        press("Delete"),
      ]);
    });

    it("sends nothing while the keyboard is closed", () => {
      const { toggle, input } = renderTouchPane();

      fireEvent.keyDown(input, { key: "Enter" });
      beforeInput(input, { inputType: "insertText", data: "a" });
      composition(input, "compositionstart", "");
      composition(input, "compositionend", "b");

      // Opened and closed again: still nothing.
      openKeyboard(toggle);
      fireEvent.click(toggle);
      fireEvent.keyDown(input, { key: "Backspace" });
      beforeInput(input, { inputType: "insertText", data: "c" });

      expect(sent()).toEqual([]);
    });

    it("keeps the keyboard open when the page is tapped while typing", () => {
      const { toggle, input, container } = renderTouchPane();
      const canvas = container.querySelector("canvas")!;

      openKeyboard(toggle);
      // The tap's click still reaches the page, but focus stays put.
      expect(fireEvent.mouseDown(canvas, { clientX: 0, clientY: 0, button: 0 })).toBe(false);
      expect(document.activeElement).toBe(input);
      expect(sent()).toContainEqual({ type: "mouse", action: "down", x: 0, y: 0, button: "left" });

      // With the keyboard closed, a tap focuses the canvas as before.
      fireEvent.click(getToggle(container));
      expect(fireEvent.mouseDown(canvas, { clientX: 0, clientY: 0, button: 0 })).toBe(true);
      expect(document.activeElement).toBe(canvas);
    });

    it("sends a half-composed word before a tap moves to another field", () => {
      const { toggle, input, container } = renderTouchPane();
      const canvas = container.querySelector("canvas")!;
      openKeyboard(toggle);

      composition(input, "compositionstart", "");
      input.value = "alice";
      fireEvent.mouseDown(canvas, { clientX: 0, clientY: 0, button: 0 });
      // The keyboard goes on composing in the same textarea.
      input.value = "alicepw";
      composition(input, "compositionend", "alicepw");
      // A new composition edited back past an early commit sends no more.
      composition(input, "compositionstart", "");
      input.value = "bob";
      fireEvent.mouseDown(canvas, { clientX: 0, clientY: 0, button: 0 });
      composition(input, "compositionend", "bo");

      expect(sent()).toEqual([
        { type: "clipboard", text: "alice" },
        { type: "mouse", action: "down", x: 0, y: 0, button: "left" },
        { type: "clipboard", text: "pw" },
        { type: "clipboard", text: "bob" },
        { type: "mouse", action: "down", x: 0, y: 0, button: "left" },
      ]);
    });

    it("sends a half-composed word once when the keyboard is closed", () => {
      const { toggle, input } = renderTouchPane();
      openKeyboard(toggle);

      composition(input, "compositionstart", "");
      input.value = "query";
      fireEvent.click(toggle);
      // The browser's own late compositionend, after the blur, adds nothing.
      composition(input, "compositionend", "query");

      expect(sent()).toEqual([{ type: "clipboard", text: "query" }]);
    });

    it("ignores composing and placeholder keydowns, even with no composition event", () => {
      const { toggle, input } = renderTouchPane();
      openKeyboard(toggle);

      // A keyboard whose Enter commits a word: compositionend, then a 229
      // Enter keydown, then the line break itself. One Enter, after the word.
      composition(input, "compositionstart", "");
      composition(input, "compositionend", "word");
      expect(fireEvent.keyDown(input, { key: "Enter", keyCode: 229 })).toBe(true);
      beforeInput(input, { inputType: "insertLineBreak" });
      // isComposing alone (no compositionstart seen) is honoured too.
      fireEvent.keyDown(input, { key: "Backspace", isComposing: true });
      beforeInput(input, { inputType: "insertText", data: "x", isComposing: true });

      expect(sent()).toEqual([
        { type: "clipboard", text: "word" },
        { type: "key", action: "press", key: "Enter" },
      ]);
    });

    it("maps a soft keyboard's word, line and undo edits to the page's keys", () => {
      const { toggle, input } = renderTouchPane();
      openKeyboard(toggle);

      beforeInput(input, { inputType: "deleteWordBackward" });
      beforeInput(input, { inputType: "deleteSoftLineBackward" });
      beforeInput(input, { inputType: "insertParagraph" });
      beforeInput(input, { inputType: "historyUndo" });
      beforeInput(input, { inputType: "insertFromPaste", data: "pasted" });
      // No text to send: left to the textarea, which `input` then empties.
      const empty = beforeInput(input, { inputType: "insertText", data: null });

      expect(empty.defaultPrevented).toBe(false);
      const press = (key: string) => ({ type: "key", action: "press", key });
      expect(sent()).toEqual([
        press("Control+Backspace"),
        press("Shift+Home"),
        press("Backspace"),
        press("Enter"),
        press("Control+z"),
        { type: "clipboard", text: "pasted" },
      ]);
    });

    it("forwards a hardware keyboard's modifiers and chords", () => {
      const { toggle, input } = renderTouchPane();
      openKeyboard(toggle);

      fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
      fireEvent.keyDown(input, { key: "Escape" });
      fireEvent.keyDown(input, { key: "Delete" });
      fireEvent.keyDown(input, { key: "ArrowLeft", ctrlKey: true, shiftKey: true });
      fireEvent.keyDown(input, { key: "a", ctrlKey: true });
      fireEvent.keyDown(input, { key: "Z", metaKey: true, shiftKey: true });
      fireEvent.keyDown(input, { key: "c", ctrlKey: true });
      fireEvent.keyDown(input, { key: "x", metaKey: true });
      // Ctrl+V is the textarea's own paste, which beforeinput then sends.
      expect(fireEvent.keyDown(input, { key: "v", ctrlKey: true })).toBe(true);
      // A plain printable key is left to beforeinput.
      expect(fireEvent.keyDown(input, { key: "q" })).toBe(true);

      const press = (key: string) => ({ type: "key", action: "press", key });
      expect(sent()).toEqual([
        press("Shift+Tab"),
        press("Escape"),
        press("Delete"),
        press("Control+Shift+ArrowLeft"),
        press("Control+a"),
        press("Control+Shift+z"),
        { type: "copy" },
        { type: "cut" },
      ]);
    });

    it("keeps the hidden input out of the tab order", () => {
      const { input } = renderTouchPane();
      expect(input.tabIndex).toBe(-1);
    });

    it("forgets the open keyboard when the pointer turns fine", () => {
      let coarse = true;
      const listeners: Array<() => void> = [];
      vi.stubGlobal(
        "matchMedia",
        vi.fn((query: string) => ({
          get matches() {
            return coarse && query === "(pointer: coarse)";
          },
          media: query,
          addEventListener: vi.fn((_type: string, listener: () => void) =>
            listeners.push(listener),
          ),
          removeEventListener: vi.fn(),
        })),
      );
      const { getByRole, queryByRole } = render(<BrowserPane params={{ sessionId: 1 }} />);
      fireEvent.click(getByRole("button", { name: "Type into the page" }));
      expect(getByRole("button", { name: "Hide keyboard" })).toBeTruthy();

      coarse = false;
      act(() => listeners.forEach((l) => l()));
      expect(queryByRole("button", { name: "Hide keyboard" })).toBeNull();
      coarse = true;
      act(() => listeners.forEach((l) => l()));
      expect(getByRole("button", { name: "Type into the page" }).getAttribute("aria-pressed")).toBe(
        "false",
      );
    });

    describe("when the phone hides its own keyboard", () => {
      // The app shell mounts the keyboard detector once; the pane only reads it.
      function Harness() {
        useVisualViewportInset();
        return <BrowserPane params={{ sessionId: 1 }} />;
      }
      async function renderWithViewport() {
        stubCoarsePointer(true);
        Object.defineProperty(document.documentElement, "clientHeight", {
          value: 800,
          configurable: true,
        });
        const vv = new FakeVisualViewport(800, 0);
        Object.defineProperty(window, "visualViewport", { value: vv, configurable: true });
        const view = render(<Harness />);
        openSocket();
        await act(flushRaf);
        const toggle = view.container.querySelector<HTMLButtonElement>(
          ".browser-pane-keyboard-toggle",
        )!;
        const input = view.container.querySelector<HTMLTextAreaElement>(
          ".browser-pane-typing-input",
        )!;
        const resize = async (height: number) => {
          act(() => vv.resizeTo(height, 0));
          await act(flushRaf);
        };
        return { toggle, input, resize };
      }

      afterEach(() => {
        cleanup();
        uninstallFakeVisualViewport();
        // @ts-expect-error — removes the per-test shadow of the prototype getter.
        delete document.documentElement.clientHeight;
        document.documentElement.style.removeProperty("--kb-inset");
        document.documentElement.style.removeProperty("--kb-offset-top");
      });

      it("ends typing, and one tap brings the keyboard back", async () => {
        const { toggle, input, resize } = await renderWithViewport();
        openKeyboard(toggle);
        await resize(500);
        expect(document.activeElement).toBe(input);

        await resize(800);
        expect(document.activeElement).not.toBe(input);
        expect(toggle.getAttribute("aria-label")).toBe("Type into the page");
        expect(toggle.getAttribute("aria-pressed")).toBe("false");

        openKeyboard(toggle);
        expect(document.activeElement).toBe(input);
      });

      it("sends a half-composed word exactly once", async () => {
        const { toggle, input, resize } = await renderWithViewport();
        openKeyboard(toggle);
        await resize(500);
        composition(input, "compositionstart", "");
        input.value = "query";
        await resize(800);
        composition(input, "compositionend", "query");

        expect(sent()).toEqual([{ type: "clipboard", text: "query" }]);
      });

      it("keeps the focus when the keyboard was never measured as up", async () => {
        const { toggle, input, resize } = await renderWithViewport();
        openKeyboard(toggle);
        // A small change (browser chrome) is not a keyboard.
        await resize(744);
        await resize(800);

        expect(document.activeElement).toBe(input);
        expect(toggle.getAttribute("aria-pressed")).toBe("true");
      });
    });

    function getToggle(container: HTMLElement) {
      return container.querySelector<HTMLButtonElement>(".browser-pane-keyboard-toggle")!;
    }
  });

  it("closes the socket on unmount", () => {
    const { unmount } = render(<BrowserPane params={{ sessionId: 1 }} />);
    openSocket();
    unmount();
    expect(fakeSocket.close).toHaveBeenCalled();
  });

  it("reconnects to a new session id when params.sessionId changes", () => {
    const { rerender } = render(<BrowserPane params={{ sessionId: 1 }} />);
    const firstSocket = fakeSocket;
    rerender(<BrowserPane params={{ sessionId: 2 }} />);
    expect(firstSocket.close).toHaveBeenCalled();
  });

  describe("a refused attach (#4429)", () => {
    const REASON = "Browser pool exhausted: 4/4 instances already running.";

    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const closeSocket = () =>
      act(() => {
        fakeSocket._closeHandlers.forEach((h) => h());
      });
    // Drops the current socket and runs the backoff, returning whether the
    // pane opened another one.
    function drop(): boolean {
      const dropped = fakeSocket;
      stubFakeWebSocket();
      act(() => {
        dropped._closeHandlers.forEach((h) => h());
      });
      act(() => {
        vi.advanceTimersByTime(20_000);
      });
      return fakeSocket.addEventListener.mock.calls.length > 0;
    }

    it("fails with the server's reason and does not reconnect", () => {
      const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
      openSocket();
      emitControlMessage({ type: "error", code: "attach_refused", message: REASON });

      expect(drop()).toBe(false);
      const overlay = container.querySelector(".terminal-status-overlay.failed")!;
      expect(overlay.textContent).toContain(REASON);
      expect(overlay.textContent).toContain("Retry now");
    });

    it("Retry clears the reason and starts over with a fresh counter", () => {
      const { container, getByText, queryByText } = render(
        <BrowserPane params={{ sessionId: 1 }} />,
      );
      openSocket();
      emitControlMessage({ type: "error", code: "attach_refused", message: REASON });
      closeSocket();
      stubFakeWebSocket();
      act(() => {
        fireEvent.click(getByText("Retry now"));
      });

      expect(queryByText(REASON)).toBeNull();
      expect(container.querySelector(".terminal-status-overlay.connecting")).not.toBeNull();
      openSocket();
      expect(drop()).toBe(true);
    });

    it.each([
      ["silently", null],
      // A remote agent from before the `code` field.
      ["with an uncoded error", REASON],
    ])("stops after the retry limit when the server closes %s", (_name, message) => {
      const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
      const attempt = () => {
        openSocket();
        if (message) emitControlMessage({ type: "error", message });
        return drop();
      };
      for (let i = 0; i < 6; i += 1) expect(attempt()).toBe(true);
      expect(attempt()).toBe(false);

      const overlay = container.querySelector(".terminal-status-overlay.failed")!;
      expect(overlay.textContent).toContain("Disconnected");
      if (message) expect(overlay.textContent).toContain(message);
    });

    it("keeps an attached socket open on a navigation error", () => {
      const { container } = render(<BrowserPane params={{ sessionId: 1 }} />);
      openSocket();
      emitControlMessage({ type: "url", url: "https://example.com/" });
      emitControlMessage({ type: "error", message: "Refusing to navigate to file://" });

      expect(fakeSocket.close).not.toHaveBeenCalled();
      expect(container.querySelector(".terminal-status-overlay")).toBeNull();
      expect(container.querySelector(".browser-pane-error-toast")).not.toBeNull();
      expect(drop()).toBe(true);
    });

    it.each([
      ["url message", async () => emitControlMessage({ type: "url", url: "https://a.example/" })],
      ["frame", () => emitBinaryFrame()],
    ])("resets the retry counter on the first %s", async (_name, attach) => {
      render(<BrowserPane params={{ sessionId: 1 }} />);
      for (let i = 0; i < 8; i += 1) {
        openSocket();
        await attach();
        expect(drop()).toBe(true);
      }
    });
  });

  describe("an unavailable binding (issue #2687)", () => {
    const REASON =
      "The browser's checkout /w/wt no longer exists. Unbind this session's browser to re-bind it.";

    function refuse() {
      openSocket();
      emitControlMessage({ type: "error", code: "binding_unavailable", message: REASON });
      act(() => {
        fakeSocket._closeHandlers.forEach((h) => h());
      });
    }

    it("shows the reason with Re-bind and Unbind, and does not retry the dead binding", () => {
      vi.useFakeTimers();
      try {
        const { getByRole, getByText } = render(<BrowserPane params={{ sessionId: 7 }} />);
        refuse();
        expect(getByRole("alert").textContent).toContain(REASON);
        expect(getByText("Re-bind")).toBeTruthy();
        expect(getByText("Unbind")).toBeTruthy();
        // The ordinary reconnect loop must not hammer a refusal that only an unbind clears.
        const sockets = fakeSocket;
        act(() => {
          vi.advanceTimersByTime(20_000);
        });
        expect(fakeSocket).toBe(sockets);
      } finally {
        vi.useRealTimers();
      }
    });

    it("Re-bind calls the unbind route for the session and reconnects", async () => {
      const unbind = vi
        .spyOn(browserApi, "unbindSessionBrowser")
        .mockResolvedValue({ ok: true, unbound: 1 });
      const { getByText, queryByRole } = render(<BrowserPane params={{ sessionId: 7 }} />);
      refuse();
      const first = fakeSocket;
      stubFakeWebSocket();
      await act(async () => {
        fireEvent.click(getByText("Re-bind"));
      });
      expect(unbind).toHaveBeenCalledWith(7);
      expect(queryByRole("alert")).toBeNull();
      expect(fakeSocket).not.toBe(first); // a fresh socket was opened
    });

    it("Unbind calls the unbind route without reconnecting", async () => {
      const unbind = vi
        .spyOn(browserApi, "unbindSessionBrowser")
        .mockResolvedValue({ ok: true, unbound: 1 });
      const { getByText } = render(<BrowserPane params={{ sessionId: 9 }} />);
      refuse();
      const first = fakeSocket;
      stubFakeWebSocket();
      await act(async () => {
        fireEvent.click(getByText("Unbind"));
      });
      expect(unbind).toHaveBeenCalledWith(9);
      expect(fakeSocket).not.toBe(first);
      expect(fakeSocket.addEventListener).not.toHaveBeenCalled();
    });
  });
});

// #3373 — the Browser pane's ⇄ button: the page's address goes up, and an
// address to open comes down, even before the socket has opened.
describe("open in the other browser (#3373)", () => {
  const navigates = () =>
    fakeSocket.send.mock.calls
      .map(([raw]) => JSON.parse(String(raw)) as Record<string, unknown>)
      .filter((m) => m.type === "navigate");

  it("reports the page's own address", () => {
    const onUrlChange = vi.fn();
    render(<BrowserPane params={{ sessionId: 1 }} onUrlChange={onUrlChange} />);
    openSocket();
    emitControlMessage({ type: "url", url: "http://localhost:5173/a" });
    expect(onUrlChange).toHaveBeenLastCalledWith("http://localhost:5173/a");
  });

  it("holds an address asked for before the socket opens, and sends it once open", () => {
    render(
      <BrowserPane
        params={{ sessionId: 1 }}
        navigateTo={{ url: "http://localhost:5173/", rev: 1 }}
      />,
    );
    expect(navigates()).toEqual([]);
    openSocket();
    expect(navigates()).toEqual([{ type: "navigate", url: "http://localhost:5173/" }]);
  });

  it("sends each new request once, on an open socket", () => {
    const { rerender } = render(<BrowserPane params={{ sessionId: 1 }} />);
    openSocket();
    rerender(
      <BrowserPane params={{ sessionId: 1 }} navigateTo={{ url: "https://a.example/", rev: 1 }} />,
    );
    rerender(
      <BrowserPane params={{ sessionId: 1 }} navigateTo={{ url: "https://a.example/", rev: 1 }} />,
    );
    rerender(
      <BrowserPane params={{ sessionId: 1 }} navigateTo={{ url: "https://b.example/", rev: 2 }} />,
    );
    expect(navigates()).toEqual([
      { type: "navigate", url: "https://a.example/" },
      { type: "navigate", url: "https://b.example/" },
    ]);
  });

  it("never sends an address that is not http or https", () => {
    render(
      <BrowserPane params={{ sessionId: 1 }} navigateTo={{ url: "file:///etc/passwd", rev: 1 }} />,
    );
    openSocket();
    expect(navigates()).toEqual([]);
  });
});
