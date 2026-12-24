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
// The kernel32 calls go through Node's built-in FFI (node:ffi), so no native
// module is needed. Where it is not available, createSessionJob() and
// openSessionJob() answer null and the caller carries on without a job.
import { createHash } from "node:crypto";
import path from "node:path";

const JOB_OBJECT_QUERY = 0x0004;
const JOB_OBJECT_TERMINATE = 0x0008;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
const JOB_OBJECT_BASIC_PROCESS_ID_LIST = 3;
/** Far more processes than one session holds. */
const MAX_JOB_PROCESSES = 4096;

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

function wrap(k, handle) {
  return {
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
