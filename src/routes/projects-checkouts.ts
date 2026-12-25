// A project's checkouts across hosts — suggestions, attach, lazy
// materialization — and the duplicate projects that share one origin, split
// out of routes/projects.ts (#3690). Mounted by projectsRoute AFTER its
// onResponse hook, which refreshes the duplicate check on a merge.
import type { FastifyInstance, FastifyReply } from "fastify";
import {
  findOtherProject,
  getProjectById,
  getProjectOrThrow,
  getProjectsByIds,
} from "../services/project-store.js";
import {
  getMaterializeJob,
  startMaterialize,
  takeFailedMaterialize,
} from "../services/checkout-materialize.js";
import {
  attachHostCheckout,
  detectCheckouts,
  ABSOLUTE_HOST_PATH_PATTERN,
  isStorablePath,
} from "../services/host-checkout-detect.js";
import { getDuplicateGroups, mergeProjects } from "../services/project-merge.js";
import { buildOriginIndex, projectHasPath } from "../services/repo-identity.js";
import { LOCAL_HOST_ID, getHostRow } from "../services/host-registry.js";
import { MAX_HOST_CWDS } from "../shared/constants.js";
import { parseHostCwds, parsePlacementConstraints } from "../services/placement.js";
import { parseHostCwdsMeta } from "../services/host-cwds-meta.js";
import { parsePreProvision } from "../services/pre-provision.js";
import { parseProjectGitIdentity } from "../services/git-identity.js";
import { crossProjectFieldsOut } from "../services/cross-project.js";

// What the caller can do next, per route: the same 409 reads differently for
// a create, an edit and an attach.
const DUPLICATE_HINTS = {
  create:
    "Attach this checkout to it, or send allowDuplicate: true to create a separate project anyway.",
  update: "Send allowDuplicate: true to save this change anyway.",
  attach: "That path belongs to it already; a path can only belong to one project.",
} as const;

export function duplicateProjectReply(
  reply: FastifyReply,
  existing: { id: number; name: string; hostId: string },
  context: keyof typeof DUPLICATE_HINTS,
) {
  return reply.code(409).send({
    statusCode: 409,
    error: "Conflict",
    message: `This repository already has a project: ${existing.name}. ${DUPLICATE_HINTS[context]}`,
    code: "DUPLICATE_PROJECT",
    existingProjectId: existing.id,
    existingName: existing.name,
    existingHostId: existing.hostId,
  });
}

const mergeProjectSchema = {
  body: {
    type: "object",
    required: ["into"],
    additionalProperties: false,
    properties: {
      into: { type: "integer", minimum: 1 },
    },
  },
};

const hostCheckoutSchema = {
  body: {
    type: "object",
    required: ["hostId", "cwd"],
    additionalProperties: false,
    properties: {
      hostId: { type: "string", minLength: 1 },
      cwd: { type: "string", minLength: 1, pattern: ABSOLUTE_HOST_PATH_PATTERN },
    },
  },
};

export async function projectsCheckoutsRoute(app: FastifyInstance) {
  // Issue #2090 — where does THIS project already have a clone on other hosts?
  // Read-only: it only suggests (the Edit project dialog's "Detected: <path>
  // · Use"); nothing is written. Asks each eligible host's discovery once, so
  // it shares the discover route's tight rate limit.
  app.get<{ Params: { id: string } }>(
    "/api/projects/:id/host-suggestions",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");
      const project = getProjectById(app, projectId);
      if (!project) return reply.notFound();
      return { hosts: await detectCheckouts(app, project) };
    },
  );

  // Issue #2232 — projects that share one origin, oldest first as the survivor.
  // Served from a cache that project create/edit/delete/merge invalidate;
  // `?refresh=1` (the Check button) forces a fresh read.
  app.get<{ Querystring: { refresh?: string } }>(
    "/api/projects/duplicates",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    async (request) => ({
      groups: await getDuplicateGroups(app, { refresh: request.query.refresh === "1" }),
    }),
  );

  // Merge this project (the duplicate) into `into` (the survivor). Both must
  // resolve to the same origin key the create gate uses.
  app.post<{ Params: { id: string }; Body: { into: number } }>(
    "/api/projects/:id/merge",
    { schema: mergeProjectSchema, config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const duplicateId = Number(request.params.id);
      if (!Number.isInteger(duplicateId)) return reply.badRequest("Invalid project id");
      const survivorId = request.body.into;
      const pair = getProjectsByIds(app, [duplicateId, survivorId]);
      const duplicate = pair.find((p) => p.id === duplicateId);
      const survivor = pair.find((p) => p.id === survivorId);
      if (!duplicate || !survivor) return reply.notFound("Project not found");
      if (duplicate.id !== survivor.id) {
        const index = await buildOriginIndex(app, { projects: [duplicate, survivor] });
        const key = index.get(survivor.id);
        if (!key || key !== index.get(duplicate.id)) {
          return reply.code(409).send({
            statusCode: 409,
            error: "Conflict",
            message: "These projects do not share a readable origin, so they are not duplicates.",
            code: "NOT_SAME_REPO",
          });
        }
      }
      const result = mergeProjects(app, { survivorId, duplicateId });
      if (!result.ok) {
        return reply.code(result.refusal.code === "NOT_FOUND" ? 404 : 409).send({
          statusCode: result.refusal.code === "NOT_FOUND" ? 404 : 409,
          error: result.refusal.code === "NOT_FOUND" ? "Not Found" : "Conflict",
          message: result.refusal.message,
          code: `MERGE_${result.refusal.code}`,
        });
      }
      const row = getProjectOrThrow(app, survivorId);
      return {
        survivor: {
          ...row,
          hostCwds: { ...parseHostCwds(row.hostCwds) },
          hostCwdsMeta: parseHostCwdsMeta(row.hostCwdsMeta),
          placementConstraints: parsePlacementConstraints(row.placementConstraints),
          preProvision: parsePreProvision(row.preProvision),
          gitIdentity: parseProjectGitIdentity(row.gitIdentity) ?? null,
          ...crossProjectFieldsOut(row),
        },
        counts: result.counts,
      };
    },
  );

  // Issue #2231 — attach a checkout on ANOTHER host to an existing project
  // (what "Add as checkout of <project>" does) instead of creating a duplicate.
  app.post<{ Params: { id: string }; Body: { hostId: string; cwd: string } }>(
    "/api/projects/:id/host-checkouts",
    { schema: hostCheckoutSchema, config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");
      const { hostId, cwd } = request.body;
      // Positively validate the request's host before anything is keyed by it.
      if (hostId !== LOCAL_HOST_ID && !getHostRow(app, hostId)) {
        return reply.badRequest(`Unknown hostId ${hostId}`);
      }
      if (!isStorablePath(cwd)) {
        return reply.badRequest("cwd must be an absolute path without '..' segments");
      }
      // The path must not already belong to ANOTHER project: attaching it
      // would create exactly the duplicate this feature prevents.
      const owner = findOtherProject(app, projectId, (p) => projectHasPath(p, hostId, cwd));
      if (owner) return duplicateProjectReply(reply, owner, "attach");
      const result = attachHostCheckout(app, projectId, hostId, cwd);
      if (result === "not-found") return reply.notFound();
      if (result === "own-host") {
        return reply.badRequest(
          "That is the project's own host — create a separate project instead.",
        );
      }
      if (result === "mapped") {
        return reply.code(409).send({
          statusCode: 409,
          error: "Conflict",
          message:
            "This project already has a different path on that host — edit it in Edit project.",
          code: "HOST_PATH_ALREADY_MAPPED",
        });
      }
      if (result === "limit") {
        return reply.badRequest(`A project can map at most ${MAX_HOST_CWDS} hosts.`);
      }
      const row = getProjectOrThrow(app, projectId);
      return {
        ...row,
        hostCwds: { ...parseHostCwds(row.hostCwds) },
        hostCwdsMeta: parseHostCwdsMeta(row.hostCwdsMeta),
        placementConstraints: parsePlacementConstraints(row.placementConstraints),
        preProvision: parsePreProvision(row.preProvision),
        gitIdentity: parseProjectGitIdentity(row.gitIdentity) ?? null,
        ...crossProjectFieldsOut(row),
      };
    },
  );

  // Lazy checkout materialization: the state of the clone job for a project on
  // a host (what the launcher polls after a 202 from POST /api/sessions). A host
  // the project already has a path on reads as `done`; a host nothing was
  // started for reads as `idle`.
  app.get<{ Params: { id: string; hostId: string } }>(
    "/api/projects/:id/host-checkouts/:hostId/materialize",
    { config: { rateLimit: { max: 120, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");
      const { hostId } = request.params;
      const row = getProjectById(app, projectId);
      if (!row) return reply.notFound();
      const job = getMaterializeJob(projectId, hostId);
      if (job) {
        return { state: job.state, cwd: job.cwd, reason: job.reason, detail: job.detail };
      }
      const mapped = parseHostCwds(row.hostCwds)[hostId];
      if (hostId === row.hostId) return { state: "done", cwd: row.cwd };
      if (mapped !== undefined) return { state: "done", cwd: mapped };
      return { state: "idle" };
    },
  );

  // Starts (or joins) the clone job explicitly — the same job a placement
  // starts. Answers 202 with the job state; poll the GET above.
  app.post<{ Params: { id: string; hostId: string } }>(
    "/api/projects/:id/host-checkouts/:hostId/materialize",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (request, reply) => {
      const projectId = Number(request.params.id);
      if (!Number.isInteger(projectId)) return reply.badRequest("Invalid project id");
      const { hostId } = request.params;
      if (hostId !== LOCAL_HOST_ID && !getHostRow(app, hostId)) {
        return reply.badRequest(`Unknown hostId ${hostId}`);
      }
      const row = getProjectById(app, projectId);
      if (!row) return reply.notFound();
      // A new request is a retry: a failure already shown is not replayed.
      takeFailedMaterialize(projectId, hostId);
      const job = startMaterialize(app, projectId, hostId);
      if (job.reason === "host-updating") return reply.conflict(job.detail);
      reply.code(202);
      return { state: job.state, cwd: job.cwd, reason: job.reason, detail: job.detail };
    },
  );
}
