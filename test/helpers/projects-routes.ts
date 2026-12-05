/**
 * Shared harness for the projects-route test suites (test/routes/projects.test.ts
 * and the `projects-*.test.ts` suites split out of it, issue #3701).
 *
 * What lives here: the `node:child_process` module those suites install and
 * the per-file database lifecycle. What deliberately does NOT live here: the
 * `vi.mock(...)` CALLS themselves. Those stay in each test file, one line
 * each, because a `vi.mock` factory is hoisted above every import in its file
 * (see test/helpers/mock-pty.ts's header for the empirically confirmed
 * hoisting/ordering failure mode, and test/helpers/sessions-routes.ts for the
 * same split).
 *
 * Import-order constraint: this module must NOT gain a runtime `src/` import
 * at module top level. Its `mockProjectsSpawn` is what the suites' hoisted
 * `vi.mock("node:child_process", ...)` factories call, so this module is
 * loaded while that mock is being built; a `src/` module loaded from here
 * would import `node:child_process` (or `node-pty`) before the mock exists.
 * `closeDb` is therefore imported dynamically inside the lifecycle hook
 * below. The rule is about modules a mock factory reaches: a plain fixture
 * helper such as test/helpers/same-repo-checkouts.ts may import `src/` at
 * top level, because `vi.mock` is hoisted above every import of the suite.
 */
import { vi, beforeAll, beforeEach, afterAll, onTestFinished } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import type * as ChildProcess from "node:child_process";
import type { FastifyInstance } from "fastify";
import { uniqueSessionsDir } from "./sessions-dir.js";

// Marker substring a target cwd can contain to make runGitInit's own `git
// init` spawn fail deterministically (real `git init` essentially never
// fails on a fresh, writable directory) — Hermes review, PR #620: the
// route-level gitInit-failure wiring (`gitInitialized = result.success`)
// was only covered at the service level (git-init.test.ts's own mocked
// spawn), not through POST/PATCH /api/projects itself. Everything else
// still passes through to the real `git` binary — the suites'
// `execFileSync("git", ["init", ...])` fixture setup is unaffected, since
// that's a different child_process API than the mocked `spawn`.
export const GIT_INIT_FAIL_MARKER = "route-git-init-fail";

/**
 * The `node:child_process` module the projects-route suites install.
 *
 * Session creation spawns a real OS process (systemd-run, bootstrapping a
 * dtach master) via PtyManager. CI's runner can't complete `systemd-run
 * --user --scope` (`master bootstrap exited with code 1`), and the failed
 * session's app instance then fails to release its `hooks.sock` listener
 * cleanly, which cascades into `SocketAlreadyListeningError` for every later
 * test in the file that builds its own `buildApp()`.
 *
 * Unlike test/helpers/sessions-routes.ts (which fakes every non-`git`
 * command), these suites also exercise real `docker` (docker-service-detect.ts,
 * via the dock route) and real `git`/shell subprocesses well beyond worktree
 * setup — faking anything broader than the one command that's actually
 * CI-unreliable would either skip real coverage these tests are meant to
 * exercise, or (as `docker-service-detect.ts`'s `child.kill()` timeout found
 * out the hard way) break code that expects a real ChildProcess shape from
 * `spawn`. So only `systemd-run` itself is faked (plus the
 * GIT_INIT_FAIL_MARKER `git init` above); `systemctl` (pty-manager.ts's
 * stopScope/isMasterAlive — never actually reaches a real scope once
 * systemd-run is faked, and doesn't `.kill()` its child) and everything else
 * passes through to the real `spawn`.
 *
 * Not built on mock-spawn.ts's mockChildProcessSpawn — that helper's own
 * header deliberately excludes callers needing command-specific conditional
 * behavior beyond a static fake/passthrough command list (e.g. the
 * GIT_INIT_FAIL_MARKER, which fakes a `git init` failure only for one
 * specific target path, while every other `git` invocation passes through to
 * the real binary).
 *
 * Called from inside each suite's own hoisted `vi.mock("node:child_process",
 * ...)` factory — a hoisted mock factory can only close over the file's own
 * bindings, so the CALL stays in the test file and only the module it builds
 * lives here.
 */
export function mockProjectsSpawn(actual: typeof ChildProcess) {
  return {
    ...actual,
    spawn: vi.fn((command: string, args?: readonly string[], options?: object) => {
      if (
        command === "git" &&
        args?.includes("init") &&
        args?.some((a) => a.includes(GIT_INIT_FAIL_MARKER))
      ) {
        const ee = new EventEmitter();
        setImmediate(() => ee.emit("close", 1));
        return ee;
      }
      if (command !== "systemd-run") return actual.spawn(command, args, options);
      const ee = new EventEmitter();
      setImmediate(() => ee.emit("exit", 0));
      return ee;
    }),
  };
}

/**
 * The per-file database lifecycle: a fresh SQLite file for the suite, removed
 * again when it ends. By default there is no per-test reset — those suites
 * were written against one database shared by every test in the file, and
 * the blocks that need a clean slate reset it themselves.
 *
 * `perTest: true` gives every test an empty database instead (#3785), so a
 * suite whose tests each build and close their own app does not depend on
 * the rows an earlier test left behind, and passes under
 * `--sequence.shuffle`. It relies on the previous test's app being closed
 * (buildTestApp), which closes the connection the file is replaced under.
 *
 * `suiteSlug` keeps each suite's database file apart from its siblings'.
 */
export function useProjectsDb(suiteSlug: string, opts: { perTest?: boolean } = {}): void {
  const tmpDb = path.join(os.tmpdir(), `projects-${suiteSlug}-test-${process.pid}.db`);

  beforeAll(() => {
    fs.rmSync(tmpDb, { force: true });
    process.env.DATABASE_URL = `file:${tmpDb}`;
  });

  if (opts.perTest) {
    // Migrate once into a template and copy it per test: re-running the
    // whole drizzle chain for every test costs ~100 ms each.
    const template = `${tmpDb}.template`;
    beforeAll(async () => {
      const { ensureDb, closeDb } = await import("../../src/db/client.js");
      // getDb() returns an already-open connection as is, so close any
      // first: otherwise the migration would land in that database instead.
      closeDb();
      fs.rmSync(template, { force: true });
      ensureDb(`file:${template}`);
      closeDb();
    });
    beforeEach(async () => {
      const { closeDb } = await import("../../src/db/client.js");
      closeDb();
      for (const suffix of ["-wal", "-shm"]) fs.rmSync(tmpDb + suffix, { force: true });
      fs.copyFileSync(template, tmpDb);
    });
    afterAll(() => {
      for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(template + suffix, { force: true });
    });
  }

  afterAll(async () => {
    const { closeDb } = await import("../../src/db/client.js");
    closeDb();
    fs.rmSync(tmpDb, { force: true });
    delete process.env.DATABASE_URL;
  });
}

/**
 * Gives the calling describe block its own SESSIONS_DIR for its lifetime,
 * restoring the previous one afterwards (issue #525's containment, which the
 * dock and webhook-registration blocks both carried verbatim before #3701
 * split them into their own files).
 *
 * An app that is never closed — e.g. a thrown assertion between `buildApp()`
 * and `app.close()` — leaks a live hooks.sock listener that every later
 * `buildApp()` against the same SESSIONS_DIR fails against with a misleading
 * SocketAlreadyListeningError. A per-block directory confines that failure to
 * the block that caused it.
 */
export function useBlockSessionsDir(): void {
  let previousSessionsDir: string | undefined;
  const sessionsDir = uniqueSessionsDir("projects");

  beforeAll(() => {
    previousSessionsDir = process.env.SESSIONS_DIR;
    process.env.SESSIONS_DIR = sessionsDir;
  });

  afterAll(() => {
    // Not a plain assignment: process.env coerces `undefined` to the string
    // "undefined" rather than deleting the key.
    if (previousSessionsDir === undefined) delete process.env.SESSIONS_DIR;
    else process.env.SESSIONS_DIR = previousSessionsDir;
    fs.rmSync(sessionsDir, { recursive: true, force: true });
  });
}

/**
 * POST /api/projects with `allowDuplicate: true` unless the payload says
 * otherwise: most suites register several projects without caring about
 * the one-project-per-repo guard (#2231).
 */
export function postProject(app: FastifyInstance, payload: Record<string, unknown>) {
  return app.inject({
    method: "POST",
    url: "/api/projects",
    payload: { allowDuplicate: true, ...payload },
  });
}

/** postProject with `createDir: true`, at `/tmp/<name>` unless a cwd is given. */
export function createProject(
  app: FastifyInstance,
  name: string,
  cwd = `/tmp/${name}`,
  extra: Record<string, unknown> = {},
) {
  return postProject(app, { createDir: true, name, cwd, ...extra });
}

/** PATCH /api/projects/:id. */
export function patchProject(app: FastifyInstance, id: unknown, payload: object) {
  return app.inject({ method: "PATCH", url: `/api/projects/${id}`, payload });
}

/** A fresh temp directory, removed again when the current test ends. */
export function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
