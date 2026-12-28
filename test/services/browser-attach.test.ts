import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";

// attachSocketToBrowser (browser-attach.ts): the frame stream, input, the
// clipboard and the exit notice, behind /ws/browser/:sessionId. The route only
// rejects a bad request before the upgrade and hands the socket of a local
// target to this module; its own checks are in test/routes/browser.test.ts.
// Real integration test: a genuine WebSocket client against a real listening
// server (app.inject() can't drive a full-duplex upgrade) — same reasoning
// as test/routes/terminal.test.ts. node-pty/systemd-run/dtach are faked
// purely as a side effect of POST /api/sessions eagerly spawning a (mocked)
// pty (src/services/session-backend.ts). Playwright is faked the same way
// test/services/browser-manager.test.ts fakes it — never launch a real
// Chromium in a unit test.
const fakePtyChildren: FakePty[] = [];

class FakePty {
  onData() {
    return { dispose: () => {} };
  }
  onExit() {
    return { dispose: () => {} };
  }
  write() {}
  resize() {}
  kill() {}
}

vi.mock("node-pty", () => ({
  spawn: vi.fn(() => {
    const child = new FakePty();
    fakePtyChildren.push(child);
    return child;
  }),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: vi.fn(() => {
      const ee = new EventEmitter();
      setImmediate(() => ee.emit("exit", 0));
      return ee;
    }),
  };
});

class FakePage extends EventEmitter {
  private currentUrl: string;
  frameContent = "frame-1";
  titleValue = "Test Page";
  screenshotCalls = 0;
  mouseSpy = { move: vi.fn(), down: vi.fn(), up: vi.fn(), click: vi.fn(), wheel: vi.fn() };
  keyboardSpy = { down: vi.fn(), up: vi.fn(), press: vi.fn(), insertText: vi.fn() };
  gotoSpy = vi.fn();
  goBackSpy = vi.fn();
  goForwardSpy = vi.fn();
  reloadSpy = vi.fn();
  evaluateSpy = vi.fn();
  // What the fake page's "selection" currently holds — set by a test before
  // sending a copy/cut message, read by the evaluate() mock below the same
  // way the real READ_SELECTION_SCRIPT reads document.activeElement/
  // getSelection(). Tests order evaluateSpy/keyboardSpy.press calls in a
  // shared `callOrder` array (see below) to prove the read-then-reply-then-
  // press ordering routes/browser.ts's dispatchInput actually implements.
  selectionText = "";
  callOrder: string[] = [];

  mouse = {
    move: async (x: number, y: number) => this.mouseSpy.move(x, y),
    down: async (opts?: unknown) => this.mouseSpy.down(opts),
    up: async (opts?: unknown) => this.mouseSpy.up(opts),
    click: async (x: number, y: number, opts?: unknown) => this.mouseSpy.click(x, y, opts),
    wheel: async (dx: number, dy: number) => this.mouseSpy.wheel(dx, dy),
  };
  keyboard = {
    down: async (key: string) => this.keyboardSpy.down(key),
    up: async (key: string) => this.keyboardSpy.up(key),
    press: async (key: string) => {
      this.callOrder.push("press");
      return this.keyboardSpy.press(key);
    },
    insertText: async (text: string) => this.keyboardSpy.insertText(text),
  };

  async evaluate(_script: string) {
    this.callOrder.push("evaluate");
    this.evaluateSpy();
    return this.selectionText;
  }

  constructor(url: string) {
    super();
    this.currentUrl = url;
  }

  url() {
    return this.currentUrl;
  }

  mainFrame() {
    return this;
  }

  frames: FakeFrame[] = [];

  childFrames() {
    return this.frames;
  }

  async screenshot() {
    this.screenshotCalls++;
    return Buffer.from(this.frameContent);
  }

  async goto(url: string) {
    this.gotoSpy(url);
    this.currentUrl = url;
    this.emit("framenavigated", this);
  }

  async goBack() {
    this.goBackSpy();
  }

  async goForward() {
    this.goForwardSpy();
  }

  async reload() {
    this.reloadSpy();
  }

  async title() {
    return this.titleValue;
  }
}

class FakeFrame {
  focused = false;
  selectionText = "";
  frames: FakeFrame[] = [];

  constructor(init: Partial<FakeFrame> = {}) {
    Object.assign(this, init);
  }

  childFrames() {
    return this.frames;
  }

  async evaluate(script: string): Promise<unknown> {
    return script === "document.hasFocus()" ? this.focused : this.selectionText;
  }
}

class FakeContext {
  async newPage(url: string) {
    return new FakePage(url);
  }
}

class FakeBrowser extends EventEmitter {
  connected = true;
  isConnected() {
    return this.connected;
  }
  async newContext() {
    return new FakeContext();
  }
  async close() {
    this.connected = false;
  }
  simulateCrash() {
    this.connected = false;
    this.emit("disconnected");
  }
}

const launchedPages: FakePage[] = [];

vi.mock("playwright", () => ({
  chromium: {
    launch: vi.fn(async () => {
      const browser = new FakeBrowser();
      const context = await browser.newContext();
      // Real BrowserManager.getOrLaunch() calls context.newPage() with no
      // args (Playwright's Page starts at about:blank) — stash a page keyed
      // by launch order so tests can grab a handle without threading
      // browser-manager internals through this mock.
      const page = await context.newPage("about:blank");
      launchedPages.push(page);
      // Real chromium.launch() only returns a Browser; newContext/newPage
      // happen inside BrowserManager. Re-implementing that here would
      // duplicate src/services/browser-manager.ts's own logic in the mock,
      // so instead this mock's `browser.newContext()` is overridden to
      // return the *same* context/page every time, matching what
      // BrowserManager actually does (one context+page per launch).
      browser.newContext = async () => ({
        newPage: async () => page,
        close: async () => {},
        storageState: async () => ({ cookies: [], origins: [] }),
      });
      return browser;
    }),
  },
}));

const { buildApp } = await import("../../src/app.js");
const { attachSocketToBrowser } = await import("../../src/services/browser-attach.js");

async function waitUntilReal(check: () => boolean, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("condition never became true");
}

// The client-side WebSocket 'open' event (what waitForOpenOrClose below
// resolves on) fires as soon as the HTTP Upgrade completes — independent
// of, and not necessarily after, attachSocketToBrowser's own internal
// `await app.browser.getOrLaunch(...)`, which is what actually calls
// chromium.launch() and pushes this test's own page onto launchedPages.
// Reading `launchedPages[launchedPages.length - 1]` immediately after
// 'open' therefore isn't guaranteed to see this test's own page yet — it
// was only ever "usually fine" because the mocked launch path happened to
// resolve fast enough in practice, not because anything guarantees the
// ordering. Capture the count before opening the socket, then poll for it
// to grow, the same pattern waitUntilReal already establishes for every
// other "eventually true" condition in this file.
async function waitForNewestPage(countBefore: number, timeoutMs = 3000): Promise<FakePage> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (launchedPages.length > countBefore) return launchedPages[launchedPages.length - 1];
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("no new page was launched in time");
}

function waitForOpenOrClose(ws: WebSocket): Promise<"open" | "close"> {
  return new Promise((resolve) => {
    ws.addEventListener("open", () => resolve("open"), { once: true });
    ws.addEventListener("close", () => resolve("close"), { once: true });
  });
}

function collectMessages(ws: WebSocket): Array<{ binary: boolean; data: Buffer | string }> {
  // Frame capture runs continuously once BROWSER_ENABLED is on, so any test
  // using this helper may receive binary frames regardless of what it's
  // actually asserting on — default binaryType is "blob", and Buffer.from()
  // can't take a Blob directly.
  ws.binaryType = "arraybuffer";
  const messages: Array<{ binary: boolean; data: Buffer | string }> = [];
  ws.addEventListener("message", (event) => {
    if (typeof event.data === "string") {
      messages.push({ binary: false, data: event.data });
    } else {
      messages.push({ binary: true, data: Buffer.from(event.data as ArrayBuffer) });
    }
  });
  return messages;
}

describe("browser route (/ws/browser/:sessionId)", () => {
  beforeAll(() => {
    // High framerate keeps this test's real-time waits short — the route's
    // frame loop uses a genuine setInterval, not a mockable virtual clock.
    process.env.BROWSER_FRAMERATE = "100";
  });

  afterAll(() => {
    delete process.env.BROWSER_FRAMERATE;
  });

  async function buildAndListen(browserEnabled = true) {
    if (browserEnabled) process.env.BROWSER_ENABLED = "true";
    else delete process.env.BROWSER_ENABLED;
    const app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const address = app.server.address();
    if (address === null || typeof address === "string") {
      throw new Error("expected a real bound address");
    }
    return { app, port: address.port };
  }

  async function createProjectAndSession(app: Awaited<ReturnType<typeof buildApp>>) {
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
    });
    const projectId = project.json().id as number;

    const session = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId, command: "bash" },
    });
    const sessionId = session.json().id as number;
    return { projectId, sessionId };
  }

  it("sends an error and closes the socket when the project browser fails to launch", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId } = await createProjectAndSession(app);

    // Exhaust the pool (BROWSER_MAX_INSTANCES default 4) with unrelated
    // projects so this session's own getOrLaunch() rejects with "pool
    // exhausted" — exercising the route's launch-failure path without
    // reaching into BrowserManager internals.
    for (let i = 0; i < 4; i++) {
      await app.browser.getOrLaunch({
        projectId: 9000 + i,
        hostId: "local",
        checkoutRoot: `/x/${i}`,
        legacy: true,
      });
    }

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    ws.binaryType = "arraybuffer";
    const messages = collectMessages(ws);
    const outcome = await waitForOpenOrClose(ws);
    expect(outcome).toBe("open");

    await waitUntilReal(() =>
      messages.some((m) => !m.binary && JSON.parse(m.data as string).type === "error"),
    );
    await waitUntilReal(() => ws.readyState === ws.CLOSED);

    await app.close();
  });

  it("streams JPEG frames, skipping byte-identical repeats (frame diffing)", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId } = await createProjectAndSession(app);

    const pageCountBefore = launchedPages.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    ws.binaryType = "arraybuffer";
    const messages = collectMessages(ws);
    await waitForOpenOrClose(ws);

    // First message is the initial JSON "url" announcement.
    await waitUntilReal(() => messages.length > 0);
    expect(messages[0].binary).toBe(false);
    expect(JSON.parse(messages[0].data as string)).toEqual({ type: "url", url: "about:blank" });

    const page = await waitForNewestPage(pageCountBefore);

    // Several capture ticks pass with unchanged content — still only one
    // binary frame (the diffing skip), not one per tick.
    await waitUntilReal(() => page.screenshotCalls >= 3);
    const binaryCountAfterIdleTicks = messages.filter((m) => m.binary).length;
    expect(binaryCountAfterIdleTicks).toBe(1);
    expect((messages.find((m) => m.binary)!.data as Buffer).toString("utf8")).toBe("frame-1");

    // Change the frame content — the next tick must send a new binary frame.
    page.frameContent = "frame-2";
    await waitUntilReal(() => messages.filter((m) => m.binary).length === 2);
    const frames = messages.filter((m) => m.binary);
    expect((frames[1].data as Buffer).toString("utf8")).toBe("frame-2");

    ws.close();
    await app.close();
  });

  it("forwards mouse/keyboard input to the page", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId } = await createProjectAndSession(app);

    const pageCountBefore = launchedPages.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    await waitForOpenOrClose(ws);
    const page = await waitForNewestPage(pageCountBefore);

    ws.send(JSON.stringify({ type: "mouse", action: "click", x: 10, y: 20, button: "left" }));
    await waitUntilReal(() => page.mouseSpy.click.mock.calls.length > 0);
    expect(page.mouseSpy.click).toHaveBeenCalledWith(10, 20, { button: "left" });

    ws.send(JSON.stringify({ type: "mouse", action: "move", x: 30, y: 40 }));
    await waitUntilReal(() => page.mouseSpy.move.mock.calls.length > 0);
    expect(page.mouseSpy.move).toHaveBeenCalledWith(30, 40);

    ws.send(JSON.stringify({ type: "mouse", action: "down", x: 5, y: 6 }));
    await waitUntilReal(() => page.mouseSpy.down.mock.calls.length > 0);
    expect(page.mouseSpy.down).toHaveBeenCalledWith({ button: "left" });

    ws.send(JSON.stringify({ type: "mouse", action: "up", button: "right", x: 0, y: 0 }));
    await waitUntilReal(() => page.mouseSpy.up.mock.calls.length > 0);
    expect(page.mouseSpy.up).toHaveBeenCalledWith({ button: "right" });

    ws.send(JSON.stringify({ type: "mouse", action: "wheel", x: 0, y: 0, deltaX: 1, deltaY: 2 }));
    await waitUntilReal(() => page.mouseSpy.wheel.mock.calls.length > 0);
    expect(page.mouseSpy.wheel).toHaveBeenCalledWith(1, 2);

    ws.send(JSON.stringify({ type: "key", action: "press", key: "Enter" }));
    await waitUntilReal(() => page.keyboardSpy.press.mock.calls.length > 0);
    expect(page.keyboardSpy.press).toHaveBeenCalledWith("Enter");

    ws.send(JSON.stringify({ type: "key", action: "down", key: "Shift" }));
    await waitUntilReal(() => page.keyboardSpy.down.mock.calls.length > 0);
    expect(page.keyboardSpy.down).toHaveBeenCalledWith("Shift");

    ws.send(JSON.stringify({ type: "key", action: "up", key: "Shift" }));
    await waitUntilReal(() => page.keyboardSpy.up.mock.calls.length > 0);
    expect(page.keyboardSpy.up).toHaveBeenCalledWith("Shift");

    ws.close();
    await app.close();
  });

  it("logs and keeps the connection open when input dispatch throws", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId } = await createProjectAndSession(app);

    const pageCountBefore = launchedPages.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    await waitForOpenOrClose(ws);
    const page = await waitForNewestPage(pageCountBefore);
    page.mouseSpy.click.mockImplementationOnce(() => {
      throw new Error("boom");
    });

    ws.send(JSON.stringify({ type: "mouse", action: "click", x: 1, y: 1 }));
    await waitUntilReal(() => page.mouseSpy.click.mock.calls.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ws.readyState).toBe(ws.OPEN);

    ws.close();
    await app.close();
  });

  it("forwards navigate/back/forward/reload to the page", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId } = await createProjectAndSession(app);

    const pageCountBefore = launchedPages.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    await waitForOpenOrClose(ws);
    const page = await waitForNewestPage(pageCountBefore);

    ws.send(JSON.stringify({ type: "navigate", url: "https://example.com" }));
    await waitUntilReal(() => page.gotoSpy.mock.calls.length > 0);
    expect(page.gotoSpy).toHaveBeenCalledWith("https://example.com");

    ws.send(JSON.stringify({ type: "back" }));
    await waitUntilReal(() => page.goBackSpy.mock.calls.length > 0);

    ws.send(JSON.stringify({ type: "forward" }));
    await waitUntilReal(() => page.goForwardSpy.mock.calls.length > 0);

    ws.send(JSON.stringify({ type: "reload" }));
    await waitUntilReal(() => page.reloadSpy.mock.calls.length > 0);

    ws.close();
    await app.close();
  });

  it("pastes clipboard text into the page via insertText", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId } = await createProjectAndSession(app);

    const pageCountBefore = launchedPages.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    await waitForOpenOrClose(ws);
    const page = await waitForNewestPage(pageCountBefore);

    ws.send(JSON.stringify({ type: "clipboard", text: "hello wörld \u{1F600}" }));
    await waitUntilReal(() => page.keyboardSpy.insertText.mock.calls.length > 0);
    expect(page.keyboardSpy.insertText).toHaveBeenCalledWith("hello wörld \u{1F600}");

    ws.close();
    await app.close();
  });

  it("rejects an oversize clipboard paste without calling insertText", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId } = await createProjectAndSession(app);

    const pageCountBefore = launchedPages.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    await waitForOpenOrClose(ws);
    const page = await waitForNewestPage(pageCountBefore);

    // Comfortably over BROWSER_CLIPBOARD_MAX_BYTES ((1 << 18) - 14) but well
    // under the WS transport's own maxPayload (1 MiB, src/plugins/
    // websocket.ts), so this exercises the route's own cap, not a transport
    // frame-size rejection.
    const oversize = "a".repeat(300_000);
    ws.send(JSON.stringify({ type: "clipboard", text: oversize }));

    // Deterministic confirmation the oversize paste never reached
    // insertText(): send a small valid one afterward and assert it's the
    // only call recorded, same pattern as the unsafe-navigate-URL test.
    ws.send(JSON.stringify({ type: "clipboard", text: "ok" }));
    await waitUntilReal(() => page.keyboardSpy.insertText.mock.calls.length > 0);
    expect(page.keyboardSpy.insertText).toHaveBeenCalledTimes(1);
    expect(page.keyboardSpy.insertText).toHaveBeenCalledWith("ok");

    ws.close();
    await app.close();
  });

  it("copy: reads the selection, replies with clipboard, then presses Control+c, in that order", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId } = await createProjectAndSession(app);

    const pageCountBefore = launchedPages.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    const messages = collectMessages(ws);
    await waitForOpenOrClose(ws);
    const page = await waitForNewestPage(pageCountBefore);
    page.selectionText = "selected text";

    let clientSawClipboard = false;
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string" && JSON.parse(event.data).type === "clipboard") {
        clientSawClipboard = true;
      }
    });

    // Blocks the actual press() call on the client having already seen the
    // clipboard reply — if dispatchInput ever presses the key before (or
    // without) sending the reply, this proves it by making the assertion
    // below observe `clientSawClipboard === false` right when press fires,
    // rather than by racing on wall-clock timing.
    page.keyboardSpy.press.mockImplementationOnce(() => waitUntilReal(() => clientSawClipboard));

    ws.send(JSON.stringify({ type: "copy" }));
    await waitUntilReal(() => page.keyboardSpy.press.mock.calls.length > 0);

    expect(page.evaluateSpy).toHaveBeenCalledTimes(1);
    expect(clientSawClipboard).toBe(true);
    expect(page.keyboardSpy.press).toHaveBeenCalledWith("Control+c");
    expect(page.callOrder).toEqual(["evaluate", "press"]);
    expect(
      messages.some((m) => !m.binary && JSON.parse(m.data as string).type === "clipboard"),
    ).toBe(true);

    ws.close();
    await app.close();
  });

  it("cut: same read-reply-press order, but presses Control+x", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId } = await createProjectAndSession(app);

    const pageCountBefore = launchedPages.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    await waitForOpenOrClose(ws);
    const page = await waitForNewestPage(pageCountBefore);
    page.selectionText = "cut me";

    let clientSawClipboard = false;
    ws.addEventListener("message", (event) => {
      if (typeof event.data === "string" && JSON.parse(event.data).type === "clipboard") {
        clientSawClipboard = true;
      }
    });
    page.keyboardSpy.press.mockImplementationOnce(() => waitUntilReal(() => clientSawClipboard));

    ws.send(JSON.stringify({ type: "cut" }));
    await waitUntilReal(() => page.keyboardSpy.press.mock.calls.length > 0);

    expect(clientSawClipboard).toBe(true);
    expect(page.keyboardSpy.press).toHaveBeenCalledWith("Control+x");
    expect(page.callOrder).toEqual(["evaluate", "press"]);

    ws.close();
    await app.close();
  });

  // #1491: the client forwards the real Ctrl/Cmd keydown before sending
  // copy/cut, and Playwright's own `press("Control+c")` would release that
  // Control on completion. These tests pin what the server does instead
  // when its tracked modifier state says one is still held.
  describe("copy/cut with a modifier still held (#1491)", () => {
    async function connect() {
      const { app, port } = await buildAndListen();
      const { sessionId } = await createProjectAndSession(app);
      const pageCountBefore = launchedPages.length;
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
      await waitForOpenOrClose(ws);
      const page = await waitForNewestPage(pageCountBefore);
      page.selectionText = "selected";
      const send = (msg: object) => ws.send(JSON.stringify(msg));
      return { app, ws, page, send };
    }

    it.each([
      ["copy", "c"],
      ["cut", "x"],
    ])("%s while Control is held presses bare %s and leaves Control down", async (type, key) => {
      const { app, ws, page, send } = await connect();

      send({ type: "key", action: "down", key: "Control" });
      await waitUntilReal(() => page.keyboardSpy.down.mock.calls.length > 0);
      send({ type });
      await waitUntilReal(() => page.keyboardSpy.press.mock.calls.length > 0);
      send({ type: "key", action: "down", key: "a" });
      await waitUntilReal(() => page.keyboardSpy.down.mock.calls.length > 1);

      expect(page.keyboardSpy.press).toHaveBeenCalledTimes(1);
      expect(page.keyboardSpy.press).toHaveBeenCalledWith(key);
      expect(page.keyboardSpy.up).not.toHaveBeenCalled();
      expect(page.keyboardSpy.down.mock.calls).toEqual([["Control"], ["a"]]);

      ws.close();
      await app.close();
    });

    it("uses the Control+c chord when Control is released while the selection read is in flight", async () => {
      const { app, ws, page, send } = await connect();

      let releaseEvaluate!: () => void;
      const gate = new Promise<void>((resolve) => (releaseEvaluate = resolve));
      page.evaluate = async (_script: string) => {
        page.evaluateSpy();
        await gate;
        return page.selectionText;
      };

      send({ type: "key", action: "down", key: "Control" });
      await waitUntilReal(() => page.keyboardSpy.down.mock.calls.length > 0);
      send({ type: "copy" });
      await waitUntilReal(() => page.evaluateSpy.mock.calls.length > 0);
      send({ type: "key", action: "up", key: "Control" });
      await waitUntilReal(() => page.keyboardSpy.up.mock.calls.length > 0);
      releaseEvaluate();
      await waitUntilReal(() => page.keyboardSpy.press.mock.calls.length > 0);

      expect(page.keyboardSpy.press).toHaveBeenCalledWith("Control+c");

      ws.close();
      await app.close();
    });

    it("lifts Meta around the Control chord and restores it afterwards", async () => {
      const { app, ws, page, send } = await connect();
      const order: string[] = [];
      page.keyboardSpy.down.mockImplementation((k: string) => void order.push(`down:${k}`));
      page.keyboardSpy.up.mockImplementation((k: string) => void order.push(`up:${k}`));
      page.keyboardSpy.press.mockImplementation((k: string) => void order.push(`press:${k}`));

      send({ type: "key", action: "down", key: "Meta" });
      await waitUntilReal(() => order.length > 0);
      send({ type: "cut" });
      await waitUntilReal(() => order.length >= 4);

      expect(order).toEqual(["down:Meta", "up:Meta", "press:Control+x", "down:Meta"]);

      ws.close();
      await app.close();
    });

    it("does not re-press Meta if it was released while the synthetic chord was in flight", async () => {
      const { app, ws, page, send } = await connect();
      const order: string[] = [];
      let finishPress!: () => void;
      const pressGate = new Promise<void>((resolve) => (finishPress = resolve));
      page.keyboardSpy.down.mockImplementation((k: string) => void order.push(`down:${k}`));
      page.keyboardSpy.up.mockImplementation((k: string) => void order.push(`up:${k}`));
      page.keyboardSpy.press.mockImplementation(async (k: string) => {
        order.push(`press:${k}`);
        await pressGate;
      });

      send({ type: "key", action: "down", key: "Meta" });
      await waitUntilReal(() => order.length > 0);
      send({ type: "copy" });
      await waitUntilReal(() => order.includes("press:Control+c"));
      send({ type: "key", action: "up", key: "Meta" });
      await waitUntilReal(() => order.filter((e) => e === "up:Meta").length > 1);
      finishPress();
      // Let the dispatch's `finally` run before asserting nothing followed.
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(order).toEqual(["down:Meta", "up:Meta", "press:Control+c", "up:Meta"]);

      ws.close();
      await app.close();
    });

    it("forgets a Control released by a chord press, so a later copy uses the full chord", async () => {
      const { app, ws, page, send } = await connect();

      send({ type: "key", action: "down", key: "Control" });
      await waitUntilReal(() => page.keyboardSpy.down.mock.calls.length > 0);
      send({ type: "key", action: "press", key: "Control+a" });
      await waitUntilReal(() => page.keyboardSpy.press.mock.calls.length > 0);
      send({ type: "copy" });
      await waitUntilReal(() => page.keyboardSpy.press.mock.calls.length > 1);

      expect(page.keyboardSpy.press.mock.calls).toEqual([["Control+a"], ["Control+c"]]);

      ws.close();
      await app.close();
    });
  });

  it("sends no clipboard reply for an empty selection, but still presses the key", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId } = await createProjectAndSession(app);

    const pageCountBefore = launchedPages.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    const messages = collectMessages(ws);
    await waitForOpenOrClose(ws);
    const page = await waitForNewestPage(pageCountBefore);
    page.selectionText = "";

    ws.send(JSON.stringify({ type: "copy" }));
    await waitUntilReal(() => page.keyboardSpy.press.mock.calls.length > 0);
    expect(page.keyboardSpy.press).toHaveBeenCalledWith("Control+c");

    // Give any (incorrect) reply a moment to arrive before asserting its
    // absence.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(
      messages.some((m) => !m.binary && JSON.parse(m.data as string).type === "clipboard"),
    ).toBe(false);

    ws.close();
    await app.close();
  });

  it("still presses the key and sends no clipboard reply when the selection read rejects", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId } = await createProjectAndSession(app);

    const pageCountBefore = launchedPages.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    const messages = collectMessages(ws);
    await waitForOpenOrClose(ws);
    const page = await waitForNewestPage(pageCountBefore);
    page.selectionText = "would have been the selection";
    // page.evaluate() can reject independently of anything the in-page
    // script itself guards against — e.g. Playwright's own "Execution
    // context was destroyed" if a navigation lands mid-copy. dispatchInput
    // must still press the key even though the read failed.
    page.evaluateSpy.mockImplementationOnce(() => {
      throw new Error("Execution context was destroyed");
    });

    ws.send(JSON.stringify({ type: "copy" }));
    await waitUntilReal(() => page.keyboardSpy.press.mock.calls.length > 0);
    expect(page.keyboardSpy.press).toHaveBeenCalledWith("Control+c");

    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(
      messages.some((m) => !m.binary && JSON.parse(m.data as string).type === "clipboard"),
    ).toBe(false);

    ws.close();
    await app.close();
  });

  describe("copy/cut with iframes (#1477)", () => {
    // Sends one copy/cut and returns what the client got back by the time the
    // key was pressed, plus the key.
    async function copyWith(frames: FakeFrame[], type = "copy") {
      const { app, port } = await buildAndListen();
      const { sessionId } = await createProjectAndSession(app);
      const pageCountBefore = launchedPages.length;
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
      const messages = collectMessages(ws);
      await waitForOpenOrClose(ws);
      const page = await waitForNewestPage(pageCountBefore);
      page.selectionText = "main selection";
      page.frames = frames;

      ws.send(JSON.stringify({ type }));
      await waitUntilReal(() => page.keyboardSpy.press.mock.calls.length > 0);
      // Give the reply (or an incorrect one) a moment to arrive.
      await new Promise((resolve) => setTimeout(resolve, 30));
      const copied = messages
        .filter((m) => !m.binary)
        .map((m) => JSON.parse(m.data as string))
        .filter((m) => m.type === "clipboard")
        .map((m) => m.text);
      const pressed = page.keyboardSpy.press.mock.calls[0][0];

      ws.close();
      await app.close();
      return { copied, pressed };
    }

    const focusedFrame = (init: Partial<FakeFrame> = {}) =>
      new FakeFrame({ focused: true, selectionText: "frame selection", ...init });
    const hangs = () => new Promise<never>(() => {});

    it.each([
      ["copy", "Control+c"],
      ["cut", "Control+x"],
    ])("%s returns the focused child frame's selection", async (type, key) => {
      const result = await copyWith([new FakeFrame(), focusedFrame()], type);
      expect(result).toEqual({ copied: ["frame selection"], pressed: key });
    });

    it.each([
      ["copy", "Control+c"],
      ["cut", "Control+x"],
    ])("%s returns a focused nested frame's selection", async (type, key) => {
      const inner = focusedFrame({ selectionText: "nested selection" });
      const result = await copyWith([focusedFrame({ frames: [inner] })], type);
      expect(result).toEqual({ copied: ["nested selection"], pressed: key });
    });

    it("does not wait for a stuck sibling at each level once one has the focus", async () => {
      const stuck = () => new FakeFrame({ evaluate: hangs });
      // Three levels of 500ms waits would overrun the 1000ms read budget.
      const inner = focusedFrame({ selectionText: "nested selection" });
      const mid = focusedFrame({ frames: [stuck(), inner] });
      const outer = focusedFrame({ frames: [stuck(), mid] });
      const result = await copyWith([stuck(), outer]);
      expect(result).toEqual({ copied: ["nested selection"], pressed: "Control+c" });
    });

    it("reads the main frame when no child frame has the focus", async () => {
      const result = await copyWith([new FakeFrame({ selectionText: "unfocused" })]);
      expect(result).toEqual({ copied: ["main selection"], pressed: "Control+c" });
    });

    it.each([
      ["rejects", () => Promise.reject(new Error("Frame was detached"))],
      ["never settles", hangs],
    ])("skips a frame whose evaluate %s", async (_name, evaluate) => {
      const broken = new FakeFrame({ evaluate });
      const result = await copyWith([broken, focusedFrame()]);
      expect(result).toEqual({ copied: ["frame selection"], pressed: "Control+c" });
    });

    it.each([
      ["rejects", () => Promise.reject(new Error("Execution context was destroyed"))],
      ["never settles", hangs],
    ])("still presses the key when the focused frame's read %s", async (_name, read) => {
      const frame = focusedFrame({
        evaluate: async (script: string) => (script === "document.hasFocus()" ? true : read()),
      });
      const result = await copyWith([frame]);
      expect(result).toEqual({ copied: [], pressed: "Control+c" });
    });
  });

  it("rejects navigation to a non-http(s) URL and sends an error", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId } = await createProjectAndSession(app);

    const pageCountBefore = launchedPages.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    const messages = collectMessages(ws);
    await waitForOpenOrClose(ws);
    const page = await waitForNewestPage(pageCountBefore);

    ws.send(JSON.stringify({ type: "navigate", url: "file:///etc/passwd" }));
    await waitUntilReal(() =>
      messages.some((m) => !m.binary && JSON.parse(m.data as string).type === "error"),
    );
    const errorMessage = messages.find(
      (m) => !m.binary && JSON.parse(m.data as string).type === "error",
    );
    expect(JSON.parse(errorMessage!.data as string).message).toContain("file:///etc/passwd");

    // Deterministic confirmation the unsafe URL never reached goto(): send a
    // safe navigate afterward and assert it's the only call recorded.
    ws.send(JSON.stringify({ type: "navigate", url: "https://example.com/safe" }));
    await waitUntilReal(() => page.gotoSpy.mock.calls.length > 0);
    expect(page.gotoSpy).toHaveBeenCalledTimes(1);
    expect(page.gotoSpy).toHaveBeenCalledWith("https://example.com/safe");

    ws.close();
    await app.close();
  });

  it("tells the panel the browser exited when its target is closed underneath it (#2672)", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId, projectId } = await createProjectAndSession(app);

    const pageCountBefore = launchedPages.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    const messages = collectMessages(ws);
    await waitForOpenOrClose(ws);
    await waitForNewestPage(pageCountBefore);

    const [managed] = app.browser.listForProject(projectId);
    await app.browser.closeTarget(managed.target);

    await waitUntilReal(() =>
      messages.some((m) => !m.binary && JSON.parse(m.data as string).type === "exited"),
    );
    ws.close();
    await app.close();
  });

  it("tells the panel the browser exited when its page crashes (#4413)", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId } = await createProjectAndSession(app);

    const pageCountBefore = launchedPages.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    const messages = collectMessages(ws);
    await waitForOpenOrClose(ws);
    const page = await waitForNewestPage(pageCountBefore);
    // The url message is sent once the socket is attached to the page.
    await waitUntilReal(() => messages.some((m) => !m.binary));

    page.emit("crash");

    await waitUntilReal(() =>
      messages.some((m) => !m.binary && JSON.parse(m.data as string).type === "exited"),
    );
    ws.close();
    await app.close();
  });

  it("sends url + title updates on navigation", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId } = await createProjectAndSession(app);

    const pageCountBefore = launchedPages.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    const messages = collectMessages(ws);
    await waitForOpenOrClose(ws);
    const page = await waitForNewestPage(pageCountBefore);
    page.titleValue = "New Title";

    ws.send(JSON.stringify({ type: "navigate", url: "https://example.com/page" }));

    await waitUntilReal(() =>
      messages.some(
        (m) =>
          !m.binary &&
          JSON.parse(m.data as string).type === "url" &&
          JSON.parse(m.data as string).url === "https://example.com/page",
      ),
    );
    await waitUntilReal(() =>
      messages.some(
        (m) =>
          !m.binary &&
          JSON.parse(m.data as string).type === "title" &&
          JSON.parse(m.data as string).title === "New Title",
      ),
    );

    ws.close();
    await app.close();
  });

  it("notifies the client when the browser disconnects", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId } = await createProjectAndSession(app);

    const pageCountBefore = launchedPages.length;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    const messages = collectMessages(ws);
    await waitForOpenOrClose(ws);
    // Waiting for the new page (rather than reading chromium.launch's
    // mock.results the instant the socket opens) is what actually
    // guarantees this launch's own call has both happened AND resolved —
    // context.newPage() inside the mock can't run until launch() itself
    // has, so by the time a new page shows up, mock.results.at(-1) is
    // guaranteed to be this launch's settled result, not a stale or
    // still-pending one.
    await waitForNewestPage(pageCountBefore);

    const browser = (await import("playwright")).chromium.launch;
    const lastBrowser = (await vi.mocked(browser).mock.results.at(-1)?.value) as FakeBrowser;
    lastBrowser.simulateCrash();

    await waitUntilReal(() =>
      messages.some((m) => !m.binary && JSON.parse(m.data as string).type === "exited"),
    );

    ws.close();
    await app.close();
  });

  it("ignores malformed and unknown control messages without crashing the connection", async () => {
    const { app, port } = await buildAndListen();
    const { sessionId } = await createProjectAndSession(app);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser/${sessionId}`);
    await waitForOpenOrClose(ws);

    ws.send("not json{{{");
    ws.send(JSON.stringify({ type: "unknown-thing" }));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(ws.readyState).toBe(ws.OPEN);

    ws.close();
    await app.close();
  });
});

// Driven directly with a fake socket: a capture that resolves on demand needs
// the frame timer on a fake clock, which a real WebSocket server can't share.
describe("attachSocketToBrowser frame capture", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  async function attach() {
    vi.useFakeTimers();
    const pending: PromiseWithResolvers<Buffer<ArrayBuffer>>[] = [];
    const page = new FakePage("about:blank");
    const screenshot = vi.spyOn(page, "screenshot").mockImplementation(() => {
      const capture = Promise.withResolvers<Buffer<ArrayBuffer>>();
      pending.push(capture);
      return capture.promise;
    });
    const managed = { page, browser: new FakeBrowser(), onClosed: () => () => {} };
    const app = {
      browser: { getOrLaunch: async () => managed },
      hasDecorator: () => false,
      config: { BROWSER_FRAMERATE: 10 },
      log: { warn: vi.fn(), error: vi.fn() },
    };
    const socket = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      send: vi.fn(),
    });
    await attachSocketToBrowser(app as never, socket as never, {
      sessionId: 1,
      target: { projectId: 1, hostId: "local", checkoutRoot: "/x", legacy: true },
    });
    socket.send.mockClear(); // the initial "url" announcement
    return { socket, screenshot, pending };
  }

  it("skips ticks while a capture is pending, then captures again", async () => {
    const { socket, screenshot, pending } = await attach();
    await vi.advanceTimersByTimeAsync(500);
    expect(screenshot).toHaveBeenCalledTimes(1);

    pending[0].resolve(Buffer.from("frame-1"));
    await vi.advanceTimersByTimeAsync(100);
    expect(socket.send).toHaveBeenCalledExactlyOnceWith(Buffer.from("frame-1"));
    expect(screenshot).toHaveBeenCalledTimes(2);
    socket.emit("close");
  });

  it("captures again after a rejected capture", async () => {
    const { socket, screenshot, pending } = await attach();
    await vi.advanceTimersByTimeAsync(100);
    pending[0].reject(new Error("navigating"));
    await vi.advanceTimersByTimeAsync(100);
    expect(screenshot).toHaveBeenCalledTimes(2);
    socket.emit("close");
  });

  it("sends nothing for a capture that resolves after close", async () => {
    const { socket, pending } = await attach();
    await vi.advanceTimersByTimeAsync(100);
    // readyState stays open, so only the close handler can stop the send.
    socket.emit("close");
    pending[0].resolve(Buffer.from("late"));
    await vi.advanceTimersByTimeAsync(100);
    expect(socket.send).not.toHaveBeenCalled();
  });
});
