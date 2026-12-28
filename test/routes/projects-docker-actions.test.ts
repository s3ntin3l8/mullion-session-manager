import { describe, it, expect, vi } from "vitest";
import type * as ChildProcess from "node:child_process";
import type * as RemoteHostClientModule from "../../src/services/remote-host-client.js";
import { eq } from "drizzle-orm";
import { sessions } from "../../src/db/schema.js";
import {
  type FixtureService,
  createProject,
  fixtureService,
  useProjectsDockerDb,
} from "../helpers/projects-docker-harness.js";
import { buildTestApp } from "../helpers/app.js";

// The Docker action routes: per-service and stack-wide actions, rebuild, and
// the stack session identity guards (#73 5a, #1223, #1232). Split out of
// projects-docker.test.ts (#3705); see its header for what this route layer
// mocks and why, and test/helpers/projects-docker-harness.ts for the harness.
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
const pullSucceeds = true;
const latestImageId = "sha256:latest0000000000000000000000000000000000000000000000000000000";
let restartSucceeds = true;
let stopSucceeds = true;
let startSucceeds = true;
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
  useProjectsDockerDb("actions");

  describe("POST /api/projects/:id/docker/service/{restart,stop,start}", () => {
    const cases: Array<{
      path: string;
      flag: "restartSucceeds" | "stopSucceeds" | "startSucceeds";
    }> = [
      { path: "restart", flag: "restartSucceeds" },
      { path: "stop", flag: "stopSucceeds" },
      { path: "start", flag: "startSucceeds" },
    ];

    for (const { path: actionPath, flag } of cases) {
      it(`${actionPath}: returns {success:true} and forces a discovery refresh on success`, async () => {
        discoveredServices = [fixtureService()];
        if (flag === "restartSucceeds") restartSucceeds = true;
        if (flag === "stopSucceeds") stopSucceeds = true;
        if (flag === "startSucceeds") startSucceeds = true;
        const app = await buildTestApp();
        const projectId = await createProject(app);

        const { getComposeServices } = await import("../../src/services/docker-service-detect.js");
        vi.mocked(getComposeServices).mockClear();

        const res = await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/docker/service/${actionPath}`,
          payload: { controlId: "docker:sanctuary:web" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ success: true });
        expect(vi.mocked(getComposeServices)).toHaveBeenCalledWith(true);
      });

      it(`${actionPath}: returns {success:false} without forcing a refresh when the action fails`, async () => {
        discoveredServices = [fixtureService()];
        if (flag === "restartSucceeds") restartSucceeds = false;
        if (flag === "stopSucceeds") stopSucceeds = false;
        if (flag === "startSucceeds") startSucceeds = false;
        const app = await buildTestApp();
        const projectId = await createProject(app);

        const { getComposeServices } = await import("../../src/services/docker-service-detect.js");
        vi.mocked(getComposeServices).mockClear();

        const res = await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/docker/service/${actionPath}`,
          payload: { controlId: "docker:sanctuary:web" },
        });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({ success: false });
        expect(vi.mocked(getComposeServices)).not.toHaveBeenCalledWith(true);

        restartSucceeds = true;
        stopSucceeds = true;
        startSucceeds = true;
      });

      it(`${actionPath}: 404s for a controlId not owned by this project`, async () => {
        discoveredServices = [fixtureService()];
        const app = await buildTestApp();
        const projectId = await createProject(app);

        const res = await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/docker/service/${actionPath}`,
          payload: { controlId: "docker:some-other-project:web" },
        });
        expect(res.statusCode).toBe(404);
      });
    }
  });

  describe("POST /api/projects/:id/docker/stack/{restart,apply,stop}", () => {
    const cases = [
      { path: "restart", idPrefix: "docker-restart", titlePrefix: "Restart" },
      { path: "apply", idPrefix: "docker-apply", titlePrefix: "Apply config" },
      { path: "stop", idPrefix: "docker-stop", titlePrefix: "Stop" },
    ];

    for (const { path: actionPath, idPrefix, titlePrefix } of cases) {
      it(`${actionPath}: spawns a kind:dock session and returns an ephemeral control`, async () => {
        discoveredServices = [fixtureService()];
        const app = await buildTestApp();
        const projectId = await createProject(app);

        const res = await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/docker/stack/${actionPath}`,
          payload: { controlId: "docker:sanctuary:web" },
        });
        expect(res.statusCode).toBe(201);
        const body = res.json();
        expect(typeof body.sessionId).toBe("number");
        expect(body.control).toMatchObject({
          id: `${idPrefix}:sanctuary`,
          title: `${titlePrefix} sanctuary`,
          source: "docker",
        });
      });

      it(`${actionPath}: 404s for a controlId not owned by this project`, async () => {
        discoveredServices = [fixtureService()];
        const app = await buildTestApp();
        const projectId = await createProject(app);

        const res = await app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/docker/stack/${actionPath}`,
          payload: { controlId: "docker:some-other-project:web" },
        });
        expect(res.statusCode).toBe(404);
      });
    }

    it("restart: command has no -f/--env-file... it's a bare compose restart on the reconstructed context", async () => {
      discoveredServices = [
        fixtureService({ configFiles: ["/home/user/sanctuary/docker-compose.yml"] }),
      ];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/restart`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      const command: string = res.json().control.command;
      expect(command).toContain("restart");
      expect(command).not.toContain("up -d");
      expect(command).not.toContain("pull");
    });

    it("apply: command runs `up -d` and reports willRecreate", async () => {
      discoveredServices = [fixtureService({ configHash: "hash-old" })];
      reconstructedHash = "hash-new";
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/apply`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      const body = res.json();
      expect(body.control.command).toContain("up -d");
      expect(body.control.command).not.toContain("pull");
      expect(body.willRecreate).toBe(true);

      reconstructedHash = "hash-current";
    });
  });

  describe("POST /api/projects/:id/docker/stack/rebuild", () => {
    it("spawns a build+up session and reports willRecreate for a build-only service", async () => {
      discoveredServices = [
        fixtureService({ buildable: true, pullable: false, configHash: "hash-old" }),
      ];
      reconstructedHash = "hash-new";
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/rebuild`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.control).toMatchObject({ id: "docker-rebuild:sanctuary", source: "docker" });
      expect(body.control.command).toContain("build --pull");
      expect(body.control.command).toContain("up -d");
      expect(body.willRecreate).toBe(true);

      reconstructedHash = "hash-current";
    });

    it("rejects a service that has a registry image (use pull-restart instead)", async () => {
      discoveredServices = [fixtureService({ buildable: false, pullable: true })];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/rebuild`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(res.statusCode).toBe(400);
    });

    it("404s for a controlId not owned by this project", async () => {
      discoveredServices = [fixtureService({ buildable: true, pullable: false })];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/rebuild`,
        payload: { controlId: "docker:some-other-project:web" },
      });
      expect(res.statusCode).toBe(404);
    });

    // Issue #1243 — the mirror-image guard now reads `buildable`, not the
    // inverse of the pull route's `pullable` guard, so a service with BOTH
    // facts true passes here too (paired with the same-shape test in
    // docker/update above — together they pin that neither route can ever
    // 400 the other's representative for this shape, per docs/dock.md's
    // "independently gated" guarantee).
    it("accepts a service that is both buildable and pullable", async () => {
      discoveredServices = [fixtureService({ buildable: true, pullable: true })];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/rebuild`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(res.statusCode).toBe(201);
    });
  });

  // Issue #73 follow-up plan (5a) — the five stack-wide action ids
  // (docker-update, docker-restart, docker-apply, docker-rebuild,
  // docker-stop) previously had no shared concept of "already running on
  // this stack": command-string comparison alone can't catch a second
  // action clicked mid-run, since each of the five runs a DIFFERENT
  // command. Refused by keying every stack-wide session on the compose
  // project instead.
  describe("stack-wide action session identity (issue #73 follow-up, 5a)", () => {
    it("a second stack action on the SAME compose project reuses the first session rather than starting a concurrent one", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      // Issue #1232 — findActiveStackSession now cross-checks
      // `app.pty.isMasterAliveState` (a three-way, not `isMasterAlive`'s
      // plain boolean), so this stack of tests mocks that instead.
      vi.spyOn(app.pty, "isMasterAliveState").mockResolvedValue("alive");
      const projectId = await createProject(app);

      const first = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/apply`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(first.statusCode).toBe(201);
      const firstBody = first.json();
      expect(firstBody.reused).toBeUndefined();

      // A DIFFERENT action (restart, not apply) on the same stack while
      // the first is still active — command-string matching would never
      // catch this, since "restart" and "up -d" share no substring.
      const second = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/restart`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(second.statusCode).toBe(201);
      const secondBody = second.json();
      expect(secondBody.sessionId).toBe(firstBody.sessionId);
      expect(secondBody.reused).toBe(true);

      // Exactly one kind:dock session exists for this stack, not two.
      const sessionsRes = await app.inject({
        method: "GET",
        url: `/api/sessions?projectId=${projectId}&kind=dock`,
      });
      expect(sessionsRes.json()).toHaveLength(1);
    });

    // Issue #1182, integration-level sanity check — the actual regression
    // guard for the race itself is createKeyedLock's own deterministic unit
    // tests at the bottom of this file, not this test. The check-then-create
    // race (findActiveStackSession's select, then createSessionRecord's
    // insert) is a single-microtask-wide window in a synchronous-SQLite
    // codebase; two `app.inject()` calls racing under `Promise.all` don't
    // reliably land in it (Hermes review, PR #1182: this test passed on one
    // host even with the fix fully reverted, because the two requests never
    // actually interleaved there). What this test DOES still verify, deter
    // -ministically: the wiring is correct end-to-end — the route handler
    // actually calls through withStackLock with the right key, and the
    // observable contract (one session, one `reused: true`) holds under
    // ordinary concurrent load, not just sequential load (the neighboring
    // test above).
    it("two CONCURRENT stack actions on the same compose project resolve to exactly one created session", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      vi.spyOn(app.pty, "isMasterAliveState").mockResolvedValue("alive");
      const projectId = await createProject(app);

      const [apply, restart] = await Promise.all([
        app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/docker/stack/apply`,
          payload: { controlId: "docker:sanctuary:web" },
        }),
        app.inject({
          method: "POST",
          url: `/api/projects/${projectId}/docker/stack/restart`,
          payload: { controlId: "docker:sanctuary:web" },
        }),
      ]);

      expect(apply.statusCode).toBe(201);
      expect(restart.statusCode).toBe(201);
      const applyBody = apply.json();
      const restartBody = restart.json();

      // Exactly one of the two started a fresh session; the other reused it.
      const reusedCount = [applyBody.reused, restartBody.reused].filter((r) => r === true).length;
      expect(reusedCount).toBe(1);
      expect(applyBody.sessionId).toBe(restartBody.sessionId);

      const sessionsRes = await app.inject({
        method: "GET",
        url: `/api/sessions?projectId=${projectId}&kind=dock`,
      });
      expect(sessionsRes.json()).toHaveLength(1);
    });

    it("the docker/update route (pull-and-restart) shares the SAME identity as the four stack/* routes", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      vi.spyOn(app.pty, "isMasterAliveState").mockResolvedValue("alive");
      const projectId = await createProject(app);

      const update = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/update`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(update.statusCode).toBe(201);
      const updateBody = update.json();

      const restart = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/restart`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      const restartBody = restart.json();
      expect(restartBody.sessionId).toBe(updateBody.sessionId);
      expect(restartBody.reused).toBe(true);
    });

    it("stack actions on DIFFERENT compose projects never block each other", async () => {
      discoveredServices = [
        fixtureService(),
        fixtureService({
          composeProject: "pocket-dev",
          service: "api",
          containerName: "pocket-dev-api",
          workingDir: "/home/user/sanctuary",
        }),
      ];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const web = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/restart`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      const api = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/restart`,
        payload: { controlId: "docker:pocket-dev:api" },
      });
      expect(api.json().reused).toBeUndefined();
      expect(api.json().sessionId).not.toBe(web.json().sessionId);
    });

    it("starts a genuinely new session once the reused one's DB row is no longer active", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const first = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/apply`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      const firstSessionId = first.json().sessionId;

      app.db
        .update(sessions)
        .set({ status: "exited" })
        .where(eq(sessions.id, firstSessionId))
        .run();

      const second = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/restart`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(second.json().reused).toBeUndefined();
      expect(second.json().sessionId).not.toBe(firstSessionId);
    });

    it("starts a genuinely new session when the reused one's PROCESS has already died, even if the DB row is still 'active' (Hermes review)", async () => {
      // The real gap this covers: `sessions.status` records INTENT, not
      // live process state (AGENTS.md) — a `docker compose` process that
      // finished on its own (the common case) isn't reflected in the DB
      // until session-reconciler.ts's own periodic sweep next runs, which
      // can lag by up to its configured interval (5s-1h). The DB-flip test
      // above only proves the SQL predicate excludes non-active rows; it
      // never exercises this window, since it flips the row itself. Here
      // the row is left `status: "active"` — only the underlying systemd
      // scope is reported dead — so this only passes if
      // findActiveStackSession cross-checks `app.pty.isMasterAliveState`,
      // not the DB column alone. Spied directly (mockMasterAlive's own
      // pattern, test/services/session-reconciler.test.ts) rather than
      // routed through the mocked node-pty/child_process spawns —
      // isMasterAliveState shells out to `systemctl` independently of
      // anything those mocks control, so a real dead-vs-alive distinction
      // has to be injected at this layer, the same way the reconciler's own
      // tests do it. `"dead"`, not `"unknown"` — issue #1232's own guard
      // treats "unknown" as live, so this test has to answer with the
      // CONFIRMED-dead variant to still exercise the "starts fresh" branch.
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      const isMasterAliveState = vi.spyOn(app.pty, "isMasterAliveState").mockResolvedValue("alive");
      const projectId = await createProject(app);

      const first = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/apply`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      const firstSessionId = first.json().sessionId;

      // The compose command itself finished — the real systemd scope is
      // gone, but nothing tells the DB row about it yet.
      isMasterAliveState.mockResolvedValue("dead");

      const second = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/restart`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(second.json().reused).toBeUndefined();
      expect(second.json().sessionId).not.toBe(firstSessionId);
    });

    it("never leaks the internal ok:true discriminant onto the wire (Hermes review)", async () => {
      // `startStackSession`'s success variant is `{ ok: true, sessionId,
      // control, reused? }` — spreading (or sending) it directly onto the
      // reply would leak `ok` as a stray field none of the three response
      // consumers (frontend/mcp/cli) have any use for. Two DIFFERENT
      // compose projects (not two calls on the SAME one) so neither
      // request ever reaches findActiveStackSession's isMasterAliveState
      // check — this file's own node:child_process mock only ever fires
      // `exit`, never `close`, which is what a real isMasterAliveState call
      // waits on (see session-reconciler.test.ts's own comment on the
      // identical gotcha) and would pay the full SYSTEMCTL_TIMEOUT_MS
      // (session-process.ts) before resolving, right at vitest's own
      // default test timeout.
      discoveredServices = [
        fixtureService(),
        fixtureService({
          composeProject: "pocket-dev",
          service: "api",
          containerName: "pocket-dev-api",
          workingDir: "/home/user/sanctuary",
        }),
      ];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      // No willRecreate (restart/stop's own response shape).
      const restart = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/restart`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(restart.json()).not.toHaveProperty("ok");

      // With willRecreate (apply/rebuild/update's own response shape) — a
      // DIFFERENT compose project, so this is still a fresh create, not a
      // reuse check.
      const update = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/update`,
        payload: { controlId: "docker:pocket-dev:api" },
      });
      expect(update.json()).not.toHaveProperty("ok");
    });

    it("the created session is named, name-locked and on the project's own host, whatever its flags", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      const projectId = await createProject(app);
      const other = process.platform === "darwin" ? "linux" : "darwin";
      const flags = { platform: [other], allowBurst: false };
      const patched = await app.inject({
        method: "PATCH",
        url: `/api/projects/${projectId}`,
        payload: { placement: "auto", placementConstraints: flags },
      });
      expect(patched.statusCode).toBe(200);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/restart`,
        payload: { controlId: "docker:sanctuary:web" },
      });

      const sessionsRes = await app.inject({
        method: "GET",
        url: `/api/sessions?projectId=${projectId}&kind=dock`,
      });
      expect(sessionsRes.json()).toEqual([
        expect.objectContaining({
          id: res.json().sessionId,
          name: "docker-stack:sanctuary",
          nameLocked: true,
          resolvedHostId: "local",
        }),
      ]);
    });

    it("dock log-streaming resize fix, issue #1112 — the ephemeral control carries composeProject as a real field", async () => {
      // Without this, the frontend has to parse `<actionId>:<composeProject>`
      // back out of the control's own `id` (dockHelpers.ts's
      // EPHEMERAL_STACK_ACTION_PREFIXES) — and a control reconstructed from
      // a live `docker-stack:<composeProject>` session after a workspace
      // switch (Dock.tsx) has no actionId to parse an id like that from in
      // the first place, so it would land in groupDockerControls'
      // `ungrouped` instead of grouping with its own stack.
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/restart`,
        payload: { controlId: "docker:sanctuary:web" },
      });

      expect(res.json().control).toEqual(expect.objectContaining({ composeProject: "sanctuary" }));
    });
  });

  // Issue #1223 — sessions_stack_identity_unique (schema.ts) is a DB-level,
  // defense-in-depth guard for the SAME identity withStackLock already
  // serializes within one process. It only ever fires when a conflicting
  // `docker-stack:<composeProject>` row was created OUTSIDE this process's
  // own lock — modeled here by inserting the conflicting row directly,
  // bypassing withStackLock/createSessionRecord entirely, the same way a
  // second backend process (or a hypothetical future `kind: "dock"` insert
  // that bypasses the lock) would leave one behind. isMasterAliveState is
  // spied directly rather than routed through the mocked node-pty/
  // child_process spawns for the same reason the neighboring describe block
  // above does (see its "never leaks the internal ok:true discriminant"
  // test) — this file's own node:child_process mock only ever fires `exit`,
  // never `close`, which is what a real isMasterAliveState call waits on
  // (session-reconciler.test.ts's own documented fix for the identical
  // gotcha).
  describe("DB-level stack-identity guard, out-of-lock duplicate (issue #1223)", () => {
    function insertActiveStackRow(
      app: Awaited<ReturnType<typeof buildTestApp>>,
      projectId: number,
    ) {
      const [row] = app.db
        .insert(sessions)
        .values({
          projectId,
          command: "docker compose -p sanctuary up -d",
          kind: "dock",
          status: "active",
          name: "docker-stack:sanctuary",
          nameLocked: true,
        })
        .returning()
        .all();
      return row;
    }

    it("reconciles a stale out-of-lock duplicate: flips it to exited, retries, and starts a NEW session", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      // Simulates a second process (or any caller bypassing withStackLock)
      // having already created this stack's session — not through
      // startStackSession, so this row's existence has nothing to do with
      // this process's own mutex.
      const staleRow = insertActiveStackRow(app, projectId);

      // The row's process has actually exited — this is the exact case
      // this issue exists to tolerate, not reject. `"dead"`, not
      // `"unknown"` — issue #1232's own guard treats "unknown" as live, so
      // this test answers with the CONFIRMED-dead variant.
      const isMasterAliveState = vi.spyOn(app.pty, "isMasterAliveState").mockResolvedValue("dead");

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/restart`,
        payload: { controlId: "docker:sanctuary:web" },
      });

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.reused).toBeUndefined();
      expect(body.sessionId).not.toBe(staleRow.id);

      // The stale row itself must be flipped, not deleted — it's session
      // history, same posture as session-reconciler.ts's own sweep.
      const [flipped] = app.db.select().from(sessions).where(eq(sessions.id, staleRow.id)).all();
      expect(flipped?.status).toBe("exited");

      // Exactly one ACTIVE docker-stack session for this project now.
      const activeStackSessions = app.db
        .select()
        .from(sessions)
        .where(eq(sessions.projectId, projectId))
        .all()
        .filter((s) => s.name === "docker-stack:sanctuary" && s.status === "active");
      expect(activeStackSessions).toHaveLength(1);
      expect(activeStackSessions[0]?.id).toBe(body.sessionId);

      expect(isMasterAliveState).toHaveBeenCalled();
    });

    it("an out-of-lock duplicate whose process is genuinely still alive is reused via the conflict handler, no thrown error", async () => {
      // Deliberately does NOT mock isMasterAliveState to a constant
      // `"alive"` — that would let findActiveStackSession's own
      // pre-existing check short-circuit before createSessionRecord is ever
      // called, leaving this test's namesake code path (the NEW conflict
      // handler in startStackSession, added by this issue) completely
      // unexercised. Ordering is the only lever available to target it,
      // since both calls query the same row id: findActiveStackSession's
      // own call is always the FIRST isMasterAliveState call inside
      // withStackLock (it's the first thing the callback does) — answer
      // that `"dead"` so it treats the row as dead and falls through to the
      // insert, which then hits sessions_stack_identity_unique; only the
      // conflict handler's own (second) call answers `"alive"`, confirming
      // the row is genuinely alive after all.
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const staleRow = insertActiveStackRow(app, projectId);
      const isMasterAliveState = vi
        .spyOn(app.pty, "isMasterAliveState")
        .mockResolvedValueOnce("dead")
        .mockResolvedValue("alive");

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/restart`,
        payload: { controlId: "docker:sanctuary:web" },
      });

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.reused).toBe(true);
      expect(body.sessionId).toBe(staleRow.id);

      // Both calls target the SAME row id — the only way to tell "reused
      // via findActiveStackSession's short-circuit" (one call) apart from
      // "reused via the conflict handler" (two calls) is this count.
      expect(isMasterAliveState).toHaveBeenCalledTimes(2);
      expect(isMasterAliveState).toHaveBeenNthCalledWith(1, String(staleRow.id));
      expect(isMasterAliveState).toHaveBeenNthCalledWith(2, String(staleRow.id));

      // Untouched — it really is the live, correct session, not flipped.
      const [row] = app.db.select().from(sessions).where(eq(sessions.id, staleRow.id)).all();
      expect(row?.status).toBe("active");

      // No second row was created for this identity.
      const stackRows = app.db
        .select()
        .from(sessions)
        .where(eq(sessions.projectId, projectId))
        .all()
        .filter((s) => s.name === "docker-stack:sanctuary");
      expect(stackRows).toHaveLength(1);
    });

    // Issue #1232 — a listOwnedScopes timeout (or any other momentary
    // systemctl failure) makes isMasterAliveState resolve "unknown," not
    // "dead." The conflict handler must bail out with no DB write rather
    // than falling through to its own mark-exited-and-recreate branch —
    // treating "unknown" as dead there would permanently orphan a scope
    // that's actually still running, since session-reconciler.ts never
    // revisits a row once it leaves `status: "active"`.
    it("an unverifiable liveness answer in the conflict handler bails out with a 502, never marks the row exited", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      const projectId = await createProject(app);

      const staleRow = insertActiveStackRow(app, projectId);
      const isMasterAliveState = vi
        .spyOn(app.pty, "isMasterAliveState")
        // findActiveStackSession's own call, first: "dead", so it does NOT
        // short-circuit the request via its own `if (existing)` branch —
        // the row appears exited, so the code proceeds to the insert,
        // which then hits sessions_stack_identity_unique and reaches the
        // conflict handler this test actually targets.
        .mockResolvedValueOnce("dead")
        // The conflict handler's own (second) call — the one under test.
        .mockResolvedValueOnce("unknown");

      const res = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/restart`,
        payload: { controlId: "docker:sanctuary:web" },
      });

      expect(res.statusCode).toBe(502);
      // Both calls target the SAME row id — findActiveStackSession's own
      // check, then the conflict handler's.
      expect(isMasterAliveState).toHaveBeenCalledTimes(2);
      expect(isMasterAliveState).toHaveBeenNthCalledWith(1, String(staleRow.id));
      expect(isMasterAliveState).toHaveBeenNthCalledWith(2, String(staleRow.id));

      // Untouched — an unverifiable answer must never flip a row to exited.
      const [row] = app.db.select().from(sessions).where(eq(sessions.id, staleRow.id)).all();
      expect(row?.status).toBe("active");

      // No second row was created for this identity either.
      const stackRows = app.db
        .select()
        .from(sessions)
        .where(eq(sessions.projectId, projectId))
        .all()
        .filter((s) => s.name === "docker-stack:sanctuary");
      expect(stackRows).toHaveLength(1);
    });
  });

  // Issue #1232 — findActiveStackSession's own OWN "unknown" branch,
  // separate from the conflict handler above: an unverifiable/timed-out
  // liveness answer for an EXISTING active row must be treated as live
  // (reused), not dead, or a second `docker compose` invocation would fire
  // against a stack that's still running.
  describe("findActiveStackSession — unverifiable liveness (issue #1232)", () => {
    it("treats an existing active row as reused when its liveness is unverifiable, not as dead", async () => {
      discoveredServices = [fixtureService()];
      const app = await buildTestApp();
      vi.spyOn(app.pty, "isMasterAliveState").mockResolvedValue("alive");
      const projectId = await createProject(app);

      const first = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/apply`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      const firstSessionId = first.json().sessionId;

      // The listing timed out (or D-Bus hiccuped) — momentarily unverifiable,
      // not confirmed dead.
      vi.spyOn(app.pty, "isMasterAliveState").mockResolvedValue("unknown");

      const second = await app.inject({
        method: "POST",
        url: `/api/projects/${projectId}/docker/stack/restart`,
        payload: { controlId: "docker:sanctuary:web" },
      });
      expect(second.statusCode).toBe(201);
      expect(second.json().reused).toBe(true);
      expect(second.json().sessionId).toBe(firstSessionId);

      // Exactly one kind:dock session for this stack — no second
      // `docker compose` invocation was fired against it.
      const sessionsRes = await app.inject({
        method: "GET",
        url: `/api/sessions?projectId=${projectId}&kind=dock`,
      });
      expect(sessionsRes.json()).toHaveLength(1);
    });
  });
});
