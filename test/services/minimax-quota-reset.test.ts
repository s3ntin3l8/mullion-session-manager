// #3266 / #3267 — what an exhausted MiniMax Token Plan tells Mullion about
// its reset: nothing. Captured live on 2026-12-02 with the plan exhausted,
// through both CLIs that default to MiniMax here (see docs/agent-hooks.md,
// "MiniMax Token Plan quota"). Neither failure states a reset time or
// duration, so the reset chain readRateLimitReset runs over a stop_failure's
// `error` (rate-limit-reset.ts) must come back null: the task gets the grace
// window, not a park. These pin that the chain does not mistake the error
// codes (42212, 2056) for a time.

import { describe, it, expect } from "vitest";
import { parseCodexResetTime } from "../../src/services/codex-reset-time.js";
import { parseRelativeResetDuration } from "../../src/services/relative-reset-duration.js";

const AT = new Date("2026-12-02T22:34:43.902Z");

const CAPTURED = {
  // mcode 0.7.6: McodeRateLimitDetector's stop_failure `error`, both shapes
  // it produced (the code is painted only on the repaint).
  mcodeSentence: "Usage limit reached.",
  mcodeWithCode: "Usage limit reached. (mcode error code 42212)",
  // opencode 2.4.1 (minimax-coding-plan provider): the plugin's stop_failure
  // `error`, MiniMax's own text verbatim.
  opencode:
    "Token Plan usage limit reached: Upgrade your Token Plan or purchase Credits for more usage. (2056)",
};

describe("MiniMax Token Plan quota messages carry no reset", () => {
  for (const [source, message] of Object.entries(CAPTURED)) {
    it(`reads no reset from the ${source} message`, () => {
      expect(parseCodexResetTime(message, AT)).toBeNull();
      expect(parseRelativeResetDuration(message, AT)).toBeNull();
    });
  }
});
