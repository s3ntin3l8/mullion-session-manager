// Orphaned `tmp_pack_*` cleanup for a fetch that did not finish (issue #4061).
//
// git writes an incoming pack to `objects/pack/tmp_pack_XXXXXX` and renames it on
// success. Killed (any signal) or failed mid-transfer, it leaves the partial
// file behind and cannot resume it, so a retried fetch starts from zero and
// writes another. A background fetch retrying every few minutes filled a disk.
//
// WHICH FILES ARE OURS. The object store is shared by every worktree of the clone
// and by the user's own git, so "a tmp_pack_* exists" proves nothing. A file is
// removed only when ALL of these hold:
//   1. it was not in the pack directory when the first Mullion fetch on that
//      directory began (a per-directory registry, not a per-call diff: two
//      overlapping fetches, e.g. a retry that starts while the killed one is still
//      dying, or a linked worktree's, share one baseline and one cleanup);
//   2. every Mullion fetch on the directory has really exited, including the
//      `git index-pack` and transport children (the fetch runs in its own process
//      group, and the group must be empty), and at least one of them failed;
//   3. it is not open in any process (/proc, else lsof) and did not change over
//      the settle interval, so a foreign writer is left alone.
// Never by glob or age, never `git gc`/`prune`. Best-effort: nothing here throws.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PREFIX = "tmp_pack_";
/** How long the process group may take to empty after the parent exits. */
const GROUP_WAIT_MS = 15_000;
const DEFAULT_SETTLE_MS = 1_000;
let settleMs = DEFAULT_SETTLE_MS;

/** Test seam: shorten the stability window (null restores the default). */
export function setOrphanSettleMsForTests(ms: number | null): void {
  settleMs = ms ?? DEFAULT_SETTLE_MS;
}

interface Entry {
  inFlight: number;
  baseline: Set<string>;
  failed: boolean;
  /** A git process outlived the wait: the files may still be written. */
  unsafe: boolean;
}
const entries = new Map<string, Entry>();
const pending = new Set<Promise<void>>();

/** Resolves once no fetch window is open and no cleanup is running (tests await
 * it instead of sleeping; a call resolved by its timeout is still dying). */
export async function whenFetchCleanupIdle(): Promise<void> {
  while (pending.size > 0 || entries.size > 0) {
    if (pending.size > 0) await Promise.allSettled([...pending]);
    else await sleep(10);
  }
}

/** The fetch's working directory when `argv` (everything after `git`) is a
 * `fetch`, else null. Skips global options (`-c k=v`, `-C dir`, `--x`). */
export function fetchCwd(argv: readonly string[], cwd: string | null): string | null {
  let dir = cwd ?? process.cwd();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-C") dir = path.resolve(dir, argv[++i] ?? ".");
    else if (a === "-c") i++;
    else if (!a.startsWith("-")) return a === "fetch" ? dir : null;
  }
  return null;
}

function probe(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) {
  return new Promise<string | null>((resolve) => {
    execFile(cmd, args, { cwd, env, timeout: 5_000 }, (err, stdout) =>
      resolve(err ? null : stdout.trim()),
    );
  });
}

const listTmp = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir).filter((n) => n.startsWith(PREFIX));
  } catch {
    return [];
  }
};

const sleep = (ms: number) =>
  new Promise<void>((r) => {
    setTimeout(r, ms).unref();
  });

export function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** Absolute paths among `files` that some process has open. */
export async function openFiles(files: string[], env: NodeJS.ProcessEnv): Promise<Set<string>> {
  const held = new Set<string>();
  const want = new Set(files);
  try {
    for (const pid of fs.readdirSync("/proc").filter((n) => /^\d+$/.test(n))) {
      let fds: string[];
      try {
        fds = fs.readdirSync(`/proc/${pid}/fd`);
      } catch {
        continue;
      }
      for (const fd of fds) {
        try {
          const target = fs.readlinkSync(`/proc/${pid}/fd/${fd}`);
          if (want.has(target)) held.add(target);
        } catch {
          // fd closed meanwhile
        }
      }
    }
    return held;
  } catch {
    // No /proc (macOS): ask lsof; if it cannot answer, nothing is removed (below).
  }
  // lsof exits 1 when nothing matched; a missing binary or a timeout is "could not
  // ask", and then nothing is removed (fail closed).
  const out = await new Promise<string | null>((resolve) => {
    execFile("lsof", ["-Fn", "--", ...files], { env, timeout: 5_000 }, (err, stdout) => {
      const code = (err as { code?: unknown } | null)?.code;
      resolve(!err || code === 1 ? stdout : null);
    });
  });
  if (out === null) return new Set(files);
  for (const line of out.split("\n")) if (line.startsWith("n")) held.add(line.slice(1));
  return held;
}

async function removeOrphans(dir: string, baseline: Set<string>, env: NodeJS.ProcessEnv) {
  const stat = (f: string) => {
    try {
      const s = fs.statSync(f);
      // A file of another uid is another user's git: never ours to remove.
      if (process.getuid && s.uid !== process.getuid()) return null;
      return `${s.ino}:${s.size}:${s.mtimeMs}`;
    } catch {
      return null;
    }
  };
  const files = listTmp(dir)
    .filter((n) => !baseline.has(n))
    .map((n) => path.join(dir, n));
  if (files.length === 0) return;
  const before = new Map(files.map((f) => [f, stat(f)]));
  await sleep(settleMs);
  const stable = files.filter((f) => before.get(f) !== null && stat(f) === before.get(f));
  const held = await openFiles(stable, env);
  for (const f of stable) {
    if (held.has(f)) continue;
    // Belt and braces: only a tmp_pack_* directly inside the resolved pack dir.
    if (path.dirname(f) !== dir || !path.basename(f).startsWith(PREFIX)) continue;
    try {
      fs.unlinkSync(f);
    } catch {
      // already gone
    }
  }
}

export interface FetchWindow {
  /** The fetch's process (group) is done or being awaited; `failed` = did not succeed. */
  end(result: { failed: boolean; pid: number | null }): void;
}

/** Registers a starting fetch on `cwd`'s object store. Null when the pack
 * directory cannot be resolved (no cleanup then, and nothing else changes). */
export async function openFetchWindow(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<FetchWindow | null> {
  const rel = await probe("git", ["rev-parse", "--git-path", "objects/pack"], cwd, env);
  if (!rel) return null;
  let dir: string;
  try {
    dir = fs.realpathSync(path.resolve(cwd, rel));
  } catch {
    return null;
  }
  let entry = entries.get(dir);
  if (!entry) {
    entry = { inFlight: 0, baseline: new Set(listTmp(dir)), failed: false, unsafe: false };
    entries.set(dir, entry);
  }
  entry.inFlight++;
  const e = entry;
  let ended = false;
  return {
    end({ failed, pid }) {
      if (ended) return;
      ended = true;
      const job = (async () => {
        try {
          if (pid !== null) {
            const deadline = Date.now() + GROUP_WAIT_MS;
            while (groupAlive(pid) && Date.now() < deadline) await sleep(25);
            if (groupAlive(pid)) e.unsafe = true;
          }
          e.failed ||= failed;
          if (--e.inFlight > 0) return;
          entries.delete(dir);
          if (e.failed && !e.unsafe) await removeOrphans(dir, e.baseline, env);
        } catch {
          // best-effort
        }
      })();
      pending.add(job);
      void job.finally(() => pending.delete(job));
    },
  };
}
