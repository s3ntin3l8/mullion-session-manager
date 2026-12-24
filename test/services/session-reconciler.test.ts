import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import type { SessionLiveness } from "../../src/services/session-process.js";
import type { FastifyReply, FastifyRequest } from "fastify";
import { seedHostResponse } from "../helpers/hosts.js";

// Session creation still spawns real OS processes (systemd-run, dtach) via
// PtyManager — faked the same way as test/helpers/sessions-routes.ts, since
// this test drives real create/list through the actual app + DB rather
// than hand-faking drizzle's query builder.
vi.mock("node-pty", () => ({
  spawn: vi.fn(() => ({
    onData: () => ({ dispose: () => {} }),
    onExit: () => ({ dispose: () => {} }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  })),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    spawn: vi.fn((_cmd: string, args?: string[]) => {
      const ee = new EventEmitter() as EventEmitter & { stdout?: EventEmitter };
      // Created synchronously: listOwnedScopes attaches its stdout listener
      // right after spawn(), before any of the setImmediate callbacks below.
      ee.stdout = new EventEmitter();
      setImmediate(() => {
        ee.emit("exit", 0);
        // Issue #1140 — terminate()'s stopScope() now issues a list-units
        // ownership-check spawn FIRST, which (like isMasterAliveBatch)
        // deliberately waits on 'close', not 'exit' — the stdout-delivery
        // race their own doc comments describe. This mock previously only
        // ever fired 'exit', so that listing call hung forever (20s
        // testTimeout) the moment any test here reached terminate(). See
        // test/helpers/mock-spawn.ts's identical fix for the full
        // reasoning.
        setImmediate(() => {
          // H7 test hook: a canned `systemctl --user list-units` reply.
          if (listUnitsOut !== null && args?.includes("list-units")) {
            ee.stdout?.emit("data", Buffer.from(listUnitsOut));
          }
          ee.emit("close", 0);
        });
      });
      return ee;
    }),
  };
});

let listUnitsOut: string | null = null;

const mockSyncTaskTransition = vi.fn().mockResolvedValue(undefined);
vi.mock("../../src/services/task-github-sync.js", () => ({
  syncTaskTransition: mockSyncTaskTransition,
}));

const { buildApp } = await import("../../src/app.js");
const { closeDb } = await import("../../src/db/client.js");
const { reconcileExitedSessions } = await import("../../src/services/session-reconciler.js");
const gitWorktreeModule = await import("../../src/services/git-worktree.js");
const { hosts, projects, sessions, tasks } = await import("../../src/db/schema.js");
const { eq } = await import("drizzle-orm");

type App = Awaited<ReturnType<typeof buildApp>>;

/** Writes `values` onto session `id`'s row. */
function setSession(app: App, id: number, values: Partial<typeof sessions.$inferInsert>) {
  app.db.update(sessions).set(values).where(eq(sessions.id, id)).run();
}

function sessionRow(app: App, id: number) {
  return app.db.select().from(sessions).where(eq(sessions.id, id)).get();
}

const tmpDb = path.join(os.tmpdir(), `session-reconciler-test-${process.pid}.db`);
// The sessions dir a #1771 install has moved away from (named by its trail).
const MOVED_SESSIONS_DIR = path.join(os.tmpdir(), "mullion-moved-sessions-dir");

describe("reconcileExitedSessions", () => {
  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  afterAll(() => {
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });

  afterEach(async () => {
    // Close first, while the mocks the test installed are still in place:
    // the app's own shutdown may talk to them.
    await openApp?.close();
    openApp = undefined;
    vi.restoreAllMocks();
    mockSyncTaskTransition.mockClear();
    listUnitsOut = null;
  });

  // Perf audit finding B8(2) — LocalBackend.liveness(ids) now calls
  // app.pty.isMasterAliveStateBatch(ids) (a single `systemctl --user
  // list-units` call for the whole batch) instead of Promise.all-ing a
  // per-id check. Every test below stubs the batch method uniformly (every
  // id "alive" or every id "dead") — issue #1265's TOTAL tri-state map,
  // answering every id in whatever batch it's called with identically.
  function mockMasterAlive(app: App, alive: boolean) {
    return vi
      .spyOn(app.pty, "isMasterAliveStateBatch")
      .mockImplementation(async (ids: string[]) => livenessOf(ids, alive ? "alive" : "dead"));
  }

  /** A TOTAL liveness map: every requested id answered with `state`. */
  function livenessOf(ids: string[], state: SessionLiveness) {
    const result: Record<string, SessionLiveness> = Object.create(null);
    for (const id of ids) result[id] = state;
    return result;
  }

  /**
   * Spies on resolveBackend so the backend it returns (for `onlyHost`, or for
   * every host when unset) answers each prop in `overrides` with the given
   * value, and everything else with the real backend's own member.
   */
  async function overrideBackend(overrides: Record<string, unknown>, onlyHost?: string) {
    const sessionBackendModule = await import("../../src/services/session-backend.js");
    const realResolveBackend = sessionBackendModule.resolveBackend;
    return vi.spyOn(sessionBackendModule, "resolveBackend").mockImplementation((appArg, hostId) => {
      const real = realResolveBackend(appArg, hostId);
      if (onlyHost !== undefined && hostId !== onlyHost) return real;
      return new Proxy(real, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && Object.hasOwn(overrides, prop)) return overrides[prop];
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    });
  }

  // Every app in this file binds the SAME hooks.sock path (SESSIONS_DIR is
  // per test FILE, not per test), so an app left open by a test that failed
  // before its own close() makes every LATER test in the file fail with
  // "another process is already listening there" — one failed assertion
  // cascading into the whole file (issue #1773). The app therefore belongs
  // to the FILE, not to the test: it is registered here and closed in the
  // afterEach below, whatever the test did. No test closes its own app —
  // there is exactly one close per test, and it happens either way.
  let openApp: App | undefined;

  async function openTestApp() {
    const app = await buildApp();
    openApp = app;
    return app;
  }

  // Rows are created already older than the new-session grace (#2602) unless
  // a test asks for a fresh one, so the existing cases keep exercising the
  // flip itself.
  async function createSession(app: App, opts: { ageMs?: number } = {}) {
    const project = await app.inject({
      method: "POST",
      url: "/api/projects",
      payload: { allowDuplicate: true, createDir: true, name: "p", cwd: "/tmp" },
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/sessions",
      payload: { projectId: project.json().id, command: "bash" },
    });
    const id = created.json().id as number;
    setSession(app, id, { createdAt: new Date(Date.now() - (opts.ageMs ?? 60_000)) });
    return id;
  }

  /** A file-owned app (see openTestApp) with one session created in it. */
  async function openWithSession(opts: { ageMs?: number } = {}) {
    const app = await openTestApp();
    return { app, sessionId: await createSession(app, opts) };
  }

  async function statusOf(app: App, id: number) {
    const res = await app.inject({ method: "GET", url: "/api/sessions" });
    return (res.json() as Array<{ id: number; status: string }>).find((s) => s.id === id)?.status;
  }

  // Runs first, deliberately, while the shared test-file DB still has zero
  // rows — later tests create sessions whose active/exited state would
  // otherwise make "no active sessions at all" untrue by the time this ran.
  it("is a no-op when there are no active sessions", async () => {
    const app = await openTestApp();
    const isMasterAliveSpy = mockMasterAlive(app, true);

    await expect(reconcileExitedSessions(app)).resolves.toBeUndefined();
    expect(isMasterAliveSpy).not.toHaveBeenCalled();
  });

  it("leaves an active session alone when its scope is still alive", async () => {
    const { app, sessionId } = await openWithSession();
    mockMasterAlive(app, true);

    await reconcileExitedSessions(app);

    expect(await statusOf(app, sessionId)).toBe("active");
  });

  // Issue #4341 — a backend's stop() can reject; the pass still finishes.
  it("finishes the teardown of an exited session whose terminate fails", async () => {
    const { app, sessionId } = await openWithSession();
    mockMasterAlive(app, false);
    const terminate = vi.spyOn(app.pty, "terminate").mockRejectedValue(new Error("stop failed"));
    const warn = vi.spyOn(app.log, "warn");

    await expect(reconcileExitedSessions(app)).resolves.toBeUndefined();

    expect(terminate).toHaveBeenCalledWith(String(sessionId));
    expect(await statusOf(app, sessionId)).toBe("exited");
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId }),
      "session reconcile: terminate failed for an exited session",
    );
  });

  // Issue #1770 — the END-TO-END assertion, with the real liveness path
  // (no stubbed isMasterAliveStateBatch): a scope created BEFORE this
  // instance's sessions dir moved keeps its socket in one of the instance's
  // COMPAT dirs and carries the OLD instance id in its unit name. It is
  // neither "owned" by the current dir nor "unverifiable", so before #1770
  // the liveness read "dead" — and the reconciler's destructive branch
  // flipped the row to "exited" and tore the session down while the scope
  // kept running.
  // The second row is the CONTROL for the first: the same listing, but with the
  // scope's socket in a dir this instance does NOT own. The row flips to
  // "exited" — which proves the first row is not passing vacuously (that
  // the real liveness path ran at all, and that the compat dir is what makes
  // the difference).
  it.each<[string, (app: App) => Promise<string>, string]>([
    [
      "leaves a session alone whose scope lives in a compat dir of the owned set (#1770)",
      async (app) => {
        // The dirs this instance may own scopes in: the current one plus every
        // compat root an earlier release shipped for the same configured path.
        const { resolveSessionsDirs } = await import("../../src/plugins/pty.js");
        const owned = resolveSessionsDirs(app.config.SESSIONS_DIR).owned;
        const current = path.resolve(app.config.SESSIONS_DIR);
        const compat = owned.find((dir) => dir !== current);
        expect(compat).toBeDefined();
        return compat as string;
      },
      "active",
    ],
    [
      "exits a session whose scope is outside every owned dir (the control for #1770)",
      async () => "/some-other-instance",
      "exited",
    ],
  ])("%s", async (_title, socketDir, expected) => {
    const { app, sessionId } = await openWithSession();
    const dir = await socketDir(app);

    // A scope created before the move: the old instance id in the unit name,
    // the socket in the OLD dir.
    listUnitsOut = `crs-session-oldinst-${sessionId}.scope loaded active running /usr/bin/dtach -n ${dir}/${sessionId}.sock /usr/bin/zsh -lc bash\n`;

    await reconcileExitedSessions(app);
    expect(await statusOf(app, sessionId)).toBe(expected);
  });

  // #3588 — a dock session that exited on its own keeps its last output and
  // exit code on its row, read from the host before the scope is torn down.
  it("keeps a dock session's last output and exit code when it exits on its own", async () => {
    const { app, sessionId } = await openWithSession();
    const plain = await createSession(app);
    setSession(app, sessionId, { kind: "dock", dockControlId: "dev" });
    // A docker-logs session is `kind: "dock"` too, and its output is not kept.
    setSession(app, plain, { kind: "dock" });
    mockMasterAlive(app, false);
    const scrollback = vi.fn(
      async () => "\x1b[32mstarting\x1b[0m\nError: Cannot find module 'tsx'\n\n",
    );
    await overrideBackend({
      getRenderedScrollback: scrollback,
      liveStatus: vi.fn(async (ids: string[]) =>
        Object.fromEntries(ids.map((id) => [id, { exitCode: 1 }])),
      ),
    });

    await reconcileExitedSessions(app);

    const row = sessionRow(app, sessionId);
    expect(row?.status).toBe("exited");
    expect(row?.lastOutput).toBe("starting\nError: Cannot find module 'tsx'");
    expect(row?.lastExitCode).toBe(1);
    // Only a dev server's output is kept.
    const other = sessionRow(app, plain);
    expect(other?.status).toBe("exited");
    expect(other?.lastOutput).toBeNull();
    expect(scrollback).toHaveBeenCalledTimes(1);
  });

  // Issue #1771 — the END-TO-END assertion for the sessions-dir HISTORY: a
  // scope created before this install's sessions dir MOVED (an operator
  // moved SESSIONS_DIR, or TMPDIR's value changed between runs) keeps its
  // socket in a dir no derivation can name — the compat roots only cover
  // what an earlier RELEASE would have used for the same configured path.
  // Before the history, the scope was neither owned nor unverifiable, so the
  // liveness read "dead" — and the reconciler's destructive branch flipped
  // the row to "exited" and tore the session down while the scope kept
  // running.
  // The second row is the CONTROL for the first: the same install root, the same
  // trail, but the scope's socket sits in a dir the trail does NOT name.
  // The row flips to "exited" — which proves the first row is not passing
  // vacuously, and that the TRAIL is what makes the difference.
  it.each([
    [
      "leaves a session alone whose scope lives in a dir this install has moved away from (#1771)",
      MOVED_SESSIONS_DIR,
      "active",
    ],
    [
      "exits a session whose scope is outside every dir the trail names (the control for #1771)",
      "/some-other-instance",
      "exited",
    ],
  ])("%s", async (_title, socketDir, expected) => {
    // An install root whose trail names the dir the scope still lives in.
    const installRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mullion-home-"));
    fs.writeFileSync(
      path.join(installRoot, "sessions-dirs.json"),
      JSON.stringify({ dirs: [MOVED_SESSIONS_DIR] }),
    );
    const previousHome = process.env.MULLION_HOME;
    process.env.MULLION_HOME = installRoot;
    try {
      const { app, sessionId } = await openWithSession();

      listUnitsOut = `crs-session-oldinst-${sessionId}.scope loaded active running /usr/bin/dtach -n ${socketDir}/${sessionId}.sock /usr/bin/zsh -lc bash\n`;

      await reconcileExitedSessions(app);
      expect(await statusOf(app, sessionId)).toBe(expected);
    } finally {
      // The trail file and the env var are this test's own; the app itself
      // belongs to the file (the afterEach closes it).
      if (previousHome === undefined) delete process.env.MULLION_HOME;
      else process.env.MULLION_HOME = previousHome;
      fs.rmSync(installRoot, { recursive: true, force: true });
    }
  });

  // Issue #1722 / roadmap 8.8 — the reconciler asks the SESSION's host for
  // liveness, not its project's.
  //
  // This is the destructive one: a session that lives on a remote host
  // while its PROJECT lives here would, with the host derived from the
  // project, be checked against THIS host — which does not have it. Told
  // the session is not alive here (true, and the only answer this host can
  // give), the reconciler would flip a perfectly healthy session's row to
  // "exited" and tear it down. The host must come from the row.
  it("asks the SESSION's host for liveness, not its project's (issue #1722)", async () => {
    const { app, sessionId } = await openWithSession();
    // A remote host that is not reachable from here (a closed port): the
    // reconciler must SKIP it entirely rather than treat it as dead.
    app.db.insert(hosts).values({ id: "remote-b", name: "remote-b" }).run();
    // The session lives on remote-b; its project lives here.
    setSession(app, sessionId, { hostId: "remote-b" });

    // This host reports "not alive" — correctly: it does not have the
    // session. That is the answer that must NOT be allowed to flip the row.
    mockMasterAlive(app, false);

    await reconcileExitedSessions(app);

    expect(sessionRow(app, sessionId)?.status).toBe("active");
  });

  // Perf audit finding B8(2), trust-rule regression — isMasterAliveStateBatch
  // resolves "unknown" for every id (not "dead") on a systemctl spawn/parse
  // failure (see its own doc comment in session-process.ts). This pins that
  // a local session's row is left alone in that case — the reconciler's
  // `liveness !== "dead"` skip branch must treat "the batch call itself
  // failed" exactly like "a reachable host's response omitted this key,"
  // not like "confirmed dead." Getting this wrong would mass-exit every
  // active local session on a single transient systemctl error.
  // Issue #1265 — isMasterAliveStateBatch's own contract is TOTAL (every
  // requested id always present), but this reconciler consumes it through a
  // `SessionBackend` seam a duck-typed stub or a version-skewed remote agent
  // could still answer with an omitted key. `liveness !== "dead"` must skip
  // in that case too, not just when the value is the well-formed "unknown" —
  // there's no exhaustive switch to fall through, so an unrecognized/absent
  // value fails safe rather than needing its own explicit branch.
  it.each<[string, (ids: string[]) => Record<string, SessionLiveness>, string]>([
    [
      "leaves an active session alone when the batch liveness check itself fails (total map, every id explicitly unknown)",
      (ids) => livenessOf(ids, "unknown"),
      "active",
    ],
    [
      "leaves an active session alone when the liveness map itself omits the id (non-total stub, defensive fallback)",
      () => Object.create(null),
      "active",
    ],
    [
      "flips an active session to exited once its scope is no longer alive",
      (ids) => livenessOf(ids, "dead"),
      "exited",
    ],
  ])("%s", async (_title, liveness, expected) => {
    const { app, sessionId } = await openWithSession();
    vi.spyOn(app.pty, "isMasterAliveStateBatch").mockImplementation(async (ids: string[]) =>
      liveness(ids),
    );

    await reconcileExitedSessions(app);

    expect(await statusOf(app, sessionId)).toBe(expected);
  });

  // #2602 — a just-created session's scope does not exist yet.
  it("does not flip a row younger than the grace, even when the listing lacks its scope", async () => {
    const { app, sessionId } = await openWithSession({ ageMs: 1_000 });
    mockMasterAlive(app, false);

    await reconcileExitedSessions(app);

    expect(await statusOf(app, sessionId)).toBe("active");
  });

  it("does not flip when a first dead reading is followed by an alive re-read", async () => {
    const { app, sessionId } = await openWithSession();
    const spy = vi
      .spyOn(app.pty, "isMasterAliveStateBatch")
      .mockImplementationOnce(async (ids: string[]) => livenessOf(ids, "dead"))
      .mockImplementation(async (ids: string[]) => livenessOf(ids, "alive"));

    await reconcileExitedSessions(app);

    expect(spy).toHaveBeenCalledTimes(2);
    expect(await statusOf(app, sessionId)).toBe("active");
  });

  it("does not flip when the re-read is unknown", async () => {
    const { app, sessionId } = await openWithSession();
    vi.spyOn(app.pty, "isMasterAliveStateBatch")
      .mockImplementationOnce(async (ids: string[]) => livenessOf(ids, "dead"))
      .mockImplementation(async (ids: string[]) => livenessOf(ids, "unknown"));

    await reconcileExitedSessions(app);

    expect(await statusOf(app, sessionId)).toBe("active");
  });

  // The observed ordering: row inserted, reconcile tick, scope appears after.
  it("regression: a tick before the scope exists leaves the row active and the task alive (#2602)", async () => {
    const { app, sessionId } = await openWithSession({ ageMs: 0 });
    mockMasterAlive(app, false);

    await reconcileExitedSessions(app); // scope not there yet
    expect(await statusOf(app, sessionId)).toBe("active");

    // Past the grace, with the scope now there: still active.
    setSession(app, sessionId, { createdAt: new Date(Date.now() - 60_000) });
    mockMasterAlive(app, true); // scope appears
    await reconcileExitedSessions(app);
    expect(await statusOf(app, sessionId)).toBe("active");
  });

  // B9 — once the liveness check confirms the process is genuinely gone, any
  // seed stashed for this id (the promote flow) can never be picked up by a
  // SessionStart hook again — discard it rather than leaking it forever.
  // Deliberately NOT covered by plain kill()'s own behavior (see
  // pty-manager-lifecycle.test.ts's own coverage of that): this asserts the
  // reconciler's explicit discardPendingSeed() call, independent of
  // whatever kill() itself does or doesn't clear.
  it("discards a stashed seed once a session is confirmed exited (B9)", async () => {
    const { app, sessionId } = await openWithSession();
    app.pty.stashSeed(String(sessionId), "some initial prompt");
    mockMasterAlive(app, false);

    await reconcileExitedSessions(app);

    expect(app.pty.consumeSeed(String(sessionId))).toBeNull();
  });

  // A9 — kill/attach TOCTOU: the row must read non-"active" BEFORE this
  // function awaits cleanupPreviewWorktree, not only after it resolves.
  // Before the fix, a `/ws/terminal` upgrade landing in that window would
  // still see "active" (preValidation/attach re-check both just read that
  // column) and spawn a brand-new systemd-run scope for a program this
  // function had already confirmed (via the liveness check) was dead — orphaning
  // it the moment this function then flips the row underneath it.
  // Issue #1964 — a session that exited on its own gets the same chance to have
  // its isolated worktree reclaimed as one that was killed.
  it("tries to reclaim an exited session's own worktree (#1964)", async () => {
    const { app, sessionId } = await openWithSession();
    mockMasterAlive(app, false);
    const reclaimModule = await import("../../src/services/session-worktree-reclaim.js");
    const reclaim = vi
      .spyOn(reclaimModule, "reclaimSessionWorktree")
      .mockResolvedValue({ status: "skipped", reason: "no-worktree" });

    await reconcileExitedSessions(app);

    expect(reclaim).toHaveBeenCalledWith(app, sessionId);
  });

  it("flips the row to exited BEFORE cleanupPreviewWorktree resolves, not after (A9)", async () => {
    const { app, sessionId } = await openWithSession();
    mockMasterAlive(app, false);
    let resolveCleanup!: (value: boolean) => void;
    const cleanupPromise = new Promise<boolean>((resolve) => {
      resolveCleanup = resolve;
    });
    const cleanupSpy = vi
      .spyOn(gitWorktreeModule, "cleanupPreviewWorktree")
      .mockReturnValue(cleanupPromise);

    const reconcilePromise = reconcileExitedSessions(app);

    // Poll for the flip rather than assuming a fixed number of microtask
    // ticks — the liveness check resolves through a couple of its own layers
    // (LocalBackend.liveness -> app.pty.isMasterAliveStateBatch) before the
    // reconciler reaches the DB write, and hard-coding that depth would be
    // an implementation detail this test shouldn't need to know.
    let row: { status: string } | undefined;
    // (terminate() is awaited between the flip and the cleanup call, so the
    // cleanup spy is also awaited here, bounded by the loop.)
    //
    // The bound is WALL-CLOCK, not a tick count: 200 setImmediate ticks is a
    // fixed budget that a loaded CI runner can exhaust before the reconcile
    // reaches the cleanup call — the assertion then failed even though the
    // behaviour under test is correct (issue #1773). The deadline says what
    // the test means ("the flip happens before the cleanup resolves"), and a
    // loaded runner gets seconds instead of microseconds.
    const deadline = Date.now() + 5_000;
    for (;;) {
      row = sessionRow(app, sessionId);
      if (row?.status === "exited" && cleanupSpy.mock.calls.length > 0) break;
      if (Date.now() > deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }

    // The cleanup call is still pending (we haven't resolved it) — proving
    // this observation genuinely happened DURING the await, not after.
    expect(cleanupSpy).toHaveBeenCalled();
    expect(row?.status).toBe("exited");

    resolveCleanup(true);
    await reconcilePromise;
  });

  it("closes a bound target browser once its session flips to exited (#182)", async () => {
    const { app, sessionId } = await openWithSession();
    const row = sessionRow(app, sessionId)!;
    const { recordSessionBrowserBinding } = await import("../../src/services/session-browsers.js");
    const target = {
      projectId: row.projectId,
      hostId: "local",
      checkoutRoot: "/tmp",
      legacy: true,
    };
    recordSessionBrowserBinding(app, sessionId, target);
    const closeTargetSpy = vi.spyOn(app.browser, "closeTarget").mockResolvedValue(undefined);
    mockMasterAlive(app, false);

    await reconcileExitedSessions(app);

    expect(closeTargetSpy).toHaveBeenCalledWith(target);
  });

  describe("Task Master (6.2/#215, issue #282)", () => {
    /** A session and a task in `status` on it (with `worktreePath`, when given). */
    async function sessionWithTask(
      app: App,
      status: "claimed" | "in_progress" | "reviewing",
      {
        issueNumber = null,
        worktreePath,
      }: { issueNumber?: number | null; worktreePath?: string } = {},
    ) {
      const sessionId = await createSession(app);
      const { projectId } = sessionRow(app, sessionId)!;
      const [task] = app.db
        .insert(tasks)
        .values({ projectId, title: "t", status, sessionId, issueNumber, claimedAt: new Date() })
        .returning()
        .all();
      if (worktreePath) {
        app.db.update(tasks).set({ worktreePath }).where(eq(tasks.id, task.id)).run();
      }
      return { sessionId, projectId, taskId: task.id };
    }

    async function taskRow(app: App, taskId: number) {
      const res = await app.inject({ method: "GET", url: "/api/tasks" });
      return (res.json() as { id: number; status: string; failureReason: string | null }[]).find(
        (t) => t.id === taskId,
      );
    }

    it("flips a claimed task to failed when its session exits before completion", async () => {
      const app = await openTestApp();
      const { taskId } = await sessionWithTask(app, "claimed");
      mockMasterAlive(app, false);

      await reconcileExitedSessions(app);

      const row = await taskRow(app, taskId);
      expect(row?.status).toBe("failed");
      expect(row?.failureReason).toContain("session exited");
    });

    // Issue #973's incident, #988's fix — a scope Mullion itself asked
    // systemd to stop (e.g. task-reseed.ts's force re-seed, terminating a
    // still-active session before spawning a fresh one) sits in
    // "deactivating" for up to systemd's own DefaultTimeoutStopSec before
    // settling. isMasterAliveStateBatch() now folds that into "alive" (see
    // session-process.test.ts for the unit-level coverage of the actual
    // systemctl `--state` widening); this pins the consequence one layer up
    // — the reconciler must not race that window and flip the task to
    // failed / delete the worktree out from under an in-flight re-seed.
    it("does not fail a claimed task or touch its worktree while its scope is deactivating (issue #973/#988)", async () => {
      const app = await openTestApp();
      const { sessionId, taskId } = await sessionWithTask(app, "claimed", {
        worktreePath: "/tmp/.mullion-worktrees/mullion-task-988",
      });
      // Mimics what isMasterAliveStateBatch() itself now reports for a
      // deactivating scope — "alive" — rather than re-deriving the
      // systemctl state string here.
      mockMasterAlive(app, true);

      const removeWorktreeIfCleanMock = vi.fn();

      await overrideBackend({
        removeWorktreeIfClean: removeWorktreeIfCleanMock,
      });

      await reconcileExitedSessions(app);

      expect((await taskRow(app, taskId))?.status).toBe("claimed");
      expect(removeWorktreeIfCleanMock).not.toHaveBeenCalled();
      // Unlike every other test in this describe block, this one
      // deliberately leaves the session "active" and the task "claimed" —
      // that's the whole point. reconcileExitedSessions() scans the shared
      // on-disk test DB for ALL "active" sessions, not just ones the current
      // test created, so left as-is this row would still be a live
      // candidate for a LATER test's own reconcile pass (with THAT test's
      // own, different liveness mock) and get caught by it, corrupting that
      // test's assertions. Every other test here naturally clears its own
      // candidacy by failing/completing the row; this one has to do it
      // explicitly.
      setSession(app, sessionId, { status: "killed" });
    });

    // Issue #988's residual gap, on top of #973/#1001 above — even with the
    // deactivating-as-alive widening, this sweep's own SELECT (top of
    // reconcileExitedSessions) can cache an "active" snapshot a moment
    // before some other writer (task-reseed.ts's force re-seed CAS'ing the
    // same session to "killed" before it awaits its own terminate()) wins
    // the race. If that other writer's target process responds to SIGTERM
    // fast enough, THIS pass's own liveness check can legitimately report
    // "dead" against the now-stale snapshot. Simulated here by having the
    // liveness mock itself flip the row to "killed" as a side effect before
    // resolving "dead" — reproducing "another writer already moved this row
    // off 'active' while the liveness check was in flight."
    // The reconciler must lose its own CAS on that write and back off
    // entirely, not clobber "killed" back to "exited" and race ahead to
    // fail the task / delete the worktree out from under the in-flight
    // re-seed (task 258971's incident, PR #136).
    it("backs off the task-failure/worktree-removal block when another writer wins the race to flip the session first (issue #988)", async () => {
      const app = await openTestApp();
      const { sessionId, taskId } = await sessionWithTask(app, "in_progress", {
        worktreePath: "/tmp/.mullion-worktrees/mullion-task-988-residual",
      });

      vi.spyOn(app.pty, "isMasterAliveStateBatch").mockImplementation(async (ids: string[]) => {
        // Mimics task-reseed.ts's own kill-CAS landing while this exact
        // liveness check is in flight — after this pass's SELECT already
        // read the row as "active", before this pass's own flip-to-exited
        // write runs.
        setSession(app, sessionId, { status: "killed" });
        return livenessOf(ids, "dead");
      });

      // mockResolvedValue, not a bare vi.fn() — matches removeWorktreeIfClean's
      // real Promise<RemoveIfCleanResult> return shape (see the "cleans up
      // the worktree..." test above), so a regression that lets this get
      // called fails on the intended `not.toHaveBeenCalled()` assertion
      // below rather than an unrelated TypeError from session-reconciler.ts
      // awaiting `undefined`.
      const removeWorktreeIfCleanMock = vi.fn().mockResolvedValue({ removed: true });

      await overrideBackend({
        removeWorktreeIfClean: removeWorktreeIfCleanMock,
      });

      await reconcileExitedSessions(app);

      expect(sessionRow(app, sessionId)?.status).toBe("killed");

      expect((await taskRow(app, taskId))?.status).toBe("in_progress");
      expect(removeWorktreeIfCleanMock).not.toHaveBeenCalled();
      expect(mockSyncTaskTransition).not.toHaveBeenCalled();
    });

    it("syncs the failed transition to GitHub for a linked task, with the freshly-updated row and its project", async () => {
      const app = await openTestApp();
      const { projectId, taskId } = await sessionWithTask(app, "claimed", {
        issueNumber: 77,
      });
      mockMasterAlive(app, false);

      await reconcileExitedSessions(app);

      expect(mockSyncTaskTransition).toHaveBeenCalledTimes(1);
      const [, syncedTask, syncedProject, syncedEvent] = mockSyncTaskTransition.mock.calls[0];
      expect(syncedEvent).toBe("failed");
      expect(syncedTask).toMatchObject({ id: taskId, issueNumber: 77, status: "failed" });
      expect(syncedTask.failureReason).toContain("session exited");
      expect(syncedProject).toMatchObject({ id: projectId });
    });

    it("cleans up the worktree once a claimed task's session-death flips it to failed (6.8/#283), only when one was recorded", async () => {
      const app = await openTestApp();
      const { projectId } = await sessionWithTask(app, "claimed", {
        worktreePath: "/tmp/.mullion-worktrees/mullion-task-1",
      });
      mockMasterAlive(app, false);
      const forgetSpy = vi.spyOn(app.browser, "forgetCheckout");

      const removeWorktreeIfCleanMock = vi.fn().mockResolvedValue({ removed: true });

      await overrideBackend({
        removeWorktreeIfClean: removeWorktreeIfCleanMock,
      });

      await reconcileExitedSessions(app);

      expect(removeWorktreeIfCleanMock).toHaveBeenCalledWith(
        "/tmp/.mullion-worktrees/mullion-task-1",
        "/tmp",
      );
      // #2687 — and the removed worktree's browsers are released.
      expect(forgetSpy).toHaveBeenCalledWith(
        projectId,
        "local",
        "/tmp/.mullion-worktrees/mullion-task-1",
      );
    });

    // Issue #3193 — a task whose worker was placed on a remote host keeps its
    // worktree THERE. The cleanup must send the project's path ON THAT HOST
    // (projects.hostCwds), never the primary's project.cwd, which the remote
    // agent does not have.
    it("removes a task's worktree with the worker host's mapped project path, not the primary's cwd (#3193)", async () => {
      const app = await openTestApp();
      const { sessionId, projectId, taskId } = await sessionWithTask(app, "claimed");
      const remoteHostId = "remote-cwd-mapped";
      const remoteCwd = "/Users/bjoern/Projects/branchdam-mobile";
      const worktreePath = `${remoteCwd}/.mullion-worktrees/mullion-task-1`;
      app.db.insert(hosts).values({ id: remoteHostId, name: remoteHostId }).run();
      setSession(app, sessionId, { hostId: remoteHostId });
      app.db
        .update(projects)
        .set({ hostCwds: JSON.stringify({ [remoteHostId]: remoteCwd }) })
        .where(eq(projects.id, projectId))
        .run();
      app.db.update(tasks).set({ worktreePath }).where(eq(tasks.id, taskId)).run();
      mockMasterAlive(app, false);

      const removeWorktreeIfCleanMock = vi.fn().mockResolvedValue({ removed: true });

      await overrideBackend(
        {
          liveness: async () => ({ [sessionId]: "dead" }),

          removeWorktreeIfClean: removeWorktreeIfCleanMock,
        },

        remoteHostId,
      );

      await reconcileExitedSessions(app);

      // The mapped path as the parent cwd, never the primary's "/tmp".
      expect(removeWorktreeIfCleanMock).toHaveBeenCalledWith(worktreePath, remoteCwd);
      expect(removeWorktreeIfCleanMock.mock.calls[0][1]).not.toBe("/tmp");
    });

    // A host with no mapped path cannot be holding this project's worktree.
    // Skip the removal with a warning instead of force/clean-removing against
    // a guessed path the agent there will reject (the #3193 incident).
    it("skips the worktree removal with a warning when the worker host has no mapped project path (#3193)", async () => {
      const app = await openTestApp();
      const { sessionId, taskId } = await sessionWithTask(app, "claimed");
      const remoteHostId = "remote-cwd-unmapped";
      const worktreePath = `/Users/bjoern/Projects/unknown/.mullion-worktrees/mullion-task-2`;
      app.db.insert(hosts).values({ id: remoteHostId, name: remoteHostId }).run();
      setSession(app, sessionId, { hostId: remoteHostId });
      // Deliberately no hostCwds entry for remoteHostId.
      app.db.update(tasks).set({ worktreePath }).where(eq(tasks.id, taskId)).run();
      mockMasterAlive(app, false);

      const removeWorktreeIfCleanMock = vi.fn().mockResolvedValue({ removed: true });

      await overrideBackend(
        {
          liveness: async () => ({ [sessionId]: "dead" }),

          removeWorktreeIfClean: removeWorktreeIfCleanMock,
        },

        remoteHostId,
      );
      const warnSpy = vi.spyOn(app.log, "warn");

      await reconcileExitedSessions(app);

      expect(removeWorktreeIfCleanMock).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({ hostId: remoteHostId }),
        expect.stringContaining("no path for this project on that host"),
      );
    });

    it("still calls syncTaskTransition for a local task (no issueNumber) — the local/GitHub-linked distinction is syncTaskTransition's own job, not duplicated here", async () => {
      const app = await openTestApp();
      const { taskId } = await sessionWithTask(app, "claimed");
      mockMasterAlive(app, false);

      await reconcileExitedSessions(app);

      expect(mockSyncTaskTransition).toHaveBeenCalledTimes(1);
      const [, syncedTask] = mockSyncTaskTransition.mock.calls[0];
      expect(syncedTask).toMatchObject({ id: taskId, issueNumber: null });
    });

    // A9 — the session/task flips used to be gated on `cleanupPreviewWorktree`
    // succeeding (PR #341), specifically because a failed cleanup left the
    // session row "active" for a future reconcile pass to retry, and the
    // task transition was kept in lockstep with that same retry. Now that
    // the session row always flips to "exited" up front (closing A9's
    // reattach race), there IS no future retry pass over this row —
    // `cleanupPreviewWorktree`'s own `pendingRemoval` + sync tick (see
    // git-worktree.ts) is what retries the directory removal instead. If
    // the task transition were still gated on `cleaned`, a session whose
    // worktree happened to fail removal would leave its task stuck at
    // "claimed"/"in_progress" forever, since nothing would ever revisit it
    // again. This is the regression guard for that.
    it("still flips the task to failed even when cleanupPreviewWorktree fails (A9 — no longer gated on cleanup success)", async () => {
      const app = await openTestApp();
      const { sessionId, taskId } = await sessionWithTask(app, "claimed");
      mockMasterAlive(app, false);
      vi.spyOn(gitWorktreeModule, "cleanupPreviewWorktree").mockResolvedValue(false);

      await reconcileExitedSessions(app);

      expect(await statusOf(app, sessionId)).toBe("exited");

      expect((await taskRow(app, taskId))?.status).toBe("failed");
    });

    it.each<[string, "claimed" | "in_progress" | "reviewing", boolean, string]>([
      ["flips an in_progress task to failed the same way", "in_progress", false, "failed"],
      [
        "does not fail a reviewing task whose session exits — the turn is already over",
        "reviewing",
        false,
        "reviewing",
      ],
      ["does not fail the task when the session is still alive", "claimed", true, "claimed"],
    ])("%s", async (_title, status, alive, expected) => {
      const app = await openTestApp();
      const { taskId } = await sessionWithTask(app, status);
      mockMasterAlive(app, alive);

      await reconcileExitedSessions(app);

      expect((await taskRow(app, taskId))?.status).toBe(expected);
    });
  });

  // H7 — a confirmed-dead local session must be fully terminated (scope
  // stop + token/state/agent-guide files), not just kill()ed, or those
  // files leak forever.
  it("terminates a local session (removing its token/state files) once the row flips to exited (H7)", async () => {
    const { app, sessionId } = await openWithSession();
    const id = String(sessionId);
    const terminateSpy = vi.spyOn(app.pty, "terminate");
    const sessionsDir = (app.pty as unknown as { sessionsDir: string }).sessionsDir;
    const tokenPath = path.join(sessionsDir, `${id}.token`);
    mockMasterAlive(app, false);

    await reconcileExitedSessions(app);

    expect(terminateSpy).toHaveBeenCalledWith(id);
    expect(fs.existsSync(tokenPath)).toBe(false);
  });

  it("does not terminate when it lost the CAS to another writer (H7)", async () => {
    const { app, sessionId } = await openWithSession();
    const terminateSpy = vi.spyOn(app.pty, "terminate");
    // The row is flipped by the other writer while liveness is in flight.
    vi.spyOn(app.pty, "isMasterAliveStateBatch").mockImplementation(async (ids: string[]) => {
      setSession(app, sessionId, { status: "killed" });
      return livenessOf(ids, "dead");
    });
    vi.spyOn(gitWorktreeModule, "cleanupPreviewWorktree").mockResolvedValue(true);

    await reconcileExitedSessions(app);

    expect(terminateSpy).not.toHaveBeenCalledWith(String(sessionId));
  });

  // Hardening that makes H7's delete-on-dead safe: a scope carrying THIS
  // instance's own unit prefix whose socket lives under a different dir is
  // "unknown", never "dead" — so it is never terminated.
  it("never terminates a session whose this-instance unit has a socket outside sessionsDir (H7)", async () => {
    const { app, sessionId } = await openWithSession();
    const id = String(sessionId);
    const { deriveInstanceId } = await import("../../src/services/session-process.js");
    const sessionsDir = (app.pty as unknown as { sessionsDir: string }).sessionsDir;
    const inst = deriveInstanceId(path.resolve(sessionsDir));
    listUnitsOut = `crs-session-${inst}-${id}.scope loaded active running /usr/bin/dtach -n /somewhere/else/${id}.sock bash\n`;
    const terminateSpy = vi.spyOn(app.pty, "terminate");

    await reconcileExitedSessions(app);

    expect(terminateSpy).not.toHaveBeenCalledWith(id);
    expect(await statusOf(app, sessionId)).toBe("active");
  });

  // M6 — one row throwing must not abort the rest of the tick.
  it("keeps reconciling the remaining rows when one row's teardown throws (M6)", async () => {
    const app = await openTestApp();
    const first = await createSession(app);
    const second = await createSession(app);
    mockMasterAlive(app, false);
    const real = gitWorktreeModule.cleanupPreviewWorktree;
    vi.spyOn(gitWorktreeModule, "cleanupPreviewWorktree").mockImplementation(async (id, log) => {
      if (id === first) throw new Error("boom");
      return real(id, log);
    });

    await expect(reconcileExitedSessions(app)).resolves.toBeUndefined();
    expect(await statusOf(app, second)).toBe("exited");
  });

  it("does not touch an already-killed session", async () => {
    const { app, sessionId } = await openWithSession();
    await app.inject({ method: "DELETE", url: `/api/sessions/${sessionId}` });

    const isMasterAliveSpy = mockMasterAlive(app, false);
    await reconcileExitedSessions(app);

    // The row was already "killed" (not "active"), so it's outside the
    // query the reconciler selects — this file's shared on-disk DB can
    // still have OTHER leftover "active" sessions from earlier tests
    // (no per-test cleanup here), so the batch call itself may still
    // happen for those — this only asserts THIS session's id was never
    // included in any batch it was asked about.
    for (const call of isMasterAliveSpy.mock.calls) {
      expect(call[0]).not.toContain(String(sessionId));
    }

    expect(await statusOf(app, sessionId)).toBe("killed");
  });

  describe("multi-host (issue #26)", () => {
    /** A project on `hostId` with one session per entry in `rows` (extra column values). */
    async function remoteSessions(
      app: App,
      hostId: string,
      rows: Array<{ createdAt?: Date }> = [{}],
      name = "p",
    ) {
      const project = await app.inject({
        method: "POST",
        url: "/api/projects",
        payload: { allowDuplicate: true, name, cwd: "/x", hostId },
      });
      return app.db
        .insert(sessions)
        .values(rows.map((row) => ({ projectId: project.json().id, command: "bash", ...row })))
        .returning()
        .all();
    }

    /** A fake agent answering the bulk liveness call, on a new host channel named `name`. */
    async function connectAgent(
      app: App,
      name: string,
      liveness: (req: FastifyRequest, reply: FastifyReply) => unknown,
    ) {
      const Fastify = (await import("fastify")).default;
      const agent = Fastify();
      agent.post("/internal/sessions/liveness", liveness);
      await agent.ready();
      const { connectTestChannel } = await import("../helpers/hosts.js");
      const host = await seedHostResponse(app, { name, token: "t" });
      connectTestChannel(app, agent, host.json().id);
      return { agent, hostId: host.json().id as string };
    }

    it("skips an unreachable remote host's sessions entirely, never flipping them to exited", async () => {
      const app = await openTestApp();
      // A local session, alive, alongside a remote one on an unreachable
      // host — the whole point of this test is that the *local* group must
      // still reconcile normally even while the remote group's host is
      // down (grouped-by-host, one failure doesn't abort the other group).
      const localSessionId = await createSession(app);
      mockMasterAlive(app, true);

      const badHost = await seedHostResponse(app, {
        name: "goes-down",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      const [remoteRow] = await remoteSessions(app, badHost.json().id, [{}], "remote-p");

      await reconcileExitedSessions(app);
      // Local session still reconciles (still active — its scope reports
      // alive above), and the remote one is left untouched at "active"
      // rather than being wrongly flipped to "exited" for a host that's
      // merely unreachable right now.
      expect(await statusOf(app, localSessionId)).toBe("active");
      expect(await statusOf(app, remoteRow.id)).toBe("active");
    });

    it("does not exit a session a reachable host's liveness response omits (Hermes review, PR #34)", async () => {
      const app = await openTestApp();
      // Earlier tests in this describe block leave "active" LOCAL sessions
      // behind in this file's shared on-disk DB (no per-test cleanup) —
      // reconcileExitedSessions groups those into a "local" host group too,
      // and this file's child_process mock only ever emits "exit" (never
      // "close"), which the real liveness check waits on — so any test that
      // doesn't stub it hangs forever on that leftover group. Every other
      // test here either stubs this or never leaves an active local
      // session; this one only cares about the remote group below.
      mockMasterAlive(app, true);
      let omittedId: string | null = null;
      const { agent, hostId } = await connectAgent(app, "partial-liveness", async (req) => {
        const { ids } = req.body as { ids: string[] };
        return Object.fromEntries(
          ids.filter((id) => id !== omittedId).map((id) => [id, true] as const),
        );
      });
      const [omitted, included] = await remoteSessions(app, hostId, [{}, {}]);
      omittedId = String(omitted.id);

      await reconcileExitedSessions(app);
      // Omitted key -> "unknown," must be skipped, never treated as "not
      // alive" -> exited (the exact landmine this fix closes).
      expect(await statusOf(app, omitted.id)).toBe("active");
      expect(await statusOf(app, included.id)).toBe("active");

      // server.close()'s callback otherwise hangs until every keep-alive
      // connection closes on its own — fetch()'s undici client holds one
      // open well past this test's assertions.
      await agent.close();
    });

    // Issue #1265 — the coverage this file was missing: a REACHABLE remote
    // host giving an explicit, confident "not alive" answer must still flip
    // the row, exactly like the local path already does. Proves
    // `RemoteBackend.liveness`'s wire-to-tri-state derivation maps a wire
    // `false` to `"dead"` (not just that it maps an omitted key to
    // "unknown" — the previous test already covered that half).
    it("exits a session once a reachable remote host's liveness response confirms it's dead", async () => {
      const app = await openTestApp();
      mockMasterAlive(app, true);

      const { agent, hostId } = await connectAgent(app, "confirmed-dead", async (req) => {
        const { ids } = req.body as { ids: string[] };
        return Object.fromEntries(ids.map((id) => [id, false] as const));
      });
      const [remoteRow] = await remoteSessions(app, hostId, [
        { createdAt: new Date(Date.now() - 60_000) },
      ]);

      await reconcileExitedSessions(app);
      // The row flip itself is unconditional on hostId — only the
      // kill()/discardPendingSeed side effects above it are local-only.
      expect(await statusOf(app, remoteRow.id)).toBe("exited");

      await agent.close();
    });

    it("logs a host that stays unreachable once across repeated ticks, then again after it recovers (#2778)", async () => {
      const { resetHostWarnThrottle } = await import("../../src/services/host-warn-throttle.js");
      resetHostWarnThrottle();
      const app = await openTestApp();
      mockMasterAlive(app, true);
      const host = await seedHostResponse(app, {
        name: "throttled-down",
        baseUrl: "http://127.0.0.1:1",
        token: "t",
      });
      await remoteSessions(app, host.json().id);

      const warnSpy = vi.spyOn(app.log, "warn");
      const unreachable = () =>
        warnSpy.mock.calls.filter(
          ([fields, msg]) =>
            msg === "session reconcile: host unreachable, skipping its sessions" &&
            (fields as { hostId?: string }).hostId === host.json().id,
        );
      for (let i = 0; i < 3; i++) await reconcileExitedSessions(app);
      expect(unreachable()).toHaveLength(1);

      // A recovery (the host answers) clears the throttle, so the next outage warns at once.
      const { noteHostReachable } = await import("../../src/services/host-warn-throttle.js");
      noteHostReachable(
        app.log,
        host.json().id,
        "session reconcile: host unreachable, skipping its sessions",
      );
      await reconcileExitedSessions(app);
      expect(unreachable()).toHaveLength(2);
      resetHostWarnThrottle();
    });

    it("logs a HostRequestError distinctly from unreachable, without exiting the session (Hermes review, PR #34)", async () => {
      const app = await openTestApp();
      mockMasterAlive(app, true);

      // A reachable agent whose bulk liveness endpoint has a persistent
      // bug (always 400s) is a fundamentally different situation from a
      // network blip — it'll recur every cycle rather than resolve on its
      // own — so the warn log should say so distinctly.
      const { agent, hostId } = await connectAgent(app, "buggy-liveness", async (_req, reply) =>
        reply.code(400).send("bad request"),
      );
      const [row] = await remoteSessions(app, hostId);

      const warnSpy = vi.spyOn(app.log, "warn");
      await reconcileExitedSessions(app);

      expect(warnSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining("rejected the liveness request"),
      );
      expect(await statusOf(app, row.id)).toBe("active");

      await agent.close();
    });
  });

  // Issue #1773 — the cascade. Every app in this file binds the same
  // hooks.sock path (SESSIONS_DIR is per test FILE), so a test that failed
  // before its own app.close() used to leave that socket bound and make
  // every later test in the file fail with "another process is already
  // listening there": one failed assertion became twenty-one failures.
  //
  // These two tests are deliberately consecutive: the first simulates a test
  // that throws before it closes its app, the second proves the next app
  // still boots (it could not, if the first app were still holding the
  // socket).
  it("closes an app whose test failed before its own close", async () => {
    await expect(
      (async () => {
        await openTestApp();
        throw new Error("simulated failure");
      })(),
    ).rejects.toThrow("simulated failure");
  });

  it("boots the next app even though the previous test failed", async () => {
    const app = await openTestApp();
    expect(app).toBeDefined();
    // The app above binds the same hooks.sock path as every other app in
    // this file, so reaching this line at all is the assertion: the socket
    // was free, because the previous test's app was closed by the
    // afterEach.
  });
});
