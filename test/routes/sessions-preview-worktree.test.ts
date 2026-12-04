// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" (e.g. the `node:child_process` import a
// few lines down) — see mock-pty.ts's header comment for the
// empirically confirmed hoisting/ordering failure mode.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import {
  appWithGitProject,
  fakeSessionBackend,
  mockSpawnModule,
  opencodeTransferMock,
  remoteHostProject,
  setupSessionsRouteLifecycle,
  useBackend,
  type SessionsRouteApp,
} from "../helpers/sessions-routes.js";
import { GET, POST, DELETE } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";
import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { gitEnv } from "../../src/services/git-env.js";
// Session creation spawns real OS processes (systemd-run, dtach) via
// PtyManager — faked here the same way as test/helpers/pty-manager-harness.ts,
// so these files exercise the route/DB layer without depending on a real
// systemd --user session existing in CI. See that file for why.
//
// Each spawned fake PTY's onData listener array is captured here (not just
// created and discarded) so a scrollback-identity test can push real,
// distinguishable output through a specific session's PTY after the fact —
// see the "returns the base64-encoded scrollback buffer" test in test/routes/sessions-read.test.ts.
// `ptyMock.spawnedPtys[n].emitData(...)` (mock-pty.ts's listener-capturing
// variant) replaces the pre-split file's hand-rolled `fakePtyListeners` array.
const ptyMock = createNodePtyMock();
vi.mock("node-pty", () => ({ spawn: ptyMock.spawn }));

// Issue #1733 — the agent's own argv reaches the dtach MASTER's spawn (the
// child_process one), not the attach client's node-pty spawn, so the mock's
// calls have to be reachable from the test.
vi.mock("node:child_process", async (importOriginal) => mockSpawnModule(await importOriginal()));

// Issue #271 follow-up — the opencode session transfer's own subprocess
// calls would otherwise hang; see mockSpawnModule's and opencodeTransferMock's
// doc comments in test/helpers/sessions-routes.ts.
vi.mock("../../src/services/opencode-session-transfer.js", () => opencodeTransferMock());

const { getPreviewWorktree } = await import("../../src/services/git-worktree.js");

// This suite's own database, reset between tests — no test in this file can
// see another's rows, and no mock state leaks from one test into the next
// (see test/helpers/sessions-routes.ts).
setupSessionsRouteLifecycle("preview-worktree");

describe("sessions route: the dock preview worktree", () => {
  describe("option 3 — dock preview worktree", () => {
    const createPreview = (app: SessionsRouteApp, projectId: number, extra: object = {}) =>
      POST(app, "/api/sessions", {
        projectId,
        command: "bash",
        worktree: { branch: "main" },
        ...extra,
      });

    it("creates a dock preview worktree and starts a session inside it", async () => {
      const { app, projectId } = await appWithGitProject();

      const created = await createPreview(app, projectId, { worktreeRefresh: true });

      expect(created.statusCode).toBe(201);
      const session = created.json();
      // Dock preview worktrees live under .mullion-worktrees/dock-preview-*
      expect(session.cwd).toMatch(/\.mullion-worktrees\/dock-preview-main-/);
      expect(fs.existsSync(session.cwd)).toBe(true);
      // Detached preview worktrees don't tell the frontend which branch
      // they preview via `cwd` or git — this field is the only seam
      // (Dock.tsx's selector resolves a running preview session through it).
      expect(session.previewBranch).toBe("main");
    });

    it("exposes previewBranch on a GET /api/sessions re-fetch too, and null for a plain session", async () => {
      const { app, projectId } = await appWithGitProject();

      const preview = await createPreview(app, projectId);
      expect(preview.statusCode).toBe(201);
      const previewId = preview.json().id as number;

      const plain = await POST(app, "/api/sessions", { projectId, command: "bash" });
      expect(plain.statusCode).toBe(201);
      const plainId = plain.json().id as number;
      expect(plain.json().previewBranch).toBeNull();

      // This is what makes the Dock's <select> resolve correctly after a
      // page reload, where the frontend's own worktreePaths state is gone
      // — the list endpoint must carry the same field the POST response did.
      const listed = await GET(app, "/api/sessions");
      const rows = listed.json() as Array<{ id: number; previewBranch: string | null }>;
      expect(rows.find((s) => s.id === previewId)?.previewBranch).toBe("main");
      expect(rows.find((s) => s.id === plainId)?.previewBranch).toBeNull();
    });

    it("cleans up the preview worktree on DELETE /:id without disturbing the primary checkout", async () => {
      const { app, cwd, projectId } = await appWithGitProject();
      const git = (args: string[]) => execFileSync("git", args, { cwd, env: gitEnv() }).toString();
      const headBefore = git(["rev-parse", "HEAD"]);
      const statusBefore = git(["status", "--porcelain"]);

      const created = await createPreview(app, projectId);
      expect(created.statusCode).toBe(201);
      const worktreePath = created.json().cwd as string;
      expect(fs.existsSync(worktreePath)).toBe(true);

      await DELETE(app, `/api/sessions/${created.json().id as number}`);

      // After kill, the preview worktree directory should be removed
      expect(fs.existsSync(worktreePath)).toBe(false);
      // The primary checkout — which shares "main" with the (now-removed)
      // detached preview — must be completely unaffected throughout.
      expect(git(["rev-parse", "HEAD"])).toBe(headBefore);
      expect(git(["status", "--porcelain"])).toBe(statusBefore);
    });

    it("refuses an empty worktree intent with no branch or baseRef", async () => {
      const { app, projectId } = await appWithGitProject();

      const created = await POST(app, "/api/sessions", {
        projectId,
        command: "bash",
        worktree: {},
      });

      // oneOf validation in worktreeIntentSchema should reject this
      expect(created.statusCode).toBe(400);
    });

    describe("on a remote-hosted project (issue #345)", () => {
      const worktreePath = "/remote/project/.mullion-worktrees/dock-preview-main-abc123";
      /** A remote preview project, and `overrides` installed as its backend. */
      async function setup(overrides: Parameters<typeof fakeSessionBackend>[0] = {}) {
        const app = await buildTestApp();
        const remote = await remoteHostProject(app, "preview-remote", "remote-preview-p");
        const fakeBackend = await useBackend(
          fakeSessionBackend({
            spawn: vi.fn().mockResolvedValue({}),
            checkoutBranchWorktree: vi
              .fn()
              .mockResolvedValue({ path: worktreePath, branch: "main" }),
            removeWorktree: vi.fn().mockResolvedValue(true),
            syncWorktree: vi.fn().mockResolvedValue(true),
            ...overrides,
          }),
        );
        return { app, ...remote, fakeBackend };
      }

      it("checks out the branch through the backend and starts the session, instead of the old 502 refusal", async () => {
        const { app, projectId, fakeBackend } = await setup();

        const created = await createPreview(app, projectId);

        // Before #345 this hit the `project.hostId !== LOCAL_HOST_ID`
        // guard and 502'd with reason "worktree-failed" — the same
        // reason a genuine checkoutBranchWorktree failure returns, so
        // asserting on the fake backend's own call (not just the status
        // code) is what actually distinguishes "guard removed" from
        // "guard replaced by a coincidentally-passing failure."
        expect(created.statusCode).toBe(201);
        // A preview is a human's worktree: the remote host copies the
        // project's `.worktreeinclude` files into it.
        expect(fakeBackend.checkoutBranchWorktree).toHaveBeenCalledWith("/remote/project", "main", {
          copyWorktreeInclude: true,
        });
        expect(fakeBackend.spawn).toHaveBeenCalled();
        const body = created.json();
        expect(body.cwd).toBe("/remote/project/.mullion-worktrees/dock-preview-main-abc123");
        expect(body.previewBranch).toBe("main");
      });

      it("wires a sync closure that routes worktreeRefresh through the backend's syncWorktree, not local git", async () => {
        const { app, projectId, fakeBackend } = await setup();

        const created = await createPreview(app, projectId, { worktreeRefresh: true });
        expect(created.statusCode).toBe(201);

        // The 5s sync tick itself isn't exercised here (too slow for a
        // unit test — see git-worktree.ts's SYNC_INTERVAL_MS) but the
        // closure it would call is: this is the wiring Hermes/a reviewer
        // would otherwise have to trust unverified.
        const info = getPreviewWorktree(created.json().id as number);
        expect(info?.sync).toBeDefined();
        await expect(info!.sync!()).resolves.toBe(true);
        expect(fakeBackend.syncWorktree).toHaveBeenCalledWith(worktreePath, "main");
      });

      it("the remove/sync closures resolve false and still log a diagnostic when the backend call throws SYNCHRONOUSLY, not just on a rejection (independent review, this PR)", async () => {
        // Same shape as RemoteBackend.removeWorktree/syncWorktree's real
        // failure mode: their `client` getter can throw synchronously
        // (e.g. a hosts row deleted mid-lifetime) rather than returning a
        // rejected promise. A `.catch()` chained on the bare call can't
        // rescue that — only a try/catch wrapping the call itself can,
        // which is also what makes logPreviewWorktreeHostError still run.
        const throws = () =>
          vi.fn(() => {
            throw new Error("host row deleted mid-request");
          });
        const { app, projectId, hostId } = await setup({
          removeWorktree: throws(),
          syncWorktree: throws(),
        });
        const warnSpy = vi.spyOn(app.log, "warn");

        const created = await createPreview(app, projectId, { worktreeRefresh: true });
        expect(created.statusCode).toBe(201);
        const info = getPreviewWorktree(created.json().id as number);

        await expect(info!.remove!()).resolves.toBe(false);
        await expect(info!.sync!()).resolves.toBe(false);
        for (const op of ["remove", "sync"]) {
          expect(warnSpy).toHaveBeenCalledWith(
            expect.objectContaining({ hostId, worktreePath }),
            expect.stringContaining(`preview worktree ${op}: host unreachable`),
          );
        }
      });

      it("routes DELETE cleanup through the backend's removeWorktree, not local git", async () => {
        const { app, projectId, fakeBackend } = await setup();

        const created = await createPreview(app, projectId);
        expect(created.statusCode).toBe(201);

        await DELETE(app, `/api/sessions/${created.json().id as number}`);

        expect(fakeBackend.removeWorktree).toHaveBeenCalledWith(worktreePath, "/remote/project");
      });

      it("502s (not 500) when the remote host is genuinely unreachable, no resolveBackend mock", async () => {
        const app = await buildTestApp();
        // No fake backend this time — the real RemoteBackend hits the
        // unreachable baseUrl and rejects (HostUnreachableError). Before
        // this was wrapped in try/catch, that rejection escaped
        // createSessionRecord and Fastify's default error handler turned
        // it into a 500 — this was unreachable before #345 removed the
        // local-only guard, since the guard rejected first for every
        // remote host.
        const { projectId } = await remoteHostProject(app, "preview-remote", "remote-preview-p");

        const created = await createPreview(app, projectId);

        expect(created.statusCode).toBe(502);
      });

      it("502s (not 500) and still deletes the DB row when the spawn-failure worktree rollback itself throws SYNCHRONOUSLY (independent review, this PR)", async () => {
        // Simulates RemoteBackend.removeWorktree's real failure mode: its
        // `client` getter (getRemoteHostClient) can throw SYNCHRONOUSLY
        // (e.g. a hosts row deleted mid-request) before ever returning a
        // promise — `.catch(() => {})` chained on the call can't rescue
        // that, only a real try/catch around the call itself can. A
        // `vi.fn()` that throws (not rejects) reproduces exactly that
        // shape without needing a real deleted-host race.
        const removeWorktree = vi.fn(() => {
          throw new Error("host row deleted mid-request");
        });
        const { app, projectId } = await setup({
          spawn: vi.fn().mockRejectedValue(new Error("spawn failed")),
          removeWorktree,
        });

        const created = await createPreview(app, projectId);

        // The clean spawn-failed contract, not an unhandled-rejection 500
        // — proves createSessionRecord's own rollback try/catch (not just
        // the outer spawn try/catch) survives the synchronous throw.
        expect(created.statusCode).toBe(502);
        expect(removeWorktree).toHaveBeenCalledWith(worktreePath, "/remote/project");

        // The rest of the catch block after the throwing rollback call
        // still ran — no orphaned "active" row for a session that was
        // never actually spawned anywhere.
        const list = await GET(app, `/api/sessions?projectId=${projectId}`);
        expect(list.json()).toEqual([]);
      });
    });
  });
});
