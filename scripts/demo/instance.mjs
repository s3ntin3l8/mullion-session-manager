#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeGithub } from "./fake-github.mjs";
import { assertDemoEnv, assertPortsFree, demoEnv, instanceIdFor } from "./env.mjs";
import { stopDemoScopes } from "./scopes.mjs";
import { seedDemo } from "./seed.mjs";

/**
 * A throwaway Mullion (backend + Vite frontend) with the demo dataset, fully
 * isolated from any real instance on the same host:
 *
 *   make demo          # interactive: seeds, prints the URL, Ctrl-C deletes it
 *   make screenshots   # visual-kit drives `make demo` through visual/scenes.json
 *
 * Isolation is enforced in code (./env.mjs): a clean env with nothing inherited
 * but PATH/locale/shell and the systemd user-bus variables, every path under
 * one mkdtemp dir, loopback-only dedicated ports that must be free, and a
 * backend started from a scratch directory without a .env. Demo sessions run
 * as `crs-session-<instanceId>-*` scopes, where instanceId hashes the scratch
 * SESSIONS_DIR. Teardown does not trust that prefix: it stops a scope only when
 * its dtach socket sits in the demo's SESSIONS_DIR (see stopDemoScopes).
 */

/**
 * The version the demo reports instead of the checkout's (MULLION_DEMO_VERSION): it is
 * printed in the toolbar, so a real one would change every screenshot and visual-check shot
 * at each release. The fake GitHub's release tag is derived from it, so the update banner
 * stays one minor ahead.
 */
export const DEMO_VERSION = "1.0.0";

/**
 * The release tag the fake GitHub reports: one minor above the `version` it is given
 * (the demo's, `DEMO_VERSION`), so the update banner shows, or `version` itself when
 * `newer` is false, so nothing is offered.
 */
export function releaseTag(version, { newer = true } = {}) {
  const [major, minor] = version.split(".").map(Number);
  if (!Number.isInteger(major) || !Number.isInteger(minor)) return "v999.0.0";
  return newer ? `v${major}.${minor + 1}.0` : `v${version}`;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

/** The two server binaries; `startDemo({ bins })` overrides them in tests. */
export const demoBins = (root = REPO_ROOT) => ({
  tsx: path.join(root, "node_modules", ".bin", "tsx"),
  vite: path.join(root, "frontend", "node_modules", ".bin", "vite"),
});

export const DEMO_BACKEND_PORT = process.env.DEMO_BACKEND_PORT ?? "3956";
export const DEMO_FRONTEND_PORT = process.env.DEMO_FRONTEND_PORT ?? "3957";

/**
 * Refuses to start when a server binary is missing, before anything is
 * spawned or created. `make install` installs only the root workspace; the
 * frontend has its own `npm ci` (CONTRIBUTING.md), and a missing Vite used to
 * surface as an unhandled spawn ENOENT that orphaned the backend (#1642).
 */
export function preflight(bins = demoBins()) {
  const missing = [
    [bins.tsx, "npm ci"],
    [bins.vite, "npm --prefix frontend ci"],
  ].filter(([bin]) => !existsSync(bin));
  if (missing.length === 0) return;
  throw new Error(
    `missing ${missing.map(([bin]) => bin).join(", ")}. ` +
      `Install the dependencies first: ${missing.map(([, fix]) => fix).join(" && ")}.`,
  );
}

/**
 * Own process group (`detached`) so teardown reaches every descendant. A
 * failed spawn (ENOENT, EACCES) emits `'error'` asynchronously, after the
 * caller's try/catch has moved on, so it is routed to `onError` instead of
 * crashing the process with teardown skipped (#1642).
 */
function spawnServer(name, cmd, args, opts, quiet, onError) {
  const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], detached: true, ...opts });
  child.once("error", (err) =>
    onError(new Error(`${name}: could not run ${cmd}: ${err.code ?? err.message}`)),
  );
  child.stdout?.on("data", (d) => !quiet && process.stdout.write(`[${name}] ${d}`));
  child.stderr?.on("data", (d) => process.stderr.write(`[${name}] ${d}`));
  return child;
}

/** SIGTERM the group, wait until the child and its group are gone, then SIGKILL. */
async function killGroup(child, graceMs = 5_000) {
  // A child that never spawned has no pid, and -pid must never become 0 or
  // NaN: process.kill(0) would signal our own process group.
  if (!child?.pid) return;
  const signal = (sig) => {
    try {
      process.kill(-child.pid, sig);
      return true;
    } catch {
      return false;
    }
  };
  if (!signal("SIGTERM")) return;
  const deadline = Date.now() + graceMs;
  // A child killed by a signal keeps exitCode null and sets signalCode.
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const alive = () => !exited() || signal(0);
  while (Date.now() < deadline && alive()) await new Promise((r) => setTimeout(r, 100));
  signal("SIGKILL");
}

async function waitForHttp(url, signal, timeoutMs = 90_000) {
  const start = Date.now();
  let lastError;
  while (Date.now() - start < timeoutMs) {
    if (signal.aborted) throw new Error(`stopped waiting for ${url}`);
    try {
      const res = await fetch(url);
      if (res.status < 500) return;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for ${url}${lastError ? `: ${lastError}` : ""}`);
}

export async function startDemo({
  quiet = false,
  keep = false,
  seed = true,
  holdTranscripts = false,
  // Whether the fake GitHub offers a newer release, so the update banner shows.
  // `make demo` keeps it as a visible feature; the screenshots turn it off.
  updateBanner = true,
  // Also seed the held mobile-demo and loop-demo sessions (see seedDemo).
  heldSessions = false,
  // How long until the fake GitHub's live-tick PR flips its CI (0 = frozen,
  // which the screenshot pipeline needs). `make demo` turns it on.
  githubTickMs = 0,
  // The backend's theme. visual-kit renders both colour schemes, so it asks
  // for "system" and lets the browser decide; every other caller keeps dark.
  theme = "dark",
  // A steady terminal cursor. The default blinks, so two renders of the same
  // frame catch it in different states.
  staticCursor = false,
  // Freezes the clock the fake GitHub and the seed count "N minutes ago" back
  // from (an ISO instant); unset uses the real one.
  now,
  // A file to record the seeded scripts dir in while the demo is up. A caller
  // outside this process (visual-kit's host hook) learns where the held
  // transcripts' release files go from it.
  stateFile,
  bins,
} = {}) {
  bins ??= demoBins();
  const nowMs = now === undefined ? Date.now() : Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new Error(`demo: now is not an ISO instant: ${now}`);
  preflight(bins);
  await assertPortsFree([DEMO_BACKEND_PORT, DEMO_FRONTEND_PORT]);

  // /tmp keeps SESSIONS_DIR short: the backend relocates it when a dtach
  // socket path would exceed the platform's sun_path limit
  // (src/plugins/pty.ts).
  const demoDir = await mkdtemp("/tmp/mullion-demo-");
  // Started in startup() (the backend's env needs its URL), so a failure
  // there still reaches teardown; undefined until then.
  let fakeGithub;
  const runDir = path.join(demoDir, "run"); // backend cwd: no .env, migrations via symlink
  const sessionsDir = path.join(demoDir, "s");
  const instanceId = instanceIdFor(sessionsDir);

  const backendUrl = `http://127.0.0.1:${DEMO_BACKEND_PORT}`;
  const frontendUrl = `http://127.0.0.1:${DEMO_FRONTEND_PORT}`;

  const PATH = `${path.join(demoDir, "bin")}:${process.env.PATH}`;
  // Built in startup(), once the fake GitHub's URL is known.
  const backendEnvFor = (githubUrl) =>
    demoEnv(demoDir, {
      PATH,
      NODE_ENV: "development",
      PORT: DEMO_BACKEND_PORT,
      HOST: "127.0.0.1",
      LOG_LEVEL: "warn",
      DATABASE_URL: `file:${path.join(demoDir, "app.db")}`,
      SESSIONS_DIR: sessionsDir,
      CRS_CONFIG_DIR: path.join(demoDir, "crs"),
      BROWSER_DATA_DIR: path.join(demoDir, "browsers"),
      PROJECTS_ROOTS: path.join(demoDir, "projects"),
      FRONTEND_DIST: path.join(demoDir, "no-frontend-dist"),
      // No auth on a loopback-only throwaway instance; the backend requires this
      // explicit opt-in when no token/OIDC is configured (src/app.ts).
      MULLION_TRUST_GATEWAY: "true",
      // GitHub traffic goes to the loopback fake, never to api.github.com.
      MULLION_GITHUB_API_URL: githubUrl,
      // Registers the demo-only fixture routes the seed uses (src/routes/demo-fixtures.ts).
      MULLION_DEMO: "true",
      // The toolbar prints the version: a fixed one keeps screenshots and check shots the same across releases.
      MULLION_DEMO_VERSION: DEMO_VERSION,
      // The default 300 requests a minute per address is a real deployment's abuse
      // guard. A renderer that loads the app dozens of times and polls for
      // readiness (visual-kit) hits it and gets 429 on every read, which leaves the
      // sidebar empty. Nothing but this loopback demo is behind it.
      RATE_LIMIT_MAX: "100000",
    });
  const frontendEnv = demoEnv(demoDir, { PATH, BACKEND_URL: backendUrl });

  let backend;
  let frontend;
  let stopping;
  const aborted = new AbortController();
  // Idempotent: a spawn error, Ctrl-C and the caller may all ask to stop.
  const stop = () => (stopping ??= teardown());
  const teardown = async () => {
    aborted.abort();
    // Stop the sessions first: they live in systemd scopes, not in the
    // backend's process group, and would otherwise outlive it.
    const leaked = await stopDemoScopes(instanceId, sessionsDir);
    await Promise.all([
      killGroup(backend),
      killGroup(frontend),
      // A rejection here must not skip the rm below or mask the startup error.
      fakeGithub?.stop().catch((err) => console.warn(`[demo] fake GitHub did not stop: ${err}`)),
    ]);
    if (stateFile) await rm(stateFile, { force: true });
    if (keep) return console.log(`[demo] kept ${demoDir}`);
    if (leaked.length > 0)
      return console.warn(
        `[demo] kept ${demoDir}: ${leaked.join(", ")} may still be running; stop them, then remove it`,
      );
    for (let attempt = 0; attempt < 5; attempt++) {
      await rm(demoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }).catch(
        (err) => console.warn(`[demo] cleanup attempt failed: ${err}`),
      );
      await new Promise((r) => setTimeout(r, 500));
      if (!existsSync(demoDir)) return;
    }
    console.warn(`[demo] could not fully remove ${demoDir}`);
  };

  // A spawn error or a signal during startup rejects this, which ends the
  // startup race below in the catch (teardown, rethrow). Without it, Ctrl-C
  // mid-startup would kill only this process: the servers run in their own
  // process groups and would outlive it, scratch dir and all.
  let started = false;
  let abortStartup;
  const startupAborted = new Promise((_, reject) => (abortStartup = reject));
  startupAborted.catch(() => {});
  const onSpawnError = (err) => {
    if (!started) return abortStartup(err);
    // Not reachable today (spawn's 'error' fires on the next tick, long before
    // startup resolves), and must not exit a library caller's process.
    console.error(`[demo] ${err.message}; stopping the demo`);
    process.exitCode = 1;
    void stop();
  };
  const onSignal = (signal) => abortStartup(new Error(`interrupted by ${signal} during startup`));

  const api = async (pathname, options = {}) => {
    const res = await fetch(`${backendUrl}${pathname}`, {
      headers: { "Content-Type": "application/json" },
      ...options,
    });
    if (!res.ok)
      throw new Error(
        `${options.method ?? "GET"} ${pathname} -> ${res.status} ${await res.text()}`,
      );
    const text = await res.text();
    return text ? JSON.parse(text) : undefined;
  };

  const startup = async () => {
    for (const dir of ["home", "tmp", "run", "s", "projects", "bin"])
      await mkdir(path.join(demoDir, dir), { recursive: true });
    // Shadow `docker` for the demo: Mullion's Dock probes the host's running
    // compose stacks (read-only), which would reach real stacks and put their
    // container names into public screenshots. The probe treats failure as
    // "no Docker" and shows nothing.
    await writeFile(
      path.join(demoDir, "bin", "docker"),
      '#!/bin/sh\necho "docker is disabled in the Mullion demo" >&2\nexit 1\n',
      { mode: 0o755 },
    );
    await symlink(path.join(REPO_ROOT, "drizzle"), path.join(runDir, "drizzle"));
    fakeGithub = await startFakeGithub({
      tickMs: githubTickMs,
      latestRelease: releaseTag(DEMO_VERSION, { newer: updateBanner }),
      now: nowMs,
    });
    const backendEnv = backendEnvFor(fakeGithub.url);
    assertDemoEnv(backendEnv, demoDir, { cwd: runDir });
    assertDemoEnv(frontendEnv, demoDir, { cwd: path.join(REPO_ROOT, "frontend") });
    console.log(`[demo] scratch dir ${demoDir} (instance ${instanceId})`);
    // Startup may have lost the race while awaiting the fs work above; teardown
    // has then already read backend/frontend, so spawning now would orphan the
    // servers. Both spawns below are synchronous, so one check covers them.
    if (aborted.signal.aborted) throw new Error("[demo] startup aborted");
    backend = spawnServer(
      "backend",
      bins.tsx,
      ["--tsconfig", path.join(REPO_ROOT, "tsconfig.json"), path.join(REPO_ROOT, "src/server.ts")],
      { cwd: runDir, env: backendEnv },
      quiet,
      onSpawnError,
    );
    frontend = spawnServer(
      "frontend",
      bins.vite,
      ["--port", DEMO_FRONTEND_PORT, "--strictPort", "--host", "127.0.0.1"],
      { cwd: path.join(REPO_ROOT, "frontend"), env: frontendEnv },
      quiet,
      onSpawnError,
    );
    await waitForHttp(`${backendUrl}/api/sessions`, aborted.signal);
    await waitForHttp(frontendUrl, aborted.signal);
    await api("/api/settings", {
      method: "PATCH",
      body: JSON.stringify({
        theme,
        ...(staticCursor ? { terminal: { cursorBlink: false } } : {}),
      }),
    });
    const seeded = seed
      ? await seedDemo({
          api,
          root: path.join(demoDir, "projects"),
          holdTranscripts,
          heldSessions,
          now: nowMs,
        })
      : null;
    if (seeded && stateFile) {
      await mkdir(path.dirname(stateFile), { recursive: true });
      await writeFile(stateFile, `${seeded.scriptsDir}\n`);
    }
    return seeded;
  };

  // Everything after mkdtemp runs inside the try, so any failure (a refused
  // env, a failed spawn, a timeout) still stops the servers and removes the
  // scratch dir.
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  try {
    const seeded = await Promise.race([startup(), startupAborted]);
    started = true;
    return { demoDir, backendUrl, frontendUrl, instanceId, api, seeded, stop };
  } catch (err) {
    await stop();
    throw err;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  }
}

const invokedDirectly = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (invokedDirectly) {
  // The knobs visual-kit sets through scenes.json `demo.env`; unset, this is
  // plain `make demo`. They stay out of startDemo's callers (and out of the
  // backend's env, which assertDemoEnv builds from an explicit allow-list).
  const hold = process.env.MULLION_DEMO_HOLD === "1";
  const demo = await startDemo({
    keep: process.argv.includes("--keep"),
    // Held transcripts and a moving CI tick don't mix: the tick would change
    // a PR between two renders.
    githubTickMs: hold ? 0 : 60_000,
    holdTranscripts: hold,
    heldSessions: hold,
    updateBanner: !hold,
    staticCursor: hold,
    theme: process.env.MULLION_DEMO_THEME === "system" ? "system" : "dark",
    now: process.env.DEMO_NOW || undefined,
    stateFile: process.env.MULLION_DEMO_STATE
      ? path.resolve(process.env.MULLION_DEMO_STATE)
      : undefined,
  }).catch((err) => {
    console.error(`[demo] failed to start: ${err.message}`);
    process.exit(1);
  });
  console.log(`
[demo] Mullion demo is up: ${demo.frontendUrl}
[demo] Loopback only, no login. Ctrl-C stops its sessions and deletes all demo data.`);
  // The line visual-kit waits for before it starts rendering.
  console.log(`DEMO_READY ${demo.frontendUrl}`);
  const shutdown = async () => {
    await demo.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
