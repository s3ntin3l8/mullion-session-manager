import type { Host, HostUpdateStatus } from "../../api/index.js";
import { api, LOCAL_HOST_ID } from "../../api/index.js";
import { cliUpdates, cliUpdateText } from "../../../../src/shared/agent-versions.js";
import { useDashboardStore } from "../../store/index.js";
import { deriveHostStatus, repairChip, type PingState } from "../../hostStatus.js";
import { formatCapacityAge, formatHostCapacityNow } from "../../hostCapacity.js";
import { formatRelativeUntil } from "../../relativeTime.js";
import { isHostUpdateRunFinished } from "../hostUpdateRunState.js";
import { showSlowInstallHint, SLOW_INSTALL_HINT, updatePhaseText } from "../updatePhaseText.js";
import { ConfirmButton } from "../../ui/ConfirmButton.js";
import { CloseIcon, HostsIcon, MoonIcon } from "../../ui/icons.js";
import { KebabMenu } from "../../ui/KebabMenu.js";
import { ListRow, SecondaryButton } from "../../ui/primitives.js";
import { HostUpdateFailure } from "./HostUpdateFailure.js";
import { HostUpdateRunStatus } from "./HostUpdateRun.js";
import { HostUpdateUnavailable } from "./HostUpdateUnavailable.js";
import { currentUpdateFailure } from "./updateFailureText.js";

/** What sessions and tasks see of the host: its role, how busy it is, its task limit. */
function hostSummary(host: Host): string {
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
function connectionText(host: Host): string | null {
  if (host.machineIdentityRevoked) return "Re-pair to reconnect the agent";
  if (host.id === LOCAL_HOST_ID || host.needsRepair || host.health === "online") return null;
  return host.paired
    ? "paired — waiting for the agent to connect"
    : "waiting for the agent to connect";
}

/** Everything on this host that needs attention, each with its hover explanation. */
function hostWarnings(host: Host, now: number, fleet: Host[]): { text: string; title?: string }[] {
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

function formatIdentityReplacementAge(iso: string, nowMs: number): string {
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

const lineStyle = { display: "block", marginTop: 4 };
const warnStyle = { color: "var(--y)" };
const smallStyle = { fontSize: "0.65625rem", color: "var(--dim)" };

export function HostRow({
  host,
  now,
  click,
  busy,
  update,
  updating,
  run,
  onUpdate,
  onDismissUpdate,
  onSettings,
  onRepair,
  onDelete,
}: {
  host: Host;
  now: number;
  /** The last Test of this host, from its settings dialog. */
  click: PingState;
  busy: boolean;
  update: HostUpdateStatus | undefined;
  updating: boolean;
  /** Runs an action on this host: `busy` meanwhile, a failure shown under the list. */
  run: (action: Promise<unknown>) => void;
  onUpdate: (force?: boolean) => void;
  onDismissUpdate: () => void;
  onSettings: () => void;
  onRepair: () => void;
  onDelete: () => void;
}) {
  const {
    hosts,
    refreshHosts,
    updateHost,
    deleteHost,
    revokeHost,
    unbindHost,
    acknowledgeHostIdentityReplacement,
  } = useDashboardStore();
  const isLocal = host.id === LOCAL_HOST_ID;
  const status = isLocal
    ? { dot: "on" as const, label: "online", color: "var(--status-success-fg)", title: undefined }
    : deriveHostStatus(host, click);
  const connection = connectionText(host);
  const warnings = hostWarnings(host, now, hosts);
  const updateFailure = currentUpdateFailure(update, updating);
  // While an update runs, or with an agent that did not come back (no version),
  // the footer says all there is.
  const updateRunning = update?.run && !isHostUpdateRunFinished(update.run);
  const outdated = update && !updateRunning && update.hostVersion && !update.upToDate;
  // Issue #2582 — the server flags a newer row as a probable duplicate of older
  // offline ones. The older rows are offered for removal, never removed by themselves.
  const duplicates = host.possibleDuplicateOf ?? [];
  const isOldDuplicate = hosts.some((h) => h.possibleDuplicateOf?.includes(host.id));
  const nameOf = (id: string) => hosts.find((h) => h.id === id)?.name ?? id;
  const reasonAt = (i: number) =>
    (host.duplicateReasons?.[i] ?? host.duplicateReason) === "machine"
      ? "same machine"
      : "same hostname";
  const menuIcon = { size: 14, style: { color: "var(--muted)" } };

  return (
    <ListRow
      testId={`host-row-${host.id}`}
      stacked
      icon={<HostsIcon size={15} />}
      dot={status.dot}
      title={isLocal ? "This machine" : host.name}
      subtitle={
        <>
          {hostSummary(host)}
          {connection && ` · ${connection}`}
          {warnings.length > 0 && (
            <span style={{ ...lineStyle, ...warnStyle }}>
              {warnings.map(({ text, title }, i) => (
                <span key={text}>
                  {i > 0 && " · "}
                  <span title={title}>{text}</span>
                </span>
              ))}
            </span>
          )}
          {duplicates.length > 0 && (
            <span style={lineStyle}>
              <span
                style={warnStyle}
                title="Older offline hosts with no sessions match this one on the same machine fingerprint or the same hostname — likely previous registrations of this agent."
              >
                Possible duplicate of{" "}
                {duplicates.map((id, i) => `${nameOf(id)} (${reasonAt(i)})`).join(", ")}
              </span>
              {duplicates.map((oldId) => (
                <span key={oldId}>
                  {" "}
                  <ConfirmButton
                    variant="neutral"
                    title={`Replace ${nameOf(oldId)} with ${host.name}: its project folders and settings move here and the old host is deleted`}
                    armedLabel="Confirm replace"
                    onConfirm={() => run(api.adoptHost(host.id, oldId).then(refreshHosts))}
                    disabled={busy}
                  >
                    Replace old host{duplicates.length > 1 && ` ${nameOf(oldId)}`}
                  </ConfirmButton>
                </span>
              ))}
            </span>
          )}
          {host.approvalPending && (
            <span data-testid={`host-approval-pending-${host.id}`} style={lineStyle}>
              <span
                style={warnStyle}
                title="This host was enrolled without an operator present and receives no work until approved."
              >
                Awaiting approval
              </span>
              {" · "}Enrolled from peer <code>{host.enrollmentPeer ?? "unknown"}</code>{" "}
              <SecondaryButton
                onClick={() => run(api.approveHost(host.id).then(refreshHosts))}
                disabled={busy}
              >
                Approve
              </SecondaryButton>{" "}
              <ConfirmButton
                className="settings-secondary-btn"
                title={`Reject ${host.name} and remove it`}
                armedLabel="Confirm reject"
                onConfirm={() => run(deleteHost(host.id))}
                disabled={busy}
              >
                Reject
              </ConfirmButton>
            </span>
          )}
          {host.recentIdentityReplacement && (
            <span data-testid={`host-identity-replaced-${host.id}`} style={lineStyle}>
              <span
                style={warnStyle}
                title="This host's machine identity was replaced in place. Re-pairing is the operator's way to replace an agent; if unexpected, revoke the identity."
              >
                Identity replaced{" "}
                {formatIdentityReplacementAge(host.recentIdentityReplacement.at, now)}
              </span>{" "}
              from peer <code>{host.recentIdentityReplacement.peer ?? "unknown"}</code>{" "}
              <SecondaryButton
                onClick={() => run(acknowledgeHostIdentityReplacement(host.id))}
                disabled={busy}
              >
                Acknowledge
              </SecondaryButton>
            </span>
          )}
        </>
      }
      footer={
        <>
          {updateFailure && <HostUpdateFailure failure={updateFailure} />}
          {update?.run && (
            <HostUpdateRunStatus
              run={update.run}
              status={update.status}
              errorShownAbove={!!updateFailure && update.run.error === update.status.error}
              onForce={() => onUpdate(true)}
              onDismiss={onDismissUpdate}
            />
          )}
          {/* A run shows the hint itself while updating, and no other of its
              lines is about installing. */}
          {update && !update.run && showSlowInstallHint(update.status) && (
            <div style={{ ...smallStyle, flexBasis: "100%" }}>{SLOW_INSTALL_HINT}</div>
          )}
        </>
      }
      trailing={
        <>
          {status.label && (
            <span style={{ ...smallStyle, color: status.color }} title={status.title}>
              {status.label}
            </span>
          )}
          {host.drained && (
            <span
              style={{ ...smallStyle, ...warnStyle }}
              title="Parked: this host takes no new work. Nothing on it is stopped."
            >
              parked
            </span>
          )}
          {outdated && (
            <>
              <span style={{ ...smallStyle, ...warnStyle }}>
                v{update.hostVersion} → v{update.primaryVersion}
              </span>
              {update.updatable ? (
                <SecondaryButton onClick={() => onUpdate()} disabled={updating}>
                  {updating
                    ? // Until the agent answers, the status is still the last failure.
                      update.status.phase === "failed"
                      ? "starting…"
                      : updatePhaseText(update.status)
                    : updateFailure
                      ? "Try again"
                      : "Update"}
                </SecondaryButton>
              ) : (
                <HostUpdateUnavailable info={update} />
              )}
            </>
          )}
          <SecondaryButton onClick={onSettings}>Settings</SecondaryButton>
          <KebabMenu
            title="More…"
            items={[
              {
                // Issue #1725 — the label says what it DOES: the host keeps
                // running and keeps its sessions.
                key: "drain",
                label: host.drained ? "Unpark host" : "Park host (take no new work)",
                icon: <MoonIcon {...menuIcon} />,
                onClick: () => run(updateHost(host.id, { drained: !host.drained })),
              },
              ...(host.channel?.bound && !host.channel.ready
                ? [
                    {
                      key: "unbind",
                      label: "Unbind channel",
                      icon: <CloseIcon {...menuIcon} />,
                      onClick: () => run(unbindHost(host.id)),
                    },
                  ]
                : []),
              ...(isLocal
                ? []
                : [
                    {
                      key: "re-pair",
                      label: "Re-pair",
                      icon: <HostsIcon {...menuIcon} />,
                      onClick: onRepair,
                      opensOverlay: true,
                    },
                    ...(host.machineIdentityRevoked
                      ? []
                      : [
                          {
                            key: "revoke",
                            label: "Revoke identity",
                            armLabel: "Click again to revoke",
                            icon: <CloseIcon {...menuIcon} />,
                            confirm: true,
                            onClick: () => run(revokeHost(host.id)),
                          },
                        ]),
                    {
                      key: "delete",
                      label: host.stale || isOldDuplicate ? "Remove stale host" : "Delete host",
                      armLabel: "Click again to delete",
                      icon: <CloseIcon size={14} />,
                      danger: true,
                      confirm: true,
                      onClick: onDelete,
                    },
                  ]),
            ]}
          />
        </>
      }
    />
  );
}
