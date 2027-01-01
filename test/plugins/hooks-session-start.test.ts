import { describe, it, expect, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type * as ChildProcess from "node:child_process";
import {
  closeHooksApp,
  ask,
  fakeChildProcess,
  fakeNodePty,
  handshake,
  openSession,
} from "../helpers/hooks-socket.js";
import { buildAgentGuideBlock, sessionAgentGuidePath } from "../../src/services/agent-guide.js";
import { sessionBriefingPath } from "../../src/services/project-briefing.js";
import { sessionWorkflowConventionsPath } from "../../src/services/workflow-conventions.js";
import { forgetHostSettings } from "../helpers/stored-settings.js";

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

type App = Awaited<ReturnType<typeof buildApp>>;

const SEED = "picks up where the last session left off";

describe("hooksPlugin (issue #172)", () => {
  let app: App | null = null;

  afterEach(async () => {
    await closeHooksApp(app);
    app = null;
  });

  async function patchSettings(sessions: Record<string, boolean>) {
    await app!.inject({ method: "PATCH", url: "/api/settings", payload: { sessions } });
  }

  /**
   * Boots an app, PATCHes `settings` (before the session spawns, or after it
   * with `settingsAfterSpawn`), opens session 1 with `opts`, stashes `seed`,
   * awaits the spawn when `spawned`, runs `prepare`, then handshakes and
   * returns the parsed reply to a `session_start` (plus `message` fields).
   */
  async function sessionStart(
    run: {
      opts?: Parameters<typeof openSession>[1];
      settings?: Record<string, boolean>;
      settingsAfterSpawn?: Record<string, boolean>;
      seed?: boolean;
      spawned?: boolean;
      prepare?: (a: App) => void;
      message?: Record<string, unknown>;
    } = {},
  ) {
    app = await buildApp();
    await app.ready();
    if (run.settings) await patchSettings(run.settings);
    const session = openSession(app, run.opts);
    if (run.settingsAfterSpawn) await patchSettings(run.settingsAfterSpawn);
    if (run.seed) app.pty.stashSeed("1", SEED);
    if (run.spawned) await session.spawnOutcome();
    run.prepare?.(app);

    const socket = await handshake(app, session.hookToken);
    const reply = await ask(socket, { kind: "session_start", ...run.message });
    return { socket, reply };
  }

  const dir = () => path.dirname(app!.pty.hookSocketPath);
  const guide = (authEnabled = false, browserEnabled?: boolean) =>
    buildAgentGuideBlock(sessionAgentGuidePath(dir(), "1"), authEnabled, browserEnabled);
  const briefing = () => fs.readFileSync(sessionBriefingPath(dir(), "1"), "utf8");

  describe("session_start (issue #271)", () => {
    it("replies with just the agent guide pointer when nothing was stashed (default settings)", async () => {
      const { socket, reply } = await sessionStart();

      // Issue #405 — `sessions.injectAgentGuide` defaults to true, and this
      // repo checkout ships docs/agent-guide.md, so with no seed stashed and
      // no project briefing for cwd "/tmp" (no marked AGENTS.md/CLAUDE.md
      // there) the reply is the guide block alone (excerpt + pointer — see
      // buildAgentGuideBlock's own doc comment for why this replaced the
      // pointer-only reply).
      expect(reply).toEqual({ additionalContext: guide() });
      socket.destroy();
    });

    it("replies with the stashed seed and clears it (single-use), composed with the guide pointer", async () => {
      const { socket, reply } = await sessionStart({ seed: true });

      const guideBlock = guide();
      expect(reply).toEqual({ additionalContext: `${SEED}\n\n${guideBlock}` });

      // Single-use: a second session_start for the same id gets no seed —
      // but the guide block is generated FRESH on every call (never
      // stashed/consumed itself), so it's still present.
      expect(await ask(socket, { kind: "session_start" })).toEqual({
        additionalContext: guideBlock,
      });
      socket.destroy();
    });

    it("sends the full-scope wording when auth is enabled (not the session-scope claims, which would be false)", async () => {
      process.env.MULLION_AUTH_TOKEN = "test-auth-token-0123456789"; // pragma: allowlist secret
      process.env.MULLION_SESSION_SECRET = "test-session-secret-0123456789"; // pragma: allowlist secret
      try {
        const { socket, reply } = await sessionStart();
        expect(reply).toEqual({ additionalContext: guide(true) });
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
      forgetHostSettings();
      try {
        const { socket, reply } = await sessionStart();
        // Pins that hooks.ts forwards the flag: with it unset the expected
        // block above (no third argument) would match whether or not it did.
        expect(reply).toEqual({ additionalContext: guide(false, true) });
        expect(reply.additionalContext).toContain("use_browser");
        socket.destroy();
      } finally {
        delete process.env.BROWSER_ENABLED;
        forgetHostSettings();
      }
    });

    it("omits the guide pointer entirely when sessions.injectAgentGuide is disabled", async () => {
      const { socket, reply } = await sessionStart({
        settings: { injectAgentGuide: false },
        seed: true,
      });

      // Only the seed, no guide block — same reply shape as before issue #405.
      expect(reply).toEqual({ additionalContext: SEED });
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
      const { socket, reply } = await sessionStart({
        settings: { injectAgentGuide: true, injectProjectBriefing: true },
        opts: { injectAgentGuide: false },
        seed: true,
      });

      // Only the seed, no guide block — the per-project override, not the
      // (still-on) global setting, decided this.
      expect(reply).toEqual({ additionalContext: SEED });
      socket.destroy();
    });

    it("keeps injecting the guide for a session already spawned when the global setting is later flipped off (issue #884 spawn-time snapshot)", async () => {
      // Global default is injectAgentGuide: true, so this session's own
      // Session.injectAgentGuide snapshots `true` at getOrCreate() time —
      // before the PATCH ever runs.
      const { socket, reply } = await sessionStart({
        settingsAfterSpawn: { injectAgentGuide: false },
      });

      // The guide block is still present: hooks.ts reads the SESSION's own
      // already-resolved injectAgentGuide, never a live re-read of the
      // global setting, so a toggle flipped after spawn only affects the
      // session's NEXT spawn, not this already-running one.
      expect(reply).toEqual({ additionalContext: guide() });
      socket.destroy();
    });

    describe("pinned note (agent-briefing follow-up to #405, redesigned by #942)", () => {
      // Every test here PATCHes both keys explicitly, not relying on the
      // defaults: this test file shares one DB across every `it()`
      // (test/setup.ts isolates per FILE, not per test — see CLAUDE.md), so
      // an earlier test's PATCH would otherwise leak into a later one
      // depending on execution order.
      const note = { briefingOverride: "branch off origin/main" };

      it("composes seed, guide block, and pinned note in that order when all three are present", async () => {
        const { socket, reply } = await sessionStart({
          settings: { injectAgentGuide: true, injectProjectBriefing: true },
          opts: note,
          seed: true,
          spawned: true,
        });

        expect(reply).toEqual({
          additionalContext: `${SEED}\n\n${guide()}\n\n${briefing()}`,
        });
        expect(briefing()).toContain("branch off origin/main");
        socket.destroy();
      });

      it("omits the pinned note but keeps the guide block when sessions.injectProjectBriefing is disabled", async () => {
        const { socket, reply } = await sessionStart({
          settings: { injectAgentGuide: true, injectProjectBriefing: false },
          opts: note,
          spawned: true,
        });

        expect(reply).toEqual({ additionalContext: guide() });
        socket.destroy();
      });

      it("omits the guide block but keeps the pinned note when sessions.injectAgentGuide is disabled", async () => {
        const { socket, reply } = await sessionStart({
          settings: { injectAgentGuide: false, injectProjectBriefing: true },
          opts: note,
          spawned: true,
        });

        expect(reply).toEqual({ additionalContext: briefing() });
        socket.destroy();
      });

      it("reply is byte-identical to the no-note case when the project has no pinned note set", async () => {
        const { socket, reply } = await sessionStart({
          settings: { injectAgentGuide: true, injectProjectBriefing: true },
          spawned: true,
        });

        expect(reply).toEqual({ additionalContext: guide() });
        socket.destroy();
      });

      // Issue #942 — an empty-string note is a real, reachable state
      // (select-all-delete in the UI, then Save), distinct from no note at
      // all: it still gets written and injected, header-only. Pinning this
      // end to end, not just at the writeSessionBriefing unit level, since
      // this is what an agent's context actually looks like for it.
      it("still injects a header-only block for an empty-string pinned note — not the same as no note at all", async () => {
        const { socket, reply } = await sessionStart({
          settings: { injectAgentGuide: false, injectProjectBriefing: true },
          opts: { briefingOverride: "" },
          spawned: true,
        });

        expect(briefing()).toContain("pinned note");
        expect(reply).toEqual({ additionalContext: briefing() });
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
        const { socket, reply } = await sessionStart({
          settings: { injectAgentGuide: true, injectProjectBriefing: true },
          opts: {
            briefingOverride: "branch off origin/main",
            workflowConventionsText: "always branch, never commit to main",
          },
          seed: true,
          spawned: true,
        });

        const workflowConventions = fs.readFileSync(
          sessionWorkflowConventionsPath(dir(), "1"),
          "utf8",
        );
        expect(reply).toEqual({
          additionalContext: `${SEED}\n\n${guide()}\n\n${workflowConventions}\n\n${briefing()}`,
        });
        expect(workflowConventions).toContain("always branch, never commit to main");
        socket.destroy();
      });

      it("omits the workflow-conventions block when workflowConventionsText is undefined (opted out, or no global text configured)", async () => {
        const { socket, reply } = await sessionStart({
          settings: { injectAgentGuide: true, injectProjectBriefing: false },
          spawned: true,
        });

        expect(reply).toEqual({ additionalContext: guide() });
        socket.destroy();
      });

      // Empty string is treated exactly like undefined for this field
      // (unlike the pinned note's own deliberately different posture) — see
      // writeSessionWorkflowConventions's own doc comment.
      it("omits the workflow-conventions block for an empty-string workflowConventionsText — not the pinned note's 'header-only block' posture", async () => {
        const { socket, reply } = await sessionStart({
          settings: { injectAgentGuide: false, injectProjectBriefing: false },
          opts: { workflowConventionsText: "" },
          spawned: true,
        });

        expect(reply).toEqual({ additionalContext: "" });
        socket.destroy();
      });
    });

    it("latches hooksProven via markHooksProven — follow-up to #275 (gap #1) — since session_start bypasses emitHookEvent entirely", async () => {
      let markHooksProvenSpy: ReturnType<typeof vi.spyOn> | undefined;
      const { socket } = await sessionStart({
        prepare: (a) => {
          markHooksProvenSpy = vi.spyOn(a.pty, "markHooksProven");
        },
      });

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
      const transcriptPath = "/home/u/.codex/sessions/2026/10/24/rollout-abc.jsonl";
      const { socket } = await sessionStart({ message: { source: "startup", transcriptPath } });

      // The session's own codex home travels with the path: it is the trust
      // root the rollout is looked for under, and a session spawned with its
      // own CODEX_HOME has a different one from the backend's.
      expect(app!.pty.codexTranscriptPathSessions()).toEqual([
        { id: "1", transcriptPath, codexHome: path.join(os.homedir(), ".codex") },
      ]);
      socket.destroy();
    });

    it("records no path for a session_start message that carries none", async () => {
      const { socket } = await sessionStart();

      expect(app!.pty.codexTranscriptPathSessions()).toEqual([]);
      socket.destroy();
    });
  });
});
