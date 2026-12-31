import { vi } from "vitest";
import type { VoiceDictationController } from "../voice/useVoiceDictation.js";

export function fakeVoiceController(
  overrides: Partial<VoiceDictationController> = {},
): VoiceDictationController {
  return {
    phase: "idle",
    finalText: "",
    interimText: "",
    error: null,
    isSupported: true,
    isSecureContext: true,
    press: vi.fn(),
    release: vi.fn(),
    cancel: vi.fn(),
    forceStop: vi.fn(),
    ...overrides,
  };
}
