import type { HostUpdateStatus } from "../../api/index.js";
import { formatClockTime } from "../../relativeTime.js";

/** The short reason shown in the host row. An older backend sends no code. */
function shortReason({ unavailableCode, unavailableRetryAt }: HostUpdateStatus): string {
  switch (unavailableCode) {
    case "agent-too-old":
      return "update by hand once";
    case "no-asset":
      return "release still building";
    case "github-rate-limited": {
      if (!unavailableRetryAt) return "GitHub limit, retrying soon";
      return `GitHub limit, retry at ${formatClockTime(unavailableRetryAt)}`;
    }
    case "lookup-failed":
      return "GitHub lookup failed, retrying";
    default:
      return "update unavailable";
  }
}

/**
 * Issue #4252 — why a behind agent cannot be updated from its row. A
 * disclosure, so the full reason opens by tap or keyboard, not only on hover.
 */
export function HostUpdateUnavailable({ info }: { info: HostUpdateStatus }) {
  if (!info.unavailableReason) return null;
  return (
    <details style={{ fontSize: "0.65625rem", color: "var(--dim)" }}>
      <summary style={{ cursor: "pointer", whiteSpace: "nowrap" }}>{shortReason(info)}</summary>
      {/* Capped: the row's trailing group does not shrink. */}
      <div style={{ maxWidth: "14rem", marginTop: 4 }}>{info.unavailableReason}</div>
    </details>
  );
}
