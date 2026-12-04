import { describe, it, expect, vi, onTestFinished } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import type * as ChildProcess from "node:child_process";
import type * as RemoteHostClientModule from "../../src/services/remote-host-client.js";
import { uniqueSessionsDir } from "../helpers/sessions-dir.js";
import { connectTestChannel, seedHostResponse } from "../helpers/hosts.js";
import { pairedAgentEnv } from "../helpers/agent-identity.js";
import {
  type FixtureService,
  agent,
  createProject,
  fixtureService,
  useProjectsDockerDb,
} from "../helpers/projects-docker-harness.js";
import { buildTestApp } from "../helpers/app.js";

// Issue #73 — GET /api/projects/:id/dock merging in discovered Compose
// services, and the two docker/check-update + docker/update routes.
//
// docker-service-detect.ts's own shell-out logic (parsing, dedupe,
// buildable/pullable/composeResolvable heuristics, shell-quoting) is already
// exhaustively covered by test/services/docker-service-detect.test.ts — this
// file mocks that whole module with controllable fixtures so it can focus on
// the ROUTE layer: merge order, manual-override-wins, the local/remote host
// branch, the controlId lookup guard, and createSessionRecord wiring.
//
// The action routes (service and stack actions, rebuild, and the stack
// session identity guards) are in projects-docker-actions.test.ts (#3705),
// on the shared harness in test/helpers/projects-docker-harness.ts.
vi.mock("node-pty", async () =>
  (await import("../helpers/projects-docker-harness.js")).mockNodePty(),
);
vi.mock("node:child_process", async (importOriginal) =>
  (await import("../helpers/projects-docker-harness.js")).mockChildProcess(
    await importOriginal<typeof ChildProcess>(),
  ),
);

// Mutable fixtures the mocked docker-service-detect module reads from —
// reset in each test that needs a non-default value.
let discoveredServices: FixtureService[] = [];
let pullSucceeds = true;
let latestImageId = "sha256:latest0000000000000000000000000000000000000000000000000000000";
const restartSucceeds = true;
const stopSucceeds = true;
const startSucceeds = true;
// `null` mirrors reconstructConfigHash()'s own "couldn't tell" convention —
// tests that care about willRecreate override this per-case.
let reconstructedHash: string | null = "hash-current";

vi.mock("../../src/services/docker-service-detect.js", async () =>
  (await import("../helpers/projects-docker-harness.js")).mockDockerServiceDetect(() => ({
    discoveredServices,
    pullSucceeds,
    latestImageId,
    restartSucceeds,
    stopSucceeds,
    startSucceeds,
    reconstructedHash,
  })),
);
vi.mock("../../src/services/remote-host-client.js", async (importOriginal) =>
  (await import("../helpers/projects-docker-harness.js")).mockRemoteHostClient(
    await importOriginal<typeof RemoteHostClientModule>(),
  ),
);

describe("projects route — Docker Compose service discovery (issue #73)", () => {
  useProjectsDockerDb("core");

  describe("GET /api/projects/:id/dock", () => {
    it("merges discovered Docker services under configured dock.json controls", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({ method: "GET", url: `/api/projects/${projectId}/dock` });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([
        expect.objectContaining({ id: "docker:sanctuary:web", source: "docker" }),
      ]);
    });

    it("a manual dock.json control with the same id overrides the discovered one", async () => {
      discoveredServices = [fixtureService()];
      const configDir = fs.mkdtempSync(path.join(os.tmpdir(), "projects-docker-config-"));
      const previousConfigDir = process.env.CRS_CONFIG_DIR;
      process.env.CRS_CONFIG_DIR = configDir;

      const projectCwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-docker-repo-"));
      fs.mkdirSync(path.join(projectCwd, ".crs"));
      fs.writeFileSync(
        path.join(projectCwd, ".crs", "dock.json"),
        JSON.stringify({
          controls: [
            { id: "docker:sanctuary:web", title: "Web (custom)", command: "tail -f custom.log" },
          ],
        }),
      );
      discoveredServices = [fixtureService({ workingDir: projectCwd })];

      const app = await buildTestApp();
      const projectId = await createProject(app, { cwd: projectCwd });

      const res = await app.inject({ method: "GET", url: `/api/projects/${projectId}/dock` });
      expect(res.json()).toEqual([
        expect.objectContaining({
          id: "docker:sanctuary:web",
          title: "Web (custom)",
          command: "tail -f custom.log",
        }),
      ]);
      // The manual control must not carry the discovered source/docker fields.
      expect(res.json()[0].source).toBeUndefined();
      process.env.CRS_CONFIG_DIR = previousConfigDir;
      fs.rmSync(configDir, { recursive: true, force: true });
      fs.rmSync(projectCwd, { recursive: true, force: true });
    });

    it("settings.dock.dockerServices=false suppresses all discovered controls", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const patch = await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { dock: { dockerServices: false } },
      });
      expect(patch.statusCode).toBe(200);

      const res = await app.inject({ method: "GET", url: `/api/projects/${projectId}/dock` });
      expect(res.json()).toEqual([]);

      // Restore for subsequent tests in this file.
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { dock: { dockerServices: true } },
      });
    });
  });

  describe("POST /api/projects/:id/docker/check-update", () => {
    it("reports updateAvailable when the freshly-pulled image id differs", async () => {
      discoveredServices = [fixtureService()];
      pullSucceeds = true;
      latestImageId = "sha256:different000000000000000000000000000000000000000000000000000";
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/check-update`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        updateAvailable: true,
        latestImageId,
        imageRef: "ghcr.io/s3ntin3l8/sanctuary:edge",
      });
    });

    it("reports updateAvailable:false when the image id is unchanged", async () => {
      discoveredServices = [fixtureService()];
      pullSucceeds = true;
      latestImageId = fixtureService().imageId;
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/check-update`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(res.json()).toMatchObject({ updateAvailable: false });
      expect(res.json().reason).toBeUndefined();
    });

    it("returns reason:'build-only' without attempting a pull", async () => {
      discoveredServices = [fixtureService({ buildable: true, pullable: false })];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/check-update`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ updateAvailable: false, reason: "build-only" });
    });

    it("returns reason:'pull-failed' (200, not 5xx) when the pull fails", async () => {
      discoveredServices = [fixtureService()];
      pullSucceeds = false;
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/check-update`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ updateAvailable: false, reason: "pull-failed" });
    });

    it("404s for a controlId not owned by this project", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/check-update`,
        payload: { controlId: "docker:some-other-project:web" },
      });
      expect(res.statusCode).toBe(404);
    });

    it("400s on a missing controlId rather than 500ing", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/check-update`,
        payload: {},
      });
      expect(res.statusCode).toBe(400);
    });

    it("404s (a true kill-switch, not just visibility) when dockerServices is off, even for a valid controlId", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      const projectId = await createProject(app);
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { dock: { dockerServices: false } },
      });

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/check-update`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(res.statusCode).toBe(404);

      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { dock: { dockerServices: true } },
      });
    });
  });

  describe("POST /api/projects/:id/docker/update", () => {
    it("spawns a kind:dock session with the pull+up command and returns an ephemeral control", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/update`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(typeof body.sessionId).toBe("number");
      expect(body.control).toMatchObject({
        id: "docker-update:sanctuary",
        title: "Update sanctuary",
        source: "docker",
      });
      expect(body.control.command).toContain("pull");
      expect(body.control.command).toContain("up -d");
      // Distinct from the logs command, so Dock.tsx's command-based session
      // matching can never confuse an update run with a log stream.
      expect(body.control.command).not.toContain("logs -f");

      const sessionRes = await app.inject({
        method: "GET",
        url: `/api/sessions?projectId=${projectId}&kind=dock`,
      });
      expect(sessionRes.json()).toEqual([
        expect.objectContaining({
          id: body.sessionId,
          command: body.control.command,
          kind: "dock",
        }),
      ]);
    });

    it("reconstructs the stack's own -f/--env-file flags rather than a bare -p/--project-directory", async () => {
      discoveredServices = [
        fixtureService({
          composeProject: "pocket-portfolio-tracker",
          service: "api",
          containerName: "pocket-portfolio-tracker-api-1",
          workingDir: "/home/user/pocket-portfolio-tracker",
          configFiles: ["/home/user/pocket-portfolio-tracker/docker-compose.prod.yml"],
          envFile: "/home/user/pocket-portfolio-tracker/.env.prod",
        }),
      ];
      const app = await buildTestApp();
      const projectId = await createProject(app, { cwd: "/home/user/pocket-portfolio-tracker" });

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/update`,
        payload: { controlId: "docker:pocket-portfolio-tracker:api" },
      });
      expect(res.statusCode).toBe(201);
      const command: string = res.json().control.command;
      // One -f per config file, and --env-file, on BOTH halves of the
      // pull-then-up command — a bare -p/--project-directory here would
      // instead resolve whatever default-named compose file happens to sit
      // in workingDir (the reported bug: a dev docker-compose.yml sitting
      // next to this prod one).
      expect(
        command.match(/-f '\/home\/user\/pocket-portfolio-tracker\/docker-compose\.prod\.yml'/g),
      ).toHaveLength(2);
      expect(
        command.match(/--env-file '\/home\/user\/pocket-portfolio-tracker\/\.env\.prod'/g),
      ).toHaveLength(2);
    });

    it("rejects a build-only service", async () => {
      discoveredServices = [fixtureService({ buildable: true, pullable: false })];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/update`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(res.statusCode).toBe(400);
    });

    // Issue #1243 — the previously-impossible shape: a service with BOTH a
    // build: key and a real registry image must pass this route's
    // `!pullable` guard (it IS pullable), and separately (test below) the
    // stack/rebuild route's `buildable` guard — the two guards no longer
    // exclude one another the way they did when both read one boolean.
    it("accepts a service that is both buildable and pullable", async () => {
      discoveredServices = [fixtureService({ buildable: true, pullable: true })];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/update`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(res.statusCode).toBe(201);
    });

    it("404s for a controlId not owned by this project", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/update`,
        payload: { controlId: "docker:some-other-project:web" },
      });
      expect(res.statusCode).toBe(404);
    });

    it("400s on a missing controlId rather than 500ing", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/update`,
        payload: {},
      });
      expect(res.statusCode).toBe(400);
    });

    it("404s (a true kill-switch, not just visibility) when dockerServices is off, even for a valid controlId", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      const projectId = await createProject(app);
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { dock: { dockerServices: false } },
      });

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/update`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(res.statusCode).toBe(404);

      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { dock: { dockerServices: true } },
      });
    });

    it("reports willRecreate:true when the on-disk config hash no longer matches the running container's", async () => {
      discoveredServices = [fixtureService({ configHash: "hash-old" })];
      reconstructedHash = "hash-new";
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/update`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(res.json().willRecreate).toBe(true);

      reconstructedHash = "hash-current";
    });

    it("reports willRecreate:false when the on-disk config hash still matches", async () => {
      discoveredServices = [fixtureService({ configHash: "hash-current" })];
      reconstructedHash = "hash-current";
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/update`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(res.json().willRecreate).toBe(false);
    });

    it("reports willRecreate:null (advisory only, never blocks) when the hash can't be reconstructed", async () => {
      discoveredServices = [fixtureService()];
      reconstructedHash = null;
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/update`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().willRecreate).toBeNull();

      reconstructedHash = "hash-current";
    });

    it("reports willRecreate:null (not a spurious true) when the recorded config-hash label was never set", async () => {
      // Hermes review — a container predating the config-hash label (or
      // whose docker/compose version never sets it) has configHash:"",
      // which is trivially !== any real reconstructed hash. That must read
      // as "can't tell," not "yes, will recreate."
      discoveredServices = [fixtureService({ configHash: "" })];
      reconstructedHash = "some-real-hash";
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/update`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().willRecreate).toBeNull();

      reconstructedHash = "hash-current";
    });
  });

  // Full remote-host round-trip, same pattern as test/routes/projects.test.ts
  // — confirms the dock route's remote branch is untouched by issue #73 (no
  // docker fields leak into a remote host's response) end to end, not just
  // via the unreachable-host 503 case above.
  describe("remote host round-trip", () => {
    it("a remote host's own /internal/dock response is merged with the services its agent discovers (#3427)", async () => {
      agent.passthrough = true;
      const AGENT_TOKEN = "test-agent-token";
      const agentCwd = fs.mkdtempSync(path.join(os.tmpdir(), "projects-docker-agent-repo-"));
      // onTestFinished runs its callbacks in reverse, so registering the removal
      // before either buildTestApp() makes it run after both apps are closed.
      onTestFinished(() => fs.rmSync(agentCwd, { recursive: true, force: true }));
      fs.mkdirSync(path.join(agentCwd, ".crs"));
      fs.writeFileSync(
        path.join(agentCwd, ".crs", "dock.json"),
        JSON.stringify({
          controls: [{ id: "remote-logs", title: "Remote logs", command: "tail -f x" }],
        }),
      );

      // Same env swap-and-restore pattern as test/routes/projects.test.ts's
      // own full remote round-trip test — `process.env[key] = undefined`
      // coerces to the STRING "undefined" rather than deleting the key, so
      // restoring a previously-unset var must `delete`, not reassign.
      const agentEnv = {
        MULLION_ROLE: "agent",
        PROJECTS_ROOTS: os.tmpdir(),
        ...pairedAgentEnv(uniqueSessionsDir("projects-docker")),
      };
      const prevEnv: Record<string, string | undefined> = {};
      for (const key of Object.keys(agentEnv)) {
        prevEnv[key] = process.env[key];
        process.env[key] = agentEnv[key as keyof typeof agentEnv];
      }
      discoveredServices = [fixtureService({ workingDir: agentCwd })];
      const agentApp = await buildTestApp();
      for (const key of Object.keys(agentEnv)) {
        if (prevEnv[key] === undefined) delete process.env[key];
        else process.env[key] = prevEnv[key];
      }
      await agentApp.listen({ port: 0, host: "127.0.0.1" });
      const address = agentApp.server.address();
      const agentPort = typeof address === "object" && address ? address.port : 0;

      const app = await buildTestApp();
      const hostRes = await seedHostResponse(app, {
        name: "real-remote",
        baseUrl: `http://127.0.0.1:${agentPort}`,
        token: AGENT_TOKEN,
      });
      const hostId = hostRes.json().id as string;
      connectTestChannel(app, agentApp, hostId);
      const projectId = await createProject(app, { cwd: agentCwd, hostId });

      const res = await app.inject({ method: "GET", url: `/api/projects/${projectId}/dock` });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([
        expect.objectContaining({ id: "docker:sanctuary:web", source: "docker" }),
        expect.objectContaining({ id: "remote-logs", title: "Remote logs" }),
      ]);

      // ...and an action on the discovered service goes to the agent and back.
      const restart = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/service/restart`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(restart.json()).toEqual({ success: true });

      agent.passthrough = false;
    });
  });
});
