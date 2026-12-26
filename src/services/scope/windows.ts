import { execFile, type ExecFileException } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  balancePoolJobs,
  openPoolJob,
  openSessionJob,
  poolJobName,
  poolSlotNames,
  type SessionJob,
} from "../../pty-host/job.mjs";
import { EXIT_ENDPOINT_IN_USE } from "../../pty-host/master.mjs";
import { POOL_JOB_ENV, POOL_RATE_ENV, TOKEN_ENV } from "../../pty-host/protocol.mjs";
import type { CgroupProcess } from "../cgroup-inventory.js";
import {
  createPtyHostToken,
  readPtyHostToken,
  removePtyHostToken,
  writePtyHostToken,
} from "../pty-host-token.js";
import { probeSocket } from "../unix-socket.js";
import { descendantsOf, type ProcessEntry } from "./detached.js";
import { sessionSocketPath } from "./dtach.js";
import { spawnScopeProcess } from "./spawn.js";
import { PROCESS_TABLE_TIMEOUT_MS, TASKKILL_TIMEOUT_MS } from "../terminate-budget.js";
import type {
  BackgroundPoolLimits,
  ScopeBackend,
  ScopeLaunchSpec,
  ScopeLiveness,
} from "./types.js";

/** How long stop() waits for the pipe of a killed master to go away. */
const STOP_CONFIRM_TIMEOUT_MS = 2_000;
const STOP_CONFIRM_POLL_MS = 100;

/**
 * The process table, as JSON, from the CIM provider — the one source on
 * Windows that gives every process's parent AND full command line. (`tasklist`
 * has neither; `wmic` is deprecated and missing on current Windows 11.)
 *
 * The output is pure ASCII: every other UTF-16 code unit is written as a JSON
 * `\uXXXX` escape. Windows PowerShell otherwise writes in the console's OEM
 * code page, which turns a character such as U+2192 into a raw control
 * character, and one such command line made the whole listing unparseable.
 * Escaping needs no console and no code page setting. The script has no double
 * quotes, so it survives Windows argument quoting as written.
 */
const PROCESS_TABLE_ARGS = [
  "-NoProfile",
  "-NonInteractive",
  "-Command",
  [
    // A failed query must exit non-zero, never print an empty listing.
    "$ErrorActionPreference = 'Stop'",
    "$json = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress",
    "[regex]::Replace($json, '[^\\x20-\\x7E]', { param($c) '\\u{0:x4}' -f [int][char]$c.Value })",
  ].join("; "),
];

/**
 * Where the pty-host master script lives (src/pty-host/pty-host.mjs, copied
 * to dist/pty-host/ by the build) — resolved the same way as the hook
 * forwarder (hook-adapters/shared.ts's resolveHooksDir): under the stable
 * `MULLION_HOME/current` install path when there is one, so a session master
 * started by one release keeps a valid path across an update; next to this
 * module otherwise (src/ under tsx, dist/ when compiled — same relative path).
 */
export function resolvePtyHostPath(): string {
  const mullionHome = process.env.MULLION_HOME?.trim();
  if (mullionHome) {
    return path.join(mullionHome, "current", "dist", "pty-host", "pty-host.mjs");
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.join(here, "..", "..", "pty-host", "pty-host.mjs");
}

/**
 * Why the listing command failed, in words that are safe to log: execFile's own
 * message carries the child's output, which can hold command lines.
 */
function listingFailureCause(err: ExecFileException): string {
  if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "its output was too large";
  if (err.killed) return "timed out";
  if (typeof err.code === "string") return `could not start (${err.code})`;
  return `exited with code ${err.code ?? "unknown"}`;
}

function warnListingFailed(cause: string): void {
  console.warn(`[scope-windows] could not list processes: ${cause}`);
}

interface CimProcess {
  ProcessId?: number;
  ParentProcessId?: number;
  Name?: string | null;
  CommandLine?: string | null;
}

/**
 * Parses the CIM process table. ConvertTo-Json renders a one-element list as
 * a bare object, so both shapes are accepted. Rows without a pid are skipped;
 * a process whose command line we may not read (another user's, a protected
 * one) keeps its name as its command.
 */
export function parseCimProcessTable(stdout: string): ProcessEntry[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  const parsed: unknown = JSON.parse(trimmed);
  const rows = (Array.isArray(parsed) ? parsed : [parsed]) as CimProcess[];
  const entries: ProcessEntry[] = [];
  for (const row of rows) {
    if (typeof row?.ProcessId !== "number") continue;
    entries.push({
      pid: row.ProcessId,
      ppid: typeof row.ParentProcessId === "number" ? row.ParentProcessId : 0,
      // Windows has no process groups; nothing here signals one.
      pgid: 0,
      command: row.CommandLine ?? row.Name ?? "",
    });
  }
  return entries;
}

/**
 * Whether a command line is the pty-host MASTER serving `endpoint` — i.e.
 * `... pty-host.mjs --serve <endpoint> ...`. The `-n` launcher names the same
 * endpoint and must not match; neither must a longer endpoint that merely
 * starts with ours (pipe names never contain a space, so the endpoint is a
 * whole token exactly when a space or the end of the line follows it).
 */
export function isPtyHostMasterFor(commandLine: string, endpoint: string): boolean {
  if (!commandLine.includes("pty-host")) return false;
  const needle = ` --serve ${endpoint}`;
  const at = commandLine.indexOf(needle);
  if (at === -1) return false;
  const after = commandLine.charAt(at + needle.length);
  return after === "" || after === " ";
}

/**
 * The job's CPU rate for a limit of `cpuQuotaPercent` percent of one core: in
 * hundredths of a percent of ALL the machine's cores, from 1 to 10000.
 */
export function cpuRateFor(cpuQuotaPercent: number, machineCores: number): number {
  return Math.min(10_000, Math.max(1, Math.floor((cpuQuotaPercent * 100) / machineCores)));
}

/** What the launch reported, for the failure handling in start(). */
interface LaunchOutcome {
  /** The launcher's exit code, when it exited non-zero. */
  exitCode: number | null;
}

export interface WindowsScopeBackendOptions {
  /** This instance's absolute, resolved sessions dir. */
  sessionsDir: string;
}

/**
 * The Windows scope backend — a detached pty-host master (src/pty-host/),
 * Mullion's stand-in for dtach, with no supervisor around it (issue #1728).
 *
 * **Why a session survives the backend here.** The master is launched
 * detached (its own process group, no console), so it is not torn down when
 * the Mullion process that started it exits — measured on Windows 11: a
 * session started by one process was re-attached from a fresh one after the
 * first had exited. That is the same property the systemd scope (Linux) and
 * dtach's daemonize (macOS) provide. Whether it also holds when Mullion
 * itself runs inside a kill-on-close job object (a Task Scheduler task, a
 * service wrapper) is a property of how it is installed, not of this backend.
 *
 * The launch plan uses dtach's argv shape, `dtach -n <endpoint> <shell> -lc
 * <command>`, with the pty-host master standing in for dtach. The first-attach
 * wrapper applies only to dtach sockets, so the plan skips it for named pipes.
 *
 * **Liveness** is the same socket probe the macOS backend uses, on the
 * session's named pipe: something accepts -> alive; no such pipe (ENOENT) ->
 * dead; anything else -> unknown, never widened to dead.
 *
 * **Identity** is the endpoint again: the session's job object is named after
 * it (src/pty-host/job.mjs), and teardown and the process inventory go through
 * that job. A master started before there were jobs is still found the old
 * way, by its command line (`--serve <endpoint>`) in the process table.
 *
 * **The background pool** (issue #4347) is one parent job per instance around
 * the jobs of the background sessions, with a CPU hard cap. Their masters join
 * it themselves (pty-host.mjs); this process only opens it. No memory limit is
 * set: a job memory limit makes allocations fail instead of slowing the
 * program down, which is not what systemd's `MemoryHigh` does.
 *
 * Masters from different outer jobs cannot share a parent job (issue #4588),
 * so there are several, and the cap is divided between those with processes:
 * at each change, launch and CPU reading. A job keeps that nesting while any
 * handle to it is open, so this process holds one only for a parent job with
 * processes; an empty one is released and is a new job when opened again.
 */
export class WindowsScopeBackend implements ScopeBackend {
  readonly kind = "pty-host";

  /**
   * The parent jobs with processes (or unreadable ones), by name: held, which
   * keeps them findable. See withPoolJobs().
   */
  private readonly poolJobs = new Map<string, SessionJob>();
  /** The CPU rate of all of them together, once set. */
  private poolRate = 0;
  /** The limits last asked for, to try again at the next launch. */
  private poolLimits: BackgroundPoolLimits | null = null;
  /** Set once the parent job has a cap: a later failed change leaves it in place. */
  private poolCapped = false;
  private poolWarned = false;
  /** Set while Windows refuses to divide the cap between the parent jobs. */
  private poolBalanceFailed = false;
  /** Set while the last background launch could not join the parent job. */
  private poolJoinFailed = false;

  constructor(private readonly opts: WindowsScopeBackendOptions) {}

  private endpointFor(id: string): string {
    return sessionSocketPath(this.opts.sessionsDir, id);
  }

  /**
   * Sets the parent job's CPU cap; `memoryHighBytes` is not applied (see the
   * class comment). Rejects only when a cap that is already in place could not
   * be changed. When there has never been one, this warns once and resolves:
   * background sessions then launch without a limit.
   */
  async applyBackgroundPool(limits: BackgroundPoolLimits): Promise<void> {
    this.poolLimits = limits;
    try {
      this.capPool(limits);
    } catch (err) {
      if (this.poolCapped) throw err;
      if (this.poolWarned) return;
      this.poolWarned = true;
      console.warn(
        `[scope-windows] could not limit background sessions together; they launch without ` +
          `a shared limit: ${(err as Error).message}`,
      );
    }
  }

  enforcesBackgroundCpuLimit(): boolean {
    return this.poolCapped && !this.poolJoinFailed && !this.poolBalanceFailed;
  }

  private capPool(limits: BackgroundPoolLimits): void {
    const rate = cpuRateFor(limits.cpuQuotaPercent, os.cpus().length);
    this.withPoolJobs((jobs) => {
      // A Mullion started by hand from inside one of its own background sessions.
      if (jobs.some((job) => job.pids()?.includes(process.pid))) {
        throw new Error("Mullion itself is running inside the parent job");
      }
      if (!balancePoolJobs(jobs, rate)) {
        throw new Error("Windows refused the CPU rate control");
      }
    });
    this.poolRate = rate;
    this.poolCapped = true;
    this.poolBalanceFailed = false;
  }

  /**
   * Runs `use` on every parent job, opening by name those not held. Afterwards
   * the ones without a process are released; one that cannot be queried stays.
   * A master joining just then holds its own handle, so the name stays on the
   * job it is in; one that comes later makes a new job and caps it itself
   * (joinPoolJob).
   */
  private withPoolJobs(use: (jobs: SessionJob[]) => void): void {
    try {
      use(
        poolSlotNames(poolJobName(this.opts.sessionsDir)).map((name) => {
          const job = this.poolJobs.get(name) ?? openPoolJob(name);
          if (!job) throw new Error("the parent job object could not be created");
          this.poolJobs.set(name, job);
          return job;
        }),
      );
    } finally {
      for (const [name, job] of this.poolJobs) {
        if (job.pids()?.length !== 0) continue;
        job.close();
        this.poolJobs.delete(name);
      }
    }
  }

  /**
   * Divides the cap again: sessions may have started or ended since. A failure
   * is logged once, until a division has worked again.
   */
  private rebalancePool(): void {
    if (!this.poolCapped) return;
    try {
      this.withPoolJobs((jobs) => {
        if (!balancePoolJobs(jobs, this.poolRate)) {
          throw new Error("Windows refused the CPU rate control");
        }
      });
      this.poolBalanceFailed = false;
    } catch (err) {
      if (this.poolBalanceFailed) return;
      this.poolBalanceFailed = true;
      console.warn(
        `[scope-windows] could not divide the background CPU limit; some sessions may run ` +
          `outside it: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Whether a background session that launches now should join the parent job:
   * not while the cap could not be set up, which is tried again here.
   */
  private poolReady(): boolean {
    if (this.poolCapped || !this.poolLimits) return true;
    try {
      this.capPool(this.poolLimits);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * A master that could not join runs unlimited: its outer job forbids it, or
   * every parent job already nests in another one. The host then stops saying
   * that it limits, until a launch joins again.
   */
  private checkJoinedPool(id: string): void {
    if (!this.poolCapped) return;
    // The rebalance just before this holds every parent job with processes.
    const pool = [...this.poolJobs.values()].flatMap((job) => job.pids() ?? []);
    const job = openSessionJob(this.endpointFor(id));
    if (!job) return;
    try {
      const pids = job.pids();
      if (!pids?.length) return;
      const failed = !pids.some((pid) => pool.includes(pid));
      if (failed && !this.poolJoinFailed) {
        console.warn(
          `[scope-windows] session ${id} could not join the background job; it has no shared limit`,
        );
      }
      this.poolJoinFailed = failed;
    } finally {
      job.close();
    }
  }

  sampleCpu(ids: string[]): Promise<Map<string, number>> {
    this.rebalancePool();
    return Promise.resolve(this.readJobs(ids, (job) => job.cpuUsec()));
  }

  sampleMemory(ids: string[]): Promise<Map<string, number>> {
    return Promise.resolve(this.readJobs(ids, (job) => job.memoryBytes()));
  }

  /** One accounting reading of each session's own job; starts no process. */
  private readJobs(ids: string[], read: (job: SessionJob) => number | null): Map<string, number> {
    const values = new Map<string, number>();
    for (const id of ids) {
      const job = openSessionJob(this.endpointFor(id));
      if (!job) continue;
      try {
        const value = read(job);
        if (value !== null) values.set(id, value);
      } finally {
        job.close();
      }
    }
    return values;
  }

  /** The process table, or null when it could not be read (NOT an empty table). */
  private readProcessTable(): Promise<ProcessEntry[] | null> {
    return new Promise((resolve) => {
      const fail = (cause: string) => {
        warnListingFailed(cause);
        resolve(null);
      };
      try {
        execFile(
          "powershell.exe",
          PROCESS_TABLE_ARGS,
          { timeout: PROCESS_TABLE_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
          (err, stdout) => {
            if (err) {
              fail(listingFailureCause(err));
              return;
            }
            try {
              resolve(parseCimProcessTable(String(stdout)));
            } catch {
              // The parse error quotes its input, so it is not logged.
              fail("its output could not be parsed");
            }
          },
        );
      } catch (err) {
        // execFile throws some spawn errors instead of calling back.
        fail(`could not start (${(err as NodeJS.ErrnoException).code ?? "unknown"})`);
      }
    });
  }

  private async findMaster(
    id: string,
  ): Promise<{ table: ProcessEntry[]; master: number | undefined } | null> {
    const table = await this.readProcessTable();
    if (table === null) return null;
    const endpoint = this.endpointFor(id);
    // At most one master can hold a pipe (a second `--serve` fails to listen
    // and exits), and the `-n` launcher never matches — so the first match
    // is the master.
    const master = table.find((entry) => isPtyHostMasterFor(entry.command, endpoint))?.pid;
    return { table, master };
  }

  /**
   * Launches the program with the pty-host master standing in for dtach, and
   * resolves once the master is serving (`-n` exits 0 at that point, exactly
   * like `dtach -n`). A program that is not a dtach invocation runs as given.
   */
  async start(spec: ScopeLaunchSpec): Promise<void> {
    const [program, ...rest] = spec.argv;
    if (!program) {
      throw new Error(`${spec.label} failed: no program to launch`);
    }
    const isSessionMaster = program === "dtach";
    const [command, argv] = isSessionMaster
      ? [process.execPath, [resolvePtyHostPath(), ...rest]]
      : [program, rest];
    // A fresh token per launch: the master serves only clients presenting it
    // (src/pty-host/master.mjs), and Session.attachClient() reads it back
    // from the sessions dir — see pty-host-token.ts. The previous one is
    // kept until the launch is known to have worked (see the catch below).
    const previousToken = isSessionMaster ? readPtyHostToken(this.opts.sessionsDir, spec.id) : "";
    const env: NodeJS.ProcessEnv = isSessionMaster
      ? { ...spec.env, [TOKEN_ENV]: createPtyHostToken(this.opts.sessionsDir, spec.id) }
      : { ...spec.env };
    // Only this launch decides it, not what Mullion itself may have inherited.
    delete env[POOL_JOB_ENV];
    delete env[POOL_RATE_ENV];
    const pooled = isSessionMaster && spec.pool === "background" && this.poolReady();
    if (pooled) {
      // Releases the parent jobs that have emptied, for the master to join anew.
      this.rebalancePool();
      env[POOL_JOB_ENV] = poolJobName(this.opts.sessionsDir);
      if (this.poolCapped) env[POOL_RATE_ENV] = String(this.poolRate);
    }
    const endpoint = this.endpointFor(spec.id);
    const outcome: LaunchOutcome = { exitCode: null };
    try {
      await this.launch(spec, command, argv, env, endpoint, outcome);
    } catch (err) {
      if (isSessionMaster) {
        // Best-effort: a token-file error must never replace the launch
        // error the caller needs.
        await this.settleTokenAfterFailedLaunch(
          spec.id,
          endpoint,
          previousToken,
          outcome.exitCode,
        ).catch(() => {});
      }
      throw err;
    }
    if (pooled) {
      this.rebalancePool();
      this.checkJoinedPool(spec.id);
    }
  }

  /**
   * A launch failed, so the token file must be brought back in line with
   * whatever master (if any) now serves the endpoint:
   *
   *   - `-n` refused because ANOTHER master already serves it
   *     (EXIT_ENDPOINT_IN_USE): that master holds the PREVIOUS token — put
   *     it back, so the session stays attachable instead of being refused
   *     by its own master.
   *   - any other failure (an early death, `-n`'s readiness timeout, the
   *     launch timeout): if the endpoint is provably dead nothing needs a
   *     token — remove it. Otherwise the master on it may well be the one
   *     THIS launch started, still binding when `-n` gave up, and it holds
   *     the NEW token — so the new token stays.
   */
  private async settleTokenAfterFailedLaunch(
    id: string,
    endpoint: string,
    previousToken: string,
    exitCode: number | null,
  ): Promise<void> {
    if (exitCode === EXIT_ENDPOINT_IN_USE) {
      if (previousToken === "") removePtyHostToken(this.opts.sessionsDir, id);
      else writePtyHostToken(this.opts.sessionsDir, id, previousToken);
      return;
    }
    let probe: Awaited<ReturnType<typeof probeSocket>> = "unknown";
    try {
      probe = await probeSocket(endpoint);
    } catch {
      // Could not tell — treated as "something may be there".
    }
    if (probe === "dead") removePtyHostToken(this.opts.sessionsDir, id);
  }

  private async launch(
    spec: ScopeLaunchSpec,
    command: string,
    argv: string[],
    env: NodeJS.ProcessEnv,
    endpoint: string,
    outcome: LaunchOutcome,
  ): Promise<void> {
    await spawnScopeProcess({
      command,
      argv,
      cwd: spec.cwd,
      env,
      timeoutMs: spec.timeoutMs,
      label: spec.label,
      scopeName: endpoint,
      scopeKind: "pipe",
      // Called with the launcher's exit code on a non-zero exit — recorded
      // so the token handling above can tell "already in use" from the rest.
      describeFailure: async (code) => {
        outcome.exitCode = code;
        if (code === EXIT_ENDPOINT_IN_USE) {
          return `the pipe ${endpoint} is already in use — a master for this session may still be running`;
        }
        // Any other failure with the pipe answering is most likely `-n` giving
        // up while the master it started was still coming up — say so.
        let probe: Awaited<ReturnType<typeof probeSocket>> = "unknown";
        try {
          probe = await probeSocket(endpoint);
        } catch {
          // Nothing to add.
        }
        return probe === "live"
          ? `the pipe ${endpoint} is now served — the master this launch started may still be running`
          : null;
      },
    });
  }

  /** Liveness for every requested id — a TOTAL map ("unknown" is never "dead"). */
  async isAliveBatch(ids: string[]): Promise<Record<string, ScopeLiveness>> {
    const result: Record<string, ScopeLiveness> = Object.create(null);
    for (const id of ids) result[id] = "unknown";
    await Promise.all(
      ids.map(async (id) => {
        try {
          const probe = await probeSocket(this.endpointFor(id));
          if (probe === "live") result[id] = "alive";
          else if (probe === "dead") result[id] = "dead";
        } catch {
          // A probe that threw tells us nothing.
        }
      }),
    );
    return result;
  }

  /**
   * Stops the session by terminating its job object: the master and every
   * process the session started, orphans included, with no process listing —
   * the Windows equivalent of stopping a scope's whole cgroup. A session
   * without a job (started by an older release) has its master's tree killed
   * with `taskkill /T /F` instead. A pipe leaves nothing behind once its
   * master is gone, so there is no file to clean up.
   *
   * Rejects when the session could not be stopped; its token then stays, so
   * it remains attachable and can be stopped again. That reaches this
   * backend's callers only: `DELETE /api/sessions/:id` still answers 204,
   * because killSession (session-lifecycle-kill.ts) logs the rejection and
   * keeps the row killed.
   */
  async stop(id: string): Promise<void> {
    const endpoint = this.endpointFor(id);
    const job = openSessionJob(endpoint);
    if (job) {
      try {
        await terminateJob(job, id);
      } finally {
        job.close();
      }
      // Still served: a master outside the job (one that could not join it).
      if ((await probeSocket(endpoint)) !== "live") {
        removePtyHostToken(this.opts.sessionsDir, id);
        return;
      }
    }
    await this.killMasterTree(id, endpoint);
    removePtyHostToken(this.opts.sessionsDir, id);
  }

  /** The stop for a master that is in no job: find it, and kill its tree. */
  private async killMasterTree(id: string, endpoint: string): Promise<void> {
    const found = await this.findMaster(id);
    if (found === null) {
      // Nothing serves the pipe, so there is no master left to look for.
      if ((await probeSocket(endpoint)) === "dead") return;
      throw new Error(`could not stop session ${id}: the process listing could not be read`);
    }
    const pid = found.master;
    let killed = false;
    if (pid !== undefined) {
      killed = await new Promise<boolean>((resolve) => {
        execFile(
          "taskkill",
          ["/T", "/F", "/PID", String(pid)],
          { timeout: TASKKILL_TIMEOUT_MS, windowsHide: true },
          (err) => resolve(!err),
        );
      });
    }
    // The pipe decides, not the exit code: taskkill can report an error for a
    // child that was ending anyway. Polled, because a killed process closes its
    // handles a moment after `taskkill` returns.
    const deadline = Date.now() + STOP_CONFIRM_TIMEOUT_MS;
    for (;;) {
      const probe = await probeSocket(endpoint);
      if (probe === "dead" || (killed && probe !== "live")) return;
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, STOP_CONFIRM_POLL_MS));
    }
    throw new Error(`could not stop session ${id}: it may still be running`);
  }

  /**
   * The processes in this session — everything in its job, or for a session
   * without one the master and everything under it. `cmdline` is a DISPLAY
   * string split on whitespace, as on macOS: Windows hands out a command line,
   * not an argv.
   */
  async listProcesses(id: string): Promise<CgroupProcess[]> {
    const job = openSessionJob(this.endpointFor(id));
    let pids: number[] | null = null;
    if (job) {
      try {
        pids = job.pids();
      } finally {
        job.close();
      }
    }
    let table: ProcessEntry[];
    if (pids) {
      table = (await this.readProcessTable()) ?? [];
    } else {
      const found = await this.findMaster(id);
      if (!found || found.master === undefined) return [];
      table = found.table;
      pids = [found.master, ...descendantsOf(table, found.master).map((entry) => entry.pid)];
    }
    const byPid = new Map(table.map((entry) => [entry.pid, entry]));
    return pids.map((pid) => {
      const entry = byPid.get(pid);
      const argv = entry ? splitCommandLine(entry.command) : [];
      return {
        pid,
        ppid: entry?.ppid ?? 0,
        comm: path.win32.basename(argv[0] ?? ""),
        cmdline: argv,
      };
    });
  }
}

/** How long a terminated job may take to empty (termination is asynchronous). */
const JOB_EXIT_TIMEOUT_MS = 10_000;
const JOB_EXIT_POLL_MS = 50;

/** Terminates `job` and waits for it to empty; rejects when it does not. */
async function terminateJob(job: SessionJob, id: string): Promise<void> {
  // A Mullion started by hand from inside the session is in its job, along
  // with every session it launched since: terminating would take them all.
  if (job.pids()?.includes(process.pid)) {
    throw new Error(`could not stop session ${id}: Mullion itself is running inside it`);
  }
  if (!job.terminate()) {
    throw new Error(`could not stop session ${id}: its job object could not be terminated`);
  }
  const deadline = Date.now() + JOB_EXIT_TIMEOUT_MS;
  while (job.pids()?.length !== 0) {
    if (Date.now() > deadline) {
      throw new Error(`could not stop session ${id}: processes are still running in its job`);
    }
    await new Promise((resolve) => setTimeout(resolve, JOB_EXIT_POLL_MS));
  }
}

/**
 * Splits a Windows command line for DISPLAY: whitespace-separated, with
 * double quotes grouping (and dropped) — enough that
 * `"C:\Program Files\Git\bin\bash.exe" -lc "x y"` reads as three arguments.
 * Not the full CommandLineToArgvW backslash rules; nothing here executes it.
 */
export function splitCommandLine(commandLine: string): string[] {
  const args: string[] = [];
  let current = "";
  let quoted = false;
  let inArg = false;
  for (const ch of commandLine) {
    if (ch === '"') {
      quoted = !quoted;
      inArg = true;
    } else if (/\s/.test(ch) && !quoted) {
      if (inArg) args.push(current);
      current = "";
      inArg = false;
    } else {
      current += ch;
      inArg = true;
    }
  }
  if (inArg) args.push(current);
  return args;
}
