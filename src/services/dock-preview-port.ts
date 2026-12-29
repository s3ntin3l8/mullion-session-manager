import type { FastifyInstance } from "fastify";
import { resolveHostDockControls } from "./host-git.js";
import { reservePreviewPort } from "./preview-port-reservation.js";
import { hasRoomForPreviewPort, PICKED_PORT_ENV_KEY } from "./session-env-keys.js";

export type DockPreviewPort =
  | { ok: true; env: Record<string, string> | undefined; release?: () => void }
  | { ok: false; detail: string };

/**
 * The env a direct start of a dock control launches with: a control marked
 * `preview` in the dock config of the host it runs on gets `PORT` (its own
 * `port`, else a free one, marked as picked so it is never offered as the
 * project's dev server). Any other launch passes through. A dock config that
 * cannot be read passes through too: it must not stop a control from starting.
 */
export async function withDockPreviewPort(
  app: FastifyInstance,
  params: {
    kind?: string;
    dockControlId?: string;
    env?: Record<string, string>;
    previewPort?: number;
  },
  hostId: string,
  cwd: string,
): Promise<DockPreviewPort> {
  const { kind, dockControlId, env, previewPort } = params;
  const unchanged: DockPreviewPort = { ok: true, env };
  // A branch preview brings its own port; a Docker log monitor is no control
  // of the dock config.
  if (kind !== "dock" || previewPort !== undefined) return unchanged;
  if (dockControlId === undefined || dockControlId.startsWith("docker:")) return unchanged;
  const controls = await resolveHostDockControls(app, hostId, cwd);
  if (!controls.ok) {
    app.log.warn({ hostId, detail: controls.detail }, "dock start: no PORT, config unreadable");
    return unchanged;
  }
  const control = controls.value.find((c) => c.id === dockControlId);
  if (control?.preview !== true) return unchanged;
  const picked = control.port === undefined;
  if (!hasRoomForPreviewPort(env, picked ? 2 : 1)) {
    return {
      ok: false,
      detail: `The preview control "${control.title}" sets too many env vars to add PORT. Remove one in Dock config.`,
    };
  }
  const reserved = await reservePreviewPort(app, hostId, control.port);
  if (!reserved.ok) {
    return { ok: false, detail: `Could not pick a port on the host: ${reserved.detail}` };
  }
  if (!reserved.value) return { ok: false, detail: "No free port for the control on its host" };
  const { port, release } = reserved.value;
  return {
    ok: true,
    env: { ...env, PORT: String(port), ...(picked ? { [PICKED_PORT_ENV_KEY]: "1" } : {}) },
    release,
  };
}
