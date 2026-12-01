// Issue #3594 — the lockfiles a dock setup stamp covers, anywhere in the
// checkout, not only at its top. `git ls-files` lists the tracked ones (an
// untracked file is the user's, not the checkout's install input) and the
// result is capped in count and bytes so a huge tree cannot pin the start.
// A failure here is "no list", never a throw: the caller falls back to the
// top-level names when the checkout is not a git repo.
import { spawn as spawnChild } from "node:child_process";
import { GIT_NO_AUTO_GC, gitReadOnlyEnv } from "./git-env.js";

/** Lockfiles whose presence says "this tree needs an install" and whose
 * content says whether an install already done is still current. The stamp
 * hashes these names at the top of the checkout, plus the same names tracked
 * anywhere under it (#3594). */
export const LOCKFILES = [
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "uv.lock",
  "poetry.lock",
  "Pipfile.lock",
  "Cargo.lock",
  "Gemfile.lock",
  "composer.lock",
  "go.sum",
] as const;

/** How many tracked lockfiles a stamp will hash. The rest are dropped and
 * the result is marked truncated, so crossing the cap still changes it. */
export const MAX_TRACKED_LOCKFILES = 64;
/** Stdout cap for `git ls-files`. Past this the process is stopped and the
 * complete records already read are kept. */
export const MAX_LOCKFILE_LIST_BYTES = 64 * 1024;
/** Agent-side budget for one `git ls-files`. The primary's request timeout
 * sits above this (remote-host-git.ts). */
export const LOCKFILE_LIST_TIMEOUT_MS = 15_000;

const SAFE_LOCKFILE_NAME = /^[A-Za-z0-9._-]+$/;

export type TrackedLockfileList = { ok: true; paths: string[]; truncated: boolean } | { ok: false };

export interface LockfileListBounds {
  maxCount?: number;
  maxBytes?: number;
}

/** A repo-relative lockfile path: a lockfile basename, no `.` or `..`
 * segment, not absolute. Anything else is dropped rather than read. */
export function acceptLockfileRelPath(rel: string, names: ReadonlySet<string>): string | null {
  if (rel.length === 0 || rel.length > 1024) return null;
  if (rel.includes("\\") || rel.includes("\0")) return null;
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return null;
  const parts = rel.split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) return null;
  const base = parts[parts.length - 1];
  if (!base || !names.has(base)) return null;
  return parts.join("/");
}

/** The lockfile paths in `raw` (`git ls-files -z` output, possibly cut at
 * the byte cap). Sorted, de-duplicated, and capped at `maxCount`. */
export function collectTrackedLockfilePaths(
  raw: Buffer,
  names: readonly string[],
  opts: { maxCount: number; byteCapped: boolean },
): { paths: string[]; truncated: boolean } {
  const allowed = new Set(names);
  let text = raw.toString("utf8");
  let truncated = opts.byteCapped;
  if (opts.byteCapped) {
    // The cut may land in the middle of a record. NUL separates records, so
    // everything after the last one is an incomplete path.
    const last = text.lastIndexOf("\0");
    text = last === -1 ? "" : text.slice(0, last);
  }
  const accepted: string[] = [];
  const seen = new Set<string>();
  for (const piece of text.split("\0")) {
    if (piece === "") continue;
    const path = acceptLockfileRelPath(piece, allowed);
    if (!path || seen.has(path)) continue;
    seen.add(path);
    accepted.push(path);
  }
  accepted.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (accepted.length > opts.maxCount) truncated = true;
  return { paths: accepted.slice(0, opts.maxCount), truncated };
}

/** Tracked lockfiles under `cwd` whose basename is one of `names`.
 * `{ ok: false }` is "git could not list" (not a repo, timeout, spawn
 * failure) — the caller treats that as no list. Never throws. */
export function listTrackedLockfiles(
  cwd: string,
  names: readonly string[],
  bounds: LockfileListBounds = {},
): Promise<TrackedLockfileList> {
  const maxCount = bounds.maxCount ?? MAX_TRACKED_LOCKFILES;
  const maxBytes = bounds.maxBytes ?? MAX_LOCKFILE_LIST_BYTES;
  const specs = names
    .filter((name) => SAFE_LOCKFILE_NAME.test(name))
    .map((name) => `:(glob)**/${name}`);
  if (specs.length === 0) return Promise.resolve({ ok: true, paths: [], truncated: false });

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let byteCapped = false;
    let settled = false;
    const child = spawnChild(
      "git",
      [...GIT_NO_AUTO_GC, "-C", cwd, "ls-files", "-z", "--", ...specs],
      { stdio: ["ignore", "pipe", "ignore"], env: gitReadOnlyEnv() },
    );

    const finish = (result: TrackedLockfileList) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      resolve(result);
    };

    const listed = (): TrackedLockfileList => ({
      ok: true,
      ...collectTrackedLockfilePaths(Buffer.concat(chunks), names, { maxCount, byteCapped }),
    });

    const onData = (chunk: Buffer) => {
      if (byteCapped) return;
      if (size + chunk.length > maxBytes) {
        chunks.push(chunk.subarray(0, maxBytes - size));
        size = maxBytes;
        byteCapped = true;
        child.kill();
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    };
    child.stdout?.on("data", onData);

    const timer = setTimeout(() => {
      child.kill();
      finish(byteCapped ? listed() : { ok: false });
    }, LOCKFILE_LIST_TIMEOUT_MS);

    child.on("error", () => finish(byteCapped ? listed() : { ok: false }));
    child.on("close", (code) => finish(byteCapped || code === 0 ? listed() : { ok: false }));
  });
}
