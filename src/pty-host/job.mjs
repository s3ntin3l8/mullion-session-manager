// One Windows job object per session (issue #2076) — the counterpart of the
// cgroup a systemd scope gives on Linux: every process the session starts is
// in it, orphans and detached ones included, so teardown is "terminate the
// job", with no process listing and no pid lookup.
//
// The master (pty-host.mjs --serve) creates the job under a name derived from
// its endpoint and puts ITSELF in before it starts the program, so everything
// is born inside. The backend (scope/windows.ts) opens it again by that name.
// Two properties matter:
//
//   - No limits are set, in particular not KILL_ON_JOB_CLOSE: closing a
//     handle (the backend restarting, the master dying) ends nothing. No
//     breakaway either, so a process cannot leave the job by asking to.
//   - Windows drops a job's NAME with its last handle, even while processes
//     are still in it. The master holds that handle, so it has to stay alive
//     for as long as the session has processes (lingerWhileOccupied()).
//
// The masters of background sessions are also put, first, into one parent job
// per instance (issue #4347) — the counterpart of the systemd slice. The
// session job nests under it, and the parent carries the shared CPU hard cap.
// The agent only opens that job; it never joins it.
//
// The first master to join a parent job nests it under whatever outer job that
// master is in, and Windows then refuses masters from another outer job (an
// agent restarted inside a new one, issue #4588). So there are several parent
// jobs ("slots"): a master takes the first that accepts it, and the cap is
// divided between those that have processes (balancePoolJobs). A job keeps its
// nesting while any handle to it is open, so the agent releases an empty slot.
//
// The kernel32 calls go through Node's built-in FFI (node:ffi), so no native
// module is needed. Where it is not available, createSessionJob() and
// openSessionJob() answer null and the caller carries on without a job.
import { createHash } from "node:crypto";
import path from "node:path";

const JOB_OBJECT_QUERY = 0x0004;
const JOB_OBJECT_TERMINATE = 0x0008;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1;
const JOB_OBJECT_BASIC_PROCESS_ID_LIST = 3;
const JOB_OBJECT_CPU_RATE_CONTROL_INFORMATION = 15;
const JOB_OBJECT_MEMORY_USAGE_INFORMATION = 28;
const CPU_RATE_CONTROL_ENABLE = 0x1;
const CPU_RATE_CONTROL_HARD_CAP = 0x4;
/** Far more processes than one session holds. */
const MAX_JOB_PROCESSES = 4096;
/** One per outer job that background sessions can be running from at once. */
const POOL_JOB_SLOTS = 8;

/** How often a lingering master looks at what is left in its job. */
export const LINGER_POLL_MS = 2_000;

let kernel32;

/** The kernel32 functions, or null off Windows / without node:ffi. */
function api() {
  if (kernel32 !== undefined) return kernel32;
  kernel32 = null;
  if (process.platform !== "win32") return kernel32;
  try {
    const sig = (args, ret) => ({ arguments: args, return: ret });
    kernel32 = process.getBuiltinModule("node:ffi").dlopen("kernel32.dll", {
      CreateJobObjectW: sig(["pointer", "buffer"], "pointer"),
      OpenJobObjectW: sig(["uint32", "int32", "buffer"], "pointer"),
      AssignProcessToJobObject: sig(["pointer", "pointer"], "int32"),
      GetCurrentProcess: sig([], "pointer"),
      TerminateJobObject: sig(["pointer", "uint32"], "int32"),
      QueryInformationJobObject: sig(["pointer", "int32", "buffer", "uint32", "pointer"], "int32"),
      SetInformationJobObject: sig(["pointer", "int32", "buffer", "uint32"], "int32"),
      OpenProcess: sig(["uint32", "int32", "uint32"], "pointer"),
      QueryFullProcessImageNameW: sig(["pointer", "uint32", "buffer", "buffer"], "int32"),
      CloseHandle: sig(["pointer"], "int32"),
    }).functions;
  } catch {
    // Reported by the callers as "no job".
  }
  return kernel32;
}

/**
 * The job's name for `endpoint`. `Global\` so that a backend restarted in
 * another logon session still finds it; the endpoint already tells sessions
 * and instances apart (ipcPath).
 */
export function sessionJobName(endpoint) {
  const hash = createHash("sha256").update(endpoint.toLowerCase()).digest("hex").slice(0, 32);
  return `Global\\mullion-job-${hash}`;
}

/** The name of the parent job of the background sessions in `sessionsDir`. */
export function poolJobName(sessionsDir) {
  const hash = createHash("sha256").update(sessionsDir.toLowerCase()).digest("hex").slice(0, 32);
  return `Global\\mullion-bg-${hash}`;
}

/** The names of all parent jobs that go with `name` (poolJobName), in the order tried. */
export function poolSlotNames(name) {
  return Array.from({ length: POOL_JOB_SLOTS }, (_, i) => (i === 0 ? name : `${name}-${i + 1}`));
}

/**
 * Divides a CPU rate of `rate` between the parent jobs that have processes, so
 * that their caps sum to at most the larger of `rate` and the number of those
 * jobs (1 is the lowest rate Windows accepts). The empty ones get the same cap;
 * who joins one balances again. A job that cannot be queried counts as
 * occupied. False when Windows refused a cap.
 */
export function balancePoolJobs(jobs, rate) {
  const occupied = jobs.filter((job) => job.pids()?.length !== 0).length;
  const share = Math.max(1, Math.floor(rate / Math.max(1, occupied)));
  return jobs.map((job) => job.setCpuHardCap(share)).every(Boolean);
}

const wide = (text) => Buffer.from(`${text}\0`, "utf16le");

/** A process's image file name, or "" when it cannot be read. */
function imageName(k, pid) {
  const handle = k.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
  if (!handle) return "";
  try {
    const name = Buffer.alloc(2 * 1024);
    const length = Buffer.alloc(4);
    length.writeUInt32LE(1024);
    if (!k.QueryFullProcessImageNameW(handle, 0, name, length)) return "";
    return path.win32.basename(name.toString("utf16le", 0, length.readUInt32LE(0) * 2));
  } finally {
    k.CloseHandle(handle);
  }
}

/** The `size` bytes of one information class of a job; null when not readable. */
function query(k, handle, infoClass, size) {
  const info = Buffer.alloc(size);
  return k.QueryInformationJobObject(handle, infoClass, info, size, 0n) ? info : null;
}

function wrap(k, handle) {
  return {
    /**
     * CPU time used by everything that has run in the job, in microseconds —
     * exited processes and nested jobs included. Null when not readable.
     */
    cpuUsec() {
      const info = query(k, handle, JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION, 48);
      // TotalUserTime and TotalKernelTime, in units of 100 ns.
      return info ? Number((info.readBigUInt64LE(0) + info.readBigUInt64LE(8)) / 10n) : null;
    },
    /** Memory committed by the job's processes, in bytes; null when not readable. */
    memoryBytes() {
      const info = query(k, handle, JOB_OBJECT_MEMORY_USAGE_INFORMATION, 16);
      return info ? Number(info.readBigUInt64LE(0)) : null;
    },
    /**
     * Hard-caps the job at `rate` hundredths of a percent (1 to 10000) of all
     * the machine's cores. Applies to what already runs in it. False when
     * Windows refused.
     */
    setCpuHardCap(rate) {
      const info = Buffer.alloc(8);
      info.writeUInt32LE(CPU_RATE_CONTROL_ENABLE | CPU_RATE_CONTROL_HARD_CAP, 0);
      info.writeUInt32LE(rate, 4);
      return (
        k.SetInformationJobObject(handle, JOB_OBJECT_CPU_RATE_CONTROL_INFORMATION, info, 8) !== 0
      );
    },
    /** The pids in the job; null when the job could not be queried. */
    pids() {
      const info = Buffer.alloc(8 + 8 * MAX_JOB_PROCESSES);
      const ok = k.QueryInformationJobObject(
        handle,
        JOB_OBJECT_BASIC_PROCESS_ID_LIST,
        info,
        info.length,
        0n,
      );
      const count = info.readUInt32LE(4);
      if (!ok && count === 0) return null;
      return Array.from({ length: count }, (_, i) => Number(info.readBigUInt64LE(8 + 8 * i)));
    },
    /** Ends every process in the job. False when Windows refused. */
    terminate() {
      return k.TerminateJobObject(handle, 1) !== 0;
    },
    close() {
      k.CloseHandle(handle);
    },
    imageName: (pid) => imageName(k, pid),
  };
}

/**
 * Creates (or joins) the job for `endpoint` and puts THIS process in it; the
 * handle is kept, which keeps the job findable. Null when that is not
 * possible — the session then runs without a job, and is stopped the old way.
 */
export function createSessionJob(endpoint) {
  const k = api();
  if (!k) return null;
  const handle = k.CreateJobObjectW(0n, wide(sessionJobName(endpoint)));
  if (!handle) return null;
  if (!k.AssignProcessToJobObject(handle, k.GetCurrentProcess())) {
    k.CloseHandle(handle);
    return null;
  }
  return wrap(k, handle);
}

/**
 * The parent job called `name`, created when it does not exist yet. This does
 * NOT put the caller in it. The name lasts while a handle is open: the agent's,
 * or that of any background session's master.
 */
export function openPoolJob(name) {
  const k = api();
  if (!k) return null;
  const handle = k.CreateJobObjectW(0n, wide(name));
  return handle ? wrap(k, handle) : null;
}

/**
 * Puts THIS process (a session master, never the agent) into a parent job of
 * `name`, the first of its slots that accepts it, before it creates its session
 * job, which then nests inside. The handle is kept. With `rate`, the cap on all
 * of them together, the slots are balanced again at once, before the program
 * starts. False when not possible: the session then runs unlimited.
 */
export function joinPoolJob(name, rate) {
  const k = api();
  if (!k) return false;
  const joined = poolSlotNames(name).some((slot) => {
    const handle = k.CreateJobObjectW(0n, wide(slot));
    if (!handle) return false;
    if (k.AssignProcessToJobObject(handle, k.GetCurrentProcess())) return true;
    k.CloseHandle(handle);
    return false;
  });
  if (joined && rate) {
    const jobs = poolSlotNames(name).map(openPoolJob).filter(Boolean);
    // A refused cap does not stop the session: the agent divides again right
    // after the launch, and logs it (scope/windows.ts).
    balancePoolJobs(jobs, rate);
    for (const job of jobs) job.close();
  }
  return joined;
}

/** The existing job for `endpoint`, to query and terminate; null when there is none. */
export function openSessionJob(endpoint) {
  const k = api();
  if (!k) return null;
  const handle = k.OpenJobObjectW(
    JOB_OBJECT_QUERY | JOB_OBJECT_TERMINATE,
    0,
    wide(sessionJobName(endpoint)),
  );
  return handle ? wrap(k, handle) : null;
}

/**
 * Whether `job` holds a process worth staying alive for: anything but the
 * master itself (`self`) and console hosts, which go away with the consoles
 * they serve. A job that cannot be queried counts as empty.
 */
export function hasLeftovers(job, self) {
  return (job.pids() ?? []).some(
    (pid) => pid !== self && job.imageName(pid).toLowerCase() !== "conhost.exe",
  );
}

/**
 * For a master whose program has exited: resolves once the job holds nothing
 * of the session any more, or once `replaced()` says a newer master serves
 * the endpoint (it holds the job's handle from then on). Until then the
 * master keeps the job's name alive, so that stopping the session still
 * reaches what the program left running.
 */
export async function lingerWhileOccupied(job, opts) {
  const self = opts.self ?? process.pid;
  const pollMs = opts.pollMs ?? LINGER_POLL_MS;
  while (hasLeftovers(job, self) && !(await opts.replaced())) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
