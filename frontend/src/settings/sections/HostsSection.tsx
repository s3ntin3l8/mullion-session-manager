import { useState } from "react";
import { useDashboardStore, LIVE_REFRESH_INTERVAL_MS } from "../../store/index.js";
import { api, ApiError, LOCAL_HOST_ID } from "../../api/index.js";
import { hasRemoteHosts } from "../../lib/hostBadge.js";
import type { Host } from "../../api/index.js";
import { isHostUpdateRunFinished } from "../hostUpdateRunState.js";
import { deriveHostStatus, type PingState } from "../../hostStatus.js";
import { usePolling } from "../../hooks/usePolling.js";
import { ClockIcon, HostsIcon, PlusIcon } from "../../ui/icons.js";
import { Row, SecondaryButton } from "../../ui/primitives.js";
import { SettingsForm, SettingsGroup, SettingsNumber } from "../../ui/settingsForm.js";
import { ErrorText } from "../../ui/ErrorText.js";
import { hostListState } from "../hostFacts.js";
import { ListPage } from "../ListPage.js";
import type { ListPageProps } from "../ListPage.js";
import { HostPage } from "./HostPage.js";
import { HostPairingDialog, HostPairings } from "./HostPairings.js";
import { Presence } from "../../ui/Presence.js";

/** The host list's refresh interval while an update runs. */
export const HOST_UPDATE_POLL_MS = 2000;

/** The list entry for what concerns no single host. */
const ALL_HOSTS = "all-hosts";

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
  return (
    <Row
      label="Flag offline hosts after"
      desc="Offer to remove hosts not seen for this many days. 0 never flags hosts; nothing is removed automatically."
    >
      <SettingsNumber
        setting="hosts.staleAfterDays"
        value={settings.hosts.staleAfterDays}
        suffix="days"
        onCommit={(staleAfterDays) => updateSettings({ hosts: { staleAfterDays } })}
      />
    </Row>
  );
}

export function HostsSection({
  onOpenAgents,
  ...page
}: ListPageProps & { onOpenAgents: () => void }) {
  const { hosts, hostsLoaded, refreshHosts, updateHost, deleteHost, pingHost } =
    useDashboardStore();

  const staleHosts = hosts.filter((host) => host.id !== LOCAL_HOST_ID && host.stale);
  const [now, setNow] = useState(Date.now);
  const [selectedStaleIds, setSelectedStaleIds] = useState<string[]>([]);
  const [removingStale, setRemovingStale] = useState(false);
  const [remainingStale, setRemainingStale] = useState<Host[]>([]);
  const [pairing, setPairing] = useState<{ host?: Host } | null>(null);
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

  const ordered = [
    ...hosts.filter((h) => h.id === LOCAL_HOST_ID),
    ...hosts.filter((h) => h.id !== LOCAL_HOST_ID),
  ];
  const statusOf = (host: Host) =>
    host.id === LOCAL_HOST_ID
      ? { dot: "on" as const, label: "online", color: "var(--status-success-fg)" }
      : deriveHostStatus(host, pingStatus[host.id] ?? NOT_TESTED);
  const updatingHost = (host: Host) => (applyingUpdate[host.id] ?? false) || isUpdating(host);
  const errorLine = (id: string) => errors[id] && <ErrorText key={id}>{errors[id]}</ErrorText>;

  const cascade = cascadePrompt && (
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
  );

  const fleet = (
    <SettingsForm testId="hosts-fleet">
      <HostPairings />
      {!hasRemoteHosts(hosts) && (
        <div className="settings-row-desc">
          No remote hosts yet. Every project runs on this machine until you add one.
        </div>
      )}
      <SettingsGroup title="Offline hosts">
        <HostStaleAfterSetting />
        {staleHosts.length > 0 && (
          <SettingsGroup
            title="Remove stale hosts"
            desc="These hosts have been offline for a long time and have no active sessions. Select the hosts you want to remove."
          >
            {staleHosts.map((host) => (
              <label key={host.id} className="settings-actions">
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
                void removeStaleHosts(
                  staleHosts.filter((host) => selectedStaleIds.includes(host.id)),
                )
              }
            >
              {removingStale ? "Removing…" : "Remove selected hosts"}
            </SecondaryButton>
          </SettingsGroup>
        )}
      </SettingsGroup>
      {Object.keys(errors).map(errorLine)}
    </SettingsForm>
  );

  const entries = ordered.map((host) => ({
    id: host.id,
    title: host.id === LOCAL_HOST_ID ? "This machine" : host.name,
    icon: <HostsIcon size={16} />,
    state: hostListState(host, hosts, {
      status: statusOf(host),
      updating: updatingHost(host),
      failed: !!errors[host.id],
      now,
    }),
  }));

  return (
    <>
      <ListPage
        {...page}
        label="Hosts"
        entries={
          hostsLoaded || hosts.length > 0
            ? [
                ...entries,
                {
                  id: ALL_HOSTS,
                  title: "Pairing & offline hosts",
                  icon: <ClockIcon size={16} />,
                  state: staleHosts.length
                    ? { text: `${staleHosts.length} stale`, tone: "warn" as const }
                    : { text: "All hosts", tone: "dim" as const },
                },
              ]
            : []
        }
        action={
          <SecondaryButton onClick={() => setPairing({})} icon={<PlusIcon size={12} />}>
            Add host
          </SecondaryButton>
        }
        footer={null}
      >
        {(id) => {
          const host = hosts.find((h) => h.id === id);
          return (
            <>
              {cascade}
              {!host ? (
                fleet
              ) : (
                <>
                  {errorLine(host.id)}
                  <HostPage
                    host={host}
                    hosts={hosts}
                    now={now}
                    status={statusOf(host)}
                    busy={busyIds.includes(host.id)}
                    updating={updatingHost(host)}
                    run={(action) => run(host, action)}
                    onUpdate={(force) => applyHostUpdate(host, force)}
                    onTest={() => testConnection(host)}
                    onRepair={() => setPairing({ host })}
                    onDelete={() => void handleDelete(host)}
                    onSave={(patch) => {
                      clearError(host);
                      // Also above the page, for a save that fails after it was left.
                      return updateHost(host.id, patch).catch((err: unknown) => {
                        fail(host, err);
                        throw err;
                      });
                    }}
                    onOpenAgents={onOpenAgents}
                  />
                </>
              )}
            </>
          );
        }}
      </ListPage>
      <Presence when={pairing !== null}>
        {pairing && <HostPairingDialog host={pairing.host} onClose={() => setPairing(null)} />}
      </Presence>
    </>
  );
}
