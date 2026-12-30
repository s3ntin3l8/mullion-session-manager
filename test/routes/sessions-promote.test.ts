// Must come before any import below that could itself trigger loading
// "node-pty"/"node:child_process" (e.g. the `node:child_process` import a
// few lines down) — see mock-pty.ts's header comment for the
// empirically confirmed hoisting/ordering failure mode.
import { createNodePtyMock } from "../helpers/mock-pty.js";
import {
  appWithGitProject,
  createSessionId,
  failSystemdRun,
  lastSystemdRun,
  mockSpawnModule,
  openHookSocket,
  opencodeTransferMock,
  removeAfterTest,
  setupSessionsRouteLifecycle,
  waitUntil,
  type SessionsRouteApp,
} from "../helpers/sessions-routes.js";
import { GET, POST, DELETE } from "../helpers/inject.js";
import { buildTestApp } from "../helpers/app.js";
// AFTER sessions-routes.js: this helper imports node:child_process, so
// importing it earlier would run the node:child_process mock factory before
// mockSpawnModule is initialised (see mock-pty.ts's header).
import { createGitRepo } from "../helpers/git-fixture-repo.js";
import { describe, expect, it, vi } from "vitest";
import { execFileSync, spawn as spawnChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { sessions } from "../../src/db/schema.js";
import { gitEnv } from "../../src/services/git-env.js";
import type * as SessionLifecycle from "../../src/services/session-lifecycle.js";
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

// Passthrough, so one test can fake a slow host's worktree reply.
vi.mock("../../src/services/session-lifecycle.js", async (importOriginal) => {
  const actual = await importOriginal<typeof SessionLifecycle>();
  return { ...actual, resolveWorktreeCwd: vi.fn(actual.resolveWorktreeCwd) };
});

const { buildAgentGuideBlock, sessionAgentGuidePath } =
  await import("../../src/services/agent-guide.js");
const { transferOpencodeSession } = await import("../../src/services/opencode-session-transfer.js");
const { resolveWorktreeCwd } = await import("../../src/services/session-lifecycle.js");

// This suite's own database, reset between tests — no test in this file can
// see another's rows, and no mock state leaks from one test into the next
// (see test/helpers/sessions-routes.ts).
setupSessionsRouteLifecycle("promote");

describe("sessions route: promoting a session into a worktree", () => {
  describe("option 2 — POST /:id/promote", () => {
    const promote = (app: SessionsRouteApp, id: number, payload: object) =>
      POST(app, `/api/sessions/${id}/promote`, payload);
    const statusOf = async (app: SessionsRouteApp, projectId: number, id: number) =>
      (await GET(app, `/api/sessions?projectId=${projectId}`))
        .json()
        .find((s: { id: number }) => s.id === id).status;
    const branchList = (cwd: string, branch: string) =>
      execFileSync("git", ["branch", "--list", branch], { cwd, env: gitEnv() }).toString().trim();
    const finalCommand = () => lastSystemdRun(spawnChildProcess).args!.at(-1)!;
    const guideBlock = (app: SessionsRouteApp, id: number) =>
      buildAgentGuideBlock(
        sessionAgentGuidePath(path.dirname(app.pty.hookSocketPath), String(id)),
        false,
      );
    /** Fire a session_start hook for this session and return the parsed reply. */
    async function sessionStartReply(app: SessionsRouteApp, id: number): Promise<unknown> {
      const { socket, send } = await openHookSocket(app, id);
      const replyPromise = new Promise<string>((resolve) => {
        let buffer = "";
        socket.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          const idx = buffer.indexOf("\n");
          if (idx !== -1) resolve(buffer.slice(0, idx));
        });
      });
      send({ kind: "session_start" });
      const reply: unknown = JSON.parse(await replyPromise);
      socket.destroy();
      return reply;
    }
    async function setupWithSource(command = "bash") {
      const setup = await appWithGitProject();
      const sourceId = await createSessionId(setup.app, { projectId: setup.projectId, command });
      return { ...setup, sourceId };
    }

    it("creates a worktree, spawns a new session there, and kills the source", async () => {
      const { app, cwd, projectId } = await appWithGitProject();
      const source = { projectId, command: "bash", name: "launch label" };
      const sourceId = await createSessionId(app, source);
      app.db.update(sessions).set({ env: "{not json" }).where(eq(sessions.id, sourceId)).run();

      const res = await promote(app, sourceId, {
        baseRef: "main",
        branchName: "feature/promoted",
        seedPrompt: "pick up here",
      });

      expect(res.statusCode).toBe(201);
      const newSession = res.json();
      expect(newSession.id).not.toBe(sourceId);
      expect(newSession).toMatchObject({ name: "launch label", nameLocked: false });
      expect(newSession).toMatchObject({ model: null, smallModel: null, env: null });
      expect(newSession.command).toBe("bash");
      expect(newSession.cwd).toBe(path.join(cwd, ".mullion-worktrees", "feature-promoted"));
      expect(fs.existsSync(newSession.cwd)).toBe(true);
      // Phase 5 (Track B, issue #193 5.3b) — promote is a REPLACEMENT
      // (creates then kills the source), never a child; a promoted
      // session must not carry parentSessionId.
      expect(newSession.parentSessionId).toBe(null);

      expect(await statusOf(app, projectId, sourceId)).toBe("killed");
    });

    it("rejects a concurrent promote of the same session with 409 and releases the lock afterwards", async () => {
      const { app, sourceId } = await setupWithSource();
      const promoteTo = (branchName: string) =>
        promote(app, sourceId, { baseRef: "main", branchName });

      const [a, b] = await Promise.all([promoteTo("feature/race-a"), promoteTo("feature/race-b")]);
      const codes = [a.statusCode, b.statusCode].sort();
      expect(codes).toEqual([201, 409]);
      const loser = a.statusCode === 409 ? a : b;
      expect(loser.json().message).toBe("Session is already being promoted");

      // Lock released in `finally`: a later call reaches the normal
      // not-active check (source was killed by the winner) instead.
      const later = await promoteTo("feature/race-c");
      expect(later.statusCode).toBe(409);
      expect(later.json().message).toBe("Session is not active");
    });

    it("inherits the launch settings and a rename lock from the source session", async () => {
      const { app, projectId } = await appWithGitProject();
      const env = { CLAUDE_CONFIG_DIR: "/srv/other-account" };
      const launch = { model: "opus", smallModel: "claude-haiku-5-5", env };
      const sourceId = await createSessionId(app, {
        projectId,
        command: "claude",
        ...launch,
        skipPermissions: true,
        name: "release fix",
        nameLocked: true,
      });

      const res = await promote(app, sourceId, {
        baseRef: "main",
        branchName: "feature/promoted-skip",
      });

      expect(res.statusCode).toBe(201);
      expect(finalCommand()).toContain("--model 'opus'");
      expect(lastSystemdRun(spawnChildProcess).env).toMatchObject({
        ...env,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: launch.smallModel,
      });
      expect(res.json()).toMatchObject({
        ...launch,
        command: "claude",
        skipPermissions: true,
        name: "release fix",
        nameLocked: true,
      });
      expect(res.json().id).not.toBe(sourceId);
    });

    it("409s promoting a session that isn't active", async () => {
      const { app, sourceId } = await setupWithSource();
      await DELETE(app, `/api/sessions/${sourceId}`);

      const res = await promote(app, sourceId, { baseRef: "main" });
      expect(res.statusCode).toBe(409);
    });

    it("409s promoting a kind:'dock' session and creates no replacement row (#1233)", async () => {
      const { app, projectId } = await appWithGitProject();
      const sourceId = await createSessionId(app, {
        projectId,
        command: "docker compose up",
        kind: "dock",
        name: "docker-stack:demo-project",
      });

      const res = await promote(app, sourceId, { baseRef: "main" });
      expect(res.statusCode).toBe(409);

      const list = await GET(app, `/api/sessions?projectId=${projectId}`);
      expect(list.json()).toHaveLength(1);
      expect(await statusOf(app, projectId, sourceId)).toBe("active");
    });

    it("404s promoting an unknown session", async () => {
      const app = await buildTestApp();
      const res = await promote(app, 999999, { baseRef: "main" });
      expect(res.statusCode).toBe(404);
    });

    it("502s and leaves the source session alive when the worktree fails to create", async () => {
      const { app, projectId, sourceId } = await setupWithSource();

      const res = await promote(app, sourceId, { baseRef: "no-such-ref" });
      expect(res.statusCode).toBe(502);

      expect(await statusOf(app, projectId, sourceId)).toBe("active");
    });

    it("says the create may have completed when a slow host never answered it (#4328)", async () => {
      const { app, projectId, sourceId } = await setupWithSource();
      vi.mocked(resolveWorktreeCwd).mockResolvedValueOnce({
        created: false,
        reason: "host-outcome-unknown",
        detail: "Host h1 is connected but did not answer within 410 s",
      });

      const res = await promote(app, sourceId, { baseRef: "main" });

      expect(res.statusCode).toBe(502);
      expect(res.json().message).toContain("the worktree create may still have completed");
      expect(await statusOf(app, projectId, sourceId)).toBe("active");
    });

    // This route pre-resolves worktreePath itself (resolveWorktreeCwd,
    // above the createSessionRecord call) rather than passing a
    // `worktree` intent into createSessionRecord — unlike the B6 test
    // above (POST /api/sessions with `worktree: {...}`), so
    // createSessionRecord's OWN spawn-failure rollback never fires here
    // (its `if (worktree && cwd && cwd !== params.cwd)` guard is
    // unconditionally false: `worktree` is never passed). Before this
    // fix, a failed spawn left the worktree — and its branch — on disk;
    // proves the route's own explicit cleanup on the `!created.ok` path
    // now does what createSessionRecord's rollback would have.
    it("removes the worktree AND its branch when the promoted session's spawn fails, so a retry with the same branch name succeeds (Hermes review, PR #680)", async () => {
      const { app, cwd, projectId, sourceId } = await setupWithSource();
      await failSystemdRun({ once: true });
      const payload = { baseRef: "main", branchName: "feature/promote-spawn-fail" };

      const res = await promote(app, sourceId, payload);
      expect(res.statusCode).toBe(502);

      const worktreePath = path.join(cwd, ".mullion-worktrees", "feature-promote-spawn-fail");
      expect(fs.existsSync(worktreePath)).toBe(false);

      // The branch half of the leak — removeWorktree alone never
      // deletes it (git-worktree.ts's own doc comment on why). Left
      // behind, a retry with the same branch name fails
      // "branch already exists" even after the directory is gone.
      expect(branchList(cwd, "feature/promote-spawn-fail")).toBe("");

      // The source session is untouched — promote's own kill only runs
      // after a successful spawn, well past this failure.
      expect(await statusOf(app, projectId, sourceId)).toBe("active");

      // The actual point of the fix: a retry with the identical branch
      // name now succeeds instead of hitting a leftover-branch collision.
      const retry = await promote(app, sourceId, payload);
      expect(retry.statusCode).toBe(201);
      expect(fs.existsSync(worktreePath)).toBe(true);
    });

    // Regression test for the reported 502 — the promote route used to
    // anchor `createWorktree`'s cwd on the SOURCE session's own cwd
    // (`row.cwd ?? project.cwd`). A source session whose cwd had been
    // removed out from under it (its own worktree deleted, e.g. by a
    // prior promote's cleanup or an out-of-band `git worktree remove`)
    // made every future promote fail with `git`'s raw
    // "fatal: cannot change to '<dir>': No such file or directory",
    // surfaced verbatim as a 502. Anchoring at `project.cwd` instead
    // (this fix) means a promote never depends on the source session's
    // cwd still existing.
    async function sourceWithDeadCwd(app: SessionsRouteApp, projectId: number, deadCwd: string) {
      // Give the source session a cwd that looks like a previous
      // promote's worktree, then delete it — reproducing a session whose
      // recorded cwd no longer resolves on disk.
      fs.mkdirSync(deadCwd, { recursive: true });
      const sourceId = await createSessionId(app, { projectId, command: "bash", cwd: deadCwd });
      fs.rmSync(deadCwd, { recursive: true, force: true });
      return sourceId;
    }

    it("still promotes when the source session's own cwd has been deleted out from under it", async () => {
      const { app, cwd, projectId } = await appWithGitProject();
      const deadCwd = path.join(cwd, ".mullion-worktrees", "gone");
      const sourceId = await sourceWithDeadCwd(app, projectId, deadCwd);

      const res = await promote(app, sourceId, {
        baseRef: "main",
        branchName: "feature/from-dead-cwd",
      });

      expect(res.statusCode).toBe(201);
      const newSession = res.json();
      expect(newSession.cwd).toBe(path.join(cwd, ".mullion-worktrees", "feature-from-dead-cwd"));
      expect(fs.existsSync(newSession.cwd)).toBe(true);
    });

    // Hermes review, this PR — `createSessionRecord`'s `cwd-outside-project`
    // guard only applies to a CHILD spawn (a nonzero `parentSessionId`);
    // a plain top-level session (this test's shape) can carry an
    // arbitrary `cwd` in a completely different repo. Anchoring
    // unconditionally at `project.cwd` would silently promote such a
    // session into the WRONG repository instead of the one it actually
    // pointed at. Only a source cwd that resolves INSIDE the project gets
    // substituted — this proves the substitution is skipped otherwise.
    it("promotes from the source session's own (different) repo when its cwd is outside the project", async () => {
      const { app, projectId } = await appWithGitProject();
      const foreignCwd = createGitRepo();
      await removeAfterTest(foreignCwd);
      const sourceId = await createSessionId(app, { projectId, command: "bash", cwd: foreignCwd });

      const res = await promote(app, sourceId, {
        baseRef: "main",
        branchName: "feature/from-foreign-repo",
      });

      expect(res.statusCode).toBe(201);
      const newSession = res.json();
      // Landed under the FOREIGN repo's own .mullion-worktrees/, not the
      // project's — the pre-fix behavior, preserved for this case.
      expect(newSession.cwd).toBe(
        path.join(foreignCwd, ".mullion-worktrees", "feature-from-foreign-repo"),
      );
      expect(fs.existsSync(newSession.cwd)).toBe(true);
    });

    // Companion to the dead-cwd case above: a source session that's
    // already INSIDE a worktree (e.g. a chained promote, or opencode's own
    // worktree feature moving it there) must not nest the new worktree
    // inside the old one. Before this fix, `createWorktree`'s `baseDir`
    // defaulted to `<row.cwd>/.mullion-worktrees` — anchoring at
    // `project.cwd` keeps every promote's worktree a direct sibling under
    // the project root's `.mullion-worktrees/`, regardless of where the
    // source session's own cwd happens to be.
    it("does not nest the new worktree inside the source session's own worktree", async () => {
      const { app, cwd, projectId } = await appWithGitProject();
      const sourceCreated = await POST(app, "/api/sessions", {
        projectId,
        command: "bash",
        worktree: { baseRef: "main", branchName: "feature/source-worktree" },
      });
      const sourceId = sourceCreated.json().id as number;
      const sourceCwd = sourceCreated.json().cwd as string;
      expect(sourceCwd).toBe(path.join(cwd, ".mullion-worktrees", "feature-source-worktree"));

      const res = await promote(app, sourceId, {
        baseRef: "main",
        branchName: "feature/promoted-from-worktree",
      });

      expect(res.statusCode).toBe(201);
      const newSession = res.json();
      // Directly under the project's own .mullion-worktrees/, not nested
      // under the source session's worktree.
      expect(newSession.cwd).toBe(
        path.join(cwd, ".mullion-worktrees", "feature-promoted-from-worktree"),
      );
      expect(newSession.cwd.startsWith(sourceCwd)).toBe(false);
      expect(fs.existsSync(newSession.cwd)).toBe(true);
    });

    // Same rollback guarantee as the "removes the worktree AND its
    // branch" test above, but from a source session whose cwd is already
    // gone — proving the rollback's own `removeWorktree`/`deleteBranch`
    // calls are anchored at `project.cwd` too, not just the initial
    // `resolveWorktreeCwd` call. Before this fix, both rollback calls
    // reused `row.cwd ?? project.cwd`, so a failed spawn from a dead
    // source cwd leaked the worktree AND its branch with no cleanup.
    it("still rolls back the worktree and branch on spawn failure when the source cwd is gone", async () => {
      const { app, cwd, projectId } = await appWithGitProject();
      const deadCwd = path.join(cwd, ".mullion-worktrees", "gone-2");
      const sourceId = await sourceWithDeadCwd(app, projectId, deadCwd);
      await failSystemdRun({ once: true });

      const res = await promote(app, sourceId, {
        baseRef: "main",
        branchName: "feature/promote-from-dead-cwd-fail",
      });
      expect(res.statusCode).toBe(502);

      const worktreePath = path.join(
        cwd,
        ".mullion-worktrees",
        "feature-promote-from-dead-cwd-fail",
      );
      expect(fs.existsSync(worktreePath)).toBe(false);
      expect(branchList(cwd, "feature/promote-from-dead-cwd-fail")).toBe("");
    });

    it("delivers the seed prompt to the new session's SessionStart hook", async () => {
      const { app, sourceId } = await setupWithSource();

      const res = await promote(app, sourceId, {
        baseRef: "main",
        seedPrompt: "resume the refactor",
      });
      const newSessionId = res.json().id as number;

      expect(app.pty.get(String(newSessionId))).toBeDefined();
      // Issue #405 — composed with the guide pointer (default settings,
      // and this repo checkout ships docs/agent-guide.md), never in place
      // of the seed itself.
      expect(await sessionStartReply(app, newSessionId)).toEqual({
        additionalContext: `resume the refactor\n\n${guideBlock(app, newSessionId)}`,
      });
    });

    // Hermes review, this PR — the fix's actual headline behavior: for a
    // source command with a matched adapter that has `initialPromptArgs`
    // (opencode's `--prompt`, verified against the real CLI in
    // hook-adapters/opencode.ts's own comment), the seed must reach the
    // replacement session as a SUBMITTED FIRST TURN (argv), not as
    // context injected via the SessionStart round trip above — the whole
    // point of this fix is that the old context-only delivery left the
    // replacement sitting idle with an unsubmitted seed.
    it("delivers the promote seed as initialPrompt argv for a seed-capable source command (opencode), not the SessionStart channel", async () => {
      const { app, sourceId } = await setupWithSource("opencode");

      const res = await promote(app, sourceId, {
        baseRef: "main",
        seedPrompt: "resume the refactor",
      });
      expect(res.statusCode).toBe(201);
      const newSessionId = res.json().id as number;

      expect(finalCommand()).toBe("opencode --standalone --prompt 'resume the refactor'");

      // Never delivered a second time via the SessionStart channel too —
      // the never-both guard means this session has no stashed seed at
      // all, so a manual session_start only gets the guide pointer.
      expect(app.pty.get(String(newSessionId))).toBeDefined();
      expect(await sessionStartReply(app, newSessionId)).toEqual({
        additionalContext: guideBlock(app, newSessionId),
      });
    });

    // Issue #678 — the test above fires SessionStart manually AFTER the
    // promote POST has already fully returned, so it proves the seed is
    // consumable but doesn't exercise the actual race createSessionRecord
    // used to have: the previous code stashed the seed only AFTER the new
    // session's spawn had already been kicked off, so a fast-starting
    // agent's own SessionStart could in principle fire before the stash
    // landed. This asserts the real ordering fix directly — stashSeed
    // must be called before the new session's spawn is ever attempted,
    // not just "both eventually get called."
    it("stashes the seed BEFORE spawning the new session (issue #678 — the actual race fix)", async () => {
      const { app, sourceId } = await setupWithSource();

      const callOrder: string[] = [];
      const originalStashSeed = app.pty.stashSeed.bind(app.pty);
      const originalGetOrCreate = app.pty.getOrCreate.bind(app.pty);
      vi.spyOn(app.pty, "stashSeed").mockImplementation((id: string, seed: string) => {
        callOrder.push("stashSeed");
        return originalStashSeed(id, seed);
      });
      vi.spyOn(app.pty, "getOrCreate").mockImplementation(
        (opts: Parameters<typeof originalGetOrCreate>[0]) => {
          callOrder.push("getOrCreate");
          return originalGetOrCreate(opts);
        },
      );

      const res = await promote(app, sourceId, {
        baseRef: "main",
        seedPrompt: "resume the refactor",
      });
      expect(res.statusCode).toBe(201);
      expect(callOrder).toEqual(["stashSeed", "getOrCreate"]);
    });

    // Issue #271 follow-up — full-context transfer. transferOpencodeSession
    // is mocked (see this file's own top-of-file comment on that mock) so
    // these tests exercise only the route's own decision logic: when to
    // attempt a transfer, and how its result changes what gets spawned.
    describe("opencode full-context transfer (issue #271 follow-up)", () => {
      /** A git project with an opencode source session whose live agentSessionId is known. */
      async function setupOpencodeSource() {
        const setup = await setupWithSource("opencode");
        const { socket, session, send } = await openHookSocket(setup.app, setup.sourceId);
        send({ kind: "agent_session", sessionId: "ses_source_live" });
        await waitUntil(() => session.agentSessionId === "ses_source_live");
        socket.destroy();
        return setup;
      }
      const transferFails = () =>
        vi
          .mocked(transferOpencodeSession)
          .mockReset()
          .mockResolvedValue({ transferred: false, reason: "opencode export failed" });

      it("wires a successful transfer's new session id into --session argv with no --prompt, and surfaces a note instead of a nudge", async () => {
        // Empirically, opencode's bare TUI silently drops `--prompt` when
        // paired with `--session`/`--continue` (see hook-adapters/
        // opencode.ts's `resumeSessionArgs` comment) — so a successful
        // transfer must NOT synthesize a continuation nudge as
        // `initialPrompt`; it must ship `--session` alone and tell the
        // user via `warnings[]` instead.
        vi.mocked(transferOpencodeSession).mockReset().mockResolvedValue({
          transferred: true,
          newSessionId: "ses_transferred_abc",
        });
        const { app, cwd, sourceId } = await setupOpencodeSource();

        const res = await promote(app, sourceId, {
          baseRef: "main",
          seedPrompt: "resume the refactor",
        });
        expect(res.statusCode).toBe(201);
        expect(res.json().warnings).toEqual([
          "Full conversation history was carried over — the new session is picking up right where you left off and is waiting for your next message.",
        ]);

        // Runs from `repoCwd` (the project root), not the source
        // session's own `row.cwd` — #693's fix exists precisely because
        // that directory can be a prior promote's now-deleted worktree.
        expect(transferOpencodeSession).toHaveBeenCalledWith(
          expect.objectContaining({ agentSessionId: "ses_source_live", sourceCwd: cwd }),
        );

        const command = finalCommand();
        expect(command).toContain("--session 'ses_transferred_abc'");
        expect(command).not.toContain("--prompt");
        // The original seed text must NOT be resubmitted — it's already
        // part of the transferred history, and --prompt would be dropped
        // silently on resume anyway.
        expect(command).not.toContain("resume the refactor");
        expect(command).not.toContain("Continue where you left off");

        // Hermes review, PR #696 — the caller's seedPrompt must not be
        // silently discarded outright just because a transfer succeeded:
        // it still has a live, resume-safe channel (opencode's static
        // per-session seed file, NOT the CLI --prompt mechanism the
        // assertions above correctly keep it out of).
        const seedFilePath = path.join(
          path.dirname(app.pty.hookSocketPath),
          `${res.json().id as number}.opencode-seed.md`,
        );
        expect(fs.readFileSync(seedFilePath, "utf8")).toBe("resume the refactor");
      });

      it("falls back to the ordinary seed and surfaces a warning when the transfer fails", async () => {
        transferFails();
        const { app, sourceId } = await setupOpencodeSource();

        const res = await promote(app, sourceId, {
          baseRef: "main",
          seedPrompt: "resume the refactor",
        });
        expect(res.statusCode).toBe(201);
        // Hermes review, PR #696 — wording now depends on whether the
        // caller actually supplied a seedPrompt (this test does).
        expect(res.json().warnings).toEqual([
          "Couldn't carry over the full conversation history — the new session started with your seed prompt instead.",
        ]);

        expect(finalCommand()).toContain("--prompt 'resume the refactor'");
        expect(finalCommand()).not.toContain("--session");
      });

      // Hermes review, PR #696 — "started with a summary instead" was
      // wrong when the caller supplied no seedPrompt at all: there's no
      // summary in that case, just a cold start.
      it("uses cold-start wording (not 'a summary') when the transfer fails and no seedPrompt was supplied", async () => {
        transferFails();
        const { app, sourceId } = await setupOpencodeSource();

        const res = await promote(app, sourceId, { baseRef: "main" });
        expect(res.statusCode).toBe(201);
        expect(res.json().warnings).toEqual([
          "Couldn't carry over the full conversation history — the new session started fresh, with no prior context.",
        ]);
      });

      // #4157 — mcode reports an id too, but has no history transfer.
      it.each([
        ["opencode", null],
        ["mcode", "mvs_source"],
      ])("never attempts a transfer for %s with live agentSessionId %s", async (command, id) => {
        vi.mocked(transferOpencodeSession).mockReset();
        const { app, sourceId } = await setupWithSource(command);
        if (id) app.pty.get(String(sourceId))!._agentSessionId = id;

        const res = await promote(app, sourceId, { baseRef: "main", seedPrompt: "resume" });
        expect(res.statusCode).toBe(201);
        expect(transferOpencodeSession).not.toHaveBeenCalled();
      });
    });
  });
});
