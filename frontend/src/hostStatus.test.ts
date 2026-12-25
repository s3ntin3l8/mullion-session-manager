import { describe, it, expect } from "vitest";
import { CHANNEL_SATURATED_REASON } from "../../src/shared/constants.js";
import {
  deriveHostStatus,
  hostOptionLabel,
  NEEDS_REPAIR_TITLE,
  NEEDS_REPAIR_WORD,
  repairChip,
  type PingState,
} from "./hostStatus.js";
import { makeHost } from "./test/fixtures.js";

import { namedHostStatus } from "./lib/hostStatusWords.js";

const NO_CLICK: PingState = { status: "unknown", lastCheckedAtSnapshot: null };

describe("deriveHostStatus (issue #246)", () => {
  it("shows a revoked identity with recovery guidance on named hosts", () => {
    const host = makeHost({
      health: "pending",
      paired: true,
      machineIdentityRevoked: true,
      hasMachineIdentity: false,
      hasLiveMachineIdentity: false,
    });
    const display = deriveHostStatus(host, NO_CLICK);
    expect(display.label).toBe("Identity revoked");
    expect(display.title).toMatch(/agent can no longer connect/);
    expect(display.title).toMatch(/Re-pair/);
    expect(namedHostStatus(host).display).toEqual(display);
    expect(deriveHostStatus(host, { ...NO_CLICK, status: "checking" })).toEqual(display);
  });

  it.each([undefined, false])("does not call a non-revoked identity revoked (%s)", (revoked) => {
    const host = makeHost({
      health: "online",
      machineIdentityRevoked: revoked,
      hasLiveMachineIdentity: true,
    });
    expect(deriveHostStatus(host, NO_CLICK).label).toBe("online");
    expect(namedHostStatus(host).display?.label).not.toBe("Identity revoked");
  });

  it("shows nothing for a pending host with no click", () => {
    expect(deriveHostStatus(makeHost({ health: "pending" }), NO_CLICK)).toEqual({
      dot: undefined,
      label: null,
      color: "var(--dim)",
    });
  });

  it("shows green/on for an online heartbeat status", () => {
    const host = makeHost({ health: "online", lastCheckedAt: "2026-01-01T00:00:10.000Z" });
    const display = deriveHostStatus(host, NO_CLICK);
    expect(display).toEqual({ dot: "on", label: "online", color: "var(--status-success-fg)" });
  });

  it("shows amber/warn for a degraded heartbeat status", () => {
    const host = makeHost({ health: "degraded", lastCheckedAt: "2026-01-01T00:00:10.000Z" });
    const display = deriveHostStatus(host, NO_CLICK);
    expect(display).toEqual({ dot: "warn", label: "missed a ping", color: "var(--y)" });
  });

  it("carries the explanation for a saturated channel with its label (#2702)", () => {
    const host = makeHost({
      health: "degraded",
      healthReason: CHANNEL_SATURATED_REASON,
      lastCheckedAt: "2026-01-01T00:00:10.000Z",
    });
    const display = deriveHostStatus(host, { status: "unknown", lastCheckedAtSnapshot: null });
    expect(display.label).toBe(CHANNEL_SATURATED_REASON);
    expect(display.title).toMatch(/every request slot has been busy/);
  });

  it("shows a hollow 'unreachable' for an offline heartbeat status", () => {
    // Issue #1727 — the backend cannot tell a sleeping host from an
    // unreachable one, so the UI says what is knowable ("unreachable") and
    // does not dress it as a failure ("offline", in red).
    const host = makeHost({ health: "offline", lastCheckedAt: "2026-01-01T00:00:10.000Z" });
    const display = deriveHostStatus(host, NO_CLICK);
    expect(display).toEqual({ dot: "off", label: "unreachable", color: "var(--dim)" });
  });

  it("shows 'testing…' while a click is in flight, overriding a disagreeing heartbeat", () => {
    const host = makeHost({ health: "offline", lastCheckedAt: "2026-01-01T00:00:10.000Z" });
    const click: PingState = {
      status: "checking",
      lastCheckedAtSnapshot: "2026-01-01T00:00:10.000Z",
    };
    expect(deriveHostStatus(host, click)).toEqual({
      dot: undefined,
      label: "testing…",
      color: "var(--dim)",
    });
  });

  it("keeps a completed click's result even when the heartbeat disagrees, as long as no newer sweep has landed", () => {
    // The heartbeat's last sweep (t1) reported offline; the user clicked
    // Test right after and it succeeded — no sweep has run since.
    const t1 = "2026-01-01T00:00:10.000Z";
    const host = makeHost({ health: "offline", lastCheckedAt: t1 });
    const click: PingState = { status: "online", lastCheckedAtSnapshot: t1 };
    expect(deriveHostStatus(host, click)).toEqual({
      dot: "on",
      label: "online",
      color: "var(--status-success-fg)",
    });
  });

  it("lets a newer sweep supersede a completed click once lastCheckedAt advances", () => {
    const t1 = "2026-01-01T00:00:10.000Z";
    const t2 = "2026-01-01T00:00:40.000Z"; // a real sweep ran after the click completed
    const host = makeHost({ health: "offline", lastCheckedAt: t2 });
    const click: PingState = { status: "online", lastCheckedAtSnapshot: t1 };
    expect(deriveHostStatus(host, click)).toEqual({
      dot: "off",
      label: "unreachable",
      color: "var(--dim)",
    });
  });

  it("falls back to the click's own result for a still-pending host (poller hasn't swept yet)", () => {
    const host = makeHost({ health: "pending", lastCheckedAt: null });
    const click: PingState = { status: "offline", lastCheckedAtSnapshot: null };
    // The CLICK's own verdict keeps the old wording and the red — the user
    // just tested this host by hand and it did not answer. Issue #1727's
    // wording change is about the heartbeat's "we could not reach it", not
    // about an explicit, freshly-observed failure.
    expect(deriveHostStatus(host, click)).toEqual({
      dot: "off",
      label: "offline",
      color: "var(--r)",
    });
  });

  it("shows nothing for a still-pending host with no click result yet", () => {
    const host = makeHost({ health: "pending", lastCheckedAt: null });
    const click: PingState = { status: "unknown", lastCheckedAtSnapshot: null };
    expect(deriveHostStatus(host, click)).toEqual({
      dot: undefined,
      label: null,
      color: "var(--dim)",
    });
  });

  // Regression for the clock-skew bug (Hermes review, PR #524, 2nd pass):
  // an out-of-order pair of ISO timestamps (t2 "earlier" than t1 as
  // strings/Dates) must NOT flip the outcome — freshness is decided purely
  // by string equality against the click's own snapshot, never by which
  // timestamp is "newer". A magnitude-based comparison (the original,
  // buggy version compared click.completedAt >= lastCheckedAtMs) would
  // fail this the moment the two values come from different clocks.
  it("is order-independent — only equality of the two tokens matters, never which is chronologically later", () => {
    const clickToken = "2026-01-01T00:00:40.000Z";
    const earlierServerToken = "2026-01-01T00:00:10.000Z"; // "earlier" than clickToken, but different
    const host = makeHost({ health: "offline", lastCheckedAt: earlierServerToken });
    const click: PingState = { status: "online", lastCheckedAtSnapshot: clickToken };
    // Tokens differ (even though the host's is chronologically earlier) ->
    // not fresh -> heartbeat wins. A magnitude comparison would have
    // wrongly treated this as fresh since clickToken > earlierServerToken.
    expect(deriveHostStatus(host, click)).toEqual({
      dot: "off",
      label: "unreachable",
      color: "var(--dim)",
    });
  });

  // Issue #2969 / #3619 — an unreachable host with no machine identity is the
  // one case the primary can name the cause of.
  it("explains an unreachable host that needs re-pair on hover, and leaves other unreachable hosts untitled", () => {
    const repair = deriveHostStatus(makeHost({ health: "offline", needsRepair: true }), {
      status: "unknown",
      lastCheckedAtSnapshot: null,
    });
    expect(repair.label).toBe("unreachable");
    expect(repair.title).toBe(`Unreachable. ${NEEDS_REPAIR_TITLE}`);

    const plain = deriveHostStatus(makeHost({ health: "offline" }), {
      status: "unknown",
      lastCheckedAtSnapshot: null,
    });
    expect(plain.title).toBeUndefined();
  });
});

// Issue #3578 / #3619 — ONE chip for every surface that shows it: the places
// that name a host and the Settings → Hosts row.
describe("the needs re-pair chip (issue #3619)", () => {
  it("shows needs re-pair, and says what is wrong and how to fix it on hover", () => {
    const chip = repairChip(makeHost({ needsRepair: true }));
    expect(chip?.text).toBe(NEEDS_REPAIR_WORD);
    expect(chip?.text).toBe("needs re-pair");
    expect(chip?.title).toMatch(/no machine identity/);
    expect(chip?.title).toMatch(/Re-pair in the host row menu/);
    // The removed paths are no longer mentioned.
    expect(chip?.title).not.toMatch(/MULLION_AGENT_TOKEN|MULLION_PRIMARY_URL|release after/);
  });

  it("has no chip for a paired host, a revoked host, or an older primary's response", () => {
    expect(repairChip(makeHost())).toBeNull();
    expect(repairChip(makeHost({ needsRepair: false, hasLiveMachineIdentity: true }))).toBeNull();
    expect(repairChip(makeHost({ needsRepair: false, machineIdentityRevoked: true }))).toBeNull();
  });
});

// Issue #3619 — the project modal's host picker labels a host by its identity
// and channel state, not by an address.
describe("hostOptionLabel (issue #3619)", () => {
  it("names a host that needs re-pair, one not connected yet, and an online one", () => {
    expect(hostOptionLabel(makeHost({ name: "old", needsRepair: true }))).toBe(
      "old (needs re-pair)",
    );
    expect(hostOptionLabel(makeHost({ name: "new", health: "pending" }))).toBe(
      "new (not connected yet)",
    );
    expect(hostOptionLabel(makeHost({ name: "box", health: "online" }))).toBe("box");
  });
});
