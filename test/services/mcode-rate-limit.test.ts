// mcode quota/rate-limit detection from the terminal (mcode-rate-limit.ts).
//
// The screen text below is mcode 0.7.6's own: its title map renders a
// settled failed turn as `Failed | <session> | MCode`, and its error
// formatter prints a fixed sentence for the quota and rate-limit branches,
// followed by the error code on its own line.

import { describe, it, expect } from "vitest";
import {
  McodeRateLimitDetector,
  mcodeRateLimitDetectorFor,
  mcodeTitleIsFailed,
} from "../../src/services/mcode-rate-limit.js";

const FAILED = "Failed | You are working task 1678788 (GitHub issue #671) a | MCode";
const WORKING = "Working | You are working task 1678788 (GitHub issue #671) a | MCode";
const DONE = "Done | You are working task 1678788 (GitHub issue #671) a | MCode";

// As painted: colour escapes around the sentence, the code on the next line.
const QUOTA_SCREEN =
  "\x1b[38;2;255;90;90mUsage limit reached.\r\nCode: 42212\r\n" +
  "Check /usage or switch provider, then resend the message. Your prompt is preserved.\x1b[39m\r\n";
const RATE_SCREEN =
  "\x1b[31mThe model provider is rate limiting requests.\r\nCode: 429\r\n" +
  "Wait a moment, then run /retry. Your prompt is preserved.\x1b[39m\r\n";
const OTHER_FAILURE_SCREEN =
  "\x1b[31mThe model provider is temporarily unavailable.\r\nCode: 50002\x1b[39m\r\n";

describe("mcodeTitleIsFailed", () => {
  it("matches only mcode's Failed status", () => {
    expect(mcodeTitleIsFailed(FAILED)).toBe(true);
    expect(mcodeTitleIsFailed(WORKING)).toBe(false);
    expect(mcodeTitleIsFailed("Error | Plan out 1146 | MCode")).toBe(false);
    expect(mcodeTitleIsFailed("Failed tests in src | bash")).toBe(false);
    expect(mcodeTitleIsFailed(null)).toBe(false);
  });

  it("finds the status in any segment, since mcode's title order is configurable", () => {
    expect(mcodeTitleIsFailed("MCode | You are working task 1678788 | Failed")).toBe(true);
    expect(mcodeTitleIsFailed("You are working task 1678788 | Failed")).toBe(true);
    expect(mcodeTitleIsFailed("Failed")).toBe(true);
  });
});

describe("McodeRateLimitDetector", () => {
  it("reports a usage-limit failure with its code", () => {
    const detector = new McodeRateLimitDetector();
    expect(detector.observe("", WORKING)).toBeNull();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).toBe(
      "Usage limit reached. (mcode error code 42212)",
    );
  });

  it("reports a rate-limit failure", () => {
    const detector = new McodeRateLimitDetector();
    expect(detector.observe(RATE_SCREEN, FAILED)).toBe(
      "The model provider is rate limiting requests. (mcode error code 429)",
    );
  });

  it("reports the sentence alone when no code was painted", () => {
    const detector = new McodeRateLimitDetector();
    expect(detector.observe("Usage limit reached.\r\n", FAILED)).toBe("Usage limit reached.");
  });

  it("catches an error painted before the title flips to Failed", () => {
    const detector = new McodeRateLimitDetector();
    expect(detector.observe(QUOTA_SCREEN, WORKING)).toBeNull();
    expect(detector.observe("", FAILED)).toBe("Usage limit reached. (mcode error code 42212)");
  });

  it("keeps an error painted before the flip across later chunks of the same turn", () => {
    const detector = new McodeRateLimitDetector();
    expect(detector.observe("", WORKING)).toBeNull();
    expect(detector.observe(QUOTA_SCREEN, WORKING)).toBeNull();
    // A cursor show / spinner stop still under the Working title.
    expect(detector.observe("\x1b[?25h", WORKING)).toBeNull();
    expect(detector.observe("", FAILED)).toBe("Usage limit reached. (mcode error code 42212)");
  });

  it("matches a sentence the pane wrapped", () => {
    const detector = new McodeRateLimitDetector();
    expect(detector.observe("The model provider is rate\r\nlimiting requests.\r\n", FAILED)).toBe(
      "The model provider is rate limiting requests.",
    );
  });

  it("ends the episode when the title leaves Failed, even without a Working title", () => {
    // Pins the leave-Failed reset: the next turn fails on its quota again
    // without this detector ever seeing Working (e.g. both titles landed in
    // one PTY read), and must be reported a second time.
    const detector = new McodeRateLimitDetector();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).not.toBeNull();
    expect(detector.observe("", "Ready | session | MCode")).toBeNull();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).toBe(
      "Usage limit reached. (mcode error code 42212)",
    );
  });

  it("forgets a quota line painted before the next turn starts", () => {
    // Pins the enter-Working reset: a quota line left on screen under Done
    // must not classify the next turn's unrelated failure.
    const detector = new McodeRateLimitDetector();
    expect(detector.observe(QUOTA_SCREEN, DONE)).toBeNull();
    expect(detector.observe("", WORKING)).toBeNull();
    expect(detector.observe(OTHER_FAILURE_SCREEN, FAILED)).toBeNull();
  });

  it("works with a reordered title", () => {
    const detector = new McodeRateLimitDetector();
    expect(detector.observe("", "MCode | session | Working")).toBeNull();
    expect(detector.observe(QUOTA_SCREEN, "MCode | session | Failed")).toBe(
      "Usage limit reached. (mcode error code 42212)",
    );
  });

  it("catches a sentence split across two reads", () => {
    const detector = new McodeRateLimitDetector();
    expect(detector.observe("Usage limit ", FAILED)).toBeNull();
    expect(detector.observe("reached.\r\n", FAILED)).toBe("Usage limit reached.");
  });

  it("reports once per failed turn, however often the screen repaints", () => {
    const detector = new McodeRateLimitDetector();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).not.toBeNull();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).toBeNull();
    expect(detector.observe("spinner", FAILED)).toBeNull();
  });

  it("reports again for the next failed turn", () => {
    const detector = new McodeRateLimitDetector();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).not.toBeNull();
    expect(detector.observe("working on it", WORKING)).toBeNull();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).not.toBeNull();
  });

  it("leaves a failure that is not a quota or rate limit alone", () => {
    const detector = new McodeRateLimitDetector();
    expect(detector.observe(OTHER_FAILURE_SCREEN, FAILED)).toBeNull();
  });

  it("does not report a quota line while the turn has not failed", () => {
    const detector = new McodeRateLimitDetector();
    expect(detector.observe(QUOTA_SCREEN, DONE)).toBeNull();
    expect(detector.observe(QUOTA_SCREEN, null)).toBeNull();
  });

  it("forgets an earlier turn's quota line once a new turn runs", () => {
    const detector = new McodeRateLimitDetector();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).not.toBeNull();
    // The next turn starts, then fails on something else.
    expect(detector.observe("", WORKING)).toBeNull();
    expect(detector.observe(OTHER_FAILURE_SCREEN, FAILED)).toBeNull();
  });
});

describe("McodeRateLimitDetector.report", () => {
  it("wraps a detected quota as a rate-limit stop_failure", () => {
    const detector = new McodeRateLimitDetector();
    expect(detector.report(QUOTA_SCREEN, FAILED)).toEqual({
      kind: "stop_failure",
      error: "Usage limit reached. (mcode error code 42212)",
      errorType: "rate_limit",
    });
    expect(detector.report(QUOTA_SCREEN, FAILED)).toBeNull();
  });
});

describe("mcodeRateLimitDetectorFor", () => {
  it("builds a detector for mcode only", () => {
    expect(mcodeRateLimitDetectorFor("mcode")).toBeInstanceOf(McodeRateLimitDetector);
    expect(mcodeRateLimitDetectorFor("/home/me/.minimax-code/bin/mcode -m x")).not.toBeNull();
    expect(mcodeRateLimitDetectorFor("bash")).toBeNull();
    expect(mcodeRateLimitDetectorFor("claude")).toBeNull();
  });
});
