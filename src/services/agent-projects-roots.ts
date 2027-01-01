// Issue #1951 follow-up — an agent host's EDITABLE project roots, and (#4988)
// the browser switch and emulator graphics mode the primary stores for it.
//
// `PROJECTS_ROOTS` is the containment barrier for the agent's file and git
// routes (routes/internal.ts's resolveWithinRoots) and the folder
// /internal/discover scans. It comes from the agent's own `.env`, which the
// primary could not change: editing it meant ssh-ing to the host and
// restarting the service. This module lets the primary's Settings → Hosts →
// config dialog move it.
//
// The values are a small persisted OVERRIDE, not a rewrite of `.env`: that file
// also holds the agent token, nothing in this codebase writes it, and the
// launchd/systemd wrappers parse it with their own rules. The override lives
// in the same fixed, per-user `~/.mullion/` directory as
// agent-bundle-state.ts (whose shape and atomic-write discipline this copies —
// see its header for why the location is neither `$MULLION_HOME`-relative nor
// XDG-aware). A missing or corrupt file means "no override": the env value
// applies, never an empty list, so a bad file can only ever fall back to what
// the operator configured.
//
// The agent re-reads its roots on EVERY request (nothing caches
// `app.config.PROJECTS_ROOTS`), so a saved override takes effect at once, with
// no restart.
//
// Trust: PROJECTS_ROOTS_LOCKED (env) lets the host's operator forbid all of
// this. The primary can already start arbitrary sessions on an agent (session
// spawn is deliberately outside the roots), so an editable roots list removes
// only defence in depth for the file and git routes — which is why a saved
// list is validated hard (validateProjectsRoots) and why the edit route is
// rate-limited and logged.
import {
  closeSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { isPlainObject } from "../shared/is-plain-object.js";
import { cleanEmulatorGpu } from "./device-defaults.js";
import { expandHome } from "./project-config.js";

const STATE_VERSION = 1 as const;

/** Most roots one override may list. */
export const MAX_PROJECTS_ROOTS = 16;

/** Fixed, per-user path — see this file's header (same as agent-bundle-state.ts). */
export function resolveAgentProjectsRootsPath(): string {
  return path.join(os.homedir(), ".mullion", "agent-projects-roots.json");
}

/** What the primary stored on this agent host. An absent key = the env value. */
export interface SavedHostSettings {
  roots: string[] | null;
  /** A list is saved, but it does not pass validation right now. */
  rootsRefused: boolean;
  browserEnabled?: boolean;
  emulatorGpu?: string;
}

const NOTHING_SAVED: SavedHostSettings = { roots: null, rootsRefused: false };

/** The file's object as it is on disk; empty when it is not one of ours. */
function parseState(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) && parsed.version === STATE_VERSION ? parsed : {};
  } catch {
    return {};
  }
}

/** What was last read, keyed by the file's mtime (and the protected-dir set it
 * was validated against), so the per-request read in resolveWithinRoots is one
 * fstat instead of a parse plus a re-validation. */
let cache: { mtimeMs: number; sig: string; saved: SavedHostSettings } | undefined;

/**
 * The saved values, each checked on its own. The file lives in a directory the
 * agent's own file routes could be pointed at, so what is READ is re-validated,
 * not just what was once written: a tampered `{"roots":["/"]}` must fall back
 * to the env value, never become the containment barrier. Never an empty list
 * either — see this file's header.
 *
 * Opened once and read through that descriptor (fstat, then read), so the
 * file cannot change between "checked" and "read".
 */
export function readSavedHostSettings(protectedDirs: string[] = []): SavedHostSettings {
  let fd: number;
  try {
    fd = openSync(resolveAgentProjectsRootsPath(), "r");
  } catch {
    cache = undefined;
    return NOTHING_SAVED;
  }
  try {
    const mtimeMs = fstatSync(fd).mtimeMs;
    const sig = protectedDirs.join("\0");
    if (cache && cache.mtimeMs === mtimeMs && cache.sig === sig) return cache.saved;
    const state = parseState(readFileSync(fd, "utf8"));
    const checked =
      state.roots === undefined ? null : validateProjectsRoots(state.roots, { protectedDirs });
    const saved: SavedHostSettings = {
      roots: checked?.ok ? checked.roots : null,
      rootsRefused: checked?.ok === false,
      browserEnabled: typeof state.browserEnabled === "boolean" ? state.browserEnabled : undefined,
      emulatorGpu: cleanEmulatorGpu(state.emulatorGpu),
    };
    // A list that fails VALIDATION is not cached: that can be transient (an
    // unmounted share, EACCES) and the file's mtime would never move to
    // trigger a re-check. It is re-validated on the next request.
    if (!saved.rootsRefused) cache = { mtimeMs, sig, saved };
    return saved;
  } catch {
    return NOTHING_SAVED;
  } finally {
    closeSync(fd);
  }
}

/** The saved roots, or null when there are none that can be used. */
export function readProjectsRootsOverride(protectedDirs: string[] = []): string[] | null {
  return readSavedHostSettings(protectedDirs).roots;
}

/** Saves the given values and keeps the others; `roots: null` removes the list.
 * Atomic tmp-then-rename, like agent-bundle-state.ts's writer. */
export function saveHostSettings(change: {
  roots?: string[] | null;
  browserEnabled?: boolean;
  emulatorGpu?: string;
}): void {
  const target = resolveAgentProjectsRootsPath();
  cache = undefined;
  let raw = "";
  try {
    raw = readFileSync(target, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  const state: Record<string, unknown> = { ...parseState(raw), ...change, version: STATE_VERSION };
  if (state.roots === null) delete state.roots;
  if (Object.keys(state).length === 1) return rmSync(target, { force: true });
  mkdirSync(path.dirname(target), { recursive: true });
  const tmpPath = `${target}.${process.pid}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmpPath, target);
}

/**
 * Paths on THIS host that hold Mullion's own state — the install root
 * (`.env` with the agent token), the sessions dir, the SQLite file if any, and
 * `~/.mullion` (this very override, agent-bundle-state.json). A project
 * root that is, contains or sits inside one would hand the agent's file routes
 * the keys to the agent itself, so none is allowed.
 */
export function protectedAgentDirs(app: FastifyInstance): string[] {
  const dirs = [path.join(os.homedir(), ".mullion")];
  const { MULLION_HOME, SESSIONS_DIR, DATABASE_URL } = app.config as {
    MULLION_HOME?: string;
    SESSIONS_DIR?: string;
    DATABASE_URL?: string;
  };
  if (MULLION_HOME) dirs.push(path.resolve(expandHome(MULLION_HOME)));
  // The sessions dir and the database FILE themselves — not their parents: a
  // database often lives in a shared folder (`/tmp`, a data dir), and what is
  // being protected is the file, which any root CONTAINING it is already
  // refused for.
  if (SESSIONS_DIR) dirs.push(path.resolve(expandHome(SESSIONS_DIR)));
  if (DATABASE_URL?.startsWith("file:")) {
    dirs.push(path.resolve(DATABASE_URL.slice("file:".length)));
  }
  return dirs;
}

// Directories under the home directory that hold credentials: a project root
// there would hand the file routes a user's keys.
const SENSITIVE_HOME_DIRS = [".ssh", ".gnupg", ".aws", ".kube", ".config/gcloud", ".docker"];

// `parent` may itself end in a separator (the filesystem root is "/"), so the
// prefix is built from it rather than blindly appending one — "/" + "/" is
// "//", which no path starts with, and the check would pass for the broadest
// root of all.
const isInside = (child: string, parent: string): boolean =>
  child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);

export type ProjectsRootsValidation = { ok: true; roots: string[] } | { ok: false; error: string };

/**
 * Validates a list of roots a caller wants to save. Every entry must be an
 * absolute path (after `~` expansion) to an EXISTING directory, with no `..`
 * segments or commas (the env separator), and must not be so broad that it
 * hands the file routes the whole machine: the filesystem root, the home
 * directory itself or any directory that contains it (`/Users`, `/home`), nor
 * a credentials directory under home, nor overlap Mullion's own install and
 * data directories (`protectedDirs` — the agent token's `.env`, the sessions
 * dir, `~/.mullion`). Duplicates are dropped; the list may not
 * be empty (use `null` to go back to the env value) nor longer than
 * MAX_PROJECTS_ROOTS.
 */
export function validateProjectsRoots(
  raw: unknown,
  opts: { protectedDirs?: string[] } = {},
): ProjectsRootsValidation {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: "roots must be a non-empty list of directories" };
  }
  if (raw.length > MAX_PROJECTS_ROOTS) {
    return { ok: false, error: `at most ${MAX_PROJECTS_ROOTS} roots are allowed` };
  }
  let home: string;
  try {
    home = realpathSync(os.homedir());
  } catch {
    home = os.homedir();
  }
  const sensitive = SENSITIVE_HOME_DIRS.map((d) => path.join(home, d));
  // Mullion's own state dirs, resolved like the roots are so a symlinked
  // spelling cannot slip past.
  const protectedDirs = (opts.protectedDirs ?? []).map((d) => {
    try {
      return realpathSync(d);
    } catch {
      return d;
    }
  });
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.trim() === "") {
      return { ok: false, error: "every root must be a non-empty string" };
    }
    const trimmed = entry.trim();
    if (trimmed.includes(",")) {
      return { ok: false, error: `"${trimmed}": a root cannot contain a comma` };
    }
    const expanded = expandHome(trimmed);
    if (!path.isAbsolute(expanded)) {
      return { ok: false, error: `"${trimmed}" is not an absolute path` };
    }
    if (expanded.split(/[\\/]+/).includes("..")) {
      return { ok: false, error: `"${trimmed}" contains a ".." segment` };
    }
    const resolved = path.resolve(expanded);
    let real: string;
    try {
      real = realpathSync(resolved);
      if (!statSync(real).isDirectory()) {
        return { ok: false, error: `"${trimmed}" is not a directory` };
      }
    } catch {
      return { ok: false, error: `"${trimmed}" does not exist on this host` };
    }
    if (isInside(home, real)) {
      return {
        ok: false,
        error: `"${trimmed}" is too broad: it is, or contains, this host's home directory`,
      };
    }
    if (sensitive.some((dir) => isInside(real, dir))) {
      return { ok: false, error: `"${trimmed}" is inside a credentials directory` };
    }
    if (protectedDirs.some((dir) => isInside(real, dir) || isInside(dir, real))) {
      return {
        ok: false,
        error: `"${trimmed}" overlaps Mullion's own install or data directory on this host`,
      };
    }
    if (seen.has(real)) continue;
    seen.add(real);
    roots.push(resolved);
  }
  return { ok: true, roots };
}
