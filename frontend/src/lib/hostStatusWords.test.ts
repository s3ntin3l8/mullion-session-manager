// Issue #3286 — the plain-text twin of HostStatusLabel, used in SessionRow's
// aria-label so a screen reader hears the same words the label shows.
import { describe, it, expect } from "vitest";
import { hostStatusWords, PARKED_WORD } from "./hostStatusWords.js";
import { makeHost } from "../test/fixtures.js";
import { NEEDS_REPAIR_WORD } from "../hostStatus.js";

describe("hostStatusWords", () => {
  it("says the heartbeat's word", () => {
    expect(hostStatusWords(makeHost({ health: "offline" }))).toBe("unreachable");
    expect(hostStatusWords(makeHost({ health: "online" }))).toBe("online");
  });

  it("adds parked for a drained host", () => {
    expect(hostStatusWords(makeHost({ health: "offline", drained: true }))).toBe(
      "unreachable parked",
    );
  });

  it("says the same parked word HostStatusLabel renders", () => {
    expect(PARKED_WORD).toBe("parked");
    expect(
      hostStatusWords(makeHost({ health: "online", drained: true }))?.endsWith(PARKED_WORD),
    ).toBe(true);
  });

  it("says nothing for a host with no known health", () => {
    expect(
      hostStatusWords(makeHost({ health: "bogus" as unknown as "online", drained: false })),
    ).toBeNull();
  });

  // Issue #3532 / #3619 — the re-pair chip HostStatusLabel shows beside a host
  // with no machine identity reaches the accessible name too, in the order shown.
  describe("a host that needs re-pair", () => {
    it("says needs re-pair after the heartbeat's word", () => {
      const words = hostStatusWords(makeHost({ health: "offline", needsRepair: true }));
      expect(words).toContain(NEEDS_REPAIR_WORD);
      expect(words).toBe("unreachable needs re-pair");
    });

    it("says the chip alone when the heartbeat shows no word", () => {
      // A pending host with no click to report has no health label, but its
      // chip still renders, so the name must still say it.
      expect(hostStatusWords(makeHost({ health: "pending", needsRepair: true }))).toBe(
        NEEDS_REPAIR_WORD,
      );
    });

    it("keeps parked last for a drained host", () => {
      const words = hostStatusWords(
        makeHost({ health: "offline", needsRepair: true, drained: true }),
      );
      expect(words).toBe(`unreachable ${NEEDS_REPAIR_WORD} ${PARKED_WORD}`);
    });

    it("says nothing extra for a paired host", () => {
      expect(hostStatusWords(makeHost({ health: "online", needsRepair: false }))).toBe("online");
      expect(
        hostStatusWords(makeHost({ health: "offline", drained: true, needsRepair: false })),
      ).toBe("unreachable parked");
    });
  });
});
