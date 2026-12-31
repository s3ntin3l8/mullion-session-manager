// @vitest-environment jsdom
import { describe, it, expect, vi, beforeAll } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { ShareMicButton, VoiceMicButton } from "./VoiceMicButton.js";
import type { VoiceMicButtonProps } from "./VoiceMicButton.js";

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

function renderButton(overrides: Partial<VoiceMicButtonProps> = {}) {
  const props: VoiceMicButtonProps = {
    phase: "idle",
    interimText: "",
    disabled: false,
    variant: "overlay",
    onPress: vi.fn(),
    onRelease: vi.fn(),
    onCancel: vi.fn(),
    ...overrides,
  };
  render(<VoiceMicButton {...props} />);
  return props;
}

describe("VoiceMicButton", () => {
  it("calls onPress on pointerdown and onRelease on pointerup", () => {
    const props = renderButton();
    const button = screen.getByRole("button", { name: "Start dictation" });

    fireEvent.pointerDown(button, { pointerId: 1 });
    expect(props.onPress).toHaveBeenCalledTimes(1);

    fireEvent.pointerUp(button, { pointerId: 1 });
    expect(props.onRelease).toHaveBeenCalledTimes(1);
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

  it("calls onCancel (not onRelease) on pointercancel — an interrupted gesture discards, never inserts", () => {
    const props = renderButton();
    const button = screen.getByRole("button", { name: "Start dictation" });

    fireEvent.pointerDown(button, { pointerId: 1 });
    fireEvent.pointerCancel(button, { pointerId: 1 });

    expect(props.onCancel).toHaveBeenCalledTimes(1);
    expect(props.onRelease).not.toHaveBeenCalled();
  });

  it("does nothing on any pointer event when disabled", () => {
    const props = renderButton({ disabled: true });
    const button = screen.getByRole("button", { name: "Start dictation" });

    fireEvent.pointerDown(button, { pointerId: 1 });
    fireEvent.pointerUp(button, { pointerId: 1 });

    expect(props.onPress).not.toHaveBeenCalled();
    expect(props.onRelease).not.toHaveBeenCalled();
    expect(button).toBeDisabled();
  });

  it("shows 'Stop dictation' and the interim chip while listening", () => {
    renderButton({ phase: "listening", interimText: "hello wor" });
    expect(screen.getByRole("button", { name: "Stop dictation" })).toBeInTheDocument();
    expect(screen.getByText("hello wor")).toBeInTheDocument();
  });

  it("hides the interim chip when there is no interim text yet", () => {
    renderButton({ phase: "listening", interimText: "" });
    expect(
      screen.queryByText(/./, { selector: ".terminal-voice-interim" }),
    ).not.toBeInTheDocument();
  });

  it("renders as a key-bar key in the keyBar variant", () => {
    renderButton({ variant: "keyBar" });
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
