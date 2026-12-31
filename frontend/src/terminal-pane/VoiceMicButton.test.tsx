// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ShareMicButton, VoiceMicButton } from "./VoiceMicButton.js";
import { fakeVoiceController } from "../test/voiceController.js";
import type { VoiceDictationController } from "../voice/useVoiceDictation.js";

// jsdom doesn't implement the Pointer Capture APIs at all — stub them once
// on Element.prototype so the component's own setPointerCapture/
// releasePointerCapture calls don't throw "not a function". This only
// verifies the component CALLS them, not that capture actually redirects
// events (jsdom's fireEvent.pointerUp always targets the element it's
// dispatched on regardless).
beforeAll(() => {
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
});

function renderButton(
  overrides: Partial<VoiceDictationController> = {},
  variant: "overlay" | "keyBar" = "overlay",
) {
  const voice = fakeVoiceController(overrides);
  render(<VoiceMicButton voice={voice} variant={variant} />);
  return voice;
}

describe("VoiceMicButton", () => {
  it("calls press on pointerdown and release on pointerup", () => {
    const props = renderButton();
    const button = screen.getByRole("button", { name: "Start dictation" });

    fireEvent.pointerDown(button, { pointerId: 1 });
    expect(props.press).toHaveBeenCalledTimes(1);

    fireEvent.pointerUp(button, { pointerId: 1 });
    expect(props.release).toHaveBeenCalledTimes(1);
  });

  it("preventDefault()s pointerdown so the terminal keeps focus", () => {
    renderButton();
    const button = screen.getByRole("button", { name: "Start dictation" });
    const event = new PointerEvent("pointerdown", { bubbles: true, cancelable: true });
    // Cast: jsdom's PointerEvent lacks a real pointerId in its constructor
    // options in this DOM lib version; setPointerCapture is stubbed above
    // regardless, so the exact value is irrelevant to this assertion.
    Object.defineProperty(event, "pointerId", { value: 1 });
    button.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  it("captures the pointer on pointerdown and releases it on pointerup", () => {
    renderButton();
    const button = screen.getByRole("button", { name: "Start dictation" });

    fireEvent.pointerDown(button, { pointerId: 7 });
    expect(button.setPointerCapture).toHaveBeenCalledWith(7);

    fireEvent.pointerUp(button, { pointerId: 7 });
    expect(button.releasePointerCapture).toHaveBeenCalledWith(7);
  });

  it("calls cancel (not release) on pointercancel — an interrupted gesture discards, never inserts", () => {
    const props = renderButton();
    const button = screen.getByRole("button", { name: "Start dictation" });

    fireEvent.pointerDown(button, { pointerId: 1 });
    fireEvent.pointerCancel(button, { pointerId: 1 });

    expect(props.cancel).toHaveBeenCalledTimes(1);
    expect(props.release).not.toHaveBeenCalled();
  });

  it("does nothing on any pointer event when disabled", () => {
    const props = renderButton({ isSecureContext: false });
    const button = screen.getByRole("button", { name: "Start dictation" });

    fireEvent.pointerDown(button, { pointerId: 1 });
    fireEvent.pointerUp(button, { pointerId: 1 });

    expect(props.press).not.toHaveBeenCalled();
    expect(props.release).not.toHaveBeenCalled();
    expect(button).toBeDisabled();
  });

  it.each([
    ["listening", "Release to insert"],
    ["latched", "Tap again to insert"],
    ["stopping", "Stopping…"],
  ] as const)("shows the whole dictation and what to do next while %s", (phase, hint) => {
    renderButton({ phase, finalText: "Add a test.", interimText: "and ren" });
    expect(screen.getByRole("button", { name: "Stop dictation" })).toBeInTheDocument();
    expect(screen.getByText(hint)).toBeInTheDocument();
    expect(screen.getByText("Add a test.")).toBeInTheDocument();
    expect(screen.getByText("and ren")).toBeInTheDocument();
  });

  it("shows that it is listening before anything was recognised", () => {
    renderButton({ phase: "listening" });
    expect(screen.getByText("Say something…")).toBeInTheDocument();
  });

  it("renders as a key-bar key in the keyBar variant", () => {
    renderButton({}, "keyBar");
    const btn = screen.getByRole("button", { name: "Start dictation" });
    expect(btn).toHaveClass("mobile-key-bar-btn");
    expect(btn).not.toHaveClass("terminal-voice-btn");
  });
});

describe("ShareMicButton", () => {
  it.each([
    ["off", "Share microphone with the CLI", "onShare"],
    ["shared", "Microphone shared — click to stop", "onStop"],
    ["sending", "Sending audio to the CLI — click to stop", "onStop"],
  ] as const)("shows the %s state and clicks through to %s", (state, name, called) => {
    const props = { onShare: vi.fn(), onStop: vi.fn() };
    render(<ShareMicButton state={state} wanted={false} right={8} {...props} />);
    const button = screen.getByRole("button", { name });
    expect(button).toHaveClass(state);
    fireEvent.click(button);
    expect(props[called]).toHaveBeenCalledTimes(1);
  });
});

describe("the microphone worklet's 16 bit conversion", () => {
  it("scales to the 16 bit range and clamps what is beyond it", async () => {
    let Processor!: new () => { process(inputs: Float32Array[][]): boolean; port: unknown };
    vi.stubGlobal(
      "AudioWorkletProcessor",
      class {
        port = { postMessage: vi.fn() };
      },
    );
    vi.stubGlobal("registerProcessor", (_name: string, ctor: typeof Processor) => {
      Processor = ctor;
    });
    const worklet = "../../public/mic-worklet.js";
    await import(/* @vite-ignore */ worklet);
    const processor = new Processor();
    const input = new Float32Array(1024);
    input.set([0, 1, -1, 2, -2, 0.5, -0.5]);

    processor.process([[input]]);

    const post = (processor.port as { postMessage: ReturnType<typeof vi.fn> }).postMessage;
    const samples = new Int16Array(post.mock.calls[0]![0] as ArrayBuffer);
    expect([...samples.slice(0, 7)]).toEqual([0, 32767, -32768, 32767, -32768, 16383, -16384]);
    vi.unstubAllGlobals();
  });
});
