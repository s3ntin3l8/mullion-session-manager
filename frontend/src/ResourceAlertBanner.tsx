import { useState } from "react";
import type { SessionMemoryUsage } from "../../src/shared/types.js";
import { api } from "./api/index.js";
import type { ResourceSeverity, SystemStats } from "./api/index.js";
import { formatBytes } from "./formatBytes.js";
import { formatClockTime } from "./relativeTime.js";
import { usePolling } from "./hooks/usePolling.js";
import { WarningTriangleIcon } from "./ui/icons.js";
import { ActionBanner } from "./ActionBanner.js";
import { ConfirmButton } from "./ui/ConfirmButton.js";
import { useDashboardStore } from "./store/index.js";
import { liveChildCount } from "./sidebarHierarchy.js";

const POLL_MS = 60_000;
// Shorter outages are retried away before anyone needs to know.
const GITHUB_OUTAGE_MS = 2 * 60_000;
const DISMISS_MS = 24 * 60 * 60 * 1000;
const STORAGE_DISMISS_KEY = "mullion:storage-warning-dismissed-at";
const MEMORY_DISMISS_KEY = "mullion:memory-warning-dismissed-at";

function dismissedRecently(key: string): boolean {
  try {
    const value = localStorage.getItem(key);
    return value !== null && Date.now() - Number(value) < DISMISS_MS;
  } catch {
    return false;
  }
}

function worstDiskSeverity(stats: SystemStats | null): ResourceSeverity {
  if (stats?.filesystems.some((filesystem) => filesystem.severity === "critical")) {
    return "critical";
  }
  if (stats?.filesystems.some((filesystem) => filesystem.severity === "warning")) {
    return "warning";
  }
  return "normal";
}

function persistDismiss(key: string, setDismissed: (value: boolean) => void) {
  try {
    localStorage.setItem(key, String(Date.now()));
  } catch {
    // The in-memory dismissal still applies when storage is blocked.
  }
  setDismissed(true);
}

function SessionMemoryRow({
  session,
  onStopped,
}: {
  session: SessionMemoryUsage;
  onStopped: (id: number) => void;
}) {
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const childCount = useDashboardStore((s) => liveChildCount(s.sessions, session.id));
  const stopTitle = `Stop ${session.name}`;

  async function stop() {
    setStopping(true);
    setError(null);
    try {
      await useDashboardStore.getState().deleteSession(session.id);
      onStopped(session.id);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Could not stop the session");
    } finally {
      setStopping(false);
    }
  }

  return (
    <li className="resource-alert-session">
      <button
        type="button"
        className="resource-alert-session-open"
        title={`${session.name} · ${session.projectName}`}
        onClick={() => useDashboardStore.getState().requestOpenSession(session.id)}
        disabled={stopping}
      >
        <strong>{session.name}</strong> <span>{session.projectName}</span>
      </button>
      <span className="resource-alert-session-size">{formatBytes(session.bytes)}</span>
      <ConfirmButton
        title={
          childCount > 0 ? `${stopTitle} · Running child sessions will keep running` : stopTitle
        }
        armedLabel="Confirm"
        allowDoubleClickConfirm
        disabled={stopping}
        onConfirm={() => void stop()}
      >
        {stopping ? "Stopping…" : "Stop"}
      </ConfirmButton>
      {error && <span role="alert">{error}</span>}
    </li>
  );
}

export function ResourceAlertBanner({
  onOpenStorage,
  onOpenServerInfo,
  onOpenGitHub,
}: {
  onOpenStorage: () => void;
  onOpenServerInfo: () => void;
  onOpenGitHub: () => void;
}) {
  const [stats, setStats] = useState<SystemStats | null>(null);
  // Set only once the outage is old enough to show; re-judged on every poll.
  const [githubOutageSince, setGithubOutageSince] = useState<number | null>(null);
  // Set while GitHub refuses requests; background-only pauses show nothing.
  const [githubLimitedUntil, setGithubLimitedUntil] = useState<number | null>(null);
  const [stoppedSessionIds, setStoppedSessionIds] = useState<ReadonlySet<number>>(() => new Set());
  const [storageDismissed, setStorageDismissed] = useState(() =>
    dismissedRecently(STORAGE_DISMISS_KEY),
  );
  const [memoryDismissed, setMemoryDismissed] = useState(() =>
    dismissedRecently(MEMORY_DISMISS_KEY),
  );

  usePolling(
    (isCancelled) => {
      void api
        .getSystemStats(false, { sessionMemory: true })
        .then((value) => {
          if (isCancelled()) return;
          setStats(value);
          const since = value.github?.unreachableSince ?? null;
          setGithubOutageSince(
            since !== null && Date.now() - since >= GITHUB_OUTAGE_MS ? since : null,
          );
          const until = value.github?.rateLimit?.limitedUntil ?? null;
          setGithubLimitedUntil(until !== null && until > Date.now() ? until : null);
        })
        .catch(() => {});
    },
    POLL_MS,
    { pauseWhenHidden: true },
  );

  const diskSeverity = worstDiskSeverity(stats);
  const showDisk = diskSeverity === "critical" || (diskSeverity === "warning" && !storageDismissed);

  const memorySeverity = stats?.memory.severity ?? "normal";
  const showMemory =
    memorySeverity === "critical" || (memorySeverity === "warning" && !memoryDismissed);

  // One GitHub warning at a time: an outage is the bigger news.
  const githubWarning =
    githubOutageSince !== null
      ? `GitHub unreachable since ${formatClockTime(githubOutageSince)}. Pull requests, reviews and issue sync are delayed and will be retried.`
      : githubLimitedUntil !== null
        ? `GitHub request limit reached. Mullion resumes at ${formatClockTime(githubLimitedUntil)}.`
        : null;

  if (!showDisk && !showMemory && githubWarning === null) return null;

  const affected =
    stats?.filesystems
      .filter((filesystem) => filesystem.severity === diskSeverity)
      .flatMap((filesystem) => filesystem.labels)
      .join(", ") ?? "server storage";

  const availableMemory = stats?.memory.availableBytes ?? stats?.memory.freeBytes ?? 0;
  const totalMemory = stats?.memory.totalBytes ?? 0;
  // A poll started before a successful stop can still return the old row.
  const topSessions =
    stats?.memory.topSessions?.filter((session) => !stoppedSessionIds.has(session.id)) ?? [];

  function removeStoppedSession(id: number) {
    setStoppedSessionIds((current) => new Set(current).add(id));
  }

  return (
    <>
      {showDisk && (
        <ActionBanner
          className={`resource-alert ${diskSeverity}`}
          icon={<WarningTriangleIcon size={16} style={{ flexShrink: 0 }} />}
          title={`${diskSeverity === "critical" ? "Critical disk space" : "Low disk space"}: ${affected}`}
          subtext="Open server settings"
          onOpen={onOpenStorage}
          onDismiss={
            diskSeverity === "warning"
              ? () => persistDismiss(STORAGE_DISMISS_KEY, setStorageDismissed)
              : undefined
          }
          dismissTitle="Dismiss for 24 hours"
        />
      )}
      {showMemory && (
        <>
          <ActionBanner
            className={`resource-alert ${memorySeverity}`}
            icon={<WarningTriangleIcon size={16} style={{ flexShrink: 0 }} />}
            title={`${memorySeverity === "critical" ? "Critical memory" : "Low memory"}: ${formatBytes(availableMemory)} available of ${formatBytes(totalMemory)}`}
            subtext="Open server settings"
            onOpen={onOpenServerInfo}
            onDismiss={
              memorySeverity === "warning"
                ? () => persistDismiss(MEMORY_DISMISS_KEY, setMemoryDismissed)
                : undefined
            }
            dismissTitle="Dismiss for 24 hours"
          />
          {topSessions.length > 0 && (
            <section className="resource-alert-sessions" aria-label="Session memory usage">
              <details>
                <summary>Top sessions by memory</summary>
                <ul>
                  {topSessions.map((session) => (
                    <SessionMemoryRow
                      key={session.id}
                      session={session}
                      onStopped={removeStoppedSession}
                    />
                  ))}
                </ul>
              </details>
            </section>
          )}
        </>
      )}
      {githubWarning !== null && (
        <ActionBanner
          className="resource-alert warning"
          icon={<WarningTriangleIcon size={16} style={{ flexShrink: 0 }} />}
          title={githubWarning}
          subtext="Open GitHub settings"
          onOpen={onOpenGitHub}
        />
      )}
    </>
  );
}
