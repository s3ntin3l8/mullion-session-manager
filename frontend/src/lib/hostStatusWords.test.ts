// Issue #3286 — the plain-text twin of HostStatusLabel, used in SessionRow's
// aria-label so a screen reader hears the same words the label shows.
import { describe, it, expect } from "vitest";
import { hostStatusWords, PARKED_WORD } from "./hostStatusWords.js";
import { makeHost } from "../test/fixtures.js";
import { legacyAgentLabels, NEEDS_REPAIR_WORD } from "../hostStatus.js";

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

  // Issue #3532 — the legacy chip HostStatusLabel shows beside a host on a
  // removed-soon path reaches the accessible name too, in the order shown.
  describe("a host on a legacy path", () => {
    it("says needs re-pair for a legacy agent with no token of its own", () => {
      const words = hostStatusWords(
        makeHost({ health: "online", deprecatedKind: "legacy-agent", legacyAgent: true }),
      );
      expect(words).toContain(NEEDS_REPAIR_WORD);
      expect(words).toBe("online needs re-pair");
    });

    it("says needs re-pair for a manual-token host", () => {
      const words = hostStatusWords(
        makeHost({ health: "offline", deprecatedKind: "manual-token" }),
      );
      expect(words).toContain(NEEDS_REPAIR_WORD);
      expect(words).toBe("unreachable needs re-pair");
    });

    it("says the short agent words for a legacy agent with no kind", () => {
      const host = makeHost({ health: "online", legacyAgent: true, deprecatedKind: null });
      const words = hostStatusWords(host);
      expect(words).toContain(legacyAgentLabels(host).short);
      expect(words).not.toContain(NEEDS_REPAIR_WORD);
      expect(words).toBe("online outdated agent");
    });

    it("says not registered for a legacy agent that already supports the channel", () => {
      const host = makeHost({
        health: "online",
        legacyAgent: true,
        deprecatedKind: null,
        mullionVersion: "0.3.62",
      });
      expect(legacyAgentLabels(host).short).toBe("not registered");
      expect(hostStatusWords(host)).toBe("online not registered");
    });

    it("says the chip alone when the heartbeat shows no word", () => {
      // A pending host with no click to report has no health label, but its
      // legacy chip still renders, so the name must still say it.
      expect(hostStatusWords(makeHost({ health: "pending", deprecatedKind: "manual-token" }))).toBe(
        NEEDS_REPAIR_WORD,
      );
    });

    it("keeps parked last for a drained host", () => {
      const words = hostStatusWords(
        makeHost({ health: "offline", deprecatedKind: "manual-token", drained: true }),
      );
      expect(words).toBe(`unreachable ${NEEDS_REPAIR_WORD} ${PARKED_WORD}`);
    });

    it("says nothing extra for a host on the current path", () => {
      expect(hostStatusWords(makeHost({ health: "online", deprecatedKind: null }))).toBe("online");
      expect(
        hostStatusWords(makeHost({ health: "offline", drained: true, deprecatedKind: null })),
      ).toBe("unreachable parked");
    });
  });
});
