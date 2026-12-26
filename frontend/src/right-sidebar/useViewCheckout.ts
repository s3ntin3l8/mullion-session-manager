import { useEffect, useMemo, useState } from "react";
import { api } from "../api/index.js";
import type { GitStatus, Host } from "../api/index.js";
import type { CheckoutTarget } from "../api/target.js";
import { commitsBehind } from "../git/gitSync.js";
import { hostPullBlocker } from "../git/useHostPull.js";
import type { CheckoutChoice } from "../hooks/useCheckoutTarget.js";
import { contextKey, sessionHostId } from "../lib/checkoutContext.js";
import { describeError } from "../lib/describeError.js";
import { useDashboardStore } from "../store/index.js";

// Which checkout Source Control and Files show, what they can switch to, and the
// status of the checkouts on other hosts (which the store does not hold).

/** One read of a named host's status; `status: null` = not a git repository. */
export interface HostRead {
  status?: GitStatus | null;
  error?: string;
}

/**
 * The status of the project's checkout on each of `hostIds`, read when the
 * view opens and after a fetch or pull (the refresh trigger), never on a timer.
 */
function useHostReads(projectId: number, hostIds: string[]): Record<string, HostRead> {
  const refreshTrigger = useDashboardStore((s) => s.gitRefreshTrigger);
  const [results, setResults] = useState<Record<string, HostRead>>({});
  const ids = JSON.stringify(hostIds);

  useEffect(() => {
    let cancelled = false;
    for (const hostId of JSON.parse(ids) as string[]) {
      const store = (result: HostRead) => {
        if (!cancelled) setResults((r) => ({ ...r, [`${projectId}:${hostId}`]: result }));
      };
      api
        .getProjectGitStatus(projectId, { fresh: true }, { hostId })
        .then((status) => store({ status: status ?? null }))
        .catch((err: unknown) =>
          store({ error: describeError(err, "Could not read this checkout’s status.") }),
        );
    }
    return () => {
      cancelled = true;
    };
  }, [projectId, ids, refreshTrigger]);

  return Object.fromEntries(
    hostIds.map((id) => [id, results[`${projectId}:${id}`] ?? ({} as HostRead)]),
  );
}

const unavailableWord = (host: Host | undefined): string | null => {
  if (!host) return "unavailable";
  if (host.drained) return "drained";
  return hostPullBlocker(host) === null ? null : "offline";
};

/** "macbook · main · 507 behind · 3 changed"; without a status, the name and
 *  the branch already known for it, if any. */
function entryLabel(
  name: string,
  status: GitStatus | null | undefined,
  branch?: string | null,
): string {
  if (!status) return [name, branch].filter(Boolean).join(" · ");
  const behind = commitsBehind(status);
  return [
    name,
    status.branch,
    behind > 0 ? `${behind} behind` : null,
    status.files.length > 0 ? `${status.files.length} changed` : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function useViewCheckout(
  projectId: number,
  followedSessionId: number | null,
  choice: CheckoutChoice | undefined,
) {
  const project = useDashboardStore((s) => s.projects.find((p) => p.id === projectId));
  const hosts = useDashboardStore((s) => s.hosts);
  const followed = useDashboardStore((s) =>
    followedSessionId === null ? null : s.sessions.find((x) => x.id === followedSessionId),
  );
  const defaultStatus = useDashboardStore((s) => s.gitStatuses[projectId]);
  const followedStatus = useDashboardStore((s) =>
    followedSessionId === null ? undefined : s.sessionGitStatuses[followedSessionId],
  );

  const projectHostId = project?.hostId ?? "";
  const otherHosts = Object.entries(project?.hostCwds ?? {})
    .filter(([id, cwd]) => id !== projectHostId && cwd.trim() !== "")
    .map(([id, cwd]) => ({ id, cwd, host: hosts.find((h) => h.id === id) }));
  const statuses = useHostReads(
    projectId,
    otherHosts.filter((o) => unavailableWord(o.host) === null).map((o) => o.id),
  );

  // A chosen host the project no longer has a checkout on falls back.
  const selection = choice?.selection;
  const chosen =
    selection?.kind === "host" ? otherHosts.find((o) => o.id === selection.hostId) : undefined;
  const sessionId =
    selection?.kind === "default" || selection?.kind === "host"
      ? undefined
      : (followedSessionId ?? undefined);
  const hostId =
    chosen?.id ??
    (sessionId !== undefined && followed && project
      ? sessionHostId(followed, project)
      : projectHostId);
  // A plain string, not `chosen?.id`, so the memo below can be preserved.
  const namedHost =
    selection?.kind === "host" && otherHosts.some((o) => o.id === selection.hostId)
      ? String(selection.hostId)
      : undefined;
  // Stable identity: the reads that take it re-run when the checkout changes.
  const target = useMemo<CheckoutTarget>(
    () =>
      namedHost !== undefined
        ? { hostId: namedHost }
        : sessionId !== undefined
          ? { sessionId }
          : undefined,
    [namedHost, sessionId],
  );
  const hostName = hosts.find((h) => h.id === hostId)?.name ?? hostId;
  const word = chosen ? unavailableWord(chosen.host) : null;

  const nameOf = (id: string) => hosts.find((h) => h.id === id)?.name ?? id;
  const defaultName = nameOf(projectHostId);
  const options: Array<{ value: string; label: string }> = [
    { value: "default", label: entryLabel(defaultName, defaultStatus, project?.currentBranch) },
  ];
  if (followedSessionId !== null && followed && project) {
    const label = entryLabel(
      nameOf(sessionHostId(followed, project)),
      followedStatus,
      followed.liveBranch,
    );
    options.unshift({
      value: "session",
      // The same words twice would not say which is which.
      label: label === options[0]!.label ? `${label} (this session)` : label,
    });
  }
  for (const o of otherHosts) {
    const name = nameOf(o.id);
    const unavailable = unavailableWord(o.host);
    options.push({
      value: `host:${o.id}`,
      label: unavailable ? `${name} · ${unavailable}` : entryLabel(name, statuses[o.id]?.status),
    });
  }

  return {
    hostId,
    hostName,
    /** The checkout is on another host than the project's own. */
    otherHostId: hostId !== projectHostId ? hostId : undefined,
    sessionId,
    /** Set when a named host's checkout is shown, not the default or a session's. */
    namedHost,
    target,
    key: contextKey(projectId, sessionId, hostId),
    /** Why nothing is read from the chosen host, or null. */
    unavailable: word,
    hostStatus: namedHost === undefined || word ? undefined : statuses[namedHost],
    picker: {
      value: chosen ? `host:${chosen.id}` : sessionId !== undefined ? "session" : "default",
      options,
      onChange: (value: string) =>
        choice?.onChange(
          value.startsWith("host:")
            ? { kind: "host", hostId: value.slice("host:".length) }
            : { kind: value === "default" ? "default" : "session" },
        ),
    },
  };
}
