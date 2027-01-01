import { useState } from "react";
import { useDashboardStore, LIVE_REFRESH_INTERVAL_MS } from "../../store/index.js";
import { api, ApiError, LOCAL_HOST_ID } from "../../api/index.js";
import { hasRemoteHosts } from "../../lib/hostBadge.js";
import type { Host, HostUpdateStatus } from "../../api/index.js";
import { HostConfigModal } from "../../HostConfigModal.js";
import { isHostUpdateRunFinished } from "../hostUpdateRunState.js";
import { deriveHostStatus, type PingState } from "../../hostStatus.js";
import { HOST_UPDATE_POLL_MS, useHostUpdateStatusPoll } from "../useHostUpdateStatusPoll.js";
import { usePolling } from "../../hooks/usePolling.js";
import { PlusIcon } from "../../ui/icons.js";
import { GroupHeading, SecondaryButton, StyledList } from "../../ui/primitives.js";
import { ErrorText } from "../../ui/ErrorText.js";
import { BridgesSection } from "./BridgesSection.js";
import { HostRow } from "./HostRow.js";
import { HostPairingDialog, HostPairings } from "./HostPairings.js";
import { AutomationTokensSection } from "./AutomationTokensSection.js";
import { HostHeartbeatSetting, HostStaleAfterSetting } from "../RuntimeSettings.js";
import { HostAddressSettings } from "../HostAddressSettings.js";
import { Presence } from "../../ui/Presence.js";

const NOT_TESTED: PingState = { status: "unknown", lastCheckedAtSnapshot: null };

// Mirrors the backend's IN_FLIGHT_PHASES (src/services/update-apply.ts) —
// used only to recognize "an update is already running on this host" from a
// freshly-fetched status (e.g. after a page reload mid-update), not to
// duplicate any backend logic.
const HOST_UPDATE_IN_FLIGHT_PHASES = new Set([
  "downloading",
  "installing",
  "verifying",
  "restarting",
]);

export function HostsSection({ onOpenAgents = () => {} }: { onOpenAgents?: () => void }) {
  const { hosts, refreshHosts, updateHost, deleteHost, pingHost } = useDashboardStore();

  const staleHosts = hosts.filter((host) => host.id !== LOCAL_HOST_ID && host.stale);
  const [now, setNow] = useState(Date.now);
  const [selectedStaleIds, setSelectedStaleIds] = useState<string[]>([]);
  const [removingStale, setRemovingStale] = useState(false);
  const [remainingStale, setRemainingStale] = useState<Host[]>([]);
  const [pairing, setPairing] = useState<{ host?: Host } | null>(null);
  const [settingsId, setSettingsId] = useState<string | null>(null);
  const settingsHost = hosts.find((h) => h.id === settingsId);
  const [pingStatus, setPingStatus] = useState<Record<string, PingState>>({});
  // A host that 409s on delete (still owns projects) — offers a cascade
  // retry inline instead of a second confirm dialog, since the backend's
  // own error message already names the project count.
  const [cascadePrompt, setCascadePrompt] = useState<{ id: string; message: string } | null>(null);
  // Each host's last failed action, and the hosts with one in flight.
  const [errors, setErrors] = useState<Record<string, string | null>>({});
  const [busyIds, setBusyIds] = useState<string[]>([]);
  const fail = (host: Host, err: unknown) =>
    setErrors((prev) => ({
      ...prev,
      [host.id]: `${host.name}: ${err instanceof Error ? err.message : String(err)}`,
    }));
  const clearError = (host: Host) => setErrors((prev) => ({ ...prev, [host.id]: null }));
  const run = (host: Host, action: Promise<unknown>) => {
    clearError(host);
    setBusyIds((ids) => [...ids, host.id]);
    void action
      .catch((err: unknown) => fail(host, err))
      .finally(() => setBusyIds((ids) => ids.filter((_, i) => i !== ids.indexOf(host.id))));
  };

  // Issue #647 / roadmap 7.8 — per-host update state, keyed like pingStatus.
  const [updateInfo, setUpdateInfo] = useState<Record<string, HostUpdateStatus>>({});
  const [applyingUpdate, setApplyingUpdate] = useState<Record<string, boolean>>({});

  // Issue #3574 — the update-status poll is its own hook, with a cadence
  // that follows what each host can answer: a host awaiting approval (409)
  // or with no connected agent (503) is not asked at all, or is asked with
  // a backoff, instead of every couple of seconds forever. The server's
  // answers are unchanged.
  useHostUpdateStatusPoll({
    hosts,
    applying: applyingUpdate,
    onStatus: (hostId, status) => {
      setUpdateInfo((prev) => ({ ...prev, [hostId]: status }));
      // Recognizes an update already in flight on this host (e.g. this
      // tab reloaded mid-update, or a different tab started it) so the
      // in-flight poll below picks it up instead of the row looking idle.
      if (
        (status.run && !isHostUpdateRunFinished(status.run)) ||
        HOST_UPDATE_IN_FLIGHT_PHASES.has(status.status.phase)
      ) {
        setApplyingUpdate((prev) => (prev[hostId] ? prev : { ...prev, [hostId]: true }));
      }
    },
  });

  // Polls only the hosts with an update actually running — same
  // poll-until-terminal-state shape as ServerInfoSection's own update-apply
  // poll, just fanned out per host. A transient poll failure (expected
  // during the agent's own restart step — see self-update.sh's last step)
  // is swallowed on purpose: the row keeps showing its last known phase
  // ("restarting…") rather than flashing an error for a connectivity gap
  // that's part of a normal update.
  const applyingHostIds = Object.keys(applyingUpdate).filter((id) => applyingUpdate[id]);
  usePolling(
    () => {
      for (const id of applyingHostIds) {
        api
          .getHostUpdateStatus(id)
          .then((info) => {
            setUpdateInfo((prev) => ({ ...prev, [id]: info }));
            const finished = info.run
              ? isHostUpdateRunFinished(info.run)
              : info.status.phase === "done" || info.status.phase === "failed";
            if (finished) {
              setApplyingUpdate((prev) => ({ ...prev, [id]: false }));
            }
          })
          .catch(() => {
            // See comment above — a mid-restart connectivity gap is
            // expected, not a failure.
          });
      }
    },
    HOST_UPDATE_POLL_MS,
    { enabled: applyingHostIds.length > 0, immediate: false },
  );

  const setUpdateRun = (hostId: string, run: HostUpdateStatus["run"]) =>
    setUpdateInfo((prev) =>
      prev[hostId] ? { ...prev, [hostId]: { ...prev[hostId], run } } : prev,
    );

  const applyHostUpdate = (host: Host, force = false) => {
    clearError(host);
    setApplyingUpdate((prev) => ({ ...prev, [host.id]: true }));
    api
      .applyHostUpdate(host.id, force ? { force: true } : undefined)
      .then((started) => setUpdateRun(host.id, started))
      .catch((err: unknown) => {
        setApplyingUpdate((prev) => ({ ...prev, [host.id]: false }));
        fail(host, err);
      });
  };

  // Sidebar.tsx's own mount effect already fetches `hosts` in practice
  // (it's always mounted alongside Settings), but relying on that as a
  // hidden cross-file invariant is fragile — a lone Settings render (or a
  // future change to when Sidebar mounts) would otherwise show a stale
  // list until the next mutation. This fetch is cheap; the duplication is
  // an acceptable cost for not coupling this section's correctness to
  // another file's mount order (Hermes review, PR #35).
  //
  // Also polls on LIVE_REFRESH_INTERVAL_MS (same interval Source Control's own
  // live-status effect uses) so the heartbeat-driven health dot (issue
  // #246) actually updates while this section stays open, instead of only
  // on mount/after a host mutation — matching #246's "continuously-updated
  // indicator" ask, not just a one-shot fetch.
  usePolling(
    () => {
      setNow(Date.now());
      void refreshHosts();
    },
    LIVE_REFRESH_INTERVAL_MS,
    { pauseWhenHidden: true, deps: [refreshHosts] },
  );

  // Snapshotting host.lastCheckedAt when the click *begins* (not when it
  // resolves) is what deriveHostStatus compares against later — see its
  // own doc comment for why this must be a server-issued value, never
  // Date.now().
  const testConnection = ({ id, lastCheckedAt }: Host) => {
    const settle = (status: PingState["status"]) =>
      setPingStatus((prev) => ({
        ...prev,
        [id]: { status, lastCheckedAtSnapshot: lastCheckedAt },
      }));
    settle("checking");
    pingHost(id).then(
      (online) => settle(online ? "online" : "offline"),
      () => settle("offline"),
    );
  };

  const handleDelete = async (host: Host): Promise<"deleted" | "conflict" | "error"> => {
    clearError(host);
    try {
      await deleteHost(host.id);
      return "deleted";
    } catch (err: unknown) {
      // 409 is src/routes/hosts.ts's HostHasProjectsError (still owns
      // projects) — branching on the status code rather than matching the
      // message text ("...pass ?cascade=true") keeps this from silently
      // breaking if that wording ever changes; anything else (unreachable,
      // 404) surfaces as a plain inline error instead.
      if (err instanceof ApiError && err.statusCode === 409) {
        setCascadePrompt({ id: host.id, message: err.message });
        return "conflict";
      }
      fail(host, err);
      return "error";
    }
  };

  // Stop at a conflict so every project-owning host gets the existing prompt.
  const removeStaleHosts = async (queue: Host[]) => {
    setRemovingStale(true);
    for (const [index, host] of queue.entries()) {
      const result = await handleDelete(host);
      if (result !== "deleted") {
        setRemainingStale(result === "conflict" ? queue.slice(index + 1) : []);
        setRemovingStale(false);
        return;
      }
      setSelectedStaleIds((ids) => ids.filter((id) => id !== host.id));
    }
    setRemainingStale([]);
    setRemovingStale(false);
  };

  const confirmCascadeDelete = () => {
    if (!cascadePrompt) return;
    const { id } = cascadePrompt;
    setCascadePrompt(null);
    setRemovingStale(true);
    void deleteHost(id, { cascade: true })
      .then(() => {
        setSelectedStaleIds((ids) => ids.filter((selected) => selected !== id));
        return removeStaleHosts(remainingStale);
      })
      .catch((err: unknown) => {
        const host = hosts.find((h) => h.id === id);
        if (host) fail(host, err);
        setRemainingStale([]);
        setRemovingStale(false);
      });
  };

  return (
    <>
      <GroupHeading
        title="Registered hosts"
        desc="Other machines running Mullion that this dashboard can run sessions on."
      />
      <StyledList>
        {[
          ...hosts.filter((h) => h.id === LOCAL_HOST_ID),
          ...hosts.filter((h) => h.id !== LOCAL_HOST_ID),
        ].map((host) => (
          <HostRow
            key={host.id}
            host={host}
            now={now}
            click={pingStatus[host.id] ?? NOT_TESTED}
            busy={busyIds.includes(host.id)}
            update={updateInfo[host.id]}
            updating={applyingUpdate[host.id] ?? false}
            run={(action) => run(host, action)}
            onUpdate={(force) => applyHostUpdate(host, force)}
            onDismissUpdate={() =>
              run(
                host,
                api.dismissHostUpdateRun(host.id).then(() => setUpdateRun(host.id, undefined)),
              )
            }
            onSettings={() => setSettingsId(host.id)}
            onRepair={() => setPairing({ host })}
            onDelete={() => void handleDelete(host)}
          />
        ))}
      </StyledList>

      {staleHosts.length > 0 && (
        <div style={{ marginTop: 16 }}>
          <GroupHeading
            title="Remove stale hosts"
            desc="These hosts have been offline for a long time and have no active sessions. Select the hosts you want to remove."
          />
          {staleHosts.map((host) => (
            <label key={host.id} style={{ display: "flex", gap: 8, marginBottom: 8 }}>
              <input
                type="checkbox"
                checked={selectedStaleIds.includes(host.id)}
                disabled={removingStale || !!cascadePrompt}
                onChange={(event) =>
                  setSelectedStaleIds((ids) =>
                    event.target.checked ? [...ids, host.id] : ids.filter((id) => id !== host.id),
                  )
                }
              />
              {host.name}
            </label>
          ))}
          <SecondaryButton
            disabled={
              removingStale ||
              !!cascadePrompt ||
              !staleHosts.some((host) => selectedStaleIds.includes(host.id))
            }
            onClick={() =>
              void removeStaleHosts(staleHosts.filter((host) => selectedStaleIds.includes(host.id)))
            }
          >
            {removingStale ? "Removing…" : "Remove selected hosts"}
          </SecondaryButton>
        </div>
      )}

      {cascadePrompt && (
        <div className="settings-cascade-warning">
          <span>{cascadePrompt.message}</span>
          <div style={{ display: "flex", gap: 8 }}>
            <SecondaryButton onClick={confirmCascadeDelete}>
              Delete host and its projects
            </SecondaryButton>
            <SecondaryButton
              onClick={() => {
                setCascadePrompt(null);
                setRemainingStale([]);
              }}
            >
              Cancel
            </SecondaryButton>
          </div>
        </div>
      )}
      {Object.entries(errors).map(
        ([id, message]) =>
          message && (
            <ErrorText key={id} style={{ marginTop: 8 }}>
              {message}
            </ErrorText>
          ),
      )}

      <div style={{ marginTop: 10 }}>
        <button className="settings-add-btn" onClick={() => setPairing({})}>
          <PlusIcon size={13} />
          Add host
        </button>
      </div>

      {!hasRemoteHosts(hosts) && (
        <div style={{ fontSize: "0.71875rem", color: "var(--dim)", marginTop: 10 }}>
          No remote hosts yet. Every project runs on this machine until you add one.
        </div>
      )}

      <HostPairings />

      <Presence when={pairing !== null}>
        {pairing && <HostPairingDialog host={pairing.host} onClose={() => setPairing(null)} />}
      </Presence>
      <Presence when={settingsHost !== undefined}>
        {settingsHost && (
          <HostConfigModal
            host={settingsHost}
            status={deriveHostStatus(settingsHost, pingStatus[settingsHost.id] ?? NOT_TESTED)}
            onSave={(patch) => {
              clearError(settingsHost);
              // Also under the list, for a save that fails after the dialog closed.
              return updateHost(settingsHost.id, patch).catch((err: unknown) => {
                fail(settingsHost, err);
                throw err;
              });
            }}
            onTest={() => testConnection(settingsHost)}
            onOpenAgents={onOpenAgents}
            onClose={() => setSettingsId(null)}
          />
        )}
      </Presence>

      <details className="storage-details">
        <summary>Advanced: addresses, health checks, automation tokens, SSH bridges</summary>
        <div style={{ marginTop: 16 }}>
          <HostAddressSettings />
          <HostHeartbeatSetting />
          <HostStaleAfterSetting />
        </div>
        <div style={{ marginTop: 28 }}>
          <AutomationTokensSection />
        </div>
        <div style={{ marginTop: 28 }}>
          <BridgesSection />
        </div>
      </details>
    </>
  );
}
