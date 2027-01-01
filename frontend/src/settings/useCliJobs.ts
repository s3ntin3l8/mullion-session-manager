// Each host's install and update jobs, read per host so that one that fails
// holds up no other, and polled while one runs: a reload shows it again.
import { useCallback, useEffect, useRef, useState } from "react";
import type { CliAction, CliJobStatus } from "../../../src/shared/types.js";
import { api } from "../api/index.js";
import { useDashboardStore } from "../store/index.js";

export const CLI_JOBS_POLL_MS = 2_000;

type Jobs = Record<string, Record<string, CliJobStatus> | undefined>;

const runs = (jobs: Record<string, CliJobStatus> | undefined) =>
  Object.values(jobs ?? {}).some((s) => s.job?.state === "queued" || s.job?.state === "running");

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

  const running = Object.keys(jobs).filter((id) => runs(jobs[id]));
  const runningKey = running.join(",");
  useEffect(() => {
    if (!runningKey) return;
    const timer = setInterval(() => {
      for (const id of runningKey.split(",")) void load(id);
    }, CLI_JOBS_POLL_MS);
    return () => clearInterval(timer);
  }, [runningKey, load]);

  /** Runs one request for a host's CLI, then reads that host again. */
  const attempt = useCallback(
    async <T>(id: string, cli: string, request: () => Promise<T>): Promise<T | undefined> => {
      const at = `${id} ${cli}`;
      setErrors((e) => ({ ...e, [at]: undefined }));
      try {
        return await request();
      } catch (err) {
        setErrors((e) => ({ ...e, [at]: err instanceof Error ? err.message : String(err) }));
        return undefined;
      } finally {
        await load(id);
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
