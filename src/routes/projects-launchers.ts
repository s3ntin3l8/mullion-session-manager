// A project's launchers and dock controls (read-only config), split out of
// routes/projects.ts (#3690). Mounted by projectsRoute, so they share its plugin
// context and hooks.
import type { FastifyInstance } from "fastify";
import { getProjectById } from "../services/project-store.js";
import { resolveProjectActions, resolveProjectDock } from "../services/project-config.js";
import { getStoredSettings } from "../services/settings.js";
import { LOCAL_HOST_ID } from "../services/host-registry.js";
import { getRemoteHostClient } from "../services/remote-host-client.js";
import { resolveGlobalPresets } from "./actions.js";
import { discoveredDockerControls } from "./project-docker.js";
import { hostUnreachableText } from "../services/remote-host-errors.js";

export async function projectsLaunchersRoute(app: FastifyInstance) {
  // Merged launcher list for this project — see project-config.ts for the
  // precedence rules (package.json scripts / tasks.json / .crs/actions.json
  // layered over the global shell/agent/config presets from GET
  // /api/actions). Read-only: launching one of these is just the existing
  // POST /api/sessions using its `command` (and `id` as a stable label).
  app.get<{ Params: { id: string } }>("/api/projects/:id/actions", async (request, reply) => {
    const projectId = Number(request.params.id);
    if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");

    const project = getProjectById(app, projectId);
    if (!project) return reply.notFound();

    if (project.hostId === LOCAL_HOST_ID) {
      const globalPresets = await resolveGlobalPresets(app);
      return resolveProjectActions(project.cwd, globalPresets);
    }
    // Global presets (installed CLIs, global .crs/actions.json) come from
    // the remote agent's own host, not this process — see
    // remote-host-config.ts's actions() and routes/internal.ts's
    // /internal/actions, which resolves both halves host-side already.
    try {
      return await getRemoteHostClient(app, project.hostId).config.actions(project.cwd);
    } catch (err) {
      app.log.warn({ hostId: project.hostId, err }, "host unreachable, actions unavailable");
      return reply.serviceUnavailable(hostUnreachableText(project.hostId, err));
    }
  });

  // Dock controls for this project — persistent monitors (dev server, git
  // status, logs), distinct from one-shot launchers above. Read-only config;
  // turning one "on" is just POST /api/sessions with kind: "dock" (see
  // sessions.ts) using this control's own id/command/cwd.
  //
  // Issue #73 — merges in a control per discovered Docker Compose service,
  // UNDER whatever `.crs/dock.json` already configures (configured wins on an
  // `id` collision — the issue's "manual overrides win"). Issue #3427: a
  // remote-hosted project's services are discovered on its agent.
  app.get<{ Params: { id: string } }>(
    "/api/projects/:id/dock",
    // This route now shells out to `docker` for a local-host project, so it
    // gets its OWN rate-limit bucket rather than the app-wide default (a
    // route-level `config.rateLimit` replaces the global limiter for that
    // route entirely — @fastify/rate-limit's `onRoute` hook gives a route
    // either the global hook or its own, never both). Sized for the
    // frontend's 15s-per-column poll (Dock.tsx): 120/min covers ~30 columns
    // continuously polling from one IP, comfortably above any real
    // dashboard's column count, while the backend's own 10s discovery cache
    // (docker-service-detect.ts) means the actual `docker ps` cost per poll
    // stays flat regardless.
    { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");

      const project = getProjectById(app, projectId);
      if (!project) return reply.notFound();

      // Issue #3427 — the configured controls come from the project's own host
      // (local file read, or the agent's /internal/dock), and the discovered
      // Docker Compose services from that same host, merged UNDER the
      // configured ones (configured wins on an `id` collision).
      let configured: ReturnType<typeof resolveProjectDock>;
      if (project.hostId === LOCAL_HOST_ID) {
        configured = resolveProjectDock(project.cwd, app.config.CRS_CONFIG_DIR);
      } else {
        try {
          configured = await getRemoteHostClient(app, project.hostId).config.dock(project.cwd);
        } catch (err) {
          app.log.warn({ hostId: project.hostId, err }, "host unreachable, dock unavailable");
          return reply.serviceUnavailable(hostUnreachableText(project.hostId, err));
        }
      }
      if (!getStoredSettings(app.db).dock.dockerServices) return configured;

      // A remote host with no Docker (or an older agent without the route)
      // simply contributes no discovered controls.
      let discoveredControls: Awaited<ReturnType<typeof discoveredDockerControls>> = [];
      try {
        discoveredControls = await discoveredDockerControls(app, project);
      } catch (err) {
        if (project.hostId === LOCAL_HOST_ID) throw err;
        app.log.warn({ hostId: project.hostId, err }, "docker discovery on host unavailable");
      }
      const merged = new Map<
        string,
        (typeof discoveredControls)[number] | (typeof configured)[number]
      >();
      for (const control of discoveredControls) merged.set(control.id, control);
      for (const control of configured) merged.set(control.id, control);
      return [...merged.values()];
    },
  );
}
