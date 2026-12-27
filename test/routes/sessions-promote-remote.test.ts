// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" (e.g. the `node:child_process` import a
// few lines down) — see mock-pty.ts's header comment for the
// empirically confirmed hoisting/ordering failure mode.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import {
  fakeSessionBackend,
  insertSessionRow,
  mockSpawnModule,
  opencodeTransferMock,
  remoteHostProject,
  setupSessionsRouteLifecycle,
  useBackend,
} from "../helpers/sessions-routes.js";
import { GET, POST } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";
import { describe, expect, it, vi } from "vitest";
import type { SessionBackend } from "../../src/services/session-backend.js";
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

const { HostRequestError, HostUnreachableError } =
  await import("../../src/services/remote-host-client.js");

// This suite's own database, reset between tests — no test in this file can
// see another's rows, and no mock state leaks from one test into the next
// (see test/helpers/sessions-routes.ts).
setupSessionsRouteLifecycle("promote-remote");

describe("sessions route: promoting a session on a remote host", () => {
  function makeFakeBackend(
    resolvePendingPromote: SessionBackend["resolvePendingPromote"],
    // Hermes review, this PR — parameterized (default unchanged) so the
    // version-skew warning tests below can simulate a remote spawn
    // response that never echoes `initialPromptApplied` at all
    // (`{}`, i.e. `undefined`) — an old agent build silently stripping
    // the unknown field, not the same thing as it explicitly reporting
    // `false`. See resolveSeedDelivered's own doc comment.
    spawnResult: { initialPromptApplied?: boolean } = { initialPromptApplied: false },
  ): SessionBackend {
    return fakeSessionBackend({
      createWorktree: vi.fn().mockResolvedValue({
        created: true,
        path: "/remote/project/.mullion-worktrees/mullion-session-x",
        branch: "mullion/session-x",
      }),
      spawn: vi.fn().mockResolvedValue(spawnResult),
      resolvePendingPromote,
    });
  }

  /**
   * A remote project with `backend` installed, and a source session on it of
   * `command`. The spy must already be installed before the SOURCE session is
   * created too — it also spawns through resolveBackend, against the same
   * (deliberately unreachable) host.
   */
  async function setup(hostName: string, backend: SessionBackend, command: string) {
    const app = await buildTestApp();
    const { projectId } = await remoteHostProject(app, hostName, `remote-${hostName}-p`);
    await useBackend(backend);
    const sourceRes = await POST(app, "/api/sessions", { projectId, command });
    expect(sourceRes.statusCode).toBe(201);
    return { app, projectId, sourceId: sourceRes.json().id as number };
  }

  // Issue #679 — resolvePendingPromote only clears the SOURCE session's
  // own blocked `promote_request` MCP tool call, a concern entirely
  // separate from whether the promote itself succeeded (the replacement
  // session already exists and is running by the time this call
  // happens). A failure here must not turn a genuinely successful
  // promote into a bare 500, and must not skip killing the source
  // session either.
  describe("option 2 — POST /:id/promote, when resolvePendingPromote fails on a remote host (issue #679)", () => {
    it("201s with a warning (not a 500) when the host rejects the request (HostRequestError), and still kills the source", async () => {
      const fakeBackend = makeFakeBackend(
        vi.fn().mockRejectedValue(new HostRequestError("promote-remote", 409, "conflict")),
      );
      const { app, sourceId } = await setup("promote-remote", fakeBackend, "bash");

      const res = await POST(app, `/api/sessions/${sourceId}/promote`, { baseRef: "main" });

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.id).not.toBe(sourceId);
      expect(body.warnings).toBeDefined();
      expect(body.warnings.length).toBeGreaterThan(0);
      expect(fakeBackend.terminate).toHaveBeenCalledWith(String(sourceId));
    });

    it("201s with a warning (not a 500) when the host is unreachable (HostUnreachableError), and still kills the source", async () => {
      const fakeBackend = makeFakeBackend(
        vi.fn().mockRejectedValue(new HostUnreachableError("promote-remote", "connection refused")),
      );
      const { app, projectId, sourceId } = await setup("promote-remote", fakeBackend, "bash");

      const res = await POST(app, `/api/sessions/${sourceId}/promote`, { baseRef: "main" });

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.warnings).toBeDefined();
      expect(body.warnings.length).toBeGreaterThan(0);
      expect(fakeBackend.terminate).toHaveBeenCalledWith(String(sourceId));

      // The replacement session is genuinely usable, not a half-built
      // stub — same bar the plan's own verification section set.
      const list = await GET(app, `/api/sessions?projectId=${projectId}`);
      const newRow = list.json().find((s: { id: number }) => s.id === body.id);
      expect(newRow).toBeDefined();
      expect(newRow.status).toBe("active");
    });

    it("omits warnings entirely on the ordinary success path (no false-positive noise)", async () => {
      const fakeBackend = makeFakeBackend(vi.fn().mockResolvedValue(true));
      const { app, sourceId } = await setup("promote-remote", fakeBackend, "bash");

      const res = await POST(app, `/api/sessions/${sourceId}/promote`, { baseRef: "main" });

      expect(res.statusCode).toBe(201);
      expect(res.json().warnings).toBeUndefined();
    });
  });

  // Hermes review, this PR — the `initialPromptApplied` version-skew
  // warning added alongside the initial-prompt delivery fix, exercised
  // only for a remote host (a local spawn is always the same build as
  // this route, so resolveSeedDelivered short-circuits to `true` there
  // regardless of what the response says — see that helper's own doc
  // comment and routes/sessions.ts's promote handler).
  describe("option 2 — POST /:id/promote, initialPromptApplied version-skew warning (remote host)", () => {
    const skewBackend = (spawnResult: { initialPromptApplied?: boolean }) =>
      makeFakeBackend(vi.fn().mockResolvedValue(true), spawnResult);

    it("warns when a remote spawn never echoes initialPromptApplied at all (undefined, not false — an old build silently stripping the field)", async () => {
      // `{}` — no `initialPromptApplied` key at all, exactly what an
      // old-build response looks like: `initialPromptApplied` comes back
      // `undefined`, not `false`.
      const { app, sourceId } = await setup("promote-remote-skew", skewBackend({}), "opencode");

      const res = await POST(app, `/api/sessions/${sourceId}/promote`, {
        baseRef: "main",
        seedPrompt: "resume the refactor",
      });

      expect(res.statusCode).toBe(201);
      const body = res.json();
      expect(body.warnings).toBeDefined();
      expect(body.warnings).toContain(
        "The promoted session is running, but its seed prompt could not be submitted as a first turn — it may be sitting idle until you send it a message.",
      );
    });

    it("omits the warning when a remote spawn confirms initialPromptApplied: true", async () => {
      const backend = skewBackend({ initialPromptApplied: true });
      const { app, sourceId } = await setup("promote-remote-skew", backend, "opencode");

      const res = await POST(app, `/api/sessions/${sourceId}/promote`, {
        baseRef: "main",
        seedPrompt: "resume the refactor",
      });

      expect(res.statusCode).toBe(201);
      expect(res.json().warnings).toBeUndefined();
    });

    it("never warns when no seed was requested at all, regardless of what the remote spawn reports", async () => {
      const { app, sourceId } = await setup("promote-remote-skew", skewBackend({}), "opencode");

      const res = await POST(app, `/api/sessions/${sourceId}/promote`, { baseRef: "main" });

      expect(res.statusCode).toBe(201);
      expect(res.json().warnings).toBeUndefined();
    });
  });

  // Issue #4216 — the source session's paths are its host's, not the primary's.
  it.each([
    ["D:\\work\\app", "D:\\work\\app\\sub", "D:\\work\\app"],
    ["D:\\work\\app", "d:/work/app/sub", "D:\\work\\app"],
    ["D:\\work\\app", "D:\\work\\app2", "D:\\work\\app2"],
    ["D:\\work\\app", "E:\\other", "E:\\other"],
    ["/srv/app", "/srv/app/..cache", "/srv/app"],
    ["/srv/app", "/srv/App/sub", "/srv/App/sub"],
  ])("project %s, session in %s: cuts from %s", async (root, cwd, expected) => {
    const app = await buildTestApp();
    const { projectId, hostId } = await remoteHostProject(app, "promote-paths", "paths-p", root);
    const backend = await useBackend(makeFakeBackend(vi.fn().mockResolvedValue(true), {}));
    const { id } = await insertSessionRow(app, { projectId, hostId, cwd });
    const res = await POST(app, `/api/sessions/${id}/promote`, { baseRef: "main" });
    expect(res.statusCode).toBe(201);
    expect(vi.mocked(backend.createWorktree).mock.calls[0][0]).toBe(expected);
  });
});
