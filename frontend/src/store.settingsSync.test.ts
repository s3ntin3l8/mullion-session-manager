// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useDashboardStore } from "./store/index.js";
import { __flushPendingSettingsPatchForTests } from "./store/slices/ui.js";
import { DEFAULT_SETTINGS } from "./api/index.js";
import type { AppSettings } from "./api/index.js";
import { jsonResponse } from "./test/jsonResponse.js";

// #4376 — an open dashboard picks up settings changed elsewhere.

class MockWebSocket {
  static readonly OPEN = 1;
  static readonly CLOSED = 3;
  readyState = 0;
  private listeners: Record<string, Array<(event: { data?: unknown }) => void>> = {};

  constructor() {
    sockets.push(this);
  }

  addEventListener(type: string, cb: (event: { data?: unknown }) => void) {
    (this.listeners[type] ??= []).push(cb);
  }

  close() {
    this.readyState = MockWebSocket.CLOSED;
    this.dispatch("close");
  }

  open() {
    this.readyState = MockWebSocket.OPEN;
    this.dispatch("open");
  }

  frame(kind: string) {
    this.dispatch("message", JSON.stringify({ taskId: 0, projectId: 0, kind, ts: 1 }));
  }

  private dispatch(type: string, data?: unknown) {
    for (const cb of this.listeners[type] ?? []) cb({ data });
  }
}

let sockets: MockWebSocket[] = [];

function settingsWith(autoClaimPaused: boolean, fontSize = 14): AppSettings {
  return {
    ...DEFAULT_SETTINGS,
    terminal: { ...DEFAULT_SETTINGS.terminal, fontSize },
    taskMaster: { ...DEFAULT_SETTINGS.taskMaster, autoClaimPaused },
  };
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  document.dispatchEvent(new Event("visibilitychange"));
}

const state = () => useDashboardStore.getState();

describe("settings refetch (#4376)", () => {
  let server: AppSettings;
  let reads: number;
  let taskReads: number;
  let patches: unknown[];
  // Set to hold the next responses back; each entry answers one request.
  let holdReads: boolean;
  let holdPatches: boolean;
  let heldReads: Array<() => void>;
  let heldPatches: Array<() => void>;
  let stop: (() => void) | null;

  beforeEach(() => {
    sockets = [];
    server = settingsWith(true);
    reads = 0;
    taskReads = 0;
    patches = [];
    holdReads = false;
    holdPatches = false;
    heldReads = [];
    heldPatches = [];
    stop = null;
    vi.useFakeTimers();
    vi.stubGlobal("WebSocket", MockWebSocket as unknown as typeof WebSocket);
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === "/api/tasks") taskReads++;
        if (String(input) !== "/api/settings") return Promise.resolve(jsonResponse(200, []));
        const write = init?.method === "PATCH";
        if (write) patches.push(JSON.parse(init.body as string));
        else reads++;
        // A read answers with what the server held when it was asked.
        const body = server;
        const held = write ? holdPatches : holdReads;
        if (!held) return Promise.resolve(jsonResponse(200, body));
        return new Promise<Response>((resolve) => {
          (write ? heldPatches : heldReads).push(() => resolve(jsonResponse(200, body)));
        });
      }),
    );
    useDashboardStore.setState({ settings: settingsWith(true), settingsLoaded: true });
  });

  afterEach(() => {
    stop?.();
    setVisibility("visible");
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function connect(): MockWebSocket {
    stop = state().startTasksStream();
    sockets[0].open();
    return sockets[0];
  }

  it("takes the new value on a settings frame and leaves the tasks alone", async () => {
    const socket = connect();
    server = settingsWith(false);
    socket.frame("settings");
    socket.frame("settings");
    await vi.advanceTimersByTimeAsync(300);
    expect(state().settings.taskMaster.autoClaimPaused).toBe(false);
    expect(reads).toBe(1);
    expect(taskReads).toBe(0);
    expect(patches).toEqual([]);
  });

  it("keeps a change waiting for its debounce and patches only that change", async () => {
    server = settingsWith(false);
    state().updateSettings({ terminal: { fontSize: 18 } });
    await state().refetchSettings();
    expect(state().settings.terminal.fontSize).toBe(18);
    expect(state().settings.taskMaster.autoClaimPaused).toBe(false);
    __flushPendingSettingsPatchForTests();
    expect(patches).toEqual([{ terminal: { fontSize: 18 } }]);
  });

  it("waits for a PATCH in flight before reading", async () => {
    holdPatches = true;
    state().updateSettings({ terminal: { fontSize: 18 } });
    __flushPendingSettingsPatchForTests();
    const done = state().refetchSettings();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toBe(0);
    server = settingsWith(false, 18);
    heldPatches[0]();
    await done;
    expect(state().settings.terminal.fontSize).toBe(18);
    expect(state().settings.taskMaster.autoClaimPaused).toBe(false);
  });

  it("reads again when a PATCH was sent while it was reading", async () => {
    holdReads = true;
    const done = state().refetchSettings();
    state().updateSettings({ terminal: { fontSize: 18 } });
    __flushPendingSettingsPatchForTests();
    await vi.advanceTimersByTimeAsync(0);
    holdReads = false;
    server = settingsWith(true, 18);
    heldReads[0]();
    await done;
    expect(reads).toBe(2);
    expect(state().settings.terminal.fontSize).toBe(18);
  });

  it("drops an older response that arrives after a newer one", async () => {
    holdReads = true;
    server = settingsWith(true, 15);
    const older = state().refetchSettings();
    server = settingsWith(true, 16);
    const newer = state().refetchSettings();
    heldReads[1]();
    await newer;
    heldReads[0]();
    await older;
    expect(state().settings.terminal.fontSize).toBe(16);
  });

  it("does not update the store when nothing differs", async () => {
    const listener = vi.fn();
    const unsubscribe = useDashboardStore.subscribe(listener);
    await state().refetchSettings();
    unsubscribe();
    expect(listener).not.toHaveBeenCalled();
  });

  it("keeps the identity of the parts that did not change", async () => {
    await state().hydrateSettings();
    server = settingsWith(true, 15);
    await state().refetchSettings();
    const { settings, terminalPrefs } = state();
    server = settingsWith(false, 15);
    await state().refetchSettings();
    expect(state().settings).not.toBe(settings);
    expect(state().settings.terminal).toBe(settings.terminal);
    expect(state().settings.mcpServers).toBe(settings.mcpServers);
    expect(state().terminalPrefs).toBe(terminalPrefs);
  });

  it("keeps the current settings when the read fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse(500, {})),
    );
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const before = state().settings;
    await expect(state().refetchSettings()).resolves.toBeUndefined();
    expect(state().settings).toBe(before);
    error.mockRestore();
  });

  it("reads once when the connection opens again after a drop", async () => {
    const socket = connect();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads).toBe(0);
    socket.close();
    await vi.advanceTimersByTimeAsync(500);
    sockets[1].open();
    await vi.advanceTimersByTimeAsync(300);
    expect(reads).toBe(1);
  });

  it("reads once on return when the socket reopens at the same moment", async () => {
    const socket = connect();
    setVisibility("hidden");
    socket.close();
    setVisibility("visible");
    // Reconnects at once instead of waiting out the backoff.
    expect(sockets).toHaveLength(2);
    sockets[1].open();
    await vi.advanceTimersByTimeAsync(5000);
    expect(reads).toBe(1);
  });

  it("reads once on return when the drop is only noticed afterwards", async () => {
    const socket = connect();
    setVisibility("hidden");
    setVisibility("visible");
    socket.close();
    await vi.advanceTimersByTimeAsync(500);
    sockets[1].open();
    await vi.advanceTimersByTimeAsync(5000);
    expect(reads).toBe(1);
  });

  it("reads on return to an open connection", async () => {
    connect();
    setVisibility("hidden");
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(600);
    expect(reads).toBe(1);
  });

  it("leaves a reopening on a hidden page for the return", async () => {
    const socket = connect();
    setVisibility("hidden");
    socket.close();
    await vi.advanceTimersByTimeAsync(500);
    sockets[1].open();
    await vi.advanceTimersByTimeAsync(1000);
    expect(reads).toBe(0);
    setVisibility("visible");
    await vi.advanceTimersByTimeAsync(600);
    expect(reads).toBe(1);
  });
});
