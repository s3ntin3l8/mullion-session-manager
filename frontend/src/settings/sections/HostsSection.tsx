import { useState } from "react";
import { useDashboardStore, LIVE_REFRESH_INTERVAL_MS } from "../../store/index.js";
import { api, ApiError, LOCAL_HOST_ID } from "../../api/index.js";
import { hasRemoteHosts } from "../../lib/hostBadge.js";
import type { Host } from "../../api/index.js";
import { HostConfigModal } from "../../HostConfigModal.js";
import { isHostUpdateRunFinished } from "../hostUpdateRunState.js";
import { deriveHostStatus, type PingState } from "../../hostStatus.js";
import { usePolling } from "../../hooks/usePolling.js";
import { PlusIcon } from "../../ui/icons.js";
import {
  GroupHeading,
  NumberField,
  Row,
  SecondaryButton,
  StyledList,
} from "../../ui/primitives.js";
import { ErrorText } from "../../ui/ErrorText.js";
import { BridgesSection } from "./BridgesSection.js";
import { HostRow } from "./HostRow.js";
import { HostPairingDialog, HostPairings } from "./HostPairings.js";
import { AutomationTokensSection } from "./AutomationTokensSection.js";
import { clampSetting, settingRange } from "../../../../src/shared/settings-rules.js";
import { HostAddressSettings } from "../HostAddressSettings.js";
import { Presence } from "../../ui/Presence.js";

/** The host list's refresh interval while an update runs. */
export const HOST_UPDATE_POLL_MS = 2000;

const NOT_TESTED: PingState = { status: "unknown", lastCheckedAtSnapshot: null };

// Mirrors the backend's IN_FLIGHT_PHASES (src/services/update-apply.ts).
const HOST_UPDATE_IN_FLIGHT_PHASES = new Set([
  "downloading",
  "installing",
  "verifying",
  "restarting",
]);

const isUpdating = ({ update }: Host) =>
  !!update &&
  ((!!update.run && !isHostUpdateRunFinished(update.run)) ||
    HOST_UPDATE_IN_FLIGHT_PHASES.has(update.status.phase));

function HostStaleAfterSetting() {
  const { settings, updateSettings } = useDashboardStore();
  const [draft, setDraft] = useState<number | null>(null);
  return (
    <Row
      label="Flag offline hosts after"
      desc="Offer to remove hosts not seen for this many days. 0 never flags hosts; nothing is removed automatically."
    >
      <NumberField
        value={draft ?? settings.hosts.staleAfterDays}
        {...settingRange("hosts.staleAfterDays")}
        suffix="days"
        onChange={setDraft}
        onCommit={(value) => {
          setDraft(null);
          updateSettings({
            hosts: { staleAfterDays: clampSetting("hosts.staleAfterDays", Math.trunc(value)) },
          });
        }}
      />
    </Row>
  );
}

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

  // The hosts whose Update request is on its way: the list does not say yet.
  const [applyingUpdate, setApplyingUpdate] = useState<Record<string, boolean>>({});
  const anyUpdating = hosts.some((host) => applyingUpdate[host.id] || isUpdating(host));

  const applyHostUpdate = (host: Host, force = false) => {
    clearError(host);
    setApplyingUpdate((prev) => ({ ...prev, [host.id]: true }));
    api
      .applyHostUpdate(host.id, force ? { force: true } : undefined)
      .then(refreshHosts)
      .catch((err: unknown) => fail(host, err))
      .finally(() => setApplyingUpdate((prev) => ({ ...prev, [host.id]: false })));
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
  // indicator" ask, not just a one-shot fetch. Faster while an update runs
  // (#4990); a failed fetch keeps the last list.
  usePolling(
    () => {
      setNow(Date.now());
      void refreshHosts().catch(() => {});
    },
    anyUpdating ? HOST_UPDATE_POLL_MS : LIVE_REFRESH_INTERVAL_MS,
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
            update={host.update}
            updating={(applyingUpdate[host.id] ?? false) || isUpdating(host)}
            run={(action) => run(host, action)}
            onUpdate={(force) => applyHostUpdate(host, force)}
            onDismissUpdate={() => run(host, api.dismissHostUpdateRun(host.id).then(refreshHosts))}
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
        <summary>Advanced: addresses, offline hosts, automation tokens, SSH bridges</summary>
        <div style={{ marginTop: 16 }}>
          <HostAddressSettings />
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
