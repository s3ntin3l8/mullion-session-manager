// The Docker Compose discovery for one project, moved here from
// routes/project-docker.ts (#3051) so services/dock-control.ts can resolve a
// project's Docker log monitors without a services -> routes import.
// project-docker.ts re-exports these for its existing callers.
import type { FastifyInstance } from "fastify";
import { listProjectCwdsOnHost } from "./project-records.js";
import { LOCAL_HOST_ID } from "./host-registry.js";
import { getRemoteHostClient } from "./remote-host-client.js";
import {
  getComposeServices,
  mapServicesToProject,
  toDockControls,
  type ComposeService,
  type DockerDockControl,
} from "./docker-service-detect.js";

// Issue #73 — every registered project's cwd on the project's own host, used
// to decide which project "owns" a discovered Compose service when project
// directories nest (see docker-service-detect.ts's mapServicesToProject
// doc comment for why the full list is needed rather than just the one
// project's own cwd). Issue #3427: per host, since an agent's checkouts are
// not in this process's filesystem.
function projectCwdsOnHost(app: FastifyInstance, hostId: string): string[] {
  return listProjectCwdsOnHost(app.db, hostId);
}

interface DockerDiscovery {
  services: ComposeService[];
  /** `docker compose` availability on the project's host when the agent reported
   * it; undefined for a local project (toDockControls probes this host itself). */
  composeAvailable?: boolean;
}

// Issue #73 — this project's own discovered Compose services. Shared by the
// dock route in projects-launchers.ts and the docker routes here, so the discovery pass,
// project-ownership mapping, and dedupe logic all live in exactly one place.
// Issue #3427: a remote project's services come from its agent (asked for the
// services under the project's cwd), then are mapped to the project here with
// the same nesting rule. Throws when the agent cannot be reached.
export async function discoverDockerForProject(
  app: FastifyInstance,
  project: { cwd: string; hostId: string },
): Promise<DockerDiscovery> {
  if (project.hostId === LOCAL_HOST_ID) {
    const all = await getComposeServices();
    return {
      services: mapServicesToProject(all, project.cwd, projectCwdsOnHost(app, LOCAL_HOST_ID)),
    };
  }
  const remote = await getRemoteHostClient(app, project.hostId).config.dockerServices(project.cwd);
  return {
    services: mapServicesToProject(
      remote.services,
      project.cwd,
      projectCwdsOnHost(app, project.hostId),
    ),
    composeAvailable: remote.composeAvailable,
  };
}

export async function discoveredServicesForProject(
  app: FastifyInstance,
  project: { cwd: string; hostId: string },
): Promise<ComposeService[]> {
  return (await discoverDockerForProject(app, project)).services;
}

/** The Docker-discovered dock controls for a project, on whichever host it lives. */
export async function discoveredDockerControls(
  app: FastifyInstance,
  project: { cwd: string; hostId: string },
): Promise<DockerDockControl[]> {
  const { services, composeAvailable } = await discoverDockerForProject(app, project);
  return toDockControls(services, composeAvailable);
}
