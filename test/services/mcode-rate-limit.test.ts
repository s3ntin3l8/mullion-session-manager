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

const READY = "Ready | You are working task 1678788 (GitHub issue #671) a | MCode";

/** A detector that has seen the session's first title, the way a live mcode
 * session shows one before any turn runs. A detector whose FIRST title is
 * already Failed treats that failure as pre-existing (see its own test). */
function started(): McodeRateLimitDetector {
  const detector = new McodeRateLimitDetector();
  detector.observe("", READY);
  return detector;
}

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

  it("reads a title with two status words as ambiguous, not Failed", () => {
    // The session name is free text and can itself be a status word.
    expect(mcodeTitleIsFailed("Done | Failed | MCode")).toBe(false);
    expect(mcodeTitleIsFailed("Failed | Working | MCode")).toBe(false);
  });
});

describe("McodeRateLimitDetector", () => {
  it("reports a usage-limit failure with its code", () => {
    const detector = started();
    expect(detector.observe("", WORKING)).toBeNull();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).toBe(
      "Usage limit reached. (mcode error code 42212)",
    );
  });

  it("reports a rate-limit failure", () => {
    const detector = started();
    expect(detector.observe(RATE_SCREEN, FAILED)).toBe(
      "The model provider is rate limiting requests. (mcode error code 429)",
    );
  });

  it("reports the sentence alone when no code was painted", () => {
    const detector = started();
    expect(detector.observe("Usage limit reached.\r\n", FAILED)).toBe("Usage limit reached.");
  });

  it("catches an error painted before the title flips to Failed", () => {
    const detector = started();
    expect(detector.observe(QUOTA_SCREEN, WORKING)).toBeNull();
    expect(detector.observe("", FAILED)).toBe("Usage limit reached. (mcode error code 42212)");
  });

  it("keeps an error painted before the flip across later chunks of the same turn", () => {
    const detector = started();
    expect(detector.observe("", WORKING)).toBeNull();
    expect(detector.observe(QUOTA_SCREEN, WORKING)).toBeNull();
    // A cursor show / spinner stop still under the Working title.
    expect(detector.observe("\x1b[?25h", WORKING)).toBeNull();
    expect(detector.observe("", FAILED)).toBe("Usage limit reached. (mcode error code 42212)");
  });

  it("matches a sentence the pane wrapped", () => {
    const detector = started();
    expect(detector.observe("The model provider is rate\r\nlimiting requests.\r\n", FAILED)).toBe(
      "The model provider is rate limiting requests.",
    );
  });

  it("ends the episode when the title leaves Failed, even without a Working title", () => {
    // Pins the leave-Failed reset: the next turn fails on its quota again
    // without this detector ever seeing Working (e.g. both titles landed in
    // one PTY read), and must be reported a second time.
    const detector = started();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).not.toBeNull();
    expect(detector.observe("", "Ready | session | MCode")).toBeNull();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).toBe(
      "Usage limit reached. (mcode error code 42212)",
    );
  });

  it("forgets a quota line painted before the next turn starts", () => {
    // Pins the enter-Working reset: a quota line left on screen under Done
    // must not classify the next turn's unrelated failure.
    const detector = started();
    expect(detector.observe(QUOTA_SCREEN, DONE)).toBeNull();
    expect(detector.observe("", WORKING)).toBeNull();
    expect(detector.observe(OTHER_FAILURE_SCREEN, FAILED)).toBeNull();
  });

  it("does not report a failure a session named like a status could fake", () => {
    const detector = started();
    expect(detector.observe(QUOTA_SCREEN, "Done | Failed | MCode")).toBeNull();
  });

  it("does not report a failure already showing in the first title it sees", () => {
    // A restarted server reattaches to a session whose turn failed (and was
    // reported) before this Session existed; its repaint must not re-report.
    const detector = new McodeRateLimitDetector();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).toBeNull();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).toBeNull();
    // The next turn's failure is reported as usual.
    // A new turn paints under Working (its prompt echo, the spinner).
    expect(detector.observe("", WORKING)).toBeNull();
    expect(detector.observe("\u280b Loading", WORKING)).toBeNull();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).toBe(
      "Usage limit reached. (mcode error code 42212)",
    );
  });

  it("works with a reordered title", () => {
    const detector = started();
    expect(detector.observe("", "MCode | session | Working")).toBeNull();
    expect(detector.observe(QUOTA_SCREEN, "MCode | session | Failed")).toBe(
      "Usage limit reached. (mcode error code 42212)",
    );
  });

  it("catches a sentence split across two reads", () => {
    const detector = started();
    expect(detector.observe("Usage limit ", FAILED)).toBeNull();
    expect(detector.observe("reached.\r\n", FAILED)).toBe("Usage limit reached.");
  });

  it("reports once per failed turn, however often the screen repaints", () => {
    const detector = started();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).not.toBeNull();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).toBeNull();
    expect(detector.observe("spinner", FAILED)).toBeNull();
  });

  it("reports again for the next failed turn", () => {
    const detector = started();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).not.toBeNull();
    expect(detector.observe("working on it", WORKING)).toBeNull();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).not.toBeNull();
  });

  it("leaves a failure that is not a quota or rate limit alone", () => {
    const detector = started();
    expect(detector.observe(OTHER_FAILURE_SCREEN, FAILED)).toBeNull();
  });

  it("does not report a quota line while the turn has not failed", () => {
    const detector = started();
    expect(detector.observe(QUOTA_SCREEN, DONE)).toBeNull();
    expect(detector.observe(QUOTA_SCREEN, null)).toBeNull();
  });

  it("forgets an earlier turn's quota line once a new turn runs", () => {
    const detector = started();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).not.toBeNull();
    // The next turn starts, then fails on something else.
    expect(detector.observe("", WORKING)).toBeNull();
    expect(detector.observe("\u280b Loading", WORKING)).toBeNull();
    expect(detector.observe(OTHER_FAILURE_SCREEN, FAILED)).toBeNull();
  });
});

describe("McodeRateLimitDetector, mcode 0.7.6's live failed-turn sequence (#3267)", () => {
  // Captured from a real exhausted Token Plan on 2026-12-02 (mcode 0.7.6,
  // MiniMax-M3.1-Flash): the notice is painted under Failed WITHOUT its code,
  // the title then blips Failed -> Working -> Failed with nothing painted in
  // between, and the notice is repainted with its `Code:` line.
  const FIRST_PAINT =
    "\x1b[3A\x1b[2K   \r\n\x1b[2K    \x1b[38;2;255;94;108m\u00d7 Error  Usage limit reached.\x1b[39m\r\n" +
    "\x1b[2K    \x1b[38;2;255;94;108mCheck /usage or switch provider, then resend the message. Your prompt is  \r\n" +
    "\x1b[2K    \x1b[38;2;255;94;108mpreserved.\x1b[39m\r\n";
  // A repaint that starts at the sentence (session 4800's layout) — the one
  // that used to be reported a second time.
  const REPAINT =
    "\x1b[6A\x1b[2K    \x1b[38;2;255;94;108m\u00d7 Error  Usage limit reached.\x1b[39m\r\n" +
    "\x1b[2K    \x1b[38;2;255;94;108mCode: 42212\x1b[39m\r\n" +
    "\x1b[2K    \x1b[38;2;255;94;108mCheck /usage or switch provider, then resend the message. Your prompt is  \r\n" +
    "\x1b[2K    \x1b[38;2;255;94;108mpreserved.\x1b[39m\r\n";

  it("reports the quota once across the Failed -> Working -> Failed blip", () => {
    const detector = started();
    expect(detector.observe("\u2807 Loading", WORKING)).toBeNull();
    expect(detector.observe(FIRST_PAINT, FAILED)).toBe("Usage limit reached.");
    // The PTY read split between the two retitles.
    expect(detector.observe("\x1b[?2026l", WORKING)).toBeNull();
    expect(detector.observe(REPAINT, FAILED)).toBeNull();
  });

  it("still reports the next turn's quota once Working held for a second read", () => {
    const detector = started();
    expect(detector.observe(FIRST_PAINT, FAILED)).not.toBeNull();
    expect(detector.observe("\x1b[?2026l", WORKING)).toBeNull();
    expect(detector.observe(REPAINT, FAILED)).toBeNull();
    // The user resends: prompt echo, then the spinner, all under Working.
    expect(detector.observe("\u203a reply with the single word ok", WORKING)).toBeNull();
    expect(detector.observe("\u280b Loading", WORKING)).toBeNull();
    expect(detector.observe(FIRST_PAINT, FAILED)).toBe("Usage limit reached.");
  });

  it("ignores reads that paint nothing inside the blip, however they split", () => {
    const detector = started();
    expect(detector.observe(FIRST_PAINT, FAILED)).toBe("Usage limit reached.");
    // An empty read (startup-query swallow) and a sync-output end alone.
    expect(detector.observe("", WORKING)).toBeNull();
    expect(detector.observe("\x1b[?2026l", WORKING)).toBeNull();
    expect(detector.observe("\x1b[?25l\x1b[6G", WORKING)).toBeNull();
    expect(detector.observe("\x07\x00", WORKING)).toBeNull();
    expect(detector.observe(REPAINT, FAILED)).toBeNull();
  });

  it("keeps the blip pending when the read that retitles Working carries the old screen", () => {
    const detector = started();
    expect(detector.observe("\u2807 Loading", WORKING)).toBeNull();
    // The notice's first line under Failed...
    expect(
      detector.observe("\x1b]0;" + FAILED + "\x07\u00d7 Error  Usage limit reached.\r\n", FAILED),
    ).toBe("Usage limit reached.");
    // ...then its last lines and the Working retitle in one read: that text
    // was painted under Failed, so it is not a new turn.
    const read =
      "Check /usage or switch provider, then resend the message. Your prompt is preserved.\r\n" +
      "\x1b]7501;state=working:app=mcode\x07\x1b]0;" +
      WORKING +
      "\x07";
    expect(detector.observe(read, WORKING)).toBeNull();
    expect(detector.observe(REPAINT, FAILED)).toBeNull();
  });

  // A real retry is told from the blip ONLY by what it paints under Working
  // (its prompt echo, the spinner). A retry that failed before painting
  // anything there would stay suppressed; mcode 0.7.6 always paints the echo
  // first, so do not tighten paintsText into ignoring it.
  it("reports a fast retry whose spinner and failure land in one read", () => {
    const detector = started();
    expect(detector.observe(FIRST_PAINT, FAILED)).not.toBeNull();
    expect(detector.observe("\u203a reply with the single word ok", WORKING)).toBeNull();
    expect(detector.observe("\u280b Loading" + FIRST_PAINT, FAILED)).toBe("Usage limit reached.");
  });

  it("reports a retry whose prompt echo shares the Working retitle's read", () => {
    const detector = started();
    expect(detector.observe(FIRST_PAINT, FAILED)).not.toBeNull();
    const read = "\x1b]0;" + WORKING + "\x07\u203a reply with the single word ok";
    expect(detector.observe(read, WORKING)).toBeNull();
    expect(detector.observe(FIRST_PAINT, FAILED)).toBe("Usage limit reached.");
  });

  it("ends the episode when a quick Working gives way to another status", () => {
    const detector = started();
    expect(detector.observe(QUOTA_SCREEN, FAILED)).not.toBeNull();
    expect(detector.observe("", WORKING)).toBeNull();
    expect(detector.observe("", DONE)).toBeNull();
    // The next failure's own Working retitle was lost inside a read.
    expect(detector.observe(QUOTA_SCREEN, FAILED)).toBe(
      "Usage limit reached. (mcode error code 42212)",
    );
  });

  it("keeps the blip pending across a rename that stays Working", () => {
    const detector = started();
    expect(detector.observe(FIRST_PAINT, FAILED)).not.toBeNull();
    expect(detector.observe("", WORKING)).toBeNull();
    expect(detector.observe("", "Working | renamed | MCode")).toBeNull();
    expect(detector.observe(REPAINT, FAILED)).toBeNull();
  });
});

describe("McodeRateLimitDetector.report", () => {
  it("wraps a detected quota as a rate-limit stop_failure", () => {
    const detector = started();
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
