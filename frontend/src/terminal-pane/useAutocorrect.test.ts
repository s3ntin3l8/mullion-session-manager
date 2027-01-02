// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Terminal } from "@xterm/xterm";
import { useDashboardStore } from "../store/index.js";
import { makeSession } from "../test/fixtures.js";
import { useAutocorrect } from "./useAutocorrect.js";

const ANDROID = "Mozilla/5.0 (Linux; Android 16; Pixel 10) Chrome/150.0 Mobile Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) Safari/604.1";

describe("useAutocorrect", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    { userAgent: ANDROID, command: "claude --model opus", expected: "on" },
    { userAgent: ANDROID, command: "pi", expected: "on" },
    { userAgent: ANDROID, command: "bash", expected: "off" },
    { userAgent: IPHONE, command: "claude", expected: "off" },
  ])("is $expected for $command on $userAgent", ({ userAgent, command, expected }) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
    useDashboardStore.setState({ sessions: [] });
    const textarea = document.createElement("textarea");
    renderHook(() => useAutocorrect({ current: { textarea } as unknown as Terminal }, 1));
    expect(textarea.getAttribute("autocorrect")).toBe("off");

    // A layout restored at page load mounts before the sessions arrive.
    act(() => useDashboardStore.setState({ sessions: [makeSession({ id: 1, command })] }));
    expect(textarea.getAttribute("autocorrect")).toBe(expected);
  });
});
