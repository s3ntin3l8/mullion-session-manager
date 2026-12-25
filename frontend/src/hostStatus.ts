import { CHANNEL_SATURATED_REASON } from "../../src/shared/constants.js";
import type { Host } from "./api/index.js";

// Per-row connection-test state (Settings -> Hosts' "Test connection"
// button) — deliberately not part of the store's `hosts` state: it's
// ephemeral UI feedback from POST /api/hosts/:id/ping, not data about the
// host itself, same reasoning as LaunchersSection's local `copied` flag.
// lastCheckedAtSnapshot (Hermes review, PR #524, 2nd pass) is the host's
// server-issued lastCheckedAt captured when the click began — compared for
// *equality* against the current host.lastCheckedAt in deriveHostStatus,
// never against a client Date.now(). An earlier version compared the
// click's own browser-clock completion time against the server's
// lastCheckedAt, which silently breaks under clock skew between the
// user's machine and the primary (Hermes review, PR #524, 1st pass fix).
// Comparing two server-issued opaque tokens for equality has no clock to
// skew. Lives in its own module (not inline in Settings.tsx) so it can be
// unit-tested without pulling in the whole Settings component graph —
// Hermes review, PR #524, 2nd pass: this precedence logic had no direct
// test coverage.
export interface PingState {
  status: "unknown" | "checking" | "online" | "offline";
  lastCheckedAtSnapshot: string | null;
}

export interface HostStatusDisplay {
  dot: "on" | "off" | "warn" | undefined;
  label: string | null;
  color: string;
  /** Hover text that explains the label, when the label alone does not. */
  title?: string;
}

// The server sends a short reason code with a degraded host (host-heartbeat.ts's
// CHANNEL_SATURATED_REASON); this is what it means to the person reading it.
const HEALTH_REASON_TITLES: Record<string, string> = {
  [CHANNEL_SATURATED_REASON]:
    "The host's connection is up and answering, but every request slot has been busy for several checks in a row (large transfers or previews in flight). It is not marked unreachable.",
};

/** The chip text for a host that needs re-pairing (issue #3578, #3619). */
export const NEEDS_REPAIR_WORD = "needs re-pair";

/** The chip's hover: what is wrong, and what fixes it. */
export const NEEDS_REPAIR_TITLE =
  "This host has no machine identity, so it cannot connect. " +
  "Use Re-pair in the host row menu (Settings → Hosts) to pair it again.";

/**
 * The chip a host that needs re-pairing gets, and the hover that goes with it:
 * the text and the title, in one place.
 */
export interface RepairChip {
  /** The chip's visible text. */
  text: string;
  /** The chip's hover text. */
  title: string;
}

/**
 * Issue #3619 — the chip for a host with no machine identity (`needsRepair`),
 * or null for any other host.
 *
 * ONE producer for every surface that shows the chip (the Settings → Hosts
 * row, the sidebar, pane tabs and session rows, and the accessible name built
 * by hostStatusWords), so they cannot drift apart. A revoked identity is not
 * this: the server reports it as `machineIdentityRevoked`, which has its own
 * "Identity revoked" display (deriveHostStatus).
 */
export function repairChip(host: Host): RepairChip | null {
  if (host.needsRepair !== true) return null;
  return { text: NEEDS_REPAIR_WORD, title: NEEDS_REPAIR_TITLE };
}

/**
 * Issue #3619 — a remote host's label in a host picker (the project modal). A
 * host stores no address any more; what tells the operator it cannot run
 * anything yet is its identity state and whether its channel is up.
 */
export function hostOptionLabel(host: Host): string {
  if (host.needsRepair === true) return `${host.name} (${NEEDS_REPAIR_WORD})`;
  return host.health !== "online" ? `${host.name} (not connected yet)` : host.name;
}

// Issue #246 — the primary's background heartbeat sweep (host.health) is
// the preferred source of truth once it has swept a host at least once;
// the click-driven "Test" button (click) is the fallback for a host the
// poller hasn't reported on yet (health === "pending" — right after boot,
// HOST_HEARTBEAT_INTERVAL_SECONDS=0, or a newly paired host whose channel
// has not connected yet), always wins outright while a click is in flight, and
// stays authoritative after completing until a *newer* sweep has landed
// (host.lastCheckedAt no longer equals the snapshot taken when the click
// began) — otherwise a user testing a host the poller currently reports
// stale-offline-for would see their fresh result discarded immediately
// (Hermes review, PR #524).
//
// Known tradeoff (Hermes review, PR #524, 3rd pass): if a real sweep lands
// *while* the click is still in flight, host.lastCheckedAt has already
// moved past the snapshot by the time the click resolves — so the click's
// own (newer) result is immediately treated as stale and the (older)
// sweep's verdict wins instead, with no UI indication that happened.
// Self-corrects on the next sweep; not fixed here since doing so would
// need a queue/version-vector for a narrow race window.
export function deriveHostStatus(host: Host, click: PingState): HostStatusDisplay {
  if (host.machineIdentityRevoked === true) {
    return {
      dot: "off",
      label: "Identity revoked",
      color: "var(--dim)",
      title: "The agent can no longer connect. Re-pair this host to let it connect again.",
    };
  }
  if (click.status === "checking") {
    return { dot: undefined, label: "testing…", color: "var(--dim)" };
  }
  const clickIsFresh =
    click.status !== "unknown" && host.lastCheckedAt === click.lastCheckedAtSnapshot;

  if (host.health !== "pending" && !clickIsFresh) {
    // Issue #1727 / roadmap 8.13 — the wording, and the unreachable dot.
    //
    // The backend CANNOT tell a sleeping host from an unreachable one (it
    // only knows that the host did not answer), so the UI must not say
    // "offline" — which reads as "something broke". "Unreachable" says what
    // is actually knowable, and the hollow dim dot says "not there right
    // now" rather than "failed". A fleet of laptops should not look like a
    // fleet of broken machines.
    if (host.health === "online")
      return { dot: "on", label: "online", color: "var(--status-success-fg)" };
    if (host.health === "degraded") {
      // A degraded host whose channel answered but is full says why (#2702).
      const label = host.healthReason ? host.healthReason : "missed a ping";
      const title = host.healthReason ? HEALTH_REASON_TITLES[host.healthReason] : undefined;
      return { dot: "warn", label, color: "var(--y)", ...(title ? { title } : {}) };
    }
    // The "off" dot IS the hollow dim ring (.settings-status-dot.off) —
    // the same shape an idle dot uses, so no new dot value is needed.
    return {
      dot: "off",
      label: "unreachable",
      color: "var(--dim)",
      // A host with no machine identity is the one cause of "unreachable" the
      // primary can name.
      ...(host.needsRepair ? { title: `Unreachable. ${NEEDS_REPAIR_TITLE}` } : {}),
    };
  }
  if (click.status === "unknown") return { dot: undefined, label: null, color: "var(--dim)" };
  return {
    dot: click.status === "online" ? "on" : "off",
    label: click.status,
    color: click.status === "online" ? "var(--status-success-fg)" : "var(--r)",
  };
}
