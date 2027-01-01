// What Settings → Hosts says about a host, on its page and in the list.
import { LOCAL_HOST_ID } from "../api/index.js";
import type { Host } from "../api/index.js";
import { cliUpdates, cliUpdateText } from "../../../src/shared/agent-versions.js";
import { MANAGED_CLIS } from "../../../src/shared/agent-clis.js";
import { formatCapacityAge, formatHostCapacityNow } from "../hostCapacity.js";
import { formatRelativeUntil } from "../relativeTime.js";
import { repairChip } from "../hostStatus.js";
import type { HostStatusDisplay } from "../hostStatus.js";
import { cliStatus } from "./cliStatus.js";
import type { ListPageEntry } from "./ListPage.js";
import { updatePhaseText } from "./updatePhaseText.js";
import { currentUpdateFailure } from "./sections/updateFailureText.js";

/** What sessions and tasks see of the host: its role, how busy it is, its task limit. */
export function hostSummary(host: Host): string {
  // "capacity unknown" is a real answer (issue #1726): a missing reading must
  // never read as "this machine is idle". An aged-out one says how old it is.
  const capacity = formatHostCapacityNow(host);
  const age = formatCapacityAge(capacity.ageMs);
  return [
    host.id === LOCAL_HOST_ID ? "Main" : host.role === "burst" ? "Burst" : "Worker",
    capacity.platform,
    ...(capacity.known
      ? [
          capacity.cores !== null && `${capacity.cores} cores`,
          capacity.load !== null && `load ${capacity.load}`,
          capacity.memory,
        ]
      : ["capacity unknown"]),
    host.maxConcurrentTasks != null && `max ${host.maxConcurrentTasks} task workers`,
  ]
    .filter(Boolean)
    .join(" · ")
    .concat(capacity.known && capacity.stale && age ? ` (reading from ${age})` : "");
}

/** Why a remote host is not connected, when no warning or status label says it. */
export function connectionText(host: Host): string | null {
  if (host.machineIdentityRevoked) return "Re-pair to reconnect the agent";
  if (host.id === LOCAL_HOST_ID || host.needsRepair || host.health === "online") return null;
  return host.paired
    ? "paired — waiting for the agent to connect"
    : "waiting for the agent to connect";
}

/** Everything on this host that needs attention, each with its hover explanation. */
export function hostWarnings(
  host: Host,
  now: number,
  fleet: Host[],
): { text: string; title?: string }[] {
  const { protocol, sessionEnv: env, leakedBrowsers = 0, stillRunningSessions = 0 } = host;
  const outdated = cliUpdates(
    host.agentVersions,
    host.latestCliVersions,
    fleet.map((other) => other.agentVersions),
  );
  const chip = repairChip(host);
  return [
    host.stale &&
      host.lastSeenAt && {
        text: `Not seen for ${Math.max(0, Math.floor((now - Date.parse(host.lastSeenAt)) / 86_400_000))} days`,
      },
    chip,
    host.unclaimed && {
      text: "Paired, never connected",
      title:
        "The pairing code was redeemed but the agent never renewed its credential or connected. Revoke the identity or remove the host.",
    },
    host.channel?.bound &&
      !host.channel.ready && {
        text: "bound to the outbound channel, not connected",
        title: "Bound to the outbound channel, but no connection is currently open.",
      },
    protocol?.incompatible && { text: "incompatible — update this host" },
    protocol &&
      !protocol.incompatible &&
      protocol.missingOperations.length > 0 && {
        text: `missing: ${protocol.missingOperations.join(", ")} — update this host`,
      },
    // Issue #2569 — launches needing one of these are refused until it is updated.
    protocol &&
      !protocol.incompatible &&
      protocol.missingLaunchOptions.length > 0 && {
        text: `launch options: ${protocol.missingLaunchOptions.join(", ")} unavailable`,
      },
    env?.interactiveResolve === "fallback" && {
      text:
        `PATH recovery fell back${env.reason ? `: ${env.reason}` : ""}` +
        (env.retryAt ? ` — will retry ${formatRelativeUntil(env.retryAt)}` : ""),
      title:
        "The interactive shell's PATH could not be recovered, so sessions on this host get only the service PATH.",
    },
    // Issue #3812 — advisory only; placement never reads it.
    outdated.length > 0 && {
      text: `CLI updates available: ${outdated.map((u) => u.agent).join(", ")}`,
      title: outdated.map(cliUpdateText).join("\n"),
    },
    leakedBrowsers > 0 && {
      text: `${leakedBrowsers} leaked browser${leakedBrowsers === 1 ? "" : "s"}`,
      title:
        "Mullion could not close these browsers when their session or worktree ended and stopped retrying. They stay running until this host's Mullion restarts.",
    },
    // Issue #4487 — killed sessions the host has not stopped yet.
    stillRunningSessions > 0 && {
      text: `${stillRunningSessions} stopped session${stillRunningSessions === 1 ? "" : "s"} still running`,
      title:
        "These sessions were ended, but this host has not stopped them yet. Mullion keeps retrying.",
    },
  ].filter((warning) => !!warning);
}

export function formatIdentityReplacementAge(iso: string, nowMs: number): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "recently";
  const seconds = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}

/** The host's agents: how many are installed, and the first one that needs something. */
export function agentSummary(host: Host, fleet: readonly Host[]): { title: string; note: string } {
  if (!host.clis) return { title: "Agents not checked yet", note: "" };
  const all = MANAGED_CLIS.map(({ bin, label }) => ({ label, ...cliStatus(host, bin, fleet) }));
  const installed = all.filter((a) => a.entry?.available).length;
  const needing = all.find((a) => a.tone === "warn");
  return {
    title: `${installed} of ${all.length} installed`,
    note: needing ? `${needing.label}: ${needing.text}` : "",
  };
}

/** The line under a host's name in the list: the worst thing about it. */
export function hostListState(
  host: Host,
  fleet: Host[],
  {
    status,
    updating,
    failed,
    now,
  }: { status: HostStatusDisplay; updating: boolean; failed: boolean; now: number },
): ListPageEntry["state"] {
  const warn = (text: string) => ({ text, tone: "warn" as const });
  const { update } = host;
  if (host.approvalPending) return warn("Awaiting approval");
  if (host.recentIdentityReplacement) return warn("Identity replaced");
  if (failed) return warn("The last action failed");
  if (updating) {
    // A run still waiting for the host reports no step of its own.
    const step = update && !["idle", "failed"].includes(update.status.phase);
    return warn(step ? updatePhaseText(update.status) : "Updating…");
  }
  if (status.label && status.label !== "online") return warn(status.label);
  if (currentUpdateFailure(update, false)) return warn("Online, Mullion update failed");
  if (update && !update.upToDate && update.hostVersion) {
    return warn("Online, Mullion update available");
  }
  const [first] = hostWarnings(host, now, fleet);
  if (first) return warn(first.text);
  return { text: host.drained ? "Online, parked" : "Online", tone: "dim" };
}
