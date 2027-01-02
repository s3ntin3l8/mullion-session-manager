// Each host's install and update jobs, read per host so that one that fails
// holds up no other, and polled while one runs (a reload shows it again) or
// while open sessions block a change, as a turn ends often.
import { useCallback, useEffect, useRef, useState } from "react";
import type { CliAction, CliJobStatus } from "../../../src/shared/types.js";
import { api } from "../api/index.js";
import { useDashboardStore } from "../store/index.js";

export const CLI_JOBS_POLL_MS = 2_000;
export const CLI_BLOCKED_POLL_MS = 10_000;

type Jobs = Record<string, Record<string, CliJobStatus> | undefined>;

const runs = (jobs: Record<string, CliJobStatus> | undefined) =>
  Object.values(jobs ?? {}).some((s) => s.job?.state === "queued" || s.job?.state === "running");

const blocks = (jobs: Record<string, CliJobStatus> | undefined) =>
  Object.values(jobs ?? {}).some((s) => s.blocked);

function usePoll(ids: string[], ms: number, load: (id: string) => Promise<void>) {
  const key = ids.join(",");
  useEffect(() => {
    if (!key) return;
    const timer = setInterval(() => {
      for (const id of key.split(",")) void load(id);
    }, ms);
    return () => clearInterval(timer);
  }, [key, ms, load]);
}

export function useCliJobs(hostIds: readonly string[]) {
  const [jobs, setJobs] = useState<Jobs>({});
  /** Why the last request failed, by "<host> <cli>". */
  const [errors, setErrors] = useState<Record<string, string | undefined>>({});
  const latest = useRef<Jobs>({});

  const load = useCallback(async (id: string) => {
    let next: Record<string, CliJobStatus>;
    try {
      next = await api.getCliJobs(id);
    } catch {
      return;
    }
    const ended = runs(latest.current[id]) && !runs(next);
    latest.current = { ...latest.current, [id]: next };
    setJobs(latest.current);
    // The job left a new version on the host.
    if (ended) await useDashboardStore.getState().refreshHosts();
  }, []);

  const key = hostIds.join(",");
  useEffect(() => {
    for (const id of key ? key.split(",") : []) void load(id);
  }, [key, load]);

  const shown = hostIds.filter((id) => jobs[id]);
  const running = shown.filter((id) => runs(jobs[id]));
  usePoll(running, CLI_JOBS_POLL_MS, load);
  const blocked = shown.filter((id) => !runs(jobs[id]) && blocks(jobs[id]));
  usePoll(blocked, CLI_BLOCKED_POLL_MS, load);

  /** Runs one request for a host's CLI, then reads that host again. */
  const attempt = useCallback(
    async <T>(id: string, cli: string, request: () => Promise<T>): Promise<T | undefined> => {
      const at = `${id} ${cli}`;
      setErrors((e) => ({ ...e, [at]: undefined }));
      try {
        const result = await request();
        await load(id);
        return result;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        await load(id);
        // Shown as `blocked` then, and only for as long as it is true.
        if (message === latest.current[id]?.[cli]?.blocked) return undefined;
        setErrors((e) => ({ ...e, [at]: message }));
        return undefined;
      }
    },
    [load],
  );

  const start = useCallback(
    (id: string, cli: string, action: CliAction) =>
      attempt(id, cli, () => api.startCliJob(id, cli, action)),
    [attempt],
  );

  return { jobs, errors, load, attempt, start };
}
