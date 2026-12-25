import type { HostUpdateStatus } from "../../api/index.js";

export interface HostUpdateFailureText {
  reason: string;
  /** A command to run on the host, when the agent's own text is not the advice to follow. */
  command?: string;
  note?: string;
}

/**
 * Issue #4356 — why the update on offer failed, or null when there is nothing
 * to show. A failure of an older target version says nothing about
 * the update on offer now.
 */
export function currentUpdateFailure(
  info: HostUpdateStatus | undefined,
  applying: boolean,
): HostUpdateFailureText | null {
  if (!info || info.upToDate || applying) return null;
  const { phase, version, error } = info.status;
  if (phase !== "failed" || version !== info.primaryVersion) return null;
  return describeUpdateError(error);
}

/**
 * Rewords errors whose own advice is wrong. Agents already released cannot get
 * a better message by themselves, so it is worded here.
 */
export function describeUpdateError(error: string | undefined): HostUpdateFailureText {
  // Agents from 0.3.82 advise `macos-app-wrapper.sh build` for the old app
  // layout, which can leave the agent unable to start.
  if (error?.includes("Mullion Server wrapper is missing or its signature does not verify")) {
    return {
      reason:
        "This Mac still uses the old Mullion Server app. Run this in Terminal on that Mac, then grant Full Disk Access again:",
      command: "~/opt/mullion/current/deploy/install.sh --role agent ~/opt/mullion",
      note: "Adjust the path if Mullion is installed elsewhere.",
    };
  }
  return { reason: error || "unknown error" };
}
