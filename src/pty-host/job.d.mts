// Types for job.mjs, plain ESM like the master that imports it.
export const LINGER_POLL_MS: number;
export interface SessionJob {
  pids(): number[] | null;
  terminate(): boolean;
  close(): void;
  imageName(pid: number): string;
  cpuUsec(): number | null;
  memoryBytes(): number | null;
  setCpuHardCap(rate: number): boolean;
}
export function sessionJobName(endpoint: string): string;
export function createSessionJob(endpoint: string): SessionJob | null;
export function openSessionJob(endpoint: string): SessionJob | null;
export function poolJobName(sessionsDir: string): string;
export function openPoolJob(name: string): SessionJob | null;
export function joinPoolJob(name: string): boolean;
export function hasLeftovers(job: Pick<SessionJob, "pids" | "imageName">, self: number): boolean;
export function lingerWhileOccupied(
  job: Pick<SessionJob, "pids" | "imageName">,
  opts: { replaced: () => boolean | Promise<boolean>; self?: number; pollMs?: number },
): Promise<void>;
