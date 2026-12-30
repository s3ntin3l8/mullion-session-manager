// The latest published version of each agent CLI, read from the npm registry by
// the primary (#4883). Nothing about this install or its user is sent.

import { NPM_PACKAGES } from "../shared/agent-clis.js";

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const FAILURE_CACHE_TTL_MS = 60 * 60 * 1000;
const TIMEOUT_MS = 5_000;

/** What a demo instance shows instead of asking the registry. One CLI only: a
 * demo's own host reports whatever is installed where it renders, and that
 * must not move the screenshots. */
const DEMO_VERSIONS: Record<string, string> = { codex: "0.180.0" };

const cache = new Map<string, { version?: string; expiresAt: number }>();
const reading = new Map<string, Promise<void>>();

async function readOne(bin: string, pkg: string): Promise<void> {
  let version: string | undefined;
  try {
    const res = await fetch(`https://registry.npmjs.org/${pkg}/latest`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = (await res.json()) as { version?: unknown } | null;
    const answered = res.ok ? body?.version : undefined;
    if (typeof answered === "string" && /^\d+(\.\d+)+$/.test(answered)) version = answered;
  } catch {
    // Unreachable, timed out or not JSON: unknown.
  }
  cache.set(bin, {
    version: version ?? cache.get(bin)?.version,
    expiresAt: Date.now() + (version ? CACHE_TTL_MS : FAILURE_CACHE_TTL_MS),
  });
}

/** Reads what has expired (or everything), joining a read already running. */
async function read(force: boolean): Promise<void> {
  await Promise.all(
    Object.entries(NPM_PACKAGES).map(([bin, pkg]) => {
      let run = reading.get(bin);
      if (!run && (force || (cache.get(bin)?.expiresAt ?? 0) <= Date.now())) {
        run = readOne(bin, pkg).finally(() => reading.delete(bin));
        reading.set(bin, run);
      }
      return run;
    }),
  );
}

function cached(): Record<string, string> {
  return Object.fromEntries(
    [...cache].flatMap(([bin, { version }]) => (version ? [[bin, version]] : [])),
  );
}

/** What is cached now; anything expired is re-read in the background. */
export function latestCliVersions(demo: boolean): Record<string, string> {
  if (demo) return DEMO_VERSIONS;
  void read(false);
  return cached();
}

export async function refreshLatestCliVersions(demo: boolean): Promise<Record<string, string>> {
  if (demo) return DEMO_VERSIONS;
  await read(true);
  return cached();
}

export function clearLatestCliVersionsForTests(): void {
  cache.clear();
  reading.clear();
}
