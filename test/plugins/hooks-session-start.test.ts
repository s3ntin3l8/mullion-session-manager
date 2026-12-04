import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as ChildProcess from "node:child_process";
import {
  closeHooksApp,
  connect,
  fakeChildProcess,
  fakeNodePty,
  waitForLine,
} from "../helpers/hooks-socket.js";
import { buildAgentGuideBlock, sessionAgentGuidePath } from "../../src/services/agent-guide.js";
import { sessionBriefingPath } from "../../src/services/project-briefing.js";
import { sessionWorkflowConventionsPath } from "../../src/services/workflow-conventions.js";

// The `session_start` reply (#271): the context a starting agent session is
// handed — the agent guide pointer, the pinned project briefing, the workflow
// conventions and whatever was stashed for it.
//
// Split out of test/plugins/hooks.test.ts (#3704); the real-socket fixture
// is test/helpers/hooks-socket.ts, and hooks.test.ts's header says why these
// suites drive a real socket rather than app.inject().

vi.mock("node-pty", () => fakeNodePty());
vi.mock("node:child_process", async (actual) =>
  fakeChildProcess(await actual<typeof ChildProcess>()),
);

const { buildApp } = await import("../../src/app.js");

describe("hooksPlugin (issue #172)", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | null = null;

  afterEach(async () => {
    await closeHooksApp(app);
    app = null;
  });

  describe("session_start (issue #271)", () => {
    it("replies with just the agent guide pointer when nothing was stashed (default settings)", async () => {
      app = await buildApp();
      await app.ready();
      const session = app.pty.getOrCreate({
        id: "1",
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
      });

      const socket = await connect(app.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      const replyPromise = waitForLine(socket);
      socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);

      // Issue #405 — `sessions.injectAgentGuide` defaults to true, and this
      // repo checkout ships docs/agent-guide.md, so with no seed stashed and
      // no project briefing for cwd "/tmp" (no marked AGENTS.md/CLAUDE.md
      // there) the reply is the guide block alone (excerpt + pointer — see
      // buildAgentGuideBlock's own doc comment for why this replaced the
      // pointer-only reply).
      const guidePath = sessionAgentGuidePath(path.dirname(app.pty.hookSocketPath), "1");
      expect(JSON.parse(await replyPromise)).toEqual({
        additionalContext: buildAgentGuideBlock(guidePath, false),
      });
      socket.destroy();
    });

    it("replies with the stashed seed and clears it (single-use), composed with the guide pointer", async () => {
      app = await buildApp();
      await app.ready();
      const session = app.pty.getOrCreate({
        id: "1",
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
      });
      app.pty.stashSeed("1", "picks up where the last session left off");

      const socket = await connect(app.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      const replyPromise = waitForLine(socket);
      socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);

      const guidePath = sessionAgentGuidePath(path.dirname(app.pty.hookSocketPath), "1");
      const guideBlock = buildAgentGuideBlock(guidePath, false);
      expect(JSON.parse(await replyPromise)).toEqual({
        additionalContext: `picks up where the last session left off\n\n${guideBlock}`,
      });

      // Single-use: a second session_start for the same id gets no seed —
      // but the guide block is generated FRESH on every call (never
      // stashed/consumed itself), so it's still present.
      const secondReplyPromise = waitForLine(socket);
      socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);
      expect(JSON.parse(await secondReplyPromise)).toEqual({ additionalContext: guideBlock });
      socket.destroy();
    });

    it("sends the full-scope wording when auth is enabled (not the session-scope claims, which would be false)", async () => {
      process.env.MULLION_AUTH_TOKEN = "test-auth-token-0123456789"; // pragma: allowlist secret
      process.env.MULLION_SESSION_SECRET = "test-session-secret-0123456789"; // pragma: allowlist secret
      try {
        app = await buildApp();
        await app.ready();
        const session = app.pty.getOrCreate({
          id: "1",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
        });

        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
        const replyPromise = waitForLine(socket);
        socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);

        const guidePath = sessionAgentGuidePath(path.dirname(app.pty.hookSocketPath), "1");
        const reply = JSON.parse(await replyPromise);
        expect(reply).toEqual({
          additionalContext: buildAgentGuideBlock(guidePath, true),
        });
        // Dedicated assertion, not just structural equality against a
        // rebuilt expected value: the actual reply text must carry the
        // session-scope claim, not the full-disabled wording — this is a
        // correctness claim about what the agent is told, not a formatting
        // detail, and must survive the excerpt/block refactor.
        expect(reply.additionalContext).toContain("MULLION_HOOK_TOKEN; MULLION_AUTH_TOKEN");
        socket.destroy();
      } finally {
        delete process.env.MULLION_AUTH_TOKEN;
        delete process.env.MULLION_SESSION_SECRET;
      }
    });

    it("adds the browser routing line only when BROWSER_ENABLED is on", async () => {
      process.env.BROWSER_ENABLED = "true";
      try {
        app = await buildApp();
        await app.ready();
        const session = app.pty.getOrCreate({
          id: "1",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
        });

        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
        const replyPromise = waitForLine(socket);
        socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);

        const guidePath = sessionAgentGuidePath(path.dirname(app.pty.hookSocketPath), "1");
        const reply = JSON.parse(await replyPromise);
        // Pins that hooks.ts forwards the flag: with it unset the expected
        // block above (no third argument) would match whether or not it did.
        expect(reply).toEqual({
          additionalContext: buildAgentGuideBlock(guidePath, false, true),
        });
        expect(reply.additionalContext).toContain("use_browser");
        socket.destroy();
      } finally {
        delete process.env.BROWSER_ENABLED;
      }
    });

    it("omits the guide pointer entirely when sessions.injectAgentGuide is disabled", async () => {
      app = await buildApp();
      await app.ready();
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { sessions: { injectAgentGuide: false } },
      });
      const session = app.pty.getOrCreate({
        id: "1",
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
      });
      app.pty.stashSeed("1", "picks up where the last session left off");

      const socket = await connect(app.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      const replyPromise = waitForLine(socket);
      socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);

      // Only the seed, no guide block — same reply shape as before issue #405.
      expect(JSON.parse(await replyPromise)).toEqual({
        additionalContext: "picks up where the last session left off",
      });
      socket.destroy();
    });

    // Issue #884 — a per-project override (simulated here the same way
    // session-lifecycle.ts's createSessionRecord actually resolves and
    // threads it: as an explicit getOrCreate() opt) must win over the LIVE
    // global setting, proving this gate now reads the session's own
    // spawn-time-resolved value (pty-manager.ts) rather than independently
    // re-deriving the global setting via getStoredSettings as it used to.
    // The global setting is left ON here specifically so a false positive
    // (the gate coincidentally reading the global default) can't slip by.
    it("a per-project override (threaded as an explicit getOrCreate opt) wins over the live global setting", async () => {
      app = await buildApp();
      await app.ready();
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { sessions: { injectAgentGuide: true, injectProjectBriefing: true } },
      });
      const session = app.pty.getOrCreate({
        id: "1",
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
        injectAgentGuide: false,
      });
      app.pty.stashSeed("1", "picks up where the last session left off");

      const socket = await connect(app.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      const replyPromise = waitForLine(socket);
      socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);

      // Only the seed, no guide block — the per-project override, not the
      // (still-on) global setting, decided this.
      expect(JSON.parse(await replyPromise)).toEqual({
        additionalContext: "picks up where the last session left off",
      });
      socket.destroy();
    });

    it("keeps injecting the guide for a session already spawned when the global setting is later flipped off (issue #884 spawn-time snapshot)", async () => {
      app = await buildApp();
      await app.ready();
      // Global default is injectAgentGuide: true, so this session's own
      // Session.injectAgentGuide snapshots `true` at getOrCreate() time —
      // before the PATCH below ever runs.
      const session = app.pty.getOrCreate({
        id: "1",
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
      });
      await app.inject({
        method: "PATCH",
        url: "/api/settings",
        payload: { sessions: { injectAgentGuide: false } },
      });

      const socket = await connect(app.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      const replyPromise = waitForLine(socket);
      socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);

      // The guide block is still present: hooks.ts reads the SESSION's own
      // already-resolved injectAgentGuide, never a live re-read of the
      // global setting, so a toggle flipped after spawn only affects the
      // session's NEXT spawn, not this already-running one.
      const guidePath = sessionAgentGuidePath(path.dirname(app.pty.hookSocketPath), "1");
      expect(JSON.parse(await replyPromise)).toEqual({
        additionalContext: buildAgentGuideBlock(guidePath, false),
      });
      socket.destroy();
    });

    describe("pinned note (agent-briefing follow-up to #405, redesigned by #942)", () => {
      it("composes seed, guide block, and pinned note in that order when all three are present", async () => {
        app = await buildApp();
        await app.ready();
        // Explicit, not relied-on-default: this test file shares one DB
        // across every `it()` (test/setup.ts isolates per FILE, not per
        // test — see CLAUDE.md), so an earlier test's PATCH (e.g. "omits
        // the guide pointer when disabled") would otherwise leak into this
        // one depending on execution order.
        await app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { sessions: { injectAgentGuide: true, injectProjectBriefing: true } },
        });
        const session = app.pty.getOrCreate({
          id: "1",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
          briefingOverride: "branch off origin/main",
        });
        app.pty.stashSeed("1", "picks up where the last session left off");
        await session.spawnOutcome();

        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
        const replyPromise = waitForLine(socket);
        socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);

        const guidePath = sessionAgentGuidePath(path.dirname(app.pty.hookSocketPath), "1");
        const guideBlock = buildAgentGuideBlock(guidePath, false);
        const briefingPath = sessionBriefingPath(path.dirname(app.pty.hookSocketPath), "1");
        const briefing = fs.readFileSync(briefingPath, "utf8");
        expect(JSON.parse(await replyPromise)).toEqual({
          additionalContext: `picks up where the last session left off\n\n${guideBlock}\n\n${briefing}`,
        });
        expect(briefing).toContain("branch off origin/main");
        socket.destroy();
      });

      it("omits the pinned note but keeps the guide block when sessions.injectProjectBriefing is disabled", async () => {
        app = await buildApp();
        await app.ready();
        // Explicit about BOTH keys, not just the one under test — see the
        // "composes all three" test's comment above for why.
        await app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { sessions: { injectAgentGuide: true, injectProjectBriefing: false } },
        });
        const session = app.pty.getOrCreate({
          id: "1",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
          briefingOverride: "branch off origin/main",
        });
        await session.spawnOutcome();

        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
        const replyPromise = waitForLine(socket);
        socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);

        const guidePath = sessionAgentGuidePath(path.dirname(app.pty.hookSocketPath), "1");
        const guideBlock = buildAgentGuideBlock(guidePath, false);
        expect(JSON.parse(await replyPromise)).toEqual({ additionalContext: guideBlock });
        socket.destroy();
      });

      it("omits the guide block but keeps the pinned note when sessions.injectAgentGuide is disabled", async () => {
        app = await buildApp();
        await app.ready();
        // Explicit about BOTH keys — see the "composes all three" test's
        // comment above for why.
        await app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { sessions: { injectAgentGuide: false, injectProjectBriefing: true } },
        });
        const session = app.pty.getOrCreate({
          id: "1",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
          briefingOverride: "branch off origin/main",
        });
        await session.spawnOutcome();

        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
        const replyPromise = waitForLine(socket);
        socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);

        const briefingPath = sessionBriefingPath(path.dirname(app.pty.hookSocketPath), "1");
        const briefing = fs.readFileSync(briefingPath, "utf8");
        expect(JSON.parse(await replyPromise)).toEqual({ additionalContext: briefing });
        socket.destroy();
      });

      it("reply is byte-identical to the no-note case when the project has no pinned note set", async () => {
        app = await buildApp();
        await app.ready();
        // Explicit — see the "composes all three" test's comment above.
        await app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { sessions: { injectAgentGuide: true, injectProjectBriefing: true } },
        });
        const session = app.pty.getOrCreate({
          id: "1",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
        });
        await session.spawnOutcome();

        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
        const replyPromise = waitForLine(socket);
        socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);

        const guidePath = sessionAgentGuidePath(path.dirname(app.pty.hookSocketPath), "1");
        const guideBlock = buildAgentGuideBlock(guidePath, false);
        expect(JSON.parse(await replyPromise)).toEqual({ additionalContext: guideBlock });
        socket.destroy();
      });

      // Issue #942 — an empty-string note is a real, reachable state
      // (select-all-delete in the UI, then Save), distinct from no note at
      // all: it still gets written and injected, header-only. Pinning this
      // end to end, not just at the writeSessionBriefing unit level, since
      // this is what an agent's context actually looks like for it.
      it("still injects a header-only block for an empty-string pinned note — not the same as no note at all", async () => {
        app = await buildApp();
        await app.ready();
        await app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { sessions: { injectAgentGuide: false, injectProjectBriefing: true } },
        });
        const session = app.pty.getOrCreate({
          id: "1",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
          briefingOverride: "",
        });
        await session.spawnOutcome();

        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
        const replyPromise = waitForLine(socket);
        socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);

        const briefingPath = sessionBriefingPath(path.dirname(app.pty.hookSocketPath), "1");
        const briefing = fs.readFileSync(briefingPath, "utf8");
        expect(briefing).toContain("pinned note");
        expect(JSON.parse(await replyPromise)).toEqual({ additionalContext: briefing });
        socket.destroy();
      });
    });

    describe("workflow conventions (issue #937)", () => {
      // Unlike injectAgentGuide/injectProjectBriefing above, there is no
      // separate boolean on the Session to gate this — session-lifecycle.ts
      // already resolved the project's injectWorkflowConventions column AND
      // the global text's non-emptiness into a single `workflowConventionsText`
      // value before spawn, so passing it (or not) directly to
      // app.pty.getOrCreate is enough to exercise both the "present" and
      // "absent" cases here, same as briefingOverride's own tests do.
      it("composes seed, guide block, workflow-conventions block, and pinned note in that order when all four are present", async () => {
        app = await buildApp();
        await app.ready();
        await app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { sessions: { injectAgentGuide: true, injectProjectBriefing: true } },
        });
        const session = app.pty.getOrCreate({
          id: "1",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
          briefingOverride: "branch off origin/main",
          workflowConventionsText: "always branch, never commit to main",
        });
        app.pty.stashSeed("1", "picks up where the last session left off");
        await session.spawnOutcome();

        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
        const replyPromise = waitForLine(socket);
        socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);

        const guidePath = sessionAgentGuidePath(path.dirname(app.pty.hookSocketPath), "1");
        const guideBlock = buildAgentGuideBlock(guidePath, false);
        const workflowConventionsPath = sessionWorkflowConventionsPath(
          path.dirname(app.pty.hookSocketPath),
          "1",
        );
        const workflowConventions = fs.readFileSync(workflowConventionsPath, "utf8");
        const briefingPath = sessionBriefingPath(path.dirname(app.pty.hookSocketPath), "1");
        const briefing = fs.readFileSync(briefingPath, "utf8");
        expect(JSON.parse(await replyPromise)).toEqual({
          additionalContext: `picks up where the last session left off\n\n${guideBlock}\n\n${workflowConventions}\n\n${briefing}`,
        });
        expect(workflowConventions).toContain("always branch, never commit to main");
        socket.destroy();
      });

      it("omits the workflow-conventions block when workflowConventionsText is undefined (opted out, or no global text configured)", async () => {
        app = await buildApp();
        await app.ready();
        await app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { sessions: { injectAgentGuide: true, injectProjectBriefing: false } },
        });
        const session = app.pty.getOrCreate({
          id: "1",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
        });
        await session.spawnOutcome();

        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
        const replyPromise = waitForLine(socket);
        socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);

        const guidePath = sessionAgentGuidePath(path.dirname(app.pty.hookSocketPath), "1");
        const guideBlock = buildAgentGuideBlock(guidePath, false);
        expect(JSON.parse(await replyPromise)).toEqual({ additionalContext: guideBlock });
        socket.destroy();
      });

      // Empty string is treated exactly like undefined for this field
      // (unlike the pinned note's own deliberately different posture) — see
      // writeSessionWorkflowConventions's own doc comment.
      it("omits the workflow-conventions block for an empty-string workflowConventionsText — not the pinned note's 'header-only block' posture", async () => {
        app = await buildApp();
        await app.ready();
        await app.inject({
          method: "PATCH",
          url: "/api/settings",
          payload: { sessions: { injectAgentGuide: false, injectProjectBriefing: false } },
        });
        const session = app.pty.getOrCreate({
          id: "1",
          cwd: "/tmp",
          command: "bash",
          cols: 80,
          rows: 24,
          workflowConventionsText: "",
        });
        await session.spawnOutcome();

        const socket = await connect(app.pty.hookSocketPath);
        socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
        const replyPromise = waitForLine(socket);
        socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);

        expect(JSON.parse(await replyPromise)).toEqual({ additionalContext: "" });
        socket.destroy();
      });
    });

    it("latches hooksProven via markHooksProven — follow-up to #275 (gap #1) — since session_start bypasses emitHookEvent entirely", async () => {
      app = await buildApp();
      await app.ready();
      const session = app.pty.getOrCreate({
        id: "1",
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
      });
      const markHooksProvenSpy = vi.spyOn(app.pty, "markHooksProven");

      const socket = await connect(app.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      const replyPromise = waitForLine(socket);
      socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);
      await replyPromise;

      // Confirms hooks.ts's session_start branch itself calls this — see
      // Session.markHooksProven's doc comment for why session_start can't
      // latch through emitHookEvent (this method's normal caller, per the
      // "PtyManager.emitHookEvent() routes to the right session by id" test
      // in pty-manager-gates.test.ts) the way every other hook kind does.
      expect(markHooksProvenSpy).toHaveBeenCalledWith("1");
      socket.destroy();
    });

    // Issue #1734 — codex's `SessionStart` payload carries the session's
    // rollout file path. Codex's hook payloads carry NO error, status or
    // usage field, and codex does not fire `Stop` for a turn that failed —
    // so the rollout file is the only place a provider rate limit is visible
    // for codex, and this is the message that hands the backend its path.
    it("records codex's transcript_path on the session from a session_start message", async () => {
      app = await buildApp();
      await app.ready();
      const session = app.pty.getOrCreate({
        id: "1",
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
      });

      const socket = await connect(app.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      const replyPromise = waitForLine(socket);
      socket.write(
        `${JSON.stringify({
          kind: "session_start",
          source: "startup",
          transcriptPath: "/home/u/.codex/sessions/2026/10/24/rollout-abc.jsonl",
        })}\n`,
      );
      await replyPromise;

      // The session's own codex home travels with the path: it is the trust
      // root the rollout is looked for under, and a session spawned with its
      // own CODEX_HOME has a different one from the backend's.
      expect(app.pty.codexTranscriptPathSessions()).toEqual([
        {
          id: "1",
          transcriptPath: "/home/u/.codex/sessions/2026/10/24/rollout-abc.jsonl",
          codexHome: path.join(os.homedir(), ".codex"),
        },
      ]);
      socket.destroy();
    });

    it("records no path for a session_start message that carries none", async () => {
      app = await buildApp();
      await app.ready();
      const session = app.pty.getOrCreate({
        id: "1",
        cwd: "/tmp",
        command: "bash",
        cols: 80,
        rows: 24,
      });

      const socket = await connect(app.pty.hookSocketPath);
      socket.write(`${JSON.stringify({ token: session.hookToken })}\n`);
      const replyPromise = waitForLine(socket);
      socket.write(`${JSON.stringify({ kind: "session_start" })}\n`);
      await replyPromise;

      expect(app.pty.codexTranscriptPathSessions()).toEqual([]);
      socket.destroy();
    });
  });
});
