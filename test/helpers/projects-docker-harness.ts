/**
 * Shared harness for the Docker route suites (test/routes/projects-docker.test.ts
 * and projects-docker-actions.test.ts, split apart in #3705): the compose
 * service fixture, the `node-pty` / `node:child_process` /
 * `docker-service-detect` / `remote-host-client` module factories, the
 * scripted remote agent, the per-file database lifecycle and the project
 * fixture.
 *
 * The `vi.mock(...)` CALLS stay in each test file; they reach the factories
 * below through a dynamic import. So this module must NOT gain a runtime
 * import of a `src/` module that loads `node-pty`, `node:child_process` or
 * the mocked services: it is loaded while those mocks are being built.
 * (`src/db/schema.js` is plain drizzle table definitions; `closeDb` is
 * imported inside the lifecycle hook.)
 *
 * The mutable fixtures the mocked docker-service-detect module reads stay in
 * each test file, because the tests reassign them; the factory reads them
 * through the `state` getter each file passes in.
 */
import { vi, beforeAll, afterAll } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import type * as RemoteHostClientModule from "../../src/services/remote-host-client.js";
import type { buildApp } from "../../src/app.js";
import { projects } from "../../src/db/schema.js";

// Session creation (the /docker/update route) spawns real OS processes
// (systemd-run, dtach) via PtyManager — faked the same way
// test/helpers/sessions-routes.ts fakes them, so this exercises the route/DB
// layer without depending on a real systemd --user session in CI.
export function mockNodePty() {
  return {
    spawn: vi.fn(() => ({
      onData: () => ({ dispose: () => {} }),
      onExit: () => ({ dispose: () => {} }),
      write: vi.fn(),
      resize: vi.fn(),
      kill: vi.fn(),
    })),
  };
}

export function mockChildProcess(actual: typeof ChildProcess) {
  return {
    ...actual,
    spawn: vi.fn(() => {
      const ee = new EventEmitter();
      setImmediate(() => ee.emit("exit", 0));
      return ee;
    }),
  };
}

export interface FixtureService {
  composeProject: string;
  service: string;
  containerName: string;
  workingDir: string;
  state: string;
  status: string;
  imageRef: string;
  imageId: string;
  // Issue #1243 — split from a single `buildOnly` boolean; see
  // src/services/docker-service-detect.ts's ComposeService doc comments.
  buildable: boolean;
  pullable: boolean;
  composeResolvable: boolean;
  configFiles: string[];
  envFile: string | null;
  configHash: string;
}

export function fixtureService(overrides: Partial<FixtureService> = {}): FixtureService {
  return {
    composeProject: "sanctuary",
    service: "web",
    containerName: "sanctuary-web",
    workingDir: "/home/user/sanctuary",
    state: "running",
    status: "Up 6 days",
    imageRef: "ghcr.io/s3ntin3l8/sanctuary:edge",
    imageId: "sha256:current00000000000000000000000000000000000000000000000000000",
    buildable: false,
    pullable: true,
    composeResolvable: true,
    configFiles: [],
    envFile: null,
    configHash: "hash-current",
    ...overrides,
  };
}

/** What the mocked docker-service-detect module reads — each file's own lets. */
export interface DockerFixtureState {
  discoveredServices: FixtureService[];
  pullSucceeds: boolean;
  latestImageId: string;
  restartSucceeds: boolean;
  stopSucceeds: boolean;
  startSucceeds: boolean;
  reconstructedHash: string | null;
}

export function mockDockerServiceDetect(state: () => DockerFixtureState) {
  return {
    getComposeServices: vi.fn(async () => state().discoveredServices),
    // Read by the agent's /internal/docker-services (projects-docker.test.ts's round-trip test).
    isDockerComposeAvailable: vi.fn(async () => true),
    mapServicesToProject: vi.fn((services: FixtureService[], projectCwd: string) =>
      services.filter(
        (s) => s.workingDir === projectCwd || s.workingDir.startsWith(`${projectCwd}/`),
      ),
    ),
    toDockControls: vi.fn(async (services: FixtureService[]) =>
      services.map((s) => ({
        id: `docker:${s.composeProject}:${s.service}`,
        title: s.service,
        command: `docker compose -p '${s.composeProject}' --project-directory '${s.workingDir}' logs -f --tail=200 '${s.service}'`,
        source: "docker" as const,
        docker: {
          composeProject: s.composeProject,
          service: s.service,
          containerName: s.containerName,
          state: s.state,
          status: s.status,
          imageRef: s.imageRef,
          imageId: s.imageId,
          buildable: s.buildable,
          pullable: s.pullable,
        },
      })),
    ),
    shellQuote: vi.fn((v: string) => `'${v}'`),
    // Mirrors the real composeContextFlags() shape closely enough for the
    // route tests below (which assert on substrings of the resulting
    // command), without re-testing its own formatting — that's
    // test/services/docker-service-detect.test.ts's job.
    composeContextFlags: vi.fn((s: FixtureService) => {
      const envFlag = s.envFile ? `--env-file '${s.envFile}' ` : "";
      const fileFlags = s.configFiles.map((f) => `-f '${f}'`).join(" ");
      return `-p '${s.composeProject}' --project-directory '${s.workingDir}' ${envFlag}${fileFlags}`.trim();
    }),
    pullComposeImageQuietly: vi.fn(async () => state().pullSucceeds),
    inspectImageId: vi.fn(async () => (state().pullSucceeds ? state().latestImageId : null)),
    restartComposeService: vi.fn(async () => state().restartSucceeds),
    stopComposeService: vi.fn(async () => state().stopSucceeds),
    startComposeService: vi.fn(async () => state().startSucceeds),
    reconstructConfigHash: vi.fn(async () => state().reconstructedHash),
  };
}

// Issue #3427 — the agent a remote project's Docker discovery and service
// actions go to. A method this file does not script rejects (an unreachable
// host), which every other route that touches a remote project tolerates.
export const agent = {
  scripted: {} as Record<string, (...args: unknown[]) => unknown>,
  calls: [] as { method: string; args: unknown[] }[],
  /** true = the real client, for the in-process agent round trip. */
  passthrough: false,
};

export function mockRemoteHostClient(actual: typeof RemoteHostClientModule) {
  const client = new Proxy(
    {},
    {
      get:
        (_t, method: string) =>
        async (...args: unknown[]) => {
          agent.calls.push({ method, args });
          const fn = agent.scripted[method];
          if (!fn) throw new Error(`host unreachable (${method} not scripted)`);
          return fn(...args);
        },
    },
  );
  return {
    ...actual,
    getRemoteHostClient: (...args: Parameters<typeof actual.getRemoteHostClient>) =>
      agent.passthrough ? actual.getRemoteHostClient(...args) : client,
  };
}

/**
 * The per-file database lifecycle, registered on the calling describe
 * (named by `slug`, because suites in one worker share a pid).
 */
export function useProjectsDockerDb(slug: string): void {
  const tmpDb = path.join(os.tmpdir(), `projects-docker-test-${slug}-${process.pid}.db`);

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  afterAll(async () => {
    const { closeDb } = await import("../../src/db/client.js");
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });
}

// Inserted directly into the DB rather than via POST /api/projects: this
// file's own default cwd ("/home/user/sanctuary") is a fictional path that
// matches fixtureService()'s default workingDir for the mocked
// docker-service-detect module — it was never meant to exist on disk (this
// file mocks that whole module, see projects-docker.test.ts's header comment), and POST
// /api/projects now requires a real, existing directory. Matches the
// direct-insert precedent in webhooks.test.ts for the same reason.
export function createProject(
  app: Awaited<ReturnType<typeof buildApp>>,
  overrides: { cwd?: string; hostId?: string } = {},
): number {
  const [row] = app.db
    .insert(projects)
    .values({
      name: "p",
      cwd: overrides.cwd ?? "/home/user/sanctuary",
      ...(overrides.hostId ? { hostId: overrides.hostId } : {}),
    })
    .returning()
    .all();
  return row.id;
}
