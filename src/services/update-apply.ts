// Issue #647 / roadmap 7.8 — the apply/status logic self-update.sh's HTTP
// trigger needs, shared verbatim between the primary's own /api/updates/*
// (src/routes/updates.ts) and the agent's /internal/updates/* (routes/
// internal.ts), so both roles run byte-identical spawn/status logic instead
// of two copies that could drift apart (same "one shared function" reasoning
// as buildAgentConfig, src/routes/internal.ts).
import type { FastifyInstance } from "fastify";
import { StringDecoder } from "node:string_decoder";
import { spawn as spawnChild } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { toolNodePath } from "./agent-exe.js";
import { resolveServiceUnit } from "./service-unit.js";
import { NoSessionShellError, sessionShell } from "./session-shell.js";
import type { UpdateStatus } from "../shared/types.js";
import { sleep } from "../shared/sleep.js";
export type { UpdateStatus } from "../shared/types.js";

// In-flight phases self-update.sh writes to $MULLION_HOME/.update-status.json
// while an update is running — see scripts/self-update.sh's write_status().
export const IN_FLIGHT_PHASES = new Set(["downloading", "installing", "verifying", "restarting"]);

// An in-flight status older than this is treated as abandoned, not a
// genuinely running update — this is a best-effort pre-check only (see
// spawnSelfUpdate's own comment), deliberately NOT tied to self-update.sh's
// own STALE_LOCK_SECONDS: that constant must exceed the script's real
// worst-case runtime or two updaters could run concurrently, which is a
// correctness invariant. This one only decides how long a crashed update
// keeps showing a 409 "in progress" in the UI before this route will spawn a
// fresh attempt — a UX tradeoff, not a safety one — so raising the former
// (to keep its margin healthy as steps are added) doesn't need to raise this
// one too.
// It must still outlast the longest phase: `installing` is written once and
// covers both `npm ci` and the Chromium install.
export const STALE_STATUS_SECONDS = 3600;

export function isStale(status: UpdateStatus): boolean {
  if (status.updatedAt === undefined) return true;
  return Date.now() / 1000 - status.updatedAt > STALE_STATUS_SECONDS;
}

function statusFilePath(mullionHome: string): string {
  return path.join(mullionHome, ".update-status.json");
}

/** Issue #3865 — the status file as written, or null when it is missing,
 * unparseable or has no phase: what `mullion-host status --json` reports as
 * `updateStatus: null`. */
export function readStatusFile(mullionHome: string): UpdateStatus | null {
  try {
    const raw = fs.readFileSync(statusFilePath(mullionHome), "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || typeof (parsed as UpdateStatus).phase !== "string")
      return null;
    return parsed as UpdateStatus;
  } catch {
    return null;
  }
}

/** Best-effort read — a missing or unparseable status file just means "no
 * update has ever run here," not an error worth surfacing. */
export function readStatus(mullionHome: string): UpdateStatus {
  try {
    const raw = fs.readFileSync(statusFilePath(mullionHome), "utf8");
    return withElapsed(JSON.parse(raw) as UpdateStatus);
  } catch {
    return { phase: "idle" };
  }
}

/** How long the running update has taken, by this host's own clock. Left out
 * when the clock moved so that the answer is negative or longer than an update
 * can be. */
function withElapsed(status: UpdateStatus): UpdateStatus {
  if (!IN_FLIGHT_PHASES.has(status.phase) || typeof status.startedAt !== "number") return status;
  const elapsed = Math.floor(Date.now() / 1000 - status.startedAt);
  if (!(elapsed >= 0 && elapsed <= STALE_STATUS_SECONDS)) return status;
  return { ...status, elapsedSeconds: elapsed };
}

export interface ApplyUpdateBody {
  version: string;
  assetUrl: string;
  checksumUrl: string;
}

// version/assetUrl/checksumUrl are exactly what the caller already resolved
// from the latest/target release — apply doesn't re-hit GitHub itself, both
// to avoid a second network round-trip and to avoid racing "the target
// changed between check and apply."
export const applyUpdateSchema = {
  body: {
    type: "object",
    required: ["version", "assetUrl", "checksumUrl"],
    additionalProperties: false,
    properties: {
      version: { type: "string", pattern: "^\\d+\\.\\d+\\.\\d+$" },
      // Restricted to github.com, not just "https://" — these URLs are
      // handed straight to curl inside self-update.sh (running as this
      // host user, with `npm ci` and a systemd unit restart downstream of
      // it), so pinning them to GitHub's own release-asset host is cheap
      // defense-in-depth against a tampered/malicious body. checksumUrl is
      // required, not optional — self-update.sh verifies the tarball
      // against it before extracting (Hermes review, PR #54: "no integrity
      // verification of the downloaded tarball").
      assetUrl: { type: "string", pattern: "^https://github\\.com/" },
      checksumUrl: { type: "string", pattern: "^https://github\\.com/" },
    },
  },
};

export type SpawnSelfUpdateResult =
  | { ok: true; status: 202; body: { phase: "downloading"; version: string } }
  | { ok: false; status: 400 | 409 | 500; message: string };

/**
 * Spawns scripts/self-update.sh detached, exactly the way pty-manager.ts
 * bootstraps a dtach master: outside this process's own service, so it
 * survives the restart its own last step triggers. On Linux that is a
 * transient `systemd-run --user --scope`; on macOS it is a one-shot launchd
 * job (issue #1718) — see launchOneShotUpdateJob below; on Windows it is a
 * detached Git Bash (issue #2161) — see launchWindowsUpdater below.
 *
 * Shared by both /api/updates/apply (primary) and
 * /internal/updates/apply (agent, issue #647) — see this module's own
 * top-of-file comment for why.
 */
export async function spawnSelfUpdate(
  app: FastifyInstance,
  body: ApplyUpdateBody,
): Promise<SpawnSelfUpdateResult> {
  return spawnSelfUpdateCore(
    {
      mullionHome: app.config.MULLION_HOME,
      // Resolved from *this* long-lived process's own cgroup (or an explicit
      // MULLION_SERVICE_UNIT override) — self-update.sh can't do this detection
      // itself, since it runs inside the wrapper scope/job below, not the app's
      // own service. This is what makes the final restart target the service
      // actually installed on this host, even if it was renamed after install
      // (see src/services/service-unit.ts). On macOS this is the launchd LABEL
      // rather than a systemd unit name (issue #1718).
      resolveServiceUnit: () =>
        resolveServiceUnit({
          override: app.config.MULLION_SERVICE_UNIT,
          role: app.config.MULLION_ROLE,
        }),
      log: app.log,
    },
    body,
  );
}

/** The logger surface the spawn path uses — Fastify's pino logger satisfies it. */
export interface UpdateLog {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  debug(obj: unknown, msg?: string): void;
}

export interface SelfUpdateContext {
  /** The install root ($MULLION_HOME); empty means "not a versioned-release install". */
  mullionHome: string;
  /** The service the update's last step restarts. Called only once the update is
   * actually about to be spawned. */
  resolveServiceUnit: () => string;
  log: UpdateLog;
  /** The node self-update.sh builds and smoke-checks against. Defaults to
   * `toolNodePath()`: the job runs later, when a versioned `execPath` may be gone. */
  nodePath?: string;
  /** The updater's environment (and where Windows looks up Git Bash). Defaults
   * to this process's own, which in the daemon already carries the `.env`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * The Fastify-independent half of {@link spawnSelfUpdate} (issue #2194): the
 * routes and `mullion-host update` share it, so both take the same lock, the
 * same 409 and the same detached spawn.
 */
export async function spawnSelfUpdateCore(
  ctx: SelfUpdateContext,
  body: ApplyUpdateBody,
): Promise<SpawnSelfUpdateResult> {
  const { mullionHome, log } = ctx;
  const env = ctx.env ?? process.env;
  if (mullionHome.trim() === "") {
    return {
      ok: false,
      status: 400,
      message:
        "MULLION_HOME is not configured — this instance is not a versioned-release " +
        "install (see deploy/README.md), so there's no releases/ dir to install into " +
        "or `current` symlink to flip.",
    };
  }

  // Best-effort pre-check: self-update.sh also takes its own filesystem
  // lock (mkdir $MULLION_HOME/.update.lock) as the real guard against two
  // concurrent applies racing each other — this check just avoids spawning
  // a doomed second process and gives the caller a clean 409 instead of a
  // spawn that immediately fails. A stale in-flight status (isStale — see
  // above) does NOT block here: self-update.sh's own lock staleness
  // recovery handles the actual concurrency guard, and this route refusing
  // to even spawn it would be the thing that permanently bricks recovery
  // after a crash.
  const current = readStatus(mullionHome);
  if (IN_FLIGHT_PHASES.has(current.phase) && !isStale(current)) {
    return {
      ok: false,
      status: 409,
      message: `update already in progress (phase: ${current.phase})`,
    };
  }

  const { version, assetUrl, checksumUrl } = body;
  // The version ends up in a FILENAME (the launchd update job's plist) and in
  // a launchd LABEL, so it is validated here rather than trusted from the
  // route's schema alone: the routes already constrain it, and this keeps the
  // guarantee where the path is actually built (defence in depth for a
  // caller that reaches this function another way).
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    return {
      ok: false,
      status: 400,
      message: `invalid version "${version}" — expected MAJOR.MINOR.PATCH`,
    };
  }
  // Ships inside every release tarball — always invoke *this running
  // release's own* copy (current/scripts/self-update.sh), not some other
  // version's, so the update logic in flight matches the app that decided
  // to run it.
  const scriptPath = path.join(mullionHome, "current", "scripts", "self-update.sh");
  if (!fs.existsSync(scriptPath)) {
    return {
      ok: false,
      status: 500,
      message: `self-update script not found at ${scriptPath} — this release may predate the auto-update feature`,
    };
  }

  const serviceUnit = ctx.resolveServiceUnit();
  log.info({ serviceUnit, version }, "resolved service for self-update restart");

  // Detached exactly like pty-manager.ts's bootstrapMaster spawns a dtach
  // master: outside this process's own service, so it survives the restart
  // its own last step triggers. Required because the script's last step
  // restarts *this* process's service — a plain child spawned from here
  // would die with it.
  //
  // On Linux that is a transient `systemd-run --user --scope`, collected
  // automatically on exit. On macOS the equivalent is a one-shot launchd
  // job: the app's own job is killed by the restart the update triggers,
  // so the updater has to be a job of its own (issue #1718).
  const scriptArgs = [
    scriptPath,
    version,
    assetUrl,
    checksumUrl,
    mullionHome,
    ctx.nodePath ?? toolNodePath(),
    serviceUnit,
  ];

  if (process.platform === "darwin") {
    const launched = await launchOneShotUpdateJob(log, mullionHome, version, scriptArgs, env.PATH);
    if (!launched.ok) {
      return { ok: false, status: 500, message: launched.message };
    }
    return { ok: true, status: 202, body: { phase: "downloading", version } };
  }

  if (process.platform === "win32") {
    // Forward slashes for the arguments that are paths: Git Bash takes a
    // Windows path in that spelling as it is, where a backslash is an escape.
    // The version, the URLs and the task name are not paths.
    const slashed = (p: string): string => p.replaceAll("\\", "/");
    const launched = launchWindowsUpdater(log, env, mullionHome, version, [
      slashed(scriptPath),
      version,
      assetUrl,
      checksumUrl,
      slashed(mullionHome),
      slashed(ctx.nodePath ?? toolNodePath()),
      serviceUnit,
    ]);
    if (!launched.ok) {
      return { ok: false, status: 500, message: launched.message };
    }
    return { ok: true, status: 202, body: { phase: "downloading", version } };
  }

  const wrapperUnitName = `mullion-update-${version}`;
  const child = spawnChild(
    "systemd-run",
    ["--user", "--scope", "--collect", "-u", wrapperUnitName, "--", ...scriptArgs],
    { cwd: mullionHome, env, stdio: "ignore" },
  );
  child.on("error", (err) => {
    log.error({ err, wrapperUnitName }, "failed to launch self-update.sh");
  });
  child.unref();

  return { ok: true, status: 202, body: { phase: "downloading", version } };
}

/** Best-effort: the status file self-update.sh would have written, for an updater that never started. */
function writeFailedStatus(mullionHome: string, version: string, error: string): void {
  try {
    const status: UpdateStatus = {
      phase: "failed",
      version,
      updatedAt: Math.floor(Date.now() / 1000),
      error,
    };
    fs.writeFileSync(statusFilePath(mullionHome), JSON.stringify(status, null, 2), "utf8");
  } catch {
    // Nothing more can be done; the error is in the app's log.
  }
}

/**
 * Opens the log the Windows updater's stdout and stderr go to, and returns the
 * descriptor to hand to spawn.
 *
 * NOT an append-mode handle (`"a"`). Git Bash writes NOTHING through one — a
 * handle that grants only append access: measured, a plain `echo` to such a
 * handle vanishes, silently, and a script running under `set -e` (as
 * self-update.sh does) simply ends on its first write, leaving the status
 * stuck at "downloading" and the log empty. A handle opened for writing works.
 * So the file is opened for writing, and a log an earlier attempt at the same
 * version left behind is kept as `<log>.1` instead of being appended to.
 */
export function openUpdateLog(logPath: string): number {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  try {
    fs.renameSync(logPath, `${logPath}.1`);
  } catch {
    // No earlier log (the usual case), or one that cannot be moved: either way
    // the open below still gives this attempt a log.
  }
  return fs.openSync(logPath, "w");
}

/**
 * The Windows counterpart of the transient `systemd-run --user --scope`
 * (issue #2161, part of #1728): the updater is spawned DETACHED, with the same
 * options the pty-host master gets (src/pty-host/master.mjs), and that is
 * enough. The agent runs as a scheduled task, and stopping the task kills its
 * whole process tree — the launcher and the server — except processes that
 * were spawned detached. So the updater outlives the restart its last step
 * triggers, and needs no job of its own. Measured on Windows 11, not assumed:
 * a detached `bash -l` updater, started by a task-run process, ran
 * register-task.ps1 (which stops the task and starts it again) and finished.
 *
 * It runs in Git for Windows' bash — `-l`, so that /usr/bin is on PATH, as it
 * is for a session — because self-update.sh is a bash script, and its output
 * goes to logs/update-<version>.log: a detached process has no console.
 */
function launchWindowsUpdater(
  log: UpdateLog,
  env: NodeJS.ProcessEnv,
  mullionHome: string,
  version: string,
  scriptArgs: string[],
): { ok: true } | { ok: false; message: string } {
  let bash: string;
  try {
    bash = sessionShell(env);
  } catch (err) {
    if (err instanceof NoSessionShellError) return { ok: false, message: err.message };
    throw err;
  }

  const logPath = path.join(mullionHome, "logs", `update-${version}.log`);
  let logFd: number;
  try {
    logFd = openUpdateLog(logPath);
  } catch (err) {
    const message = `could not open the update log at ${logPath}: ${err instanceof Error ? err.message : String(err)}`;
    log.error({ err, logPath }, "failed to prepare the Windows update");
    return { ok: false, message };
  }

  try {
    const child = spawnChild(bash, ["-l", ...scriptArgs], {
      cwd: mullionHome,
      env,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", logFd, logFd],
    });
    child.on("error", (err) => {
      log.error({ err, bash, logPath }, "failed to launch self-update.sh");
      // The caller has already been told 202, and the updater that would have
      // written the status never ran: say so there, or the UI waits on an
      // update that is not happening.
      writeFailedStatus(mullionHome, version, `could not start the updater: ${err.message}`);
    });
    child.unref();
  } catch (err) {
    const message = `could not start the updater: ${err instanceof Error ? err.message : String(err)}`;
    log.error({ err, bash }, "failed to launch self-update.sh");
    return { ok: false, message };
  } finally {
    // The child has its own copy of the handle.
    fs.closeSync(logFd);
  }
  log.info({ bash, logPath }, "launched the Windows update");
  return { ok: true };
}

/**
 * The macOS counterpart of the transient `systemd-run --user --scope`: a
 * one-shot launchd job (issue #1718, roadmap 8.4).
 *
 * The job is its OWN launchd job, not a child of this process's: the app's
 * job is killed by the restart the update triggers, so an updater running
 * inside it would die mid-flight — exactly what the transient scope prevents
 * on Linux.
 *
 * The plist is written under the install root's logs/ dir (not
 * ~/Library/LaunchAgents) because it is not a persistent job: the script
 * removes it and boots itself out when it finishes.
 */
async function launchOneShotUpdateJob(
  log: UpdateLog,
  mullionHome: string,
  version: string,
  scriptArgs: string[],
  jobPath: string | undefined,
): Promise<{ ok: true } | { ok: false; message: string }> {
  const label = `com.mullion.update-${version}`;
  const logDir = path.join(mullionHome, "logs");
  const plistPath = path.join(logDir, `${label}.plist`);
  try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(plistPath, renderUpdateJobPlist(label, scriptArgs, logDir, jobPath), "utf8");
  } catch (err) {
    const message = `could not write the update job plist at ${plistPath}: ${err instanceof Error ? err.message : String(err)}`;
    log.error({ err, plistPath }, "failed to prepare the launchd update job");
    return { ok: false, message };
  }

  const uid = typeof process.getuid === "function" ? process.getuid() : null;
  if (uid === null) {
    return {
      ok: false,
      message: "cannot determine this user's uid — launchd's per-user domain needs it",
    };
  }

  const domain = `gui/${uid}`;
  // ONE deadline for the whole sequence: the request that starts an update
  // must not be able to wait for two launchctl calls.
  const deadline = Date.now() + LAUNCHCTL_TIMEOUT_MS;

  // `launchctl bootstrap` refuses an ALREADY-LOADED label ("Bootstrap
  // failed: 5: Input/output error"). A failed update leaves this job
  // registered (the script exits before its own bootout), so the next apply
  // for the SAME version — the most likely retry — would write the same
  // plist and be refused, silently doing nothing. Boot the label out first,
  // exactly as install.sh does for the app's own label.
  const bootout = await runLaunchctl(["bootout", `${domain}/${label}`], {
    cwd: mullionHome,
    deadline,
    log,
  });
  if (!bootout.ok) {
    // Not fatal on its own — the bootstrap below may still succeed (the
    // label was simply not loaded) — but it is not silent either.
    log.warn(
      { label, reason: bootout.message },
      "could not boot the previous launchd update job out before bootstrapping the new one",
    );
  }

  // The bootout alone is not enough: `launchctl bootout` returns BEFORE
  // launchd has finished unloading the label, and `bootstrap` refuses a
  // label that is still registered — so bootstrapping it back immediately
  // races launchd's own teardown. On real hardware that race failed about
  // half the time, and the losing side left the host with NO job loaded
  // (issue #1924). Wait for the unload to actually complete.
  const gone = await waitForLaunchdLabelGone(`${domain}/${label}`, {
    cwd: mullionHome,
    deadline,
    log,
  });
  if (!gone.ok) {
    const message = `the launchd update job's label (${label}) did not unload in time — not starting the update: ${gone.message}`;
    log.error({ label, plistPath, message }, "failed to launch the launchd update job");
    return { ok: false, message };
  }

  // launchctl's exit status is the answer: a refusal must not be reported
  // to the caller as a started update. Its output is captured so launchd's
  // own error text ("Bootstrap failed: 5: Input/output error") reaches both
  // the API response and the app's log.
  const result = await runLaunchctl(["bootstrap", domain, plistPath], {
    cwd: mullionHome,
    deadline,
    log,
  });
  if (!result.ok) {
    const message = `launchctl could not start the update job (${label}): ${result.message}`;
    log.error({ label, plistPath, message }, "failed to launch the launchd update job");
    return { ok: false, message };
  }
  log.info({ label, plistPath }, "launched the launchd update job");
  return { ok: true };
}

/**
 * How long a launchctl subcommand may take before we give up on it.
 *
 * launchctl is a local, immediate operation — the bootstrap of a job
 * returns as soon as the job is registered. A hung launchctl would hang
 * the HTTP request that started the update, leaving the UI's "Update now"
 * button spinning with no answer, so the wait is bounded.
 */
const LAUNCHCTL_TIMEOUT_MS = 10_000;

/**
 * The smallest budget worth handing to a launchctl call.
 *
 * A bootout that succeeds after ~9.99s leaves the bootstrap a few
 * milliseconds — not enough for launchctl to register the job, but enough
 * for us to start it and kill it at once, which is the register-then-
 * report-500 hazard. Below this floor the budget counts as spent.
 */
const LAUNCHCTL_MIN_BUDGET_MS = 1_000;

/**
 * How often the label probe re-checks while waiting for a label to
 * unload. The unload itself is sub-second; this is a safety margin on
 * the poll, not an estimate of the unload.
 */
const LAUNCHCTL_LABEL_POLL_MS = 100;

/**
 * The smallest budget worth handing to the label PROBE.
 *
 * The floor above (LAUNCHCTL_MIN_BUDGET_MS) exists because a `bootstrap`
 * killed at spawn could still register the job — the register-then-report-
 * 500 hazard. A `print` registers nothing, so killing one at spawn is
 * harmless, and it can therefore run on a much smaller budget: the probe
 * is what decides whether the unload finished, so it must still be able
 * to run near the end of the wait.
 */
const LAUNCHCTL_PROBE_MIN_BUDGET_MS = 50;

// `sleep` (src/shared/sleep.ts) is the short pause between label probes.
// NOT unref'd (not sleepUnref): this is a delay the caller is AWAITING, so it
// must keep the event loop alive for its duration — unlike runLaunchctl's
// watchdog timer below, which only guards a child that is itself holding the
// loop open.

/**
 * Runs a launchctl subcommand and reports its exit status.
 *
 * The child's output is PIPED, not inherited: launchd's own error text
 * (e.g. "Bootstrap failed: 5: Input/output error") is captured here so
 * the caller can put it in an API response, and it is logged so it also
 * reaches the app's log.
 *
 * `deadline` is an absolute timestamp shared by the whole launch sequence,
 * so the request that starts an update waits for at most ONE deadline in
 * total, not one per call.
 *
 * The failure branch carries `exitCode` when launchctl ACTUALLY RAN and
 * exited non-zero, and leaves it undefined when it never ran (a timeout, or
 * the budget being spent before the spawn). A caller that has to tell those
 * two apart — the label probe below does, because "launchctl says the label
 * is gone" and "launchctl never answered" mean different things — reads
 * `exitCode`; a caller that only wants to know whether the call worked
 * reads `ok`.
 */
function runLaunchctl(
  args: string[],
  options: { cwd: string; deadline: number; log: UpdateLog; minBudgetMs?: number },
): Promise<{ ok: true } | { ok: false; message: string; exitCode?: number }> {
  return new Promise((resolve) => {
    const remaining = Math.max(0, options.deadline - Date.now());
    const minBudgetMs = options.minBudgetMs ?? LAUNCHCTL_MIN_BUDGET_MS;
    if (remaining < minBudgetMs) {
      // The budget for the WHOLE launch is already spent. Do NOT spawn
      // launchctl at all: killing it at spawn could still let it register
      // the job, which would leave the caller with a 500 for an update that
      // is actually running — and the retry would then hit the
      // already-loaded label.
      resolve({
        ok: false,
        message:
          `the launchctl deadline was already exhausted before launchctl ${args[0]} ` +
          `(only ${remaining}ms of the ${LAUNCHCTL_TIMEOUT_MS}ms budget was left)`,
      });
      return;
    }
    const child = spawnChild("launchctl", args, {
      cwd: options.cwd,
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let settled = false;
    const finish = (
      result: { ok: true } | { ok: false; message: string; exitCode?: number },
    ): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish({
        ok: false,
        message: `launchctl ${args[0]} timed out after ${remaining}ms`,
      });
    }, remaining);
    // The timer must not hold the event loop open on its own.
    timer.unref?.();

    const outText = new StringDecoder("utf8");
    const errText = new StringDecoder("utf8");
    child.stdout?.on("data", (chunk: Buffer) => {
      output += outText.write(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      output += errText.write(chunk);
    });
    child.on("error", (err) => {
      finish({ ok: false, message: err.message });
    });
    // "close" rather than "exit": it fires after the child's stdio has
    // drained, so launchd's error text is in `output` by then.
    child.on("close", (code) => {
      const text = output.trim();
      if (text) options.log.debug({ args, output: text }, "launchctl output");
      // `code` is null when the child was killed by a signal rather than
      // exiting on its own — that is a non-zero outcome, but with no exit
      // STATUS to report, so `exitCode` stays undefined (the probe below
      // reads that as "launchctl never gave an answer").
      if (code === 0) {
        finish({ ok: true });
        return;
      }
      finish({
        ok: false,
        message: `exit ${code ?? "signal"}: ${text || "no output"}`,
        ...(typeof code === "number" ? { exitCode: code } : {}),
      });
    });
  });
}

/**
 * Waits for a launchd label to actually be unregistered.
 *
 * `launchctl bootout` returns BEFORE launchd has finished unloading the
 * label, and `launchctl bootstrap` refuses a label that is still registered
 * ("Bootstrap failed: 5: Input/output error") — so booting a label out and
 * immediately bootstrapping it back races launchd's own teardown. Measured
 * on real hardware, the immediate re-bootstrap failed about half the time,
 * and the losing side left the host with NO job loaded at all (issue
 * #1924). This waits for the unload to actually complete.
 *
 * The probe is `launchctl print DOMAIN/LABEL`, whose exit status is the
 * answer: 0 while the label is registered, non-zero once it is not ("Could
 * not find service"). Only the exit STATUS is read, never the output —
 * launchd's own documentation says `print`'s output "is NOT API in any
 * sense at all" and may change between releases.
 *
 * The wait is bounded by the SHARED deadline (the same one the bootout and
 * the bootstrap draw on), less the floor the bootstrap itself needs — so
 * waiting for the unload can never starve the bootstrap that follows it.
 * A probe that cannot answer (a timeout, or a budget already spent) is
 * treated as "not confirmed gone" and the loop keeps going until its own
 * budget runs out; a probe that RAN and exited non-zero is the real answer.
 */
async function waitForLaunchdLabelGone(
  target: string,
  options: { cwd: string; deadline: number; log: UpdateLog },
): Promise<{ ok: true } | { ok: false; message: string }> {
  // The bootstrap that follows needs the floor, so the wait may only use
  // what is left above it.
  const waitUntil = options.deadline - LAUNCHCTL_MIN_BUDGET_MS;
  if (Date.now() >= waitUntil) {
    return {
      ok: false,
      message:
        `the launchctl deadline was already exhausted before the label ${target} ` +
        `could be confirmed unloaded (only ${Math.max(0, options.deadline - Date.now())}ms of the ` +
        `${LAUNCHCTL_TIMEOUT_MS}ms budget was left)`,
    };
  }
  // What the probes actually established, so the timeout message can say
  // WHICH thing went wrong: a label that is still registered (the probes
  // ran and said so), or probes that never answered at all (a hung
  // launchctl), which proves nothing either way. Those need different
  // answers from whoever is reading the failure.
  let sawStillRegistered = false;
  let unansweredProbe: string | undefined;
  while (Date.now() < waitUntil) {
    const probe = await runLaunchctl(["print", target], {
      cwd: options.cwd,
      deadline: waitUntil,
      log: options.log,
      minBudgetMs: LAUNCHCTL_PROBE_MIN_BUDGET_MS,
    });
    // exit 0 → still registered; a non-zero exit → launchctl ran and says it
    // is gone. `exitCode` is undefined when launchctl never ran at all, so
    // that case is NOT taken as an answer — it means "nobody said", not
    // "it's gone".
    if (!probe.ok && probe.exitCode !== undefined) {
      return { ok: true };
    }
    if (probe.ok) {
      sawStillRegistered = true;
    } else {
      unansweredProbe = probe.message;
    }
    await sleep(LAUNCHCTL_LABEL_POLL_MS);
  }
  if (sawStillRegistered) {
    return {
      ok: false,
      message: `the launchd label ${target} was still registered when the wait ran out`,
    };
  }
  return {
    ok: false,
    message:
      `could not read the launchd label ${target} — the probe never answered ` +
      `(${unansweredProbe ?? "no reason reported"}), so whether it unloaded is unknown`,
  };
}

/**
 * The one-shot job's plist. AbandonProcessGroup is set for the same reason
 * the app's own job sets it (see deploy/launchd/*.plist): the updater must
 * survive the restart it triggers.
 *
 * The job gets the server's own PATH (issue #3784). Without it the job runs
 * with launchd's bare /usr/bin:/bin:/usr/sbin:/sbin, and self-update.sh finds
 * `npm` only through the directory of the node it was handed. That worked by
 * accident while the server ran Homebrew's node (whose bin/ also holds npm);
 * under the "Mullion Server.app" wrapper that directory holds only the
 * wrapper's node, and every update's `npm ci` would fail. The server's PATH is
 * the job's, which the installer built from the real node's directory.
 */
function renderUpdateJobPlist(
  label: string,
  scriptArgs: string[],
  logDir: string,
  jobPath?: string,
): string {
  const escape = (value: string): string =>
    value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const args = scriptArgs.map((arg) => `    <string>${escape(arg)}</string>`).join("\n");
  const environment = jobPath
    ? `  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escape(jobPath)}</string>
  </dict>
`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escape(label)}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
${environment}  <key>RunAtLoad</key>
  <true/>
  <key>AbandonProcessGroup</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${escape(path.join(logDir, `${label}.out.log`))}</string>
  <key>StandardErrorPath</key>
  <string>${escape(path.join(logDir, `${label}.err.log`))}</string>
</dict>
</plist>
`;
}
