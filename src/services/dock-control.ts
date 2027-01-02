/**
 * #2494 — server-side start/stop/list of a project's dock controls, so an
 * agent session (which cannot use the full-scope `sessions.create`) can
 * operate its own project's dock through the narrow `docks.*` control-socket
 * ops. The dashboard keeps launching through `POST /api/sessions`; this
 * service reuses that very route for the launch (port-conflict probe, host
 * placement, worktree intent) instead of growing a second spawn path.
 *
 * A dock session is matched to its control by `sessions.dock_control_id`
 * only — never by comparing `sessions.command`, which stays an opaque blob.
 * A dock session started before that column existed is therefore not found
 * (it shows as not running); stop it from the dashboard once.
 *
 * #3051 — a Docker-discovered control (`source: "docker"`, a Compose service's
 * log monitor) is agent-controllable too: it is listed, started and stopped
 * here. Its session is matched by its stable name, `docker-logs:<containerName>`
 * (the identity the operator's Dock gives it), never by command. Compose stack
 * actions (`docker-stack:` sessions) are not dock controls and stay out.
 */
import type { FastifyInstance } from "fastify";
import { realpathSync } from "node:fs";
import path from "node:path";
import { and, desc, eq } from "drizzle-orm";
import { sessions } from "../db/schema.js";
import type { DockControl } from "../shared/types.js";
import { parseHostCwds } from "./host-cwds.js";
import { isHostRejection, resolveHostDockControls } from "./host-git.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { projectCwdOnHost, resolveTargetHost } from "./placement.js";
import { getProjectRow } from "./session-host.js";
import { killSession } from "./session-lifecycle.js";
import { withLiveStatus } from "./session-live-info.js";
import { isSiblingWorktreeCwd } from "./session-cwd.js";
import { getStoredSettings } from "./settings.js";
import { controlInstalling, DOCK_CONTROL_INSTALLING } from "./dock-setup.js";
import { discoveredDockerControls } from "./docker-discovery.js";
import type { DockerDockControl } from "./docker-service-detect.js";
import { createKeyedLock } from "./keyed-lock.js";
import { findActiveDockSession } from "./project-records.js";
import { hostUnreachableText } from "./remote-host-errors.js";

export interface DockControlView {
  id: string;
  title: string;
  command: string;
  cwd?: string;
  port?: number;
  preview?: boolean;
  /** #3051 — set on a Docker log monitor (a discovered Compose service). */
  source?: "docker";
  docker?: DockerDockControl["docker"];
  running: { sessionId: number; status: string; cwd: string | null } | null;
}

export type DockControlResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: number; message: string; body?: Record<string, unknown> };

const fail = (status: number, message: string, body?: Record<string, unknown>) =>
  ({ ok: false, status, message, ...(body ? { body } : {}) }) as const;

/** The checkout a control is resolved and launched against: the project's own,
 * or its checkout on the host a start names (`StartTarget.hostId`). */
interface LaunchBase {
  hostId: string;
  cwd: string;
}

/** The project's checkout on `hostId` (its own host when none is named). A host
 * the project is not on is refused rather than guessed at: `dock.json` is read
 * from the checkout there, and the session runs in it. */
function resolveLaunchBase(
  project: { hostId: string; cwd: string; hostCwds: string | null },
  hostId: string | undefined,
): DockControlResult<LaunchBase> {
  if (hostId === undefined || hostId === project.hostId) {
    return { ok: true, value: { hostId: project.hostId, cwd: project.cwd } };
  }
  const cwd = projectCwdOnHost(project, hostId, parseHostCwds(project.hostCwds));
  if (cwd === null) {
    return fail(409, `The project has no checkout on host ${hostId}`, {
      code: "no_checkout_on_host",
    });
  }
  return { ok: true, value: { hostId, cwd } };
}

/** The project's configured (`.crs/dock.json` + global) controls, read from its
 * checkout on `hostId` (default: the project's own host). Docker-discovered
 * controls are resolved separately (dockerLogControls). */
export async function configuredControls(
  app: FastifyInstance,
  projectId: number,
  hostId?: string,
): Promise<DockControlResult<DockControl[]>> {
  const project = getProjectRow(app, projectId);
  if (!project) return fail(404, "Project not found");
  const base = resolveLaunchBase(project, hostId);
  if (!base.ok) return base;
  const { hostId: host, cwd } = base.value;
  const read = await resolveHostDockControls(app, host, cwd);
  if (read.ok) return { ok: true, value: read.value };
  // #3428 — an agent that answered is not reported as unreachable: one that
  // rejected the read (its cwd outside its PROJECTS_ROOTS) or predates the
  // route is a 409 that says so; only an outage is the retryable 503.
  if (read.reason === "unsupported") {
    return fail(409, read.detail, { code: "host_unsupported", updateHint: read.updateHint });
  }
  if (isHostRejection(read)) {
    return fail(409, `Host ${host} refused the dock read: ${read.detail}`, {
      code: "host_refused",
    });
  }
  app.log.warn({ hostId: host, detail: read.detail }, "host unreachable, dock unavailable");
  return fail(503, hostUnreachableText(host, read.detail));
}

/** The active dock session launched from `controlId`, newest first. */
export function findRunningDockSession(
  app: FastifyInstance,
  projectId: number,
  controlId: string,
): typeof sessions.$inferSelect | undefined {
  return app.db
    .select()
    .from(sessions)
    .where(
      and(
        eq(sessions.projectId, projectId),
        eq(sessions.kind, "dock"),
        eq(sessions.status, "active"),
        eq(sessions.dockControlId, controlId),
      ),
    )
    .orderBy(desc(sessions.id))
    .get();
}

/** Whether the control ever had a session tagged with its id, in any status. */
function hadDockSession(app: FastifyInstance, projectId: number, controlId: string): boolean {
  const row = app.db
    .select({ id: sessions.id })
    .from(sessions)
    .where(
      and(
        eq(sessions.projectId, projectId),
        eq(sessions.kind, "dock"),
        eq(sessions.dockControlId, controlId),
      ),
    )
    .get();
  return row !== undefined;
}

/** #3051 — the session name a Docker log monitor runs under, as the operator's
 * Dock names it (frontend dockHelpers.ts's dockerSessionIdentity). */
export function dockerLogsSessionName(control: DockerDockControl): string {
  return `docker-logs:${control.docker.containerName}`;
}

/** The project's Docker log-monitor controls: none while Settings → Projects & previews →
 * Docker services is off (the same kill-switch the operator's Dock and the
 * docker routes honour). Throws when the project's host cannot be asked. */
async function dockerLogControls(
  app: FastifyInstance,
  project: { cwd: string; hostId: string },
): Promise<DockerDockControl[]> {
  if (!getStoredSettings(app.db).dock.dockerServices) return [];
  return discoveredDockerControls(app, project);
}

/** A Docker log-monitor control of THIS project, by id. Only an id the
 * project's own discovery produced resolves, so the session name derived from
 * it can never point at a stack action's `docker-stack:` session. */
async function resolveDockerControl(
  app: FastifyInstance,
  projectId: number,
  controlId: string,
): Promise<DockControlResult<DockerDockControl>> {
  if (!controlId.startsWith("docker:")) return fail(404, "Dock control not found");
  const project = getProjectRow(app, projectId);
  if (!project) return fail(404, "Project not found");
  let controls: DockerDockControl[];
  try {
    controls = await dockerLogControls(app, project);
  } catch (err) {
    app.log.warn({ hostId: project.hostId, err }, "docker discovery unavailable");
    return fail(503, hostUnreachableText(project.hostId, err));
  }
  const control = controls.find((c) => c.id === controlId);
  return control ? { ok: true, value: control } : fail(404, "Dock control not found");
}

/** The active session of any dock control of the project: a configured one by
 * `dock_control_id`, a Docker log monitor by its `docker-logs:` name. */
export async function findRunningControlSession(
  app: FastifyInstance,
  projectId: number,
  controlId: string,
): Promise<typeof sessions.$inferSelect | undefined> {
  const tagged = findRunningDockSession(app, projectId, controlId);
  if (tagged || !controlId.startsWith("docker:")) return tagged;
  const docker = await resolveDockerControl(app, projectId, controlId);
  if (!docker.ok) return undefined;
  return findActiveDockSession(app.db, projectId, dockerLogsSessionName(docker.value)) ?? undefined;
}

/** Live status of a dock session row, on whichever host it runs. */
async function liveStatusOf(
  app: FastifyInstance,
  projectId: number,
  row: typeof sessions.$inferSelect,
): Promise<string> {
  const project = getProjectRow(app, projectId)!;
  const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
  const live = await withLiveStatus(app, row, idleThresholdMs, row.hostId ?? project.hostId);
  return live.sessionStatus;
}

export async function listDockControls(
  app: FastifyInstance,
  projectId: number,
): Promise<DockControlResult<DockControlView[]>> {
  const controls = await configuredControls(app, projectId);
  if (!controls.ok) return controls;
  const idleThresholdMs = getStoredSettings(app.db).notifications.idleThresholdSeconds * 1000;
  const project = getProjectRow(app, projectId)!;
  const views: DockControlView[] = [];
  for (const control of controls.value) {
    const row = findRunningDockSession(app, projectId, control.id);
    let running: DockControlView["running"] = null;
    if (row) {
      const live = await withLiveStatus(app, row, idleThresholdMs, row.hostId ?? project.hostId);
      running = { sessionId: row.id, status: live.sessionStatus, cwd: row.cwd };
    }
    views.push({
      id: control.id,
      title: control.title,
      command: control.command,
      ...(control.cwd !== undefined ? { cwd: control.cwd } : {}),
      ...(control.port !== undefined ? { port: control.port } : {}),
      ...(control.preview !== undefined ? { preview: control.preview } : {}),
      running,
    });
  }
  // #3051 — the Docker log monitors, under the configured controls (a
  // configured control wins an id collision, as in the operator's Dock). A
  // host that cannot be asked contributes none rather than failing the list.
  let docker: DockerDockControl[] = [];
  try {
    docker = await dockerLogControls(app, project);
  } catch (err) {
    app.log.warn({ hostId: project.hostId, err }, "docker discovery unavailable");
  }
  const configuredIds = new Set(controls.value.map((c) => c.id));
  for (const control of docker) {
    if (configuredIds.has(control.id)) continue;
    const row = findActiveDockSession(app.db, projectId, dockerLogsSessionName(control));
    views.push({
      id: control.id,
      title: control.title,
      command: control.command,
      source: "docker",
      docker: control.docker,
      running: row
        ? { sessionId: row.id, status: await liveStatusOf(app, projectId, row), cwd: row.cwd }
        : null,
    });
  }
  return { ok: true, value: views };
}

/** A control the caller may not act on is reported exactly like a missing one. */
async function resolveControl(
  app: FastifyInstance,
  projectId: number,
  controlId: string,
  hostId?: string,
): Promise<DockControlResult<DockControl>> {
  const controls = await configuredControls(app, projectId, hostId);
  if (!controls.ok) return controls;
  const control = controls.value.find((c) => c.id === controlId && c.source !== "docker");
  return control ? { ok: true, value: control } : fail(404, "Dock control not found");
}

/** Where to run the control: a branch (preview worktree) or an existing
 * worktree path of the project; neither means the control's own cwd. */
export interface StartTarget {
  branch?: string;
  worktreePath?: string;
  /** Run on this host (the project must have a checkout there). Omitted: the
   * project's own placement, as before. Never stored: it is per launch. */
  hostId?: string;
}

/** Launches a session exactly as the dashboard does (`POST /api/sessions`).
 * Supplied by the route, so this service does not depend on the plugin layer. */
export type LaunchSession = (
  payload: Record<string, unknown>,
) => Promise<{ statusCode: number; body: LaunchOutcome }>;

/** The only parts of the launch response this service passes on: numbers and a
 * known code. Upstream message text is deliberately not echoed to the caller. */
export interface LaunchOutcome {
  id?: number;
  code?: "port_in_use" | "setup_failed";
  port?: number;
  holderSessionId?: number;
  /** #3588 — with `setup_failed`: the recipe's outcome and its log's tail. */
  setupDetail?: string;
}

const LAUNCH_FAILURE: Record<number, string> = {
  400: "The launch was refused as invalid.",
  404: "Project not found.",
  409: "The control is already running, or its port is in use.",
  424: "Installing dependencies failed; the command was not run.",
  429: "Too many live sessions.",
  502: "Failed to spawn the session.",
  503: "The spawn outcome is unknown; check the dock.",
};

/** A relative `worktreePath` is anchored at the project checkout (what a
 * session user means), never at the Mullion process's cwd. */
function resolveTargetPath(projectCwd: string, worktreePath: string): string {
  return path.resolve(projectCwd, worktreePath);
}

/** `realpath` that tolerates a path that does not exist yet: the deepest
 * existing ancestor is resolved and the rest appended, so a symlink inside the
 * checkout cannot make an outside directory look like it is inside. */
function realpathLoose(p: string): string {
  const missing: string[] = [];
  let cur = p;
  for (;;) {
    try {
      return path.join(realpathSync(cur), ...missing.reverse());
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      missing.push(path.basename(cur));
      cur = parent;
    }
  }
}

/** A distinct shape from DockControlResult on purpose: the validated path
 * (`cwd`) is for the launch only and never travels in a reply value. */
type TargetCheck =
  { ok: true; cwd: string | undefined } | { ok: false; error: DockControlResult<never> };

/** A bad target is refused before anything is stopped or launched. On success
 * the value is the cwd to launch in (the validated path itself), or undefined
 * when the target is a branch or nothing. */
async function validateTarget(
  app: FastifyInstance,
  projectId: number,
  target: StartTarget,
): Promise<TargetCheck> {
  if (target.branch !== undefined && target.worktreePath !== undefined) {
    return { ok: false, error: fail(400, "pass either branch or worktreePath, not both") };
  }
  const project = getProjectRow(app, projectId)!;
  const base = resolveLaunchBase(project, target.hostId);
  if (!base.ok) return { ok: false, error: base };
  // The launch carries no parent session, so it reads as a person's and skips
  // the project's placement flags: an agent's host is held to them here. An
  // offline or parked host is refused here too, before a switch stops anything.
  if (target.hostId !== undefined) {
    const allowed = resolveTargetHost(app, {
      project,
      target: { hostId: target.hostId },
      unattended: false,
      checkProjectFlags: true,
      announce: false,
    });
    if (!allowed.ok) return { ok: false, error: fail(409, allowed.detail) };
  }
  if (target.worktreePath === undefined) return { ok: true, cwd: undefined };
  // The dock session's cwd must be the project checkout, a directory inside it
  // (a monorepo package), or one of its git worktrees; nothing else (a session
  // has no parent here, so createSessionRecord's child-cwd containment does
  // not apply). On the local host symlinks are resolved first.
  const { hostId, cwd: baseCwd } = base.value;
  const local = hostId === LOCAL_HOST_ID;
  const fix = (p: string) => (local ? realpathLoose(p) : p);
  const root = fix(path.resolve(baseCwd));
  const resolved = fix(resolveTargetPath(path.resolve(baseCwd), target.worktreePath));
  const ok =
    resolved === root ||
    resolved.startsWith(root + path.sep) ||
    (await isSiblingWorktreeCwd({ cwd: baseCwd, hostId }, resolved));
  return ok
    ? { ok: true, cwd: resolved }
    : {
        ok: false,
        error: fail(
          400,
          "worktreePath must be the project checkout, a directory inside it, or one of its git worktrees",
        ),
      };
}

/** A launch that did not produce a session, as the caller sees it: the status,
 * a constant message (or the setup recipe's own outcome) and the known code. */
function launchFailure(statusCode: number, body: LaunchOutcome): DockControlResult<never> {
  const status = statusCode >= 400 ? statusCode : 502;
  const message =
    body.code === "setup_failed" && body.setupDetail !== undefined
      ? body.setupDetail
      : (LAUNCH_FAILURE[status] ?? `Failed to start (HTTP ${status}).`);
  return fail(status, message, {
    ...(body.code !== undefined ? { code: body.code } : {}),
    ...(body.port !== undefined ? { port: body.port } : {}),
    ...(body.holderSessionId !== undefined ? { holderSessionId: body.holderSessionId } : {}),
  });
}

/** One Docker log-monitor start at a time per session name, so two concurrent
 * starts cannot both see "not running" and launch two tails. */
const withDockerLogsLock = createKeyedLock();

/** #3051 — starts a Docker log monitor the way the operator's Dock does
 * (`POST /api/sessions`, `kind: "dock"`, named by its `docker-logs:` identity
 * with `nameLocked`), or returns the one already running (`reused: true`). */
async function startDockerLogControl(
  app: FastifyInstance,
  projectId: number,
  controlId: string,
  target: StartTarget,
  launch: LaunchSession,
): Promise<DockControlResult<{ sessionId: number; reused?: boolean }>> {
  const resolved = await resolveDockerControl(app, projectId, controlId);
  if (!resolved.ok) return resolved;
  if (
    target.branch !== undefined ||
    target.worktreePath !== undefined ||
    target.hostId !== undefined
  ) {
    return fail(
      400,
      "A Docker log monitor runs on the project's own host; branch, worktreePath and hostId do not apply",
    );
  }
  const control = resolved.value;
  const name = dockerLogsSessionName(control);
  return withDockerLogsLock(`${projectId}:${name}`, async () => {
    const running = findActiveDockSession(app.db, projectId, name);
    if (running) {
      if ((await liveStatusOf(app, projectId, running)) !== "exited") {
        return { ok: true, value: { sessionId: running.id, reused: true } };
      }
      await killSession(app, running.id, "detach");
    }
    const { statusCode, body } = await launch({
      projectId,
      command: control.command,
      kind: "dock",
      dockControlId: control.id,
      name,
      nameLocked: true,
    });
    if (statusCode !== 201 || typeof body.id !== "number") return launchFailure(statusCode, body);
    return { ok: true, value: { sessionId: body.id } };
  });
}

export async function startDockControl(
  app: FastifyInstance,
  projectId: number,
  controlId: string,
  target: StartTarget,
  launch: LaunchSession,
): Promise<DockControlResult<{ sessionId: number; reused?: boolean }>> {
  const control = await resolveControl(app, projectId, controlId, target.hostId);
  if (!control.ok) {
    // Not a configured control: a Docker log monitor of the project, or a 404.
    return control.status === 404
      ? startDockerLogControl(app, projectId, controlId, target, launch)
      : control;
  }
  const running = findRunningDockSession(app, projectId, controlId);
  if (running) {
    // The row says active, but its process may have died before the
    // reconciler noticed: decide on live state, and reap a dead row.
    if ((await liveStatusOf(app, projectId, running)) !== "exited") {
      return fail(409, "Dock control is already running", { sessionId: running.id });
    }
    await killSession(app, running.id, "detach");
  }
  // #3588 — a start already waiting for the setup recipe has no row yet.
  if (controlInstalling(projectId, controlId)) return fail(409, DOCK_CONTROL_INSTALLING);
  const c = control.value;
  const checked = await validateTarget(app, projectId, target);
  if (!checked.ok) return checked.error;
  const worktreeRefresh =
    c.worktreeRefresh ?? getStoredSettings(app.db).dock?.defaultWorktreeRefresh ?? false;
  const payload = {
    projectId,
    command: c.command,
    kind: "dock",
    dockControlId: c.id,
    name: c.title,
    ...(target.hostId !== undefined ? { targetHostId: target.hostId } : {}),
    ...(target.branch !== undefined
      ? { worktree: { branch: target.branch }, worktreeRefresh }
      : target.worktreePath !== undefined
        ? { cwd: checked.cwd }
        : c.cwd
          ? { cwd: c.cwd }
          : {}),
    ...(c.env ? { env: c.env } : {}),
  };
  const { statusCode, body } = await launch(payload);
  if (statusCode !== 201 || typeof body.id !== "number") return launchFailure(statusCode, body);
  return { ok: true, value: { sessionId: body.id } };
}

export async function stopDockControl(
  app: FastifyInstance,
  projectId: number,
  controlId: string,
  // The host a switch is about to start the control on: with nothing running,
  // the control is looked up there, not in the project host's dock.json.
  hostIdWhenStopped?: string,
): Promise<DockControlResult<{ sessionId: number | null }>> {
  // A control started on another host is defined by THAT host's dock.json, so
  // it is checked there (#3425), not against the project host's.
  const running = findRunningDockSession(app, projectId, controlId);
  // #3813 — a Docker log monitor started via docks.start is tagged with its
  // id: stop that exact row, without re-discovering the control first. A
  // renamed or removed service, Docker services switched off, or a transient
  // docker failure must not orphan a live log tail behind a 404/503.
  if (running && controlId.startsWith("docker:")) {
    await killSession(app, running.id, "detach");
    return { ok: true, value: { sessionId: running.id } };
  }
  const project = getProjectRow(app, projectId);
  const runningHostId = running
    ? running.hostId && project && running.hostId !== project.hostId
      ? running.hostId
      : undefined
    : hostIdWhenStopped;
  const control = await resolveControl(app, projectId, controlId, runningHostId);
  if (!control.ok) {
    if (control.status !== 404) return control;
    // #3051 — an untagged (auto-attached / legacy) Docker log monitor: its
    // session is found by its name, which needs the discovered control.
    const docker = await resolveDockerControl(app, projectId, controlId);
    if (!docker.ok) {
      // #3813 — a tail docks.start already started (and someone stopped) is
      // known by its tagged row: a repeated stop is a no-op, not a 404, even
      // once discovery no longer yields the control.
      return controlId.startsWith("docker:") && hadDockSession(app, projectId, controlId)
        ? { ok: true, value: { sessionId: null } }
        : docker;
    }
    const row = findActiveDockSession(app.db, projectId, dockerLogsSessionName(docker.value));
    if (!row) return { ok: true, value: { sessionId: null } };
    await killSession(app, row.id, "detach");
    return { ok: true, value: { sessionId: row.id } };
  }
  if (!running) return { ok: true, value: { sessionId: null } };
  await killSession(app, running.id, "detach");
  return { ok: true, value: { sessionId: running.id } };
}

/** Stops the control if it is running, then starts it on `target` (a stopped
 * control is simply started there). */
export async function switchDockControl(
  app: FastifyInstance,
  projectId: number,
  controlId: string,
  target: StartTarget,
  launch: LaunchSession,
): Promise<DockControlResult<{ sessionId: number }>> {
  if (target.branch === undefined && target.worktreePath === undefined) {
    return fail(400, "pass branch or worktreePath");
  }
  const control = await resolveControl(app, projectId, controlId, target.hostId);
  if (!control.ok) return control;
  // Validate before stopping: a bad target must not kill a healthy server.
  const checked = await validateTarget(app, projectId, target);
  if (!checked.ok) return checked.error;
  const stopped = await stopDockControl(app, projectId, controlId, target.hostId);
  if (!stopped.ok) return stopped;
  const started = await startDockControl(app, projectId, controlId, target, launch);
  if (started.ok || stopped.value.sessionId === null) return started;
  // The old session is already stopped: say so, so the caller knows to start
  // it again. A constant message (plus the numeric status and the machine
  // `code`), not the upstream text echoed back.
  return {
    ...started,
    message: `The control was stopped but could not be restarted (HTTP ${started.status}); start it again.${
      started.body?.code === "setup_failed" ? `\n${started.message}` : ""
    }`,
  };
}
