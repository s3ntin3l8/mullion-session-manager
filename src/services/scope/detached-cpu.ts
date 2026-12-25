import { execFile } from "node:child_process";

const PS_TIMEOUT_MS = 5_000;
// `command=` stays last: it is the only field that contains spaces.
const PS_ARGS = ["-ax", "-o", "pid=,ppid=,pgid=,time=,command="];

export interface TimedProcessEntry {
  pid: number;
  ppid: number;
  pgid: number;
  command: string;
  /** CPU time the process has used, in microseconds. */
  cpuUsec: number;
}

/**
 * Parses `ps`'s `time` column: `[[DD-]HH:]MM:SS[.ss]`. macOS prints minutes
 * past 59 (`123:45.67`), procps prints hours and days. Null if unreadable.
 */
export function parseCpuTime(value: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+(?:\.\d+)?)$/.exec(value);
  if (!match) return null;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  return Math.round((((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1_000_000);
}

export function parseTimedProcessTable(stdout: string): TimedProcessEntry[] {
  const entries: TimedProcessEntry[] = [];
  for (const line of stdout.split("\n")) {
    const [pid, ppid, pgid, time, ...command] = line.trim().split(/\s+/);
    const cpuUsec = parseCpuTime(time ?? "");
    if (cpuUsec === null || command.length === 0) continue;
    const ids = [pid, ppid, pgid].map((field) => Number.parseInt(field, 10));
    if (!ids.every(Number.isInteger)) continue;
    entries.push({
      pid: ids[0],
      ppid: ids[1],
      pgid: ids[2],
      cpuUsec,
      command: command.join(" "),
    });
  }
  return entries;
}

interface SessionUsage {
  totalUsec: number;
  byPid: Map<number, number>;
}

/**
 * Cumulative CPU time per session, from the process table.
 *
 * Summing a tree's times directly would go BACKWARDS each time a process
 * exits, so a running total takes each process's increase since the last
 * sample instead. What a process uses between the last sample and its exit,
 * or in a life shorter than the interval, is not seen.
 */
export class DetachedCpuUsage {
  private readonly sessions = new Map<string, SessionUsage>();

  /**
   * `treesOf` picks each requested session's processes out of the table,
   * leaving out a session that has none.
   */
  async sample(
    ids: string[],
    treesOf: (table: TimedProcessEntry[]) => Map<string, number[]>,
  ): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    if (ids.length === 0) return result;
    const table = await readTimedProcessTable();
    if (table === null) return result;

    const trees = treesOf(table);
    const byPid = new Map(table.map((entry) => [entry.pid, entry]));
    for (const id of this.sessions.keys()) if (!trees.has(id)) this.sessions.delete(id);
    for (const [id, pids] of trees) {
      const previous = this.sessions.get(id);
      let totalUsec = previous?.totalUsec ?? 0;
      const seen = new Map<number, number>();
      for (const pid of pids) {
        const used = byPid.get(pid)!.cpuUsec;
        const before = previous?.byPid.get(pid) ?? 0;
        // Less than before means the pid was reused: all of it is new.
        totalUsec += used >= before ? used - before : used;
        seen.set(pid, used);
      }
      this.sessions.set(id, { totalUsec, byPid: seen });
      result.set(id, totalUsec);
    }
    return result;
  }
}

/** Null means "could not read it", which is not the same as an empty table. */
function readTimedProcessTable(): Promise<TimedProcessEntry[] | null> {
  return new Promise((resolve) => {
    execFile(
      "ps",
      PS_ARGS,
      {
        timeout: PS_TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        env: { ...process.env, COLUMNS: "10000" },
      },
      (err, stdout) => resolve(err ? null : parseTimedProcessTable(String(stdout))),
    );
  });
}
