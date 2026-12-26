import { useRef, useState } from "react";
import type { Host, Project } from "../api/index.js";
import { describeError } from "../lib/describeError.js";
import { useDashboardStore } from "../store/index.js";
import { pullReasonMessage } from "./gitReasons.js";

/** Why a checkout on `host` gets no pull request, or null when it can. */
export function hostPullBlocker(host: Host | undefined): string | null {
  if (!host) return "Host information unavailable";
  if (host.drained) return "Host is drained";
  if (host.health === "offline" || host.health === "pending") return "Host is offline";
  return null;
}

/** One pull request and its answer in words. Never rejects. `hostId` is left
 * out for the project's own checkout. `deferRefresh` leaves the Git views'
 * refresh to the caller. */
export async function requestPull(
  projectId: number,
  hostId?: string,
  deferRefresh?: boolean,
): Promise<{ ok: boolean; message: string; branch?: string }> {
  try {
    const { pullProjectGit } = useDashboardStore.getState();
    const result = await (deferRefresh
      ? pullProjectGit(projectId, undefined, hostId, true)
      : pullProjectGit(projectId, undefined, hostId));
    const upToDate = result.reason === "already-up-to-date";
    return {
      ok: result.pulled || upToDate,
      message:
        result.pulled && !upToDate
          ? "Pulled successfully."
          : pullReasonMessage(result.reason, result.detail),
      branch: result.branch,
    };
  } catch (err) {
    return { ok: false, message: describeError(err, "Pull failed — try again.") };
  }
}

/** Extra checkouts have no primary-checkout status: let their host report pull refusals. */
export function useHostPull(project: Project | undefined, hosts: Host[]) {
  const [messages, setMessages] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<Record<string, boolean>>({});
  const inFlight = useRef(new Set<string>());
  const targets = Object.entries(project?.hostCwds ?? {})
    .filter(([id, cwd]) => id !== project?.hostId && cwd.trim() !== "")
    .map(([id, cwd]) => {
      const host = hosts.find((h) => h.id === id);
      const unavailable = hostPullBlocker(host);
      const key = JSON.stringify([project!.id, id, cwd]);
      return { id, cwd, key, name: host?.name ?? id, unavailable, pending: !!pending[key] };
    });

  const pull = async (hostId: string) => {
    const target = targets.find((t) => t.id === hostId);
    if (!project || !target || target.unavailable || inFlight.current.has(target.key)) return;
    const { key } = target;
    inFlight.current.add(key);
    setPending((p) => ({ ...p, [key]: true }));
    setMessages((m) => ({ ...m, [key]: "" }));
    try {
      const { message } = await requestPull(project.id, hostId);
      setMessages((m) => ({ ...m, [key]: message }));
    } finally {
      inFlight.current.delete(key);
      setPending((p) => ({ ...p, [key]: false }));
    }
  };

  const setMessage = (key: string, message: string) =>
    setMessages((m) => ({ ...m, [key]: message }));

  return { targets, pull, messages, setMessage };
}
