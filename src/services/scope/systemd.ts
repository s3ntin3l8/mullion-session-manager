import { execFileSync } from "node:child_process";
import type { CgroupProcess } from "../cgroup-inventory.js";
import {
  describeScope,
  invalidateOwnedScopesCache,
  isMasterAliveStateBatch,
  listSessionProcesses,
  scopeUnitName,
  stopScope,
} from "../session-process.js";
import { runSystemctl, SYSTEMCTL_TIMEOUT_MS } from "../systemctl-runner.js";
import { spawnScopeProcess } from "./spawn.js";
import { ScopeCgroups } from "./systemd-cgroups.js";
import type {
  BackgroundPoolLimits,
  ScopeBackend,
  ScopeConstraints,
  ScopeLaunchSpec,
  ScopeLiveness,
} from "./types.js";

/**
 * The default scope-name prefix — "crs-session-<instanceId>-<id>".
 *
 * A prefix is a parameter rather than a hardcoded literal because the seam
 * this backend implements is deliberately NOT session-specific: the Android
 * device scopes in `src/services/device-process.ts` have the same
 * "crs-<kind>-<instanceId>-<id>" shape and are expected to adopt this
 * backend later (they have NOT been migrated here — that is a separate
 * change, once a second backend implementation exists to migrate them TO).
 */
const DEFAULT_SCOPE_PREFIX = "crs-session";

/**
 * Minimum systemd version that supports `OOMPolicy=` on scope units
 * (`systemd.scope` gained `OOMPolicy=` in v253; service units had it in v243).
 */
export const MIN_SYSTEMD_OOM_POLICY_SCOPE_VERSION = 253;

const SYSTEMD_VERSION_TIMEOUT_MS = 2_000;

let cachedSystemdMajorVersion: number | null | undefined;

/** Parses the major version number from `systemctl --user show --property=Version --value` output. */
export function parseSystemdVersion(output: string): number | null {
  const match = /^\s*(\d+)/.exec(output);
  if (!match) return null;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Probes the running `systemd --user` manager's major version once and caches
 * it. Uses `systemctl --user show --property=Version --value` rather than
 * `systemctl --version` because the latter reports the binary on disk, which
 * can be newer than a running user manager that hasn't been restarted after an
 * upgrade. Returns `null` on any failure/timeout (fail-safe: omit
 * `OOMPolicy=continue`).
 */
export function getSystemdMajorVersion(): number | null {
  if (cachedSystemdMajorVersion !== undefined) return cachedSystemdMajorVersion;
  try {
    const out = execFileSync("systemctl", ["--user", "show", "--property=Version", "--value"], {
      encoding: "utf8",
      timeout: SYSTEMD_VERSION_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
    cachedSystemdMajorVersion = parseSystemdVersion(out);
  } catch {
    cachedSystemdMajorVersion = null;
  }
  return cachedSystemdMajorVersion;
}

/** Test hook to override or clear the cached systemd major version. */
export function setSystemdMajorVersionForTests(version: number | null | undefined): void {
  cachedSystemdMajorVersion = version;
}

/**
 * The slice holding this instance's background scopes. `app-` keeps it inside
 * `app.slice`, so its weight is compared with the server's and the manual
 * sessions'. No further dash: systemd reads each one as a nesting level.
 */
export function backgroundSliceName(instanceId: string): string {
  return `app-mullionbg${instanceId}.slice`;
}

function oomPolicyArgs(): string[] {
  const version = getSystemdMajorVersion();
  if (version !== null && version >= MIN_SYSTEMD_OOM_POLICY_SCOPE_VERSION) {
    return ["-p", "OOMPolicy=continue"];
  }
  return [];
}

export interface SystemdScopeBackendOptions {
  /** This instance's absolute, resolved sessions dir. */
  sessionsDir: string;
  /** This instance's id — `deriveInstanceId(sessionsDir)`. */
  instanceId: string;
  /**
   * Issue #1770 — every dir this instance may own scopes in, not just the
   * one it creates sockets in. Defaults to the sessions dir alone (the
   * pre-#1770 behavior); see ScopeBackendOptions' own comment.
   */
  ownedDirs?: ReadonlySet<string>;
  /** Scope-name prefix; defaults to "crs-session". */
  prefix?: string;
  /** Test-only; production reads the real cgroupfs. */
  cgroupRoot?: string;
}

/**
 * The `systemd --user` implementation of the scope seam — issue #1715.
 *
 * This is the backend every Linux host uses today, and it is a WRAPPER: the
 * systemd-specific behavior lives in `src/services/session-process.ts`,
 * unchanged, and this class only adapts it to the interface. That is
 * deliberate — session-process.ts is one of the highest-risk files in this
 * repo (see its own header comment and docs/architecture.md's "non-obvious
 * session model" note), and a refactor that MOVED its logic would be far
 * harder to review as behavior-preserving than one that leaves it in place
 * and calls it.
 *
 * What the systemd scope actually buys a session, and why a second backend
 * is needed at all:
 *
 *   1. **Survival.** The scope lives in systemd's own (Unix-user-global)
 *      namespace, not in this Node process's cgroup, so a `systemctl --user
 *      restart` of the Mullion service — whose default KillMode=control-group
 *      SIGTERMs everything in the *service's* cgroup — leaves the session's
 *      dtach master and program running. A master spawned as a plain child
 *      would die right along with it, silently defeating the whole
 *      "sessions survive redeploys" premise.
 *   2. **Liveness and teardown.** `systemctl --user list-units` answers "is it
 *      still running?", and `systemctl --user stop` ends it.
 *
 * (1) is the part a host without systemd has to re-implement by other means;
 * (2) is the part that has to be re-implemented differently. Both live behind
 * this class.
 */
export class SystemdScopeBackend implements ScopeBackend {
  readonly kind = "systemd";

  private readonly prefix: string;
  /**
   * Issue #1770 — every dir this instance may own scopes in. Resolved once
   * here so the three ownership-reading methods below agree on it (and so a
   * caller that passes none gets exactly the pre-#1770 behavior: the
   * sessions dir alone).
   */
  private readonly ownedDirs: ReadonlySet<string>;

  /** False once applying the pool limits failed: scopes then launch without the slice. */
  private poolUsable: Promise<boolean> = Promise.resolve(true);
  /** Set once the slice has its limits: a later failed change leaves them in place. */
  private poolApplied = false;

  private readonly cgroups: ScopeCgroups;

  constructor(private readonly opts: SystemdScopeBackendOptions) {
    this.prefix = opts.prefix ?? DEFAULT_SCOPE_PREFIX;
    this.ownedDirs = new Set(
      opts.ownedDirs ? [...opts.ownedDirs, opts.sessionsDir] : [opts.sessionsDir],
    );
    this.cgroups = new ScopeCgroups(this.ownedDirs, opts.instanceId, this.prefix, opts.cgroupRoot);
  }

  /**
   * The transient unit's name for `id` — `crs-session-<instanceId>-<id>` by
   * default. Namespaced per Mullion instance because a scope's unit name
   * lives in a Unix-user-global systemd namespace while `sessions.id` is
   * per-database, so two Mullion backends on one host would otherwise
   * collide on a low id (issue #1140). See session-process.ts's scopeUnitName()
   * for the full reasoning.
   */
  private unitNameFor(id: string): string {
    return scopeUnitName(this.opts.instanceId, id, this.prefix);
  }

  /**
   * Launches `spec.argv` inside a fresh transient systemd scope.
   *
   * The scope is created with `--scope` (the program runs as a child of
   * systemd-run, inside the scope's own cgroup) and `--collect` (the unit is
   * garbage-collected once it finishes, so a crashed run can't leave a unit
   * squatting on the name — see the collision diagnostic below).
   */
  async start(spec: ScopeLaunchSpec): Promise<void> {
    // A new scope under this id must not be read through the old one's path.
    this.cgroups.forget(spec.id);
    const unitName = this.unitNameFor(spec.id);
    const pooled = spec.pool === "background" && (await this.poolUsable);
    const sliceArgs = pooled ? [`--slice=${backgroundSliceName(this.opts.instanceId)}`] : [];
    const constraints =
      !pooled && spec.unpooledCpuQuotaPercent !== undefined
        ? { ...spec.constraints, cpuQuotaPercent: spec.unpooledCpuQuotaPercent }
        : spec.constraints;
    await spawnScopeProcess({
      command: "systemd-run",
      argv: [
        "--user",
        "--scope",
        "--collect",
        "-u",
        unitName,
        ...sliceArgs,
        ...oomPolicyArgs(),
        ...constraintArgs(constraints),
        "--",
        ...spec.argv,
      ],
      cwd: spec.cwd,
      env: spec.env,
      timeoutMs: spec.timeoutMs,
      label: spec.label,
      scopeName: unitName,
      // Issue #1541 — a scope may have been created; never let a cached
      // pre-spawn listing mask it. Same reason the original code dropped the
      // cache on both the error and the exit path.
      onSettled: invalidateOwnedScopesCache,
      // Issue #1137's investigation: `systemd-run --collect` refuses to
      // create a transient scope whose unit name already exists — the far
      // more likely cause of a non-zero exit here than a genuine
      // `systemd-run`/`dtach` problem, since a fresh master's OWN scope name
      // has never existed before. describeScope() checks whether that name is
      // currently squatted and, if so, names the squatter instead of leaving
      // the next investigation to rediscover this by hand. Best-effort: on
      // any probe failure/timeout it resolves `null`, and the message falls
      // back to the plain text, unchanged from before this diagnostic
      // existed.
      //
      // Issue #1140 (PR 2) — the unit name is namespaced by this instance's
      // own instanceId (derived from sessionsDir), so a squatter here can
      // only be a scope THIS SAME instance already created (a stale process
      // from before a restart, still running under a session id this fresh
      // boot happens to reuse) — never a different Mullion instance. NOT "a
      // leaked test run" — a test run's own throwaway sessionsDir derives a
      // DIFFERENT instanceId, so it could never squat on this instance's
      // namespaced name in the first place.
      describeFailure: async () => {
        const squatter = await describeScope(this.opts.instanceId, spec.id, this.prefix);
        if (!squatter) return null;
        return (
          `a scope named ${unitName}.scope already exists and is running "${squatter}". ` +
          `Scope names are namespaced per Mullion instance but not per session restart, so a ` +
          `leftover scope from this same instance (a stale process from before a restart) ` +
          `with this same id blocks this one. Run ` +
          `\`systemctl --user stop ${unitName}.scope\` if it's not a session you still need.`
        );
      },
    });
  }

  /** `--runtime`: live at once, gone at reboot, re-applied at every boot. */
  async applyBackgroundPool(limits: BackgroundPoolLimits): Promise<void> {
    const slice = backgroundSliceName(this.opts.instanceId);
    const result = runSystemctl(
      [
        "--user",
        "set-property",
        "--runtime",
        slice,
        `CPUQuota=${limits.cpuQuotaPercent}%`,
        `MemoryHigh=${limits.memoryHighBytes}`,
        "CPUWeight=50",
        "IOWeight=50",
      ],
      SYSTEMCTL_TIMEOUT_MS,
    );
    // Set before the first await, so a launch racing boot waits for the outcome.
    if (!this.poolApplied) {
      this.poolUsable = result.then(
        ({ code }) => {
          this.poolApplied ||= code === 0;
          return code === 0;
        },
        () => false,
      );
    }
    const { code, errored, timedOut } = await result;
    if (code !== 0) {
      const why = errored
        ? "could not spawn systemctl"
        : timedOut
          ? "timed out"
          : `failed (exit code ${code})`;
      throw new Error(`systemctl --user set-property ${slice} ${why}`);
    }
  }

  isAliveBatch(ids: string[]): Promise<Record<string, ScopeLiveness>> {
    return isMasterAliveStateBatch(this.ownedDirs, this.opts.instanceId, ids, this.prefix);
  }

  stop(id: string): Promise<void> {
    this.cgroups.forget(id);
    return stopScope(this.ownedDirs, this.opts.instanceId, id, this.prefix);
  }

  listProcesses(id: string): Promise<CgroupProcess[]> {
    return listSessionProcesses(this.ownedDirs, this.opts.instanceId, id, this.prefix);
  }

  sampleMemory(ids: string[]): Promise<Map<string, number>> {
    return this.cgroups.memory(ids);
  }

  sampleCpu(ids: string[]): Promise<Map<string, number>> {
    return this.cgroups.cpu(ids);
  }
}

/**
 * Renders platform-neutral constraints into systemd's cgroup v2 property
 * syntax — `-p CPUWeight=100 -p IOWeight=100 [-p CPUQuota=300%] [-p MemoryHigh=4G]`.
 *
 * Only the constraints that were actually specified are emitted, so a
 * constraint a platform cannot honor is simply absent rather than rendered
 * as a property systemd would reject.
 */
function constraintArgs(constraints: ScopeConstraints | undefined): string[] {
  if (!constraints) return [];
  const args: string[] = [];
  if (constraints.cpuWeight !== undefined) {
    args.push("-p", `CPUWeight=${constraints.cpuWeight}`);
  }
  if (constraints.ioWeight !== undefined) {
    args.push("-p", `IOWeight=${constraints.ioWeight}`);
  }
  if (constraints.cpuQuotaPercent !== undefined) {
    args.push("-p", `CPUQuota=${constraints.cpuQuotaPercent}%`);
  }
  if (constraints.memoryHigh !== undefined) {
    args.push("-p", `MemoryHigh=${constraints.memoryHigh}`);
  }
  return args;
}
