// @vitest-environment jsdom
// Voice dictation: the hotkey's wiring to the recognizer, a completed
// dictation's paste, and the coarse-pointer case where the mic moves into
// the key bar.
//
// Split out of the former frontend/src/TerminalPane.test.tsx, which had grown
// past the file-size ceiling (scripts/max-file-lines.baseline.json). The mock
// preamble and the shared helpers now live in ./test/terminal-pane-mocks.ts
// and ./test/terminal-pane-harness.tsx.

import { describe, it, expect, vi, beforeEach } from "vitest";

// IMPORT ORDER MATTERS: the mocks module is imported BEFORE the harness.
// Vitest evaluates a test file's imports in order, and the harness pulls in
// the mocked modules (TerminalPane -> @xterm/xterm), whose vi.mock factories
// call back into the mocks module — so the mocks module has to be evaluated
// (and its exports initialized) first. See
// frontend/src/test/terminal-pane-mocks.ts's own header comment.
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

import { fireEvent, renderHook, screen, waitFor } from "@testing-library/react";
import { voiceErrorMessage } from "./voice/support.js";
import type { AppSettings, Host } from "./api/index.js";
import { act } from "react";
import { useDashboardStore } from "./store/index.js";
import { useVoiceControls } from "./lib/terminalVoiceRegistry.js";
import {
  renderPane,
  makeMinimalSession,
  fakeSocket,
  fakeWsSend,
  stubFakeWebSocket,
  getLatestTermInstance,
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

function setVoice(voicePatch: Partial<AppSettings["terminal"]["voice"]>) {
  act(() =>
    useDashboardStore.setState(({ settings: { terminal, ...settings } }) => ({
      settings: {
        ...settings,
        terminal: { ...terminal, voice: { ...terminal.voice, ...voicePatch } },
      },
    })),
  );
}

describe("TerminalPane voice dictation", () => {
  // Minimal fake, tracked by instance so a test can drive its
  // onresult/onend callbacks directly — the full restart/error/timing
  // state machine is exercised exhaustively at the hook level
  // (voice/useVoiceDictation.test.ts); what's worth covering here is only
  // the WIRING: the hotkey reaches useVoiceDictation's press()/release(),
  // and a completed dictation reaches term.paste (not term.input), with a
  // refocus.
  class FakeSpeechRecognition {
    onresult: ((event: unknown) => void) | null = null;
    onend: (() => void) | null = null;
    start = vi.fn();
    stop = vi.fn();
    abort = vi.fn();
    constructor() {
      recognitions.push(this);
    }
    // webSpeechProvider.ts reads result[0].transcript and result.isFinal.
    final(transcript: string) {
      const result = Object.assign([{ transcript }], { isFinal: true });
      act(() => this.onresult?.({ resultIndex: 0, results: [result] }));
    }
  }
  let recognitions: FakeSpeechRecognition[];

  beforeEach(() => {
    recognitions = [];
    vi.stubGlobal("SpeechRecognition", FakeSpeechRecognition);
    stubFakeWebSocket(true);
  });

  // Fires the keydown/keyup pair attachKeyConflictHandler and TerminalPane's
  // own window keyup listener are wired to (terminalKeys.ts's chord branch,
  // mountVoiceHotkey.ts), for Ctrl+Shift+<code>.
  function pressVoiceHotkey(code = "Space") {
    const handler = getLatestTermInstance().attachCustomKeyEventHandler.mock.calls.at(-1)![0] as (
      event: unknown,
    ) => boolean;
    const keys = { code, key: code, ctrlKey: true, shiftKey: true, cancelable: true };
    const event = new KeyboardEvent("keydown", keys);
    let swallowed = false;
    act(() => void (swallowed = !handler(event)));
    return swallowed && event.defaultPrevented;
  }

  function releaseVoiceHotkey(code = "Space") {
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keyup", { code }));
    });
  }

  it("starts recognition on the hotkey and swallows it, but not when the hotkey setting is off", () => {
    renderPane();
    // Patched AFTER renderPane() (not before) since renderPane() itself
    // unconditionally overwrites the whole settings object — the
    // settings-sync effect's own [terminalSettings] dep is what re-attaches
    // the key handler with the updated getVoiceChord getter.
    setVoice({ hotkeyEnabled: false });
    pressVoiceHotkey();
    expect(recognitions).toHaveLength(0);

    setVoice({ hotkeyEnabled: true });
    expect(pressVoiceHotkey()).toBe(true);
    expect(recognitions).toHaveLength(1);
    expect(recognitions[0]!.start).toHaveBeenCalledTimes(1);
  });

  it("a rebound hotkey (#1119) starts on its own chord and releases on its own code, not the old default's", () => {
    renderPane();
    setVoice({ hotkey: "Ctrl+Shift+Comma" });

    // The OLD default chord must no longer start dictation at all.
    pressVoiceHotkey("Space");
    expect(recognitions).toHaveLength(0);

    pressVoiceHotkey("Comma");
    const recognition = recognitions[0]!;
    expect(recognition.start).toHaveBeenCalledTimes(1);

    // The held code is captured at press time, so the OLD default's keyup is
    // not the release: the next press still belongs to the same hold and
    // stops nothing.
    releaseVoiceHotkey("Space");
    pressVoiceHotkey("Comma");
    expect(recognition.stop).not.toHaveBeenCalled();

    // The configured code's keyup IS the release — quick, so it latches, and
    // the second press on the same chord is what stops it.
    releaseVoiceHotkey("Comma");
    expect(recognition.stop).not.toHaveBeenCalled();
    pressVoiceHotkey("Comma");
    expect(recognition.stop).toHaveBeenCalledTimes(1);
  });

  // Tap-to-latch, not hold-then-release: a hold is classified by wall-clock
  // time (pushToTalk.ts), which a synchronous test can't land on reliably.
  // The blur case is TerminalPane's own phase-driven effect: a latched
  // dictation has no hold whose keyup could ever stop it.
  it.each([
    ["a second tap", () => void pressVoiceHotkey()],
    ["the tab losing focus", () => act(() => void window.dispatchEvent(new Event("blur")))],
  ])(
    "%s ends a tapped dictation: one term.paste (not term.input), and a refocus",
    async (_, end) => {
      renderPane();
      const term = getLatestTermInstance();
      term.focus.mockClear();

      pressVoiceHotkey();
      releaseVoiceHotkey();
      const recognition = recognitions[0]!;
      recognition.final("add a test for the parser");
      expect(recognition.stop).not.toHaveBeenCalled(); // latched, not stopped

      end();
      expect(recognition.stop).toHaveBeenCalledTimes(1);
      expect(recognition.abort).not.toHaveBeenCalled(); // inserts, never discards
      act(() => recognition.onend?.());

      await waitFor(() => expect(term.paste).toHaveBeenCalledWith("add a test for the parser "));
      expect(term.input).not.toHaveBeenCalledWith("add a test for the parser ");
      expect(term.focus).toHaveBeenCalled();
    },
  );

  it("turning off 'Enable dictation' mid-hold aborts the recognizer and discards the buffer — never inserts", () => {
    renderPane();
    pressVoiceHotkey();
    const recognition = recognitions[0]!;
    recognition.final("should never reach the prompt");

    setVoice({ enabled: false });

    expect(recognition.abort).toHaveBeenCalledTimes(1);
    act(() => recognition.onend?.());
    expect(getLatestTermInstance().paste).not.toHaveBeenCalled();
    // The mic button unmounts along with it — nothing left visible to
    // interact with.
    expect(screen.queryByRole("button", { name: /dictation/i })).not.toBeInTheDocument();
  });

  it("publishes its controls for the key bar instead of rendering the floating mic on a coarse pointer", () => {
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: query === "(pointer: coarse)",
        media: query,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    );
    const { unmount } = renderPane();
    expect(document.querySelector(".terminal-voice-btn")).toBeNull();

    const { result } = renderHook(() => useVoiceControls(1));
    expect(result.current!.phase).toBe("idle");
    act(() => result.current!.press());
    expect(result.current!.phase).toBe("listening");
    recognitions[0]!.final("add a test");
    expect(result.current!.finalText).toBe("add a test");
    act(() => result.current!.cancel());

    unmount();
    expect(result.current).toBeUndefined();
  });
});

describe("TerminalPane sharing the microphone with the CLI", () => {
  const trackStop = vi.fn();
  const contextClose = vi.fn(() => Promise.resolve());
  let trackEnded: () => void;
  let getUserMedia: ReturnType<typeof vi.fn>;
  let port: { onmessage: ((event: { data: ArrayBuffer }) => void) | null };
  const stream = {
    getTracks: () => [{ stop: trackStop }],
    getAudioTracks: () => [
      { addEventListener: (_: string, end: () => void) => (trackEnded = end) },
    ],
  };

  beforeEach(() => {
    trackStop.mockClear();
    contextClose.mockClear();
    getUserMedia = vi.fn(() => Promise.resolve(stream));
    vi.stubGlobal("isSecureContext", true);
    vi.stubGlobal("navigator", { ...navigator, mediaDevices: { getUserMedia } });
    vi.stubGlobal(
      "AudioContext",
      vi.fn(function () {
        return {
          audioWorklet: { addModule: () => Promise.resolve() },
          createMediaStreamSource: () => ({ connect: vi.fn() }),
          resume: () => Promise.resolve(),
          close: contextClose,
        };
      }),
    );
    vi.stubGlobal(
      "AudioWorkletNode",
      vi.fn(function () {
        port = { onmessage: null };
        return { port, connect: vi.fn() };
      }),
    );
  });

  interface Conditions {
    command?: string;
    platform?: string;
    setting?: boolean;
  }

  function renderShareable({
    command = "claude",
    platform = "linux",
    setting = true,
  }: Conditions = {}) {
    stubFakeWebSocket(true);
    const view = renderPane();
    act(() =>
      useDashboardStore.setState({
        sessions: [makeMinimalSession({ command, resolvedHostId: "local" })],
        hosts: [{ id: "local", platform } as Host],
      }),
    );
    setVoice({ hostMicrophone: setting });
    return view;
  }

  const shareButton = () => screen.queryByRole("button", { name: /microphone|sending audio/i });

  async function share() {
    await act(async () => {
      fireEvent.click(shareButton()!);
    });
  }

  function serverSays(message: Record<string, unknown>) {
    act(() => {
      for (const handler of fakeSocket._messageHandlers) handler({ data: JSON.stringify(message) });
    });
  }

  const audio = () => port.onmessage?.({ data: new Int16Array([1, -1]).buffer });
  const sent = () =>
    fakeWsSend.mock.calls
      .map(([data]) => data)
      .filter((data) => typeof data === "string" && data.includes('"microphone-'))
      .map((data) => JSON.parse(data as string) as Record<string, unknown>);

  it("sends audio only while the server says recording", async () => {
    renderShareable();
    await share();
    audio();
    expect(sent()).toEqual([{ type: "microphone-share", on: true }]);

    serverSays({ type: "microphone", state: "recording" });
    expect(screen.getByRole("button", { name: /^Sending audio/ })).toBeInTheDocument();
    audio();
    expect(sent().at(-1)).toEqual({ type: "microphone-audio", b64: "AQD//w==" });

    serverSays({ type: "microphone", state: "idle" });
    audio();
    expect(sent()).toHaveLength(2);
    expect(trackStop).not.toHaveBeenCalled();
  });

  it.each<[string, (view: ReturnType<typeof renderShareable>) => void]>([
    ["a click", () => fireEvent.click(shareButton()!)],
    ["the pane closing", (view) => view.unmount()],
    ["the session ending", () => serverSays({ type: "exited" })],
    ["the track ending", () => act(() => trackEnded())],
    ["the setting turned off", () => setVoice({ hostMicrophone: false })],
  ])("releases the microphone on %s", async (_, end) => {
    const view = renderShareable();
    await share();
    serverSays({ type: "microphone", state: "recording" });

    end(view);
    audio();

    expect(trackStop).toHaveBeenCalled();
    expect(contextClose).toHaveBeenCalled();
    expect(sent().filter((m) => m.type === "microphone-audio")).toEqual([]);
  });

  it("releases it on a socket close and does not share again after the reconnect", async () => {
    renderShareable();
    const { settings } = useDashboardStore.getState();
    const terminal = { ...settings.terminal, reconnect: { enabled: true, maxAttempts: 5 } };
    act(() => useDashboardStore.setState({ settings: { ...settings, terminal } }));
    await share();
    const closed = fakeSocket;
    stubFakeWebSocket(true);
    act(() => closed._closeHandlers.forEach((h) => h({})));
    await vi.waitFor(() => expect(fakeSocket._openHandlers).not.toHaveLength(0));
    act(() => fakeSocket._openHandlers.forEach((h) => h()));
    audio();
    expect(trackStop).toHaveBeenCalled();
    expect(sent()).toEqual([]);
    expect(shareButton()).toHaveAccessibleName("Share microphone with the CLI");
  });

  it("releases a microphone granted after the pane closed", async () => {
    let grant!: (value: unknown) => void;
    getUserMedia.mockReturnValue(new Promise((resolve) => (grant = resolve)));
    const view = renderShareable();
    await share();

    view.unmount();
    await act(async () => grant(stream));

    expect(trackStop).toHaveBeenCalled();
    expect(sent()).toEqual([]);
  });

  it("asks for the microphone only on a click of the 'wanted' message's action", async () => {
    renderShareable();
    serverSays({ type: "microphone", state: "wanted" });
    expect(screen.getByText(/start its dictation again/)).toBeInTheDocument();
    expect(getUserMedia).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Share microphone" }));
    });

    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/start its dictation again/)).not.toBeInTheDocument();
  });

  it("shows the existing message for a denied permission", async () => {
    getUserMedia.mockRejectedValue(new DOMException("no", "NotAllowedError"));
    renderShareable();
    await share();
    expect(screen.getByRole("alert")).toHaveTextContent(voiceErrorMessage("permission-denied"));
    expect(sent()).toEqual([]);
  });

  it.each<[string, Conditions, boolean]>([
    ["the setting is off", { setting: false }, true],
    ["another CLI", { command: "codex" }, true],
    ["a host that is not Linux", { platform: "darwin" }, true],
    ["an insecure origin", {}, false],
  ])("has no share button with %s", (_, conditions, secure) => {
    vi.stubGlobal("isSecureContext", secure);
    renderShareable(conditions);
    expect(shareButton()).not.toBeInTheDocument();
  });
});
