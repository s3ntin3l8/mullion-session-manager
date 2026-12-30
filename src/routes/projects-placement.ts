// The placement preview routes, split out of routes/projects.ts (#3690). Mounted
// by projectsRoute, so they share its plugin context and hooks.
import type { FastifyInstance } from "fastify";
import { getProjectById } from "../services/project-store.js";
import { getHostRow } from "../services/host-registry.js";
import { PLACEMENT_MODES, type PlacementMode } from "../shared/constants.js";
import { previewPlacement } from "../services/placement.js";
import { commandRequiredBin } from "../services/hook-adapters/index.js";

export async function projectsPlacementRoute(app: FastifyInstance) {
  // ---------------------------------------------------------------------------
  // The placement PREVIEW — issue #1726 / roadmap 8.12.
  // ---------------------------------------------------------------------------
  //
  // "Where would a new session land right now, and why?" — the question a
  // user has to be able to answer before they turn automatic placement on.
  //
  // It runs the SAME decision function the spawn path uses
  // (services/placement.ts's previewPlacement, which is the one
  // resolvePlacement also calls), so the preview cannot drift from what
  // would actually happen. It differs only in that it announces nothing
  // (no "placement: chose a host" line — no placement happened) and in
  // that it writes nothing at all: it is a read.
  //
  // Two routes, one decision:
  //   - GET  /api/projects/:id/placement-preview — an existing project. The
  //     mode may be overridden with ?placement=…, because the question a UI
  //     asks is "what would happen if this project were AUTO?", which is
  //     usually NOT the mode the project is stored as (turning the mode ON
  //     is the whole point of the control). Without the override the answer
  //     would be about the stored mode — the opposite of what the user is
  //     asking.
  //   - POST /api/projects/placement-preview    — a project that does not
  //     exist yet (the create-project modal asks BEFORE the row is saved),
  //     with the would-be host and mode in the body.
  //
  // The answer is a NOW reading: load moves between the preview and the
  // spawn, so the UI labels it as such.
  app.get<{ Params: { id: string }; Querystring: { placement?: string; command?: string } }>(
    "/api/projects/:id/placement-preview",
    {
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
      schema: {
        querystring: {
          type: "object",
          properties: {
            // The shared mode vocabulary — the same enum the project's own
            // create/PATCH schemas use, so a preview can never be asked
            // about a mode the project could not actually be set to.
            placement: { type: "string", enum: [...PLACEMENT_MODES] },
            // Issue #2240 — the launch command the preview is for, so a host
            // without its agent CLI is shown as excluded.
            command: { type: "string", maxLength: 4096 },
          },
        },
      },
    },
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");

      const project = getProjectById(app, projectId);
      if (!project) return reply.notFound();

      // The mode ASKED about — the picked one when the caller says so, the
      // project's own when it does not.
      const placement = (request.query.placement ?? project.placement) as PlacementMode;
      const decision = previewPlacement(app, {
        // Issue #1724 — the project's own path and its per-host map travel
        // with the question: a host the project is not on cannot host a
        // session for it, so the preview has to know WHERE the project is
        // to answer the same thing the spawn path would.
        project: {
          hostId: project.hostId,
          placement,
          cwd: project.cwd,
          hostCwds: project.hostCwds,
          placementConstraints: project.placementConstraints,
        },
        requiredAgent:
          request.query.command === undefined
            ? undefined
            : (commandRequiredBin(request.query.command) ?? undefined),
      });
      return { placement, ...decision };
    },
  );

  app.post<{ Body: { hostId: string; placement?: PlacementMode } }>(
    "/api/projects/placement-preview",
    {
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
      schema: {
        body: {
          type: "object",
          required: ["hostId"],
          properties: {
            hostId: { type: "string" },
            // The shared mode vocabulary — the same enum the project's own
            // create/PATCH schemas use, so a preview can never be asked
            // about a mode the project could not actually be set to.
            placement: { type: "string", enum: [...PLACEMENT_MODES] },
          },
        },
      },
    },
    async (request, reply) => {
      const { hostId } = request.body;
      // A preview for a host that is not registered would answer a question
      // about a machine Mullion does not know — say so rather than guess.
      if (!getHostRow(app, hostId)) return reply.notFound(`Unknown host ${hostId}`);
      const placement = request.body.placement ?? "pinned";
      // Issue #1724 — a project that does not exist yet has no per-host map:
      // it lives on the host it is being created on, and nowhere else. That
      // is the honest answer for a would-be project, and it is the same one
      // the spawn path will give once the row is saved.
      const decision = previewPlacement(app, { project: { hostId, placement } });
      return { placement, ...decision };
    },
  );
}
