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
    { userAgent: ANDROID, hookEmits: ["turn_end"], expected: "on" },
    { userAgent: ANDROID, hookEmits: [], expected: "off" },
    { userAgent: IPHONE, hookEmits: ["turn_end"], expected: "off" },
  ])("is $expected with $hookEmits on $userAgent", ({ userAgent, hookEmits, expected }) => {
    vi.spyOn(navigator, "userAgent", "get").mockReturnValue(userAgent);
    useDashboardStore.setState({ sessions: [makeSession({ id: 1, hookEmits: [] })] });
    const textarea = document.createElement("textarea");
    renderHook(() => useAutocorrect({ current: { textarea } as unknown as Terminal }, 1));
    expect(textarea.getAttribute("autocorrect")).toBe("off");

    // The agent is known only once the session's live status arrives.
    act(() => useDashboardStore.setState({ sessions: [makeSession({ id: 1, hookEmits })] }));
    expect(textarea.getAttribute("autocorrect")).toBe(expected);
  });
});
